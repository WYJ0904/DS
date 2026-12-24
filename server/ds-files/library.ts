import { authorizeStorage, flushStorage, requireStorageWrite, sharedStorage, sharedUsage, type StorageEnvironment } from "./shared-storage";
import { activeDsActor } from "../auth/store";
import { base64Url, unixTime } from "../auth/tokens";
import { libraryBaseBytes, libraryChunkBytes, type LibraryFile, type LibraryPage, type LibraryUpload } from "../contracts/ds-library";
import { GenerationError } from "../ds-chat/providers";
import type { EligibilityActor } from "../ds-eligibility/store";
import { query } from "../ds-history/store";
import { boundedBuffer } from "./deepseek";
import type { ChatFileSource, ChatUploadEnvironment } from "./source";

const libraryPrefix = "ds-personal-library/v1/";
export const libraryResultPrefix = "ds-personal-library-results/v1/";
const uploadLifetime = 86_400;
const reminderSeconds = 3 * 86_400;
const pageSize = 32;
const encoder = new TextEncoder();
const owner = activeDsActor + " AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
const fields = "id,name,bytes,state,saved_at AS savedAt,upload_until AS uploadUntil";
const chunkCount = (bytes: number) => Math.ceil(bytes / libraryChunkBytes);

interface LibraryRow extends Omit<LibraryFile, "savedAt"> {
  state: "uploading" | "ready" | "deleted";
  savedAt: number | null;
  uploadUntil: number;
}

export interface LibraryEnvironment extends ChatUploadEnvironment {
  DS_PERSONAL_LIBRARY_ENABLED?: string;
}

export function libraryAvailable(env: LibraryEnvironment) {
  return env.DS_PERSONAL_LIBRARY_ENABLED !== "false" && Boolean(env.DS_CHAT_FILE_STAGING)
    && /^[A-Za-z0-9_-]{43}$/u.test(env.DS_CHAT_FILE_STAGING_KEY ?? "");
}

export async function hasLibrary(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_library_files'").first());
}

function storage(env: LibraryEnvironment) {
  if (!libraryAvailable(env)) throw new GenerationError("LIBRARY_UNAVAILABLE", 503);
  return { bucket: env.DS_CHAT_FILE_STAGING!, secret: env.DS_CHAT_FILE_STAGING_KEY! };
}

const unavailable = () => new GenerationError("FILE_UNAVAILABLE", 404);
const readyView = ({ id, name, bytes, savedAt }: LibraryRow): LibraryFile => ({ id, name, bytes, savedAt: savedAt! });
const staff = (userId: string) => `EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=${userId} AND role IN ('admin','super_admin'))`;
const unlimited = staff("?3");
const capacity = `(?4+coalesce((SELECT SUM(bytes) FROM ds_library_capacity_grants
  WHERE user_id=?3 AND starts_at<=?2 AND expires_at>?2),0))`;
const saveChatFiles = "coalesce((SELECT save_chat_files FROM ds_library_preferences WHERE user_id=?3),1)";
const occupied = `coalesce((SELECT SUM(bytes) FROM ds_library_files
  WHERE user_id=?3 AND (state='ready' OR (state='uploading' AND upload_until>?2))),0)`;

async function readOwned(db: D1Database, actor: EligibilityActor, id: string, uploading = false) {
  const row = await query(db, actor, `SELECT ${fields} FROM ds_library_files WHERE user_id=?3 AND ${owner} AND id=?4`
    + (uploading ? "" : " AND state='ready'"), id).first<LibraryRow>();
  if (!row || row.state === "deleted" || row.state === "uploading" && row.uploadUntil <= unixTime()) throw unavailable();
  return row;
}

async function uploadView(db: D1Database, actor: EligibilityActor, row: LibraryRow): Promise<LibraryUpload> {
  const parts = await query(db, actor, `SELECT c.part FROM ds_library_chunks c JOIN ds_library_files f ON f.id=c.file_id
    WHERE f.id=?4 AND f.user_id=?3 AND ${owner} AND c.stored=1 ORDER BY c.part`, row.id).all<{ part: number }>();
  return { id: row.id, bytes: row.bytes, parts: parts.results.map(({ part }) => part), ready: row.state === "ready" };
}

export async function listLibrary(db: D1Database, actor: EligibilityActor, search: string, before: { time: number; id: string } | null, env: StorageEnvironment = {}): Promise<LibraryPage> {
  const summary = query(db, actor, `SELECT CASE WHEN ${unlimited} THEN NULL ELSE ${capacity} END AS capacityBytes,
    coalesce((SELECT SUM(bytes) FROM ds_library_files WHERE user_id=?3 AND state='ready'),0) AS usedBytes,
    ${saveChatFiles} AS saveChatFiles,
    CASE WHEN NOT ${unlimited} THEN (SELECT min(expires_at) FROM ds_library_capacity_grants WHERE user_id=?3 AND starts_at<=?2
      AND expires_at>?2 AND expires_at<=?2+${reminderSeconds}) END AS expiringAt WHERE ${owner}`, libraryBaseBytes)
    .first<Pick<LibraryPage, "capacityBytes" | "usedBytes" | "expiringAt"> & { saveChatFiles: number }>();
  const files = query(db, actor, `SELECT ${fields} FROM ds_library_files WHERE user_id=?3 AND state='ready' AND ${owner}
    AND (?4='' OR instr(lower(name),lower(?4))>0)
    AND (?5 IS NULL OR (saved_at,id)<(?5,?6))
    ORDER BY saved_at DESC,id DESC LIMIT ${pageSize + 1}`, search, before?.time ?? null, before?.id ?? null).all<LibraryRow>();
  const [usage, { results }] = await Promise.all([summary, files]);
  if (!usage) throw unavailable();
  const records = results.slice(0, pageSize).map(readyView);
  const tail = records.at(-1);
  // A capacity outage blocks admission, never access to existing files.
  const shared = await sharedStorage(db) ? await sharedUsage(db, env, actor).catch(error => {
    if (!(error instanceof GenerationError) || error.code !== "LIBRARY_UNAVAILABLE") throw error;
    return { capacityUnavailable: true, capacityBytes: null };
  }) : null;
  return { ...usage, ...shared, expiringAt: shared && env.DS_TASK72_STORAGE === "1" ? null : usage.expiringAt, saveChatFiles: usage.saveChatFiles === 1, files: records, next: results.length > pageSize && tail ? `${tail.savedAt}.${tail.id}` : null };
}

export async function setLibraryPreferences(db: D1Database, actor: EligibilityActor, enabled: boolean) {
  const result = await query(db, actor, `INSERT INTO ds_library_preferences(user_id,save_chat_files)
    SELECT ?3,?4 WHERE ${owner}
    ON CONFLICT(user_id) DO UPDATE SET save_chat_files=excluded.save_chat_files RETURNING user_id`, Number(enabled)).first("user_id");
  if (!result) throw unavailable();
}

export async function openLibraryUpload(db: D1Database, actor: EligibilityActor, id: string, name: string, bytes: number, fromChat = false, env: StorageEnvironment = {}) {
  if (fromChat && !await query(db, actor, `SELECT ${saveChatFiles} AS enabled WHERE ${owner}`).first("enabled")) {
    throw new GenerationError("LIBRARY_DISABLED", 409);
  }
  const shared = await sharedStorage(db);
  const authorize = async () => {
    try {
      await authorizeStorage(db, env, actor, "library", id);
    } catch (error) {
      if (error instanceof GenerationError && error.code === "LIBRARY_CAPACITY") {
        await query(db, actor, `UPDATE ds_library_files SET state='deleted' WHERE id=?4 AND user_id=?3 AND ${owner}
          AND state='uploading' AND EXISTS(SELECT 1 FROM ds_storage_operations
            WHERE domain='library' AND item_id=?4 AND user_id=?3 AND state='pending')`, id).run();
        await flushStorage(db, env, actor.userId);
      }
      throw error;
    }
  };
  const existing = await query(db, actor, `SELECT ${fields} FROM ds_library_files WHERE user_id=?3 AND ${owner} AND id=?4`, id).first<LibraryRow>();
  if (existing) {
    if (existing.name !== name || existing.bytes !== bytes) throw new GenerationError("IDEMPOTENCY_CONFLICT", 409);
    const owned = await readOwned(db, actor, id, true);
    if (shared && owned.state === "uploading") await authorize();
    return uploadView(db, actor, owned);
  }
  const accepted = await query(db, actor, `INSERT INTO ds_library_files(id,user_id,name,bytes,state,created_at,upload_until)
    SELECT ?5,?3,?6,?7,'uploading',?2,?2+${uploadLifetime} WHERE ${owner} AND (?8=0 OR ${saveChatFiles}=1)
      AND (${shared ? "1" : `${unlimited} OR ${occupied}<=${capacity}-?7`})
    ON CONFLICT DO NOTHING RETURNING ${fields}`, libraryBaseBytes, id, name, bytes, Number(fromChat)).first<LibraryRow>();
  if (!accepted) throw new GenerationError("LIBRARY_CAPACITY", 413);
  if (shared) await authorize();
  return uploadView(db, actor, accepted);
}

const partBytes = (row: LibraryRow, part: number) => Math.min(libraryChunkBytes, row.bytes - part * libraryChunkBytes);
const partAad = (id: string, part: number, hash: string) => encoder.encode(JSON.stringify([libraryPrefix, id, part, hash]));

async function libraryKey(secret: string, id: string) {
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(atob(secret.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0)),
    "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: encoder.encode(libraryPrefix), info: encoder.encode(id) },
    key, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

interface StoredChunk {
  hash: string;
  objectKey: string;
  stored: number;
}

export async function writeLibraryChunk(db: D1Database, actor: EligibilityActor, env: LibraryEnvironment & StorageEnvironment, id: string, part: number, request: Request) {
  const row = await readOwned(db, actor, id, true);
  await requireStorageWrite(db, env, actor);
  if (await sharedStorage(db) && !await db.prepare("SELECT 1 FROM ds_storage_operations WHERE domain='library' AND item_id=? AND user_id=? AND state='held'")
    .bind(id, actor.userId).first()) throw unavailable();
  const bytes = partBytes(row, part);
  const length = request.headers.get("Content-Length");
  if (row.state !== "uploading" || bytes <= 0 || !request.body || length !== null && Number(length) !== bytes) {
    throw new GenerationError("INVALID_REQUEST", 400);
  }
  const plain = await boundedBuffer(request.body, bytes);
  if (plain.byteLength !== bytes) throw new GenerationError("INVALID_REQUEST", 400);
  const hash = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", plain)));
  const keyPath = `${libraryPrefix}${id}/${part}/${hash}`;
  const { bucket, secret } = storage(env);
  const record = await db.batch([
    query(db, actor, `UPDATE ds_library_files SET upload_until=?2+${uploadLifetime}
      WHERE id=?4 AND user_id=?3 AND state='uploading' AND upload_until>?2 AND ${owner}`, id),
    query(db, actor, `INSERT INTO ds_library_chunks(file_id,part,hash,object_key)
      SELECT ?4,?5,?6,?7 WHERE ${owner} AND EXISTS (
        SELECT 1 FROM ds_library_files WHERE id=?4 AND user_id=?3 AND state='uploading' AND upload_until>?2
      ) ON CONFLICT DO NOTHING`, id, part, hash, keyPath),
    query(db, actor, `SELECT c.hash,c.object_key AS objectKey,c.stored FROM ds_library_chunks c JOIN ds_library_files f ON f.id=c.file_id
      WHERE c.file_id=?4 AND c.part=?5 AND f.user_id=?3 AND f.state='uploading' AND f.upload_until>?2 AND ${owner}`, id, part),
  ]);
  const chunk = record[2].results[0] as unknown as StoredChunk | undefined;
  if (!chunk || record[0].meta.changes !== 1) throw unavailable();
  if (chunk.hash !== hash) throw new GenerationError("FILE_CHUNK_CONFLICT", 409);
  if (chunk.stored) return;
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: partAad(id, part, hash) },
    await libraryKey(secret, id), plain);
  await bucket.put(keyPath, await new Blob([nonce, ciphertext]).arrayBuffer());
  const committed = await query(db, actor, `UPDATE ds_library_chunks SET stored=1 WHERE file_id=?4 AND part=?5 AND hash=?6 AND ${owner}
    AND EXISTS (SELECT 1 FROM ds_library_files WHERE id=?4 AND user_id=?3 AND state='uploading' AND upload_until>?2)`,
  id, part, hash).run();
  if (!committed.meta.changes) {
    const current = await readOwned(db, actor, id, true).catch(() => null);
    if (!current) await bucket.delete(keyPath);
    throw unavailable();
  }
}

export async function finishLibraryUpload(db: D1Database, actor: EligibilityActor, id: string, env: StorageEnvironment = {}) {
  const shared = await sharedStorage(db);
  const row = await readOwned(db, actor, id, true);
  if (row.state === "ready") return readyView(row);
  await requireStorageWrite(db, env, actor);
  const ready = await query(db, actor, `UPDATE ds_library_files SET state='ready',saved_at=?2 WHERE id=?5 AND user_id=?3
    AND state='uploading' AND upload_until>?2 AND ${owner} AND (${shared ? "1" : `${unlimited} OR ${occupied}<=${capacity}`})
    AND (SELECT count(*) FROM ds_library_chunks WHERE file_id=?5 AND stored=1)=?6 RETURNING ${fields}`,
  libraryBaseBytes, id, chunkCount(row.bytes)).first<LibraryRow>();
  if (ready) {
    if (shared) await flushStorage(db, env, actor.userId);
    return readyView(ready);
  }
  const duplicate = await readOwned(db, actor, id, true);
  if (duplicate.state === "ready") return readyView(duplicate);
  if (shared) throw new GenerationError("FILE_UPLOAD_INCOMPLETE", 409);
  const usage = await query(db, actor, `SELECT (NOT ${unlimited} AND ${occupied}>${capacity}) AS overCapacity
    WHERE ${owner}`, libraryBaseBytes).first<{ overCapacity: number }>();
  if (!usage) throw unavailable();
  throw new GenerationError(usage.overCapacity ? "LIBRARY_CAPACITY" : "FILE_UPLOAD_INCOMPLETE", 409);
}

async function purgeLibraryChunks(db: D1Database, bucket: R2Bucket, id: string) {
  const { results } = await db.prepare(`SELECT object_key AS objectKey FROM ds_library_chunks WHERE file_id=?1
    UNION ALL SELECT object_key FROM ds_library_renditions WHERE file_id=?1`).bind(id).all<{ objectKey: string }>();
  for (let offset = 0; offset < results.length; offset += 1_000) {
    await bucket.delete(results.slice(offset, offset + 1_000).map(chunk => chunk.objectKey));
  }
  await db.batch([db.prepare("DELETE FROM ds_library_chunks WHERE file_id=?").bind(id),
    db.prepare("DELETE FROM ds_library_renditions WHERE file_id=?").bind(id)]);
  await db.prepare(`DELETE FROM ds_library_files WHERE id=? AND state='deleted'
    AND NOT EXISTS (SELECT 1 FROM ds_library_attachment_links WHERE file_id=?)`).bind(id, id).run();
}

export async function deleteLibraryFile(db: D1Database, actor: EligibilityActor, env: LibraryEnvironment, id: string, waitUntil?: (promise: Promise<void>) => void) {
  const { bucket } = storage(env);
  const result = await query(db, actor, `UPDATE ds_library_files SET state='deleted'
    WHERE id=?4 AND user_id=?3 AND ${owner} RETURNING id`, id).first("id");
  if (!result) throw unavailable();
  const cleanup = purgeLibraryChunks(db, bucket, id);
  if (waitUntil) waitUntil(cleanup.catch(() => undefined));
  else await cleanup;
}

async function removeLibraryOrphans(db: D1Database, bucket: R2Bucket, prefix: string, now: number) {
  const cursor = await db.prepare("SELECT cursor FROM ds_library_storage_cleanup WHERE prefix=?").bind(prefix).first<string>("cursor");
  const page = await bucket.list({ prefix, cursor: cursor || undefined, limit: 48 });
  const candidates = page.objects.filter(object => object.uploaded.getTime() <= (now - uploadLifetime) * 1000).map(object => object.key);
  if (candidates.length) {
    const { results } = await db.prepare(`SELECT value AS key FROM json_each(?) WHERE value NOT IN (
      SELECT object_key FROM ds_library_chunks UNION SELECT object_key FROM ds_library_renditions
    )`).bind(JSON.stringify(candidates)).all<{ key: string }>();
    if (results.length) await bucket.delete(results.map(row => row.key));
  }
  await db.prepare(`INSERT INTO ds_library_storage_cleanup(prefix,cursor) VALUES(?,?)
    ON CONFLICT(prefix) DO UPDATE SET cursor=excluded.cursor`).bind(prefix, page.truncated ? page.cursor : "").run();
}

export async function maintainLibrary(db: D1Database, bucket: R2Bucket, now = unixTime()) {
  if (!await hasLibrary(db)) return;
  const shared = await sharedStorage(db);
  await db.batch([
    db.prepare("UPDATE ds_library_files SET state='deleted' WHERE state='uploading' AND upload_until<=?").bind(now),
    ...(shared ? [] : [db.prepare(`WITH expiring_owner AS (
      SELECT DISTINCT g.user_id FROM ds_library_capacity_grants g WHERE g.expires_at<=?1 AND NOT ${staff("g.user_id")}
    ), over_capacity AS (
      SELECT f.id, SUM(f.bytes) OVER(PARTITION BY f.user_id ORDER BY f.saved_at DESC,f.id DESC) AS retained_bytes,
        ?2+coalesce((SELECT SUM(g.bytes) FROM ds_library_capacity_grants g WHERE g.user_id=f.user_id
          AND g.starts_at<=?1 AND g.expires_at>?1),0) AS capacity
      FROM ds_library_files f JOIN expiring_owner o ON o.user_id=f.user_id WHERE f.state='ready'
    )
    UPDATE ds_library_files SET state='deleted' WHERE id IN (
      SELECT id FROM over_capacity WHERE retained_bytes>capacity
    )`).bind(now, libraryBaseBytes)]),
  ]);
  const garbage = await db.prepare(`SELECT f.id FROM ds_library_files f WHERE f.state='deleted' AND (
    EXISTS (SELECT 1 FROM ds_library_chunks WHERE file_id=f.id)
    OR EXISTS (SELECT 1 FROM ds_library_renditions WHERE file_id=f.id)
    OR NOT EXISTS (SELECT 1 FROM ds_library_attachment_links WHERE file_id=f.id)
  ) LIMIT 24`).all<{ id: string }>();
  for (const { id } of garbage.results) await purgeLibraryChunks(db, bucket, id);
  await Promise.all([removeLibraryOrphans(db, bucket, libraryPrefix, now), removeLibraryOrphans(db, bucket, libraryResultPrefix, now)]);
}

export async function readLibraryFile(db: D1Database, actor: EligibilityActor, id: string) {
  return readyView(await readOwned(db, actor, id));
}

export async function openLibrarySource(db: D1Database, actor: EligibilityActor, env: LibraryEnvironment, id: string) {
  const { bucket, secret } = storage(env);
  const row = await readOwned(db, actor, id);
  const partRows = await query(db, actor, `SELECT c.part,c.hash,c.object_key AS objectKey FROM ds_library_chunks c
    JOIN ds_library_files f ON f.id=c.file_id WHERE f.id=?4 AND f.user_id=?3 AND ${owner}
    AND f.state='ready' AND c.stored=1 ORDER BY c.part`, id).all<Omit<StoredChunk, "stored"> & { part: number }>();
  const parts = partRows.results;
  if (parts.length !== chunkCount(row.bytes) || parts.some((part, index) => part.part !== index)) throw unavailable();
  const key = libraryKey(secret, id);
  let cache: { index: number; value: Promise<Uint8Array<ArrayBuffer>> } | undefined;
  function load(part: number) {
    if (cache?.index === part) return cache.value;
    const value = (async () => {
      await readOwned(db, actor, id);
      const item = parts[part];
      const object = await bucket.get(item.objectKey);
      if (!object || object.size !== partBytes(row, part) + 28) throw unavailable();
      const contents = new Uint8Array(await object.arrayBuffer());
      const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: contents.subarray(0, 12),
        additionalData: partAad(id, part, item.hash) }, await key, contents.subarray(12));
      return new Uint8Array(data);
    })();
    cache = { index: part, value };
    return value;
  }
  const source: ChatFileSource = {
    bytes: row.bytes,
    stream: () => {
      let offset = 0;
      const end = row.bytes;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (offset === end) { controller.close(); return; }
          const part = Math.floor(offset / libraryChunkBytes);
          const inside = offset % libraryChunkBytes;
          const bytes = await load(part);
          const section = bytes.subarray(inside, Math.min(bytes.byteLength, inside + end - offset));
          offset += section.byteLength;
          controller.enqueue(section);
        },
      });
    },
    async read(offset, length) {
      if (offset < 0 || length < 0 || offset + length > row.bytes) throw unavailable();
      const output = new Uint8Array(length);
      for (let written = 0; written < length;) {
        const part = Math.floor((offset + written) / libraryChunkBytes);
        const bytes = await load(part);
        const inside = (offset + written) % libraryChunkBytes;
        const section = bytes.subarray(inside, inside + length - written);
        output.set(section, written);
        written += section.byteLength;
      }
      return output;
    },
  };
  return { file: readyView(row), source };
}
