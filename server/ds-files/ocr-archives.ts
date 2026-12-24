import { unixTime } from "../auth/tokens";
import { GenerationError } from "../ds-chat/providers";
import type { EligibilityActor } from "../ds-eligibility/store";
import { query } from "../ds-history/store";
import { modelMasterEncryptionKey } from "../ds-models/credentials";
import type { OcrPage } from "./ocr-response";
import { boundedAttachmentText, type UnifiedAttachmentEnvironment } from "./unified-results";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const workingGroupBytes = 1024 * 1024;
const stagedLifetime = 3600;
type Scope = "library" | "staged";

interface Coordinates {
  scope: Scope;
  fileId: string;
  contentHash: string;
}

interface OcrArchive extends Coordinates {
  id: string;
  keyVersion: number;
  parts: number;
  partial: number;
}

const prefix = ({ scope, id }: Pick<OcrArchive, "scope" | "id">) => scope === "library"
  ? "ds-personal-library-ocr/v1/" + id + "/" : "ds-chat-file-staging/v1/ocr/" + id + "/";
const aad = ({ id, scope, fileId, contentHash }: OcrArchive, part: number) =>
  encoder.encode(JSON.stringify(["ds-ocr-archive-v1", id, scope, fileId, contentHash, part]));

export async function hasOcrArchives(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_attachment_ocr_archives'").first());
}

export async function readOcrArchive(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment, coordinates: Coordinates) {
  if (!env.DS_CHAT_FILE_STAGING || !await hasOcrArchives(db)) return null;
  const archived = await query(db, actor, `SELECT id,scope,file_id AS fileId,content_hash AS contentHash,key_version AS keyVersion,parts,partial
    FROM ds_attachment_ocr_archives WHERE scope=?4 AND file_id=?5 AND user_id=?3 AND content_hash=?6 AND parts>0
      AND (expires_at IS NULL OR expires_at>?2) AND ?1 IS NOT NULL`, coordinates.scope, coordinates.fileId, coordinates.contentHash)
    .first<OcrArchive>();
  if (!archived) return null;
  const bucket = env.DS_CHAT_FILE_STAGING;
  const read = async function* () {
    const { key } = await modelMasterEncryptionKey(env, archived.keyVersion);
    for (let part = 0; part < archived.parts; part++) {
      const object = await bucket.get(prefix(archived) + part);
      if (!object) throw new GenerationError("FILE_UNAVAILABLE", 409);
      const bytes = new Uint8Array(await object.arrayBuffer());
      const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: aad(archived, part) },
        key, bytes.subarray(12));
      for (const page of JSON.parse(decoder.decode(clear)) as OcrPage[]) yield page;
    }
  };
  return { read, partial: Boolean(archived.partial) };
}

export async function previewOcrArchive(archive: NonNullable<Awaited<ReturnType<typeof readOcrArchive>>>) {
  const pages: OcrPage[] = [];
  let remaining = 40 * 1024;
  for await (const page of archive.read()) {
    if (!page.text.trim()) continue;
    const clipped = boundedAttachmentText(page.text, remaining);
    pages.push({ ...page, text: clipped.text, partial: page.partial || clipped.partial });
    remaining -= clipped.bytes;
    if (clipped.partial || remaining <= 0) break;
  }
  return { mode: "ocr" as const, pages, partial: archive.partial || remaining <= 0 || pages.some(page => page.partial) };
}

export async function beginOcrArchive(db: D1Database, actor: EligibilityActor, bucket: R2Bucket,
  coordinates: Coordinates, keyInfo: Awaited<ReturnType<typeof modelMasterEncryptionKey>>) {
  const archive: OcrArchive = { ...coordinates, id: crypto.randomUUID(), keyVersion: keyInfo.keyVersion, parts: 0, partial: 0 };
  const claimed = await db.prepare(`INSERT INTO ds_attachment_ocr_archives(id,file_id,user_id,scope,content_hash,key_version,expires_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(scope,file_id) DO NOTHING RETURNING id`)
    .bind(archive.id, archive.fileId, actor.userId, archive.scope, archive.contentHash, archive.keyVersion, unixTime() + stagedLifetime)
    .first<string>("id");
  if (claimed !== archive.id) throw new GenerationError("FILE_PARSE_PENDING", 409);

  let records: string[] = [];
  let size = 0;
  let committed = false;
  async function flush() {
    if (!records.length) return;
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = encoder.encode("[" + records.join(",") + "]");
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(archive, archive.parts) },
      keyInfo.key, plaintext);
    await bucket.put(prefix(archive) + archive.parts, await new Blob([nonce, encrypted]).arrayBuffer());
    archive.parts++;
    records = [];
    size = 0;
  }
  return {
    async write(page: OcrPage) {
      const value = JSON.stringify(page);
      const bytes = encoder.encode(value).length + 1;
      if (size && size + bytes > workingGroupBytes) await flush();
      records.push(value);
      size += bytes;
      if (page.partial) archive.partial = 1;
    },
    async finish(expiresAt: number) {
      await flush();
      const result = await db.prepare(`UPDATE ds_attachment_ocr_archives SET parts=?2,partial=?3,expires_at=?4
        WHERE id=?1 AND parts=0 AND (scope='staged' OR EXISTS (
          SELECT 1 FROM ds_library_files f WHERE f.id=ds_attachment_ocr_archives.file_id AND f.user_id=ds_attachment_ocr_archives.user_id AND f.state='ready'
        )) RETURNING id`)
        .bind(archive.id, archive.parts, archive.partial, archive.scope === "library" ? null : expiresAt).first<string>("id");
      if (result !== archive.id) throw new GenerationError("FILE_UNAVAILABLE", 409);
      committed = true;
    },
    async discard() {
      if (!committed) await removeArchive(db, bucket, archive);
    },
  };
}

async function removeArchive(db: D1Database, bucket: R2Bucket, archive: Pick<OcrArchive, "id" | "scope">) {
  // The registry precedes writes. An interrupted put can leave an object
  // even if the last part count was never recorded.
  for (;;) {
    const page = await bucket.list({ prefix: prefix(archive), limit: 128 });
    if (page.objects.length) await bucket.delete(page.objects.map(object => object.key));
    if (!page.truncated) break;
  }
  await db.prepare("DELETE FROM ds_attachment_ocr_archives WHERE id=?").bind(archive.id).run();
}

export async function cleanupOcrArchives(db: D1Database, bucket: R2Bucket) {
  if (!await hasOcrArchives(db)) return;
  const { results } = await db.prepare(`SELECT a.id,a.scope FROM ds_attachment_ocr_archives a
    LEFT JOIN ds_library_files l ON a.scope='library' AND l.id=a.file_id
    LEFT JOIN chat_history_files f ON a.scope='staged' AND f.id=a.file_id
    WHERE a.expires_at<=unixepoch()
      OR (a.scope='library' AND (l.id IS NULL OR l.state<>'ready'))
      OR (a.scope='staged' AND (f.id IS NULL OR f.state NOT IN ('processing','ready','unknown')))
    LIMIT 24`).all<Pick<OcrArchive, "id" | "scope">>();
  for (const archive of results) await removeArchive(db, bucket, archive);
}
