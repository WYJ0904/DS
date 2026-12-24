import { uuidPattern } from "../ds-history/store";
import { chunkBytes, r2ArchiveLimit } from "./limits";
import { cleanupImportStaging, importObjectPrefix } from "./staging";

const pageSize = 128;
const orphanGraceSeconds = 600;

export async function cleanExpiredImportObjects(db: D1Database, bucket?: R2Bucket) {
  await cleanupImportStaging(db, bucket);
  if (!bucket) return;
  const cursor = await db.prepare("SELECT r2_cursor FROM ds_history_import_maintenance WHERE id=1").first<string>("r2_cursor");
  const page = await bucket.list({ prefix: importObjectPrefix, limit: pageSize, cursor: cursor ?? undefined });
  const objects = page.objects.flatMap(object => {
    const [jobId, part, leaf, ...remainder] = object.key.slice(importObjectPrefix.length).split("/");
    if (!uuidPattern.test(jobId) || !/^(0|[1-9]\d{0,3})$/u.test(part) || Number(part) >= r2ArchiveLimit / chunkBytes ||
      !uuidPattern.test(leaf) || remainder.length) return [];
    return [{ key: object.key, jobId, uploadedAt: Math.floor(object.uploaded.getTime() / 1000) }];
  });
  let deleted = 0;
  if (objects.length) {
    // Uploads can still associate an object with any live uploading job. Resume
    // keeps the linked chunks of failed imports. Only unlink unreachable objects.
    const { results } = await db.prepare(
      "SELECT o.value->>'$.key' AS key FROM json_each(?1) o "
        + "LEFT JOIN ds_history_import_jobs j ON j.id=o.value->>'$.jobId' "
        + "LEFT JOIN ds_history_import_chunks c ON c.object_key=o.value->>'$.key' "
        + "WHERE c.object_key IS NULL AND ((j.id IS NULL AND (o.value->>'$.uploadedAt')<=unixepoch()-?2) "
        + "OR j.expires_at<=unixepoch() OR j.phase IN ('cancelled','complete'))",
    ).bind(JSON.stringify(objects), orphanGraceSeconds).all<{ key: string }>();
    if (results.length) {
      await bucket.delete(results.map(object => object.key));
      deleted = results.length;
    }
  }
  const nextCursor = page.truncated ? page.cursor : null;
  if (nextCursor !== cursor) {
    await db.prepare("INSERT INTO ds_history_import_maintenance(id,r2_cursor) VALUES (1,?1) "
      + "ON CONFLICT(id) DO UPDATE SET r2_cursor=excluded.r2_cursor WHERE r2_cursor IS ?2").bind(nextCursor, cursor).run();
  }
  if (deleted) console.log(JSON.stringify({ event: "ds_history_import_orphans_removed", count: deleted }));
}
