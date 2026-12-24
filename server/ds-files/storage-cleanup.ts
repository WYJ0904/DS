import { flushStorage, type StorageEnvironment } from "./shared-storage";
import { confirmOriginalDeleted } from "../ds-history-import/attachment-ledger";
import { uuidPattern } from "../ds-history/store";

type Expired = {
  subject: string; domain: "library" | "original" | "legacy";
  item_id: string; generation: string; bytes: number;
};
type Receipt = {
  operation_id: string; generation: string; subject: string; user_id: string;
  domain: Expired["domain"]; file_id: string; bytes: number; object_keys: string; object_versions: string; completed_at: number | null;
};
type CleanupEnvironment = StorageEnvironment & {
  DS_TASK72_CLEANUP?: string;
  DS_CHAT_FILE_STAGING?: R2Bucket;
  DS_HISTORY_IMPORT_ORIGINAL_BUCKET?: R2Bucket;
};

function ensure(value: unknown): asserts value {
  if (!value) throw new Error("STORAGE_CLEANUP_REVIEW");
}

function validKey(domain: Expired["domain"], file: string, key: string) {
  if (domain === "original") return key.startsWith("ds-history-original/v1/") && uuidPattern.test(key.slice(23));
  if (domain !== "library" || !uuidPattern.test(file)) return false;
  const chunks = "ds-personal-library/v1/" + file + "/";
  const rendition = "ds-personal-library-results/v1/" + file + "/";
  return (key.startsWith(chunks) && /^\d+\/[a-zA-Z0-9_-]{43}$/u.test(key.slice(chunks.length))) ||
    (key.startsWith(rendition) && uuidPattern.test(key.slice(rendition.length)));
}

// Internal maintenance port only. No browser parameters, SQL fragments, object
// paths or arbitrary endpoints are accepted. The caller holds a cross-site freeze
// through verification, logical claim, object removal and the signed release.
export async function cleanupSharedObject(
  db: D1Database, env: CleanupEnvironment, job: Expired,
  verifyFence: (job: Expired, stage: "claim" | "resume") => Promise<boolean>
) {
  ensure(env.DS_TASK72_CLEANUP === "1" && env.DS_TASK72_STORAGE === "1");
  ensure(/^[a-f0-9]{32}$/u.test(job.item_id) && uuidPattern.test(job.generation));
  ensure(Number.isSafeInteger(job.bytes) && job.bytes > 0);
  const receipt = () => db.prepare("SELECT * FROM ds_storage_evictions WHERE operation_id=?")
    .bind(job.item_id).first<Receipt>();
  let row = await receipt();
  if (!row) {
    const op = await db.prepare(`SELECT o.user_id,o.item_id FROM ds_storage_operations o JOIN ds_storage_owners m
      ON m.user_id=o.user_id AND m.subject=o.subject WHERE operation_id=? AND o.subject=? AND domain=?
      AND bytes=? AND state='stored' AND synced=1`).bind(job.item_id,job.subject,job.domain,job.bytes)
      .first<{ user_id: string; item_id: string }>();
    ensure(op);
    const keys: string[] = [];
    if (job.domain === "library") {
      const chunks = await db.prepare("SELECT part,hash,object_key FROM ds_library_chunks WHERE file_id=? AND stored=1 ORDER BY part")
        .bind(op.item_id).all<{ part: number; hash: string; object_key: string }>();
      ensure(chunks.results.length === Math.ceil(job.bytes / 8388608));
      for (const [i, chunk] of chunks.results.entries()) {
        ensure(chunk.part === i && chunk.object_key === `ds-personal-library/v1/${op.item_id}/${i}/${chunk.hash}`);
        keys.push(chunk.object_key);
      }
      const rendition = await db.prepare("SELECT object_key FROM ds_library_renditions WHERE file_id=?")
        .bind(op.item_id).first<string>("object_key");
      if (rendition) keys.push(rendition);
    } else if (job.domain === "original") {
      const key = await db.prepare("SELECT object_key FROM ds_history_originals WHERE id=? AND user_id=? AND state='ready'")
        .bind(op.item_id,op.user_id).first<string>("object_key");
      ensure(key);
      keys.push(key);
    } else ensure(job.domain === "legacy");
    ensure(keys.every(key => validKey(job.domain,op.item_id,key)));
    const bucket = job.domain === "original" ? env.DS_HISTORY_IMPORT_ORIGINAL_BUCKET : env.DS_CHAT_FILE_STAGING;
    const versions: string[] = [];
    for (const key of keys) {
      const head = await bucket?.head(key);
      ensure(head?.version);
      versions.push(head.version);
    }
    ensure(await verifyFence(job, "claim"));
    await db.prepare(`INSERT INTO ds_storage_evictions(operation_id,generation,subject,user_id,domain,file_id,bytes,object_keys,object_versions)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .bind(job.item_id,job.generation,job.subject,op.user_id,job.domain,op.item_id,job.bytes,JSON.stringify(keys),JSON.stringify(versions)).run();
    row = await receipt();
  }
  ensure(row && row.subject === job.subject && row.domain === job.domain &&
    row.generation === job.generation && row.bytes === job.bytes);
  if (row.completed_at === null) {
    const keys: string[] = JSON.parse(row.object_keys);
    const versions: string[] = JSON.parse(row.object_versions);
    ensure(await verifyFence(job, "resume"));
    for (const [index,key] of keys.entries()) {
      ensure(validKey(job.domain,row.file_id,key));
      const bucket = job.domain === "original" ? env.DS_HISTORY_IMPORT_ORIGINAL_BUCKET : env.DS_CHAT_FILE_STAGING;
      ensure(bucket);
      const head = await bucket.head(key);
      if (head) {
        ensure(versions[index] && head.version === versions[index] && await verifyFence(job, "resume"));
        await bucket.delete(key);
      }
      ensure(!await bucket.head(key));
      if (job.domain === "original") await confirmOriginalDeleted(db,key);
    }
    const cleanup = [];
    if (job.domain === "library") {
      cleanup.push(db.prepare("DELETE FROM ds_library_chunks WHERE file_id=?").bind(row.file_id),
        db.prepare("DELETE FROM ds_library_renditions WHERE file_id=?").bind(row.file_id),
        db.prepare(`DELETE FROM ds_library_files WHERE id=?1 AND state='deleted'
          AND NOT EXISTS (SELECT 1 FROM ds_library_attachment_links WHERE file_id=?1)`).bind(row.file_id));
    }
    cleanup.push(db.prepare(`UPDATE ds_storage_evictions SET completed_at=unixepoch()
      WHERE operation_id=? AND completed_at IS NULL`).bind(job.item_id));
    await db.batch(cleanup);
  }
  await flushStorage(db,env,row.user_id);
  ensure(!await db.prepare("SELECT 1 FROM ds_storage_operations WHERE operation_id=?").bind(job.item_id).first());
  return { generation: job.generation, operationId: job.item_id, state: "complete" };
}

// Receipt checks never initiate a new eviction, even on a delayed retry.
export async function sharedCleanupReceipt(
  db: D1Database, env: CleanupEnvironment, job: Expired,
  assertFrozen: (job: Expired) => Promise<boolean>
) {
  ensure(env.DS_TASK72_CLEANUP === "1" && env.DS_TASK72_STORAGE === "1");
  ensure(await assertFrozen(job));
  const row = await db.prepare("SELECT * FROM ds_storage_evictions WHERE operation_id=?")
    .bind(job.item_id).first<Receipt>();
  if (!row) return "cancelled";
  ensure(row.subject === job.subject && row.domain === job.domain &&
    row.generation === job.generation && row.bytes === job.bytes);
  await cleanupSharedObject(db,env,job,async (target,stage) => stage === "resume" && await assertFrozen(target));
  return "complete";
}
