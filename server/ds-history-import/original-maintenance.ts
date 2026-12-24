import { uuidPattern } from "../ds-history/store";
import { confirmOriginalDeleted, noteOriginalDeleteFailure, originalObjectPrefix, pendingOriginalDeletes,
  queueExpiredOriginals, queueOriginalOrphans } from "./attachment-ledger";

export async function cleanHistoricalOriginals(db: D1Database, bucket: R2Bucket) {
  await queueExpiredOriginals(db);
  const cursor = await db.prepare("SELECT originals_cursor FROM ds_history_import_maintenance WHERE id=1")
    .first<string>("originals_cursor");
  const page = await bucket.list({ prefix: originalObjectPrefix, cursor: cursor ?? undefined, limit: 128 });
  await queueOriginalOrphans(db, page.objects.map(object => ({
    objectKey: object.key, bytes: object.size, uploadedAt: Math.floor(object.uploaded.getTime() / 1000),
  })));
  const next = page.truncated ? page.cursor : null;
  if (next !== cursor) {
    await db.prepare("INSERT INTO ds_history_import_maintenance(id,originals_cursor) VALUES (1,?1) "
      + "ON CONFLICT(id) DO UPDATE SET originals_cursor=excluded.originals_cursor WHERE originals_cursor IS ?2")
      .bind(next, cursor).run();
  }
  const pending = await pendingOriginalDeletes(db);
  const keys = pending.map(row => row.objectKey)
    .filter(key => key.startsWith(originalObjectPrefix) && uuidPattern.test(key.slice(originalObjectPrefix.length)));
  if (!keys.length) return;
  try {
    await bucket.delete(keys);
  } catch (error) {
    for (const key of keys) await noteOriginalDeleteFailure(db, key);
    throw error;
  }
  for (const key of keys) await confirmOriginalDeleted(db, key);
  console.log(JSON.stringify({ event: "ds_history_original_objects_cleaned", count: keys.length }));
}
