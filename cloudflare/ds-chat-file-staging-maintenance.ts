import { flushStorage, type StorageEnvironment } from "../server/ds-files/shared-storage";
import { cleanupOcrArchives } from "../server/ds-files/ocr-archives";
import { deleteExpiredRegistrationEvents } from "../server/auth/registration";
import { unixTime } from "../server/auth/tokens";
import { maintainTemporaryAttachmentScopes } from "../server/ds-files/temporary";
import { maintainLibrary } from "../server/ds-files/library";
import { chatFileStagingPrefix, cleanupChatUploads } from "../server/ds-files/staging";
import { uuidPattern } from "../server/ds-history/store";
import { synchronizePriceCatalog } from "../server/ds-pricing/daily";
import { beijingPricingDay } from "../server/ds-pricing/source";
import { dsPricingCron } from "../server/ds-pricing/sync";
import { scheduledJobPaused, type RuntimeSwitchEnvironment } from "../server/ds-security/switches";

type StagingMaintenanceBindings = RuntimeSwitchEnvironment & StorageEnvironment & {
  DB: D1Database;
  DS_ENV?: string;
  DS_CHAT_FILE_STAGING?: R2Bucket;
  DS_CHAT_FILE_STAGING_MAINTENANCE_ENABLED?: string;
  DS_CHAT_FILE_STAGING_MAINTENANCE_SCOPE_ID?: string;
  DS_PRICING_SYNC_ENABLED?: string;
};

const scopeKey = "ds-chat-file-control/v1/maintenance-scope";
const orphanGraceMs = 15 * 60_000;

async function resolveMaintenanceStorage(env: StagingMaintenanceBindings) {
  const { DB: db, DS_ENV: environment, DS_CHAT_FILE_STAGING: bucket,
    DS_CHAT_FILE_STAGING_MAINTENANCE_SCOPE_ID: installation } = env;
  if ((environment !== "preview" && environment !== "production")
    || !installation || !uuidPattern.test(installation) || !bucket) {
    throw new Error("Chat file staging maintenance configuration is incomplete");
  }
  const scope = await db.prepare("SELECT enabled,orphan_cursor AS cursor FROM chat_file_staging_maintenance_guard"
    + " WHERE id=1 AND environment=? AND installation_id=?").bind(environment, installation)
    .first<{ enabled: number; cursor: string | null }>();
  if (!scope) throw new Error("Chat file staging maintenance database scope mismatch");
  if (scope.enabled !== 1) return;
  const object = await bucket.get(scopeKey);
  const expected = [environment, installation, "chat-file-staging"].join("\n");
  if (object?.size !== expected.length) {
    await object?.body.cancel();
    throw new Error("Chat file staging maintenance bucket scope mismatch");
  }
  if (await object.text() !== expected) throw new Error("Chat file staging maintenance bucket scope mismatch");
  return { db, environment, bucket, installation, scope };
}

export async function maintainStaging(env: StagingMaintenanceBindings) {
  if (env.DS_CHAT_FILE_STAGING_MAINTENANCE_ENABLED !== "true") return;
  const storage = await resolveMaintenanceStorage(env);
  if (!storage) return;
  const { db, environment, bucket, installation, scope } = storage;
  await maintainTemporaryAttachmentScopes(db, bucket);
  await cleanupChatUploads(db, bucket);
  await maintainLibrary(db, bucket);
  await cleanupOcrArchives(db, bucket);
  if (await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_registration_email'").first()) {
    await deleteExpiredRegistrationEvents(db, unixTime()).run();
  }

  const page = await bucket.list({ prefix: chatFileStagingPrefix, limit: 128, cursor: scope.cursor ?? undefined });
  const cutoff = Date.now() - orphanGraceMs;
  const aged = page.objects.flatMap(entry => {
    if (!entry.key.startsWith(chatFileStagingPrefix) || entry.uploaded.getTime() > cutoff) return [];
    const segments = entry.key.slice(chatFileStagingPrefix.length).split("/");
    const [uploadId, part, writeId] = segments;
    return segments.length === 3 && uuidPattern.test(uploadId) && /^(0|[1-9]\d?)$/u.test(part) && uuidPattern.test(writeId)
      ? [entry.key] : [];
  });
  if (aged.length) {
    // Writes record the exact object key in D1 before R2. Unreferenced keys
    // cannot be adopted by future retries, which generate a new write UUID.
    const { results: orphans } = await db.prepare("SELECT value AS key FROM json_each(?1) object WHERE NOT EXISTS"
      + " (SELECT 1 FROM chat_file_upload_chunks part WHERE part.object_key=object.value)")
      .bind(JSON.stringify(aged)).all<{ key: string }>();
    if (orphans.length) await bucket.delete(orphans.map(row => row.key));
  }
  const next = page.truncated ? page.cursor : null;
  if (next !== scope.cursor) {
    await db.prepare("UPDATE chat_file_staging_maintenance_guard SET orphan_cursor=?1 WHERE id=1"
      + " AND environment=?2 AND installation_id=?3 AND enabled=1 AND orphan_cursor IS ?4")
      .bind(next, environment, installation, scope.cursor).run();
  }
  await flushStorage(db, env);
}

async function syncProductionPricing(env: StagingMaintenanceBindings, scheduledTime: number) {
  if (env.DS_ENV !== "production" || env.DS_PRICING_SYNC_ENABLED !== "true") return;
  const storage = await resolveMaintenanceStorage(env);
  // A scheduled event can carry a timestamp a few seconds after midnight.
  if (storage) await synchronizePriceCatalog(storage.db, beijingPricingDay(scheduledTime));
}

export default {
  scheduled(event, env, context) {
    const pricing = event.cron === dsPricingCron;
    if (scheduledJobPaused(env, pricing ? "pricing" : "file-maintenance")) return;
    context.waitUntil(pricing ? syncProductionPricing(env, event.scheduledTime) : maintainStaging(env));
  },
} satisfies ExportedHandler<StagingMaintenanceBindings>;
