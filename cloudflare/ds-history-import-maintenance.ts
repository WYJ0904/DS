import { purgeExpiredConversations } from "../server/ds-history/store";
import { advanceContextCompressionJobs } from "../server/ds-context/jobs";
import { cleanHistoricalOriginals } from "../server/ds-history-import/original-maintenance";
import { cleanExpiredImportObjects } from "../server/ds-history-import/maintenance";
import { advanceScheduledMemoryAutomation } from "../server/ds-intelligent-memory/jobs";
import type { MemoryRuntimeEnvironment } from "../server/ds-intelligent-memory/automation";
import { scrubExpiredInheritance } from "../server/ds-role-inheritance/store";
import { advanceInheritanceJobs } from "../server/ds-role-inheritance/batches";
import type { RoleModelEnvironment } from "../server/ds-roles/role-model";
import { scheduledJobPaused } from "../server/ds-security/switches";

type ImportMaintenanceBindings = RoleModelEnvironment & MemoryRuntimeEnvironment & {
  DB: D1Database;
  DS_ENV?: string;
  DS_HISTORY_IMPORT_MAINTENANCE_ENABLED?: string;
  DS_HISTORY_IMPORT_MAINTENANCE_SCOPE_ID?: string;
  DS_HISTORY_IMPORT_BUCKET?: R2Bucket;
  DS_HISTORY_IMPORT_ORIGINAL_BUCKET?: R2Bucket;
};

const scopeKey = "ds-history-control/v1/maintenance-scope";
const installationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
// Longer than the platform's 15-minute maximum scheduled wall time.
const leaseSeconds = 20 * 60;

async function matchesBucket(bucket: R2Bucket, environment: string, installation: string, role: "staging" | "originals") {
  const object = await bucket.get(scopeKey);
  const expected = [environment, installation, role].join("\n");
  if (!object) return false;
  if (object.size !== expected.length) {
    await object.body.cancel();
    return false;
  }
  return await object.text() === expected;
}

async function runMaintenance(env: ImportMaintenanceBindings) {
  const { DB: db, DS_ENV: environment, DS_HISTORY_IMPORT_MAINTENANCE_SCOPE_ID: installation,
    DS_HISTORY_IMPORT_BUCKET: staging, DS_HISTORY_IMPORT_ORIGINAL_BUCKET: originals } = env;
  if (env.DS_HISTORY_IMPORT_MAINTENANCE_ENABLED !== "true") return;
  if ((environment !== "preview" && environment !== "production") ||
    !installation || !installationPattern.test(installation) || !staging || !originals) {
    throw new Error("History import maintenance configuration is incomplete");
  }
  const state = await db.prepare("SELECT enabled FROM ds_history_import_maintenance_guard "
    + "WHERE id=1 AND environment=? AND installation_id=?").bind(environment, installation).first<{ enabled: number }>();
  if (!state) throw new Error("History import maintenance database scope mismatch");
  if (state.enabled !== 1) return;

  const [stagingMatches, originalsMatch] = await Promise.all([
    matchesBucket(staging, environment, installation, "staging"),
    matchesBucket(originals, environment, installation, "originals"),
  ]);
  if (!stagingMatches || !originalsMatch) throw new Error("History import maintenance bucket scope mismatch");

  const token = crypto.randomUUID();
  const lease = await db.prepare("UPDATE ds_history_import_maintenance_guard SET lease_token=?1,lease_until=unixepoch()+?2 "
    + "WHERE id=1 AND environment=?3 AND installation_id=?4 AND enabled=1 AND lease_until<=unixepoch() RETURNING id")
    .bind(token, leaseSeconds, environment, installation).first();
  if (!lease) return;
  try {
    const outcomes = await Promise.allSettled([
      cleanExpiredImportObjects(db, staging),
      scrubExpiredInheritance(db),
      (async () => {
        try {
          await purgeExpiredConversations(db);
        } finally {
          await cleanHistoricalOriginals(db, originals);
        }
      })(),
      advanceContextCompressionJobs(db, env),
      advanceScheduledMemoryAutomation(db, env),
      advanceInheritanceJobs(db, env),
    ]);
    if (outcomes.some(outcome => outcome.status === "rejected")) {
      throw new Error("History import maintenance sweep failed");
    }
  } finally {
    await db.prepare("UPDATE ds_history_import_maintenance_guard SET lease_token=NULL,lease_until=0 "
      + "WHERE id=1 AND environment=?1 AND installation_id=?2 AND lease_token=?3").bind(environment, installation, token).run();
  }
}

export default {
  scheduled(_event, env, context) {
    if (scheduledJobPaused(env, "import-maintenance")) return;
    context.waitUntil(runMaintenance(env));
  },
} satisfies ExportedHandler<ImportMaintenanceBindings>;
