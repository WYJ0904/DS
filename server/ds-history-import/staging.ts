import { base64Url } from "../auth/tokens";
import { actorQuery, assertWritable, importError, liveActor, type ImportEnvironment, type JobRow,
  type VerifiedImportActor } from "./job-store";
import { chunkBytes, d1ArchiveLimit, jsonLimit, r2ArchiveLimit } from "./limits";

const encoder = new TextEncoder();
export const importObjectPrefix = "ds-history-import/v1/";
const r2DeleteBatch = 1_000;
type ChunkRow = { hash: string; ciphertext: string | null; object_key: string | null };

export function canImport(env: ImportEnvironment) {
  return env.DS_CHAT_HISTORY_ENABLED === "true" && env.DS_HISTORY_IMPORT_ENABLED === "true"
    && typeof env.DS_HISTORY_IMPORT_KEY === "string" && /^[A-Za-z0-9_-]{43}$/u.test(env.DS_HISTORY_IMPORT_KEY);
}

export function archiveStorage(env: ImportEnvironment): JobRow["storage"] {
  return env.DS_HISTORY_IMPORT_LARGE_ENABLED === "true" && env.DS_HISTORY_IMPORT_BUCKET ? "r2" : "d1";
}

export function archiveLimit(env: ImportEnvironment) {
  return archiveStorage(env) === "r2" ? r2ArchiveLimit : d1ArchiveLimit;
}

async function archiveKey(env: ImportEnvironment, job: JobRow) {
  const key = env.DS_HISTORY_IMPORT_KEY;
  if (!key) importError("IMPORT_DISABLED", 501);
  const material = await crypto.subtle.importKey("raw", Uint8Array.fromBase64(key, { alphabet: "base64url" }), "HKDF", false,
    ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: encoder.encode(job.id),
    info: encoder.encode("ds-history-import/v1") }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function encrypt(key: CryptoKey, index: number, data: Uint8Array<ArrayBuffer>) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: encoder.encode(String(index)) },
    key, data);
  const payload = new Uint8Array(nonce.length + encrypted.byteLength);
  payload.set(nonce);
  payload.set(new Uint8Array(encrypted), nonce.length);
  return payload;
}

async function decrypt(key: CryptoKey, index: number, data: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.decrypt({
    name: "AES-GCM", iv: data.subarray(0, 12), additionalData: encoder.encode(String(index)),
  }, key, data.subarray(12)));
}

export async function readUpload(request: Request, expected: number) {
  if (request.headers.get("Content-Type")?.toLowerCase() !== "application/octet-stream" || !request.body
    || (request.headers.has("Content-Length") && Number(request.headers.get("Content-Length")) !== expected)) {
    importError("INVALID_REQUEST", 400);
  }
  const data = new Uint8Array(expected);
  const reader = request.body.getReader();
  let copied = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (copied + value.byteLength > expected) {
        await reader.cancel();
        importError("DEEPSEEK_EXPORT_TOO_LARGE", 413);
      }
      data.set(value, copied);
      copied += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (copied !== expected) importError("INVALID_REQUEST", 400);
  return data;
}

function stagingChunk(auth: VerifiedImportActor, job: JobRow, part: number) {
  return actorQuery(auth, [
    "SELECT c.hash,c.ciphertext,c.object_key FROM ds_history_import_chunks c JOIN ds_history_import_jobs j ON j.id=c.job_id",
    "WHERE j.id=?4 AND j.user_id=?3 AND c.part=?5 AND j.expires_at>unixepoch() AND " + liveActor,
  ].join(" "), job.id, part).first<ChunkRow>();
}

function uploadGuard() {
  return "j.id=?4 AND j.user_id=?3 AND j.phase='uploading' AND j.next_chunk=?5 AND j.expires_at>unixepoch() AND " + liveActor;
}

async function checkReplay(auth: VerifiedImportActor, job: JobRow, index: number, hash: string) {
  const row = await actorQuery(auth, [
    "SELECT c.hash FROM ds_history_import_chunks c JOIN ds_history_import_jobs j ON j.id=c.job_id",
    "WHERE j.id=?4 AND j.user_id=?3 AND c.part=?5 AND j.expires_at>unixepoch() AND " + liveActor,
  ].join(" "), job.id, index).first<{hash: string}>();
  if (!row) importError("IMPORT_PHASE_CHANGED");
  if (row.hash !== hash) importError("IMPORT_FILE_CHANGED");
}

export async function stageChunk(auth: VerifiedImportActor, env: ImportEnvironment, job: JobRow, index: number, request: Request) {
  assertWritable(job);
  if (job.phase !== "uploading" || index > job.next_chunk) importError("IMPORT_PHASE_CHANGED");
  const size = Math.min(chunkBytes, job.size - index * chunkBytes);
  if (size <= 0) importError("INVALID_REQUEST", 400);
  const bytes = await readUpload(request, size);
  const hash = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  if (index < job.next_chunk) return checkReplay(auth, job, index, hash);

  const encrypted = await encrypt(await archiveKey(env, job), index, bytes);
  const bucket = job.storage === "r2" ? env.DS_HISTORY_IMPORT_BUCKET : undefined;
  if (job.storage === "r2" && !bucket) importError("IMPORT_STORAGE_UNAVAILABLE", 503);
  const objectKey = bucket ? importObjectPrefix + job.id + "/" + index + "/" + crypto.randomUUID() : null;
  if (bucket && objectKey) await bucket.put(objectKey, encrypted);
  let saved = false;
  try {
    const applied = await auth.db.batch([
      actorQuery(auth, "INSERT INTO ds_history_import_chunks (job_id,part,hash,ciphertext,object_key)"
        + " SELECT j.id,?5,?6,?7,?8 FROM ds_history_import_jobs j WHERE " + uploadGuard(),
      job.id, index, hash, objectKey ? null : encrypted.toBase64(), objectKey),
      actorQuery(auth, "UPDATE ds_history_import_jobs AS j SET next_chunk=next_chunk+1,uploaded_bytes=uploaded_bytes+?6,"
        + " phase=IIF(uploaded_bytes+?6=size,'scanning','uploading') WHERE " + uploadGuard(), job.id, index, size),
    ]);
    saved = applied[0].meta.changes === 1;
    if (!saved) await checkReplay(auth, job, index, hash);
  } catch (error) {
    // A lost D1 receipt can follow a committed write. Only delete the object if the
    // ledger independently confirms it was never attached to this job.
    if (objectKey) {
      const reference = await auth.db.prepare("SELECT 1 FROM ds_history_import_chunks WHERE job_id=? AND part=? AND object_key=?")
        .bind(job.id, index, objectKey).first().catch(() => true);
      saved = Boolean(reference);
    }
    throw error;
  } finally {
    if (bucket && objectKey && !saved) await bucket.delete(objectKey);
  }
}

export async function archiveSource(auth: VerifiedImportActor, env: ImportEnvironment, job: JobRow) {
  if (job.uploaded_bytes !== job.size) importError("IMPORT_PHASE_CHANGED");
  const key = await archiveKey(env, job);
  const parts = new Map<number, Uint8Array<ArrayBuffer>>();
  async function part(index: number) {
    const cached = parts.get(index);
    if (cached) return cached;
    const row = await stagingChunk(auth, job, index);
    if (!row) importError("IMPORT_STORAGE_UNAVAILABLE", 503);
    const object = row.object_key ? await env.DS_HISTORY_IMPORT_BUCKET?.get(row.object_key) : null;
    const payload = row.ciphertext ? Uint8Array.fromBase64(row.ciphertext)
      : object && object.size <= chunkBytes + 28 ? new Uint8Array(await object.arrayBuffer()) : null;
    if (!payload) importError("IMPORT_STORAGE_UNAVAILABLE", 503);
    const plain = await decrypt(key, index, payload);
    if (plain.length !== Math.min(chunkBytes, job.size - index * chunkBytes)) importError("IMPORT_STORAGE_UNAVAILABLE", 503);
    if (parts.size >= 8) {
      const oldest = parts.keys().next().value;
      if (oldest !== undefined) parts.delete(oldest);
    }
    parts.set(index, plain);
    return plain;
  }

  return {
    size: job.size,
    async read(offset: number, length: number) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || offset + length > job.size
        || length > jsonLimit) importError("DEEPSEEK_EXPORT_TOO_LARGE", 413);
      const result = new Uint8Array(length);
      let copied = 0;
      while (copied < length) {
        const index = Math.floor((offset + copied) / chunkBytes);
        const from = (offset + copied) % chunkBytes;
        const bytes = await part(index);
        const slice = bytes.subarray(from, from + length - copied);
        result.set(slice, copied);
        copied += slice.length;
      }
      return result;
    },
  };
}

export async function cleanupImportStaging(db: D1Database, bucket?: R2Bucket, targetId?: string) {
  const condition = "(j.expires_at<=unixepoch() OR j.phase='cancelled' OR (j.phase='complete' AND NOT EXISTS"
    + " (SELECT 1 FROM ds_history_import_items i WHERE i.job_id=j.id AND i.status='failed')))";
  const { results: candidates } = await db.prepare("SELECT j.id FROM ds_history_import_jobs j WHERE " + condition
    + " AND (?1 IS NULL OR j.id=?1) AND EXISTS (SELECT 1 FROM ds_history_import_chunks c WHERE c.job_id=j.id)"
    + " ORDER BY j.expires_at LIMIT 3").bind(targetId ?? null).all<{id: string}>();
  for (const { id } of candidates) {
    const { results } = await db.prepare("SELECT object_key FROM ds_history_import_chunks WHERE job_id=? AND object_key IS NOT NULL")
      .bind(id).all<{object_key: string}>();
    if (results.length) {
      if (!bucket) continue;
      const prefix = importObjectPrefix + id + "/";
      const keys = results.map(row => row.object_key);
      if (keys.some(key => !key.startsWith(prefix))) continue;
      for (let offset = 0; offset < keys.length; offset += r2DeleteBatch) {
        await bucket.delete(keys.slice(offset, offset + r2DeleteBatch));
      }
    }
    await db.prepare("DELETE FROM ds_history_import_chunks WHERE job_id=?1 AND EXISTS"
      + " (SELECT 1 FROM ds_history_import_jobs j WHERE j.id=?1 AND " + condition + ")").bind(id).run();
  }
  await db.prepare("DELETE FROM ds_history_import_jobs WHERE id IN (SELECT id FROM ds_history_import_jobs j"
    + " WHERE retain_until<=unixepoch() AND NOT EXISTS (SELECT 1 FROM ds_history_import_chunks c WHERE c.job_id=j.id)"
    + " ORDER BY retain_until LIMIT 8)").run();
}
