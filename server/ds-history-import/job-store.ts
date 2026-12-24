import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import { HistoryError, type HistoryEnvironment, type requireHistoryActor } from "../ds-history/auth";
import { chunkBytes, d1ArchiveLimit, r2ArchiveLimit } from "./limits";

export type VerifiedImportActor = Awaited<ReturnType<typeof requireHistoryActor>>;
export type ImportEnvironment = HistoryEnvironment & {
  DS_HISTORY_IMPORT_ENABLED?: string;
  DS_HISTORY_IMPORT_KEY?: string;
  DS_HISTORY_IMPORT_LARGE_ENABLED?: string;
  DS_HISTORY_IMPORT_BUCKET?: R2Bucket;
  DS_HISTORY_IMPORT_ORIGINAL_BUCKET?: R2Bucket;
  DS_HISTORY_IMPORT_ORIGINAL_KEY?: string;
  DS_HISTORY_IMPORT_ORIGINAL_DEPLOY_LIMIT_BYTES?: string;
};

export const maxSessions = 1_000;
export const maxMessages = 150_000;
const jobLifetime = 24 * 3600;
const receiptLifetime = 7 * jobLifetime;

export type Phase = "uploading" | "scanning" | "ready" | "importing" | "complete" | "cancelled" | "failed";
export type ItemStatus = "ready" | "duplicate" | "invalid" | "pending" | "imported" | "skipped" | "failed";
export interface JobRow {
  id: string;
  name: string;
  size: number;
  storage: "d1" | "r2";
  format: "zip" | "json";
  phase: Phase;
  next_chunk: number;
  uploaded_bytes: number;
  version: 3 | null;
  session_count: number;
  scan_cursor: number;
  lease: string | null;
  expires_at: number;
  error: string | null;
}

export interface ItemRow {
  sessionId: string;
  ordinal: number;
  title: string | null;
  messageCount: number;
  branchCount: number;
  missingAttachments: number;
  recoverableAttachments: number;
  recoveredAttachments: number;
  unrecoveredAttachments: number;
  warnings: string;
  startAt: number | null;
  endAt: number | null;
  status: ItemStatus;
  conversationId: string | null;
  error: string | null;
}

export const itemFields = "source_session_id AS sessionId,ordinal,title,message_count AS messageCount,branch_count AS branchCount,"
  + "recoverable_attachments AS recoverableAttachments,recovered_attachments AS recoveredAttachments,"
  + "unrecovered_attachments AS unrecoveredAttachments,missing_attachments AS missingAttachments,warnings,start_at AS startAt,end_at AS endAt,status,conversation_id AS conversationId,error";

export function importError(code: string, status = 409): never {
  throw new HistoryError(code, status);
}

export const liveActor = activeDsActor.replace("?2", "unixepoch()") + " AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
const owned = "user_id=?3 AND id=?4 AND " + liveActor;
const mutable = owned + " AND expires_at>unixepoch()";

export function actorQuery(auth: VerifiedImportActor, sql: string, ...values: (string | number | null | ArrayBuffer)[]) {
  return auth.db.prepare(sql).bind(auth.actor.tokenDigest, unixTime(), auth.actor.userId, ...values);
}

export async function findJob(auth: VerifiedImportActor, id: string) {
  const job = await actorQuery(auth, "SELECT * FROM ds_history_import_jobs WHERE " + owned + " AND retain_until>unixepoch()", id)
    .first<JobRow>();
  if (!job) importError("IMPORT_NOT_FOUND", 404);
  return job;
}

export async function requireJobAccess(auth: VerifiedImportActor) {
  if (!await actorQuery(auth, "SELECT 1 WHERE " + liveActor).first()) importError("ACCOUNT_CONTEXT_CHANGED");
}

export async function createJob(auth: VerifiedImportActor, name: string, size: number, storage: JobRow["storage"],
  format: JobRow["format"]) {
  const id = crypto.randomUUID();
  // Active jobs also reserve their expected temporary storage against the site-wide cap.
  const row = await actorQuery(auth, [
    "INSERT INTO ds_history_import_jobs (id,user_id,name,size,storage,format,phase,expires_at,retain_until)",
    "SELECT ?4,?3,?5,?6,?7,?8,'uploading',unixepoch()+?9,unixepoch()+?10 WHERE " + liveActor,
    "AND NOT EXISTS (SELECT 1 FROM ds_history_import_jobs WHERE user_id=?3 AND expires_at>unixepoch()",
    "AND phase IN ('uploading','scanning','ready','importing','failed'))",
    "AND (SELECT count(*) FROM ds_history_import_jobs WHERE user_id=?3 AND created_at>unixepoch()-3600)<8",
    "AND ?6 + COALESCE((SELECT sum(size) FROM ds_history_import_jobs WHERE expires_at>unixepoch() AND storage=?7",
    "AND (phase NOT IN ('complete','cancelled') OR EXISTS (SELECT 1 FROM ds_history_import_items WHERE job_id=ds_history_import_jobs.id AND status='failed'))),0) <= ?11",
    "RETURNING *",
  ].join(" "), id, name, size, storage, format, jobLifetime, receiptLifetime,
  storage === "d1" ? d1ArchiveLimit : r2ArchiveLimit).first<JobRow>();
  if (!row) {
    await requireJobAccess(auth);
    importError("IMPORT_LIMIT_REACHED", 429);
  }
  return row;
}

export async function jobView(auth: VerifiedImportActor, job: JobRow) {
  const counts = await actorQuery(auth, [
    "SELECT",
    "coalesce(sum(message_count),0) AS messageCount,",
    "count(*) FILTER (WHERE branch_count>1) AS branchingCount,",
    "count(*) FILTER (WHERE status<>'invalid' AND json_array_length(warnings)=0) AS completeCount,",
    "count(*) FILTER (WHERE status<>'invalid' AND json_array_length(warnings)>0) AS degradedCount,",
    "coalesce(sum(missing_attachments),0) AS missingAttachments,",
    "coalesce(sum(recoverable_attachments) FILTER (WHERE selected=1 OR ?5=0),0) AS recoverableAttachments,",
    "coalesce(sum(recovered_attachments) FILTER (WHERE selected=1 AND status IN ('imported','skipped')),0) AS recoveredAttachments,",
    "coalesce(sum(unrecovered_attachments) FILTER (WHERE selected=1 OR ?5=0),0) AS unrecoveredAttachments,",
    "count(*) FILTER (WHERE status='duplicate' OR status='skipped') AS duplicates,",
    "count(*) FILTER (WHERE status='invalid') AS failedCount,",
    "coalesce(sum(selected),0) AS selectedCount,",
    "count(*) FILTER (WHERE status='imported') AS importedCount,",
    "count(*) FILTER (WHERE status='imported' AND json_array_length(warnings)>0) AS importedDegradedCount,",
    "count(*) FILTER (WHERE status='skipped') AS skippedCount,",
    "count(*) FILTER (WHERE status='failed') AS importFailedCount,",
    "min(start_at) AS startAt,max(end_at) AS endAt",
    "FROM ds_history_import_items WHERE job_id=?4 AND " + liveActor,
  ].join(" "), job.id, Number(["importing", "complete"].includes(job.phase))).first<{
    messageCount: number; branchingCount: number; completeCount: number; degradedCount: number;
    recoverableAttachments: number; recoveredAttachments: number; unrecoveredAttachments: number;
    missingAttachments: number; duplicates: number; failedCount: number; selectedCount: number;
    importedCount: number; importedDegradedCount: number; skippedCount: number; importFailedCount: number; startAt: number | null; endAt: number | null;
  }>();
  return {
    id: job.id, name: job.name, size: job.size, phase: job.phase,
    format: job.format, chunkBytes, uploadedBytes: job.uploaded_bytes, nextChunk: job.next_chunk,
    version: job.version, sessionCount: job.session_count, scannedCount: Math.min(job.scan_cursor, job.session_count),
    preparingAttachments: job.phase === "importing" && !!counts?.recoverableAttachments,
    error: job.error, expiresAt: job.expires_at, expired: job.expires_at <= unixTime(), ...counts,
  };
}

export async function jobsView(auth: VerifiedImportActor) {
  await requireJobAccess(auth);
  const { results } = await actorQuery(auth, "SELECT * FROM ds_history_import_jobs WHERE user_id=?3 AND " + liveActor
    + " AND retain_until>unixepoch() ORDER BY created_at DESC,rowid DESC LIMIT 8").all<JobRow>();
  const jobs = [];
  for (const job of results) jobs.push(await jobView(auth, job));
  return jobs;
}

export async function itemsView(auth: VerifiedImportActor, id: string, offset: number) {
  await findJob(auth, id);
  const { results } = await actorQuery(auth, "SELECT " + itemFields + " FROM ds_history_import_items i WHERE job_id=?4"
    + " AND " + liveActor + " ORDER BY ordinal LIMIT 101 OFFSET ?5", id, offset).all<ItemRow>();
  return {
    items: results.slice(0, 100).map(row => ({ ...row, warnings: JSON.parse(row.warnings) as string[] })),
    nextOffset: results.length > 100 ? offset + 100 : null,
  };
}

export function assertWritable(job: JobRow) {
  if (job.expires_at <= unixTime()) importError("IMPORT_EXPIRED", 410);
}

export async function claimJob(auth: VerifiedImportActor, job: JobRow, phase: "scanning" | "importing") {
  assertWritable(job);
  if (job.phase !== phase) return null;
  const lease = crypto.randomUUID();
  const claimed = await actorQuery(auth, "UPDATE ds_history_import_jobs SET lease=?5,lease_until=unixepoch()+90"
    + " WHERE " + mutable + " AND phase=?6 AND lease_until<=unixepoch() RETURNING *", job.id, lease, phase).first<JobRow>();
  if (!claimed) {
    const latest = await findJob(auth, job.id);
    if (latest.phase !== phase) return null;
    importError("IMPORT_BUSY", 409);
  }
  return { ...claimed, lease };
}

export function leasedQuery(auth: VerifiedImportActor, job: JobRow & {lease: string}, sql: string,
  ...values: (string | number | null)[]) {
  return actorQuery(auth, sql, job.id, job.lease, ...values);
}

const leased = mutable + " AND lease=?5 AND lease_until>unixepoch()";
const leaseFence = "EXISTS (SELECT 1 FROM ds_history_import_jobs WHERE " + leased + " AND phase=?6)";

export async function releaseJob(auth: VerifiedImportActor, job: JobRow & {lease: string}) {
  await auth.db.prepare("UPDATE ds_history_import_jobs SET lease=NULL,lease_until=0 WHERE id=? AND user_id=? AND lease=?")
    .bind(job.id, auth.actor.userId, job.lease).run();
}

export async function renewImportLease(auth: VerifiedImportActor, job: { id: string; lease: string }) {
  const marker = await actorQuery(auth, "UPDATE ds_history_import_jobs SET lease_until=unixepoch()+90"
    + " WHERE " + leased + " AND phase='importing' RETURNING id", job.id, job.lease).first();
  if (!marker) importError("IMPORT_PHASE_CHANGED");
}
export async function scanFailed(auth: VerifiedImportActor, job: JobRow & {lease: string}, error: string) {
  await leasedQuery(auth, job, "UPDATE ds_history_import_jobs SET phase='failed',error=?6 WHERE " + leased, error).run();
}

export async function saveScan(auth: VerifiedImportActor, job: JobRow & {lease: string}, sessionCount: number, iterations: number, item?: ItemRow) {
  const next = job.scan_cursor + 1;
  const update = leasedQuery(auth, job,
    "UPDATE ds_history_import_jobs SET version=3,session_count=?7,scan_cursor=?8,phase=IIF(?8>=?9,'ready','scanning') WHERE "
      + leased + " AND phase=?6", "scanning", sessionCount, next, iterations);
  if (!item) {
    await update.run();
    return;
  }
  await auth.db.batch([
    leasedQuery(auth, job, [
      "INSERT INTO ds_history_import_items (job_id,source_session_id,ordinal,title,message_count,branch_count,missing_attachments,",
      "warnings,start_at,end_at,status,conversation_id,error,recoverable_attachments,recovered_attachments,unrecovered_attachments)",
      "SELECT ?4,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21 WHERE " + leaseFence,
    ].join(" "), "scanning", item.sessionId, item.ordinal, item.title, item.messageCount, item.branchCount, item.missingAttachments,
    item.warnings, item.startAt, item.endAt, item.status, item.conversationId, item.error,
    item.recoverableAttachments, item.recoveredAttachments, item.unrecoveredAttachments),
    update,
  ]);
}

export async function confirmJob(auth: VerifiedImportActor, job: JobRow, ids: string[] | null) {
  assertWritable(job);
  if (job.phase === "importing" || job.phase === "complete") return;
  if (job.phase !== "ready") importError("IMPORT_PHASE_CHANGED");
  const selection = "job_id=?4 AND status IN ('ready','duplicate')"
    + " AND (?5 IS NULL OR source_session_id IN (SELECT value FROM json_each(?5)))";
  const saved = ids === null ? null : JSON.stringify(ids);
  const statements = await auth.db.batch([
    actorQuery(auth, "UPDATE ds_history_import_items SET status='pending',selected=1 WHERE " + selection
      + " AND EXISTS (SELECT 1 FROM ds_history_import_jobs WHERE " + mutable + " AND phase='ready' AND lease_until<=unixepoch())"
      + " AND (?5 IS NULL OR (SELECT count(*) FROM ds_history_import_items WHERE " + selection + ")=json_array_length(?5))",
    job.id, saved),
    actorQuery(auth, "UPDATE ds_history_import_jobs SET phase='importing' WHERE " + mutable + " AND phase='ready'"
      + " AND EXISTS (SELECT 1 FROM ds_history_import_items WHERE job_id=?4 AND status='pending')", job.id),
  ]);
  if (!statements[0].meta.changes && (await findJob(auth, job.id)).phase === "ready") importError("IMPORT_SELECTION_INVALID", 400);
}

export function pendingItem(auth: VerifiedImportActor, job: JobRow & {lease: string}) {
  return leasedQuery(auth, job, "SELECT " + itemFields + " FROM ds_history_import_items WHERE job_id=?4 AND status='pending' AND "
    + leaseFence + " ORDER BY ordinal LIMIT 1", "importing").first<ItemRow>();
}

export async function recordItemAttachments(auth: VerifiedImportActor, job: JobRow & {lease: string}, item: ItemRow,
  result: { recoverable: number; recovered: number; missing: number; unsupported: number }) {
  const warnings: string[] = JSON.parse(item.warnings);
  if (result.unsupported && !warnings.includes("DEEPSEEK_ATTACHMENTS_UNSUPPORTED")) warnings.push("DEEPSEEK_ATTACHMENTS_UNSUPPORTED");
  await leasedQuery(auth, job, "UPDATE ds_history_import_items SET recoverable_attachments=?8,recovered_attachments=?9,"
    + "unrecovered_attachments=?10,warnings=?11 WHERE job_id=?4 AND source_session_id=?7 AND status='pending' AND " + leaseFence,
  "importing", item.sessionId, result.recoverable, result.recovered, result.missing + result.unsupported, JSON.stringify(warnings)).run();
}
export async function finishItem(auth: VerifiedImportActor, job: JobRow & {lease: string}, item: ItemRow,
  status: "failed" | "imported" | "skipped", error: string | null, conversationId: string | null = null) {
  await leasedQuery(auth, job, "UPDATE ds_history_import_items SET status=?8,error=?9,conversation_id=?10"
    + " WHERE job_id=?4 AND source_session_id=?7 AND status='pending' AND " + leaseFence,
  "importing", item.sessionId, status, error, conversationId).run();
}

export async function finishJob(auth: VerifiedImportActor, job: JobRow & {lease: string}) {
  await leasedQuery(auth, job, "UPDATE ds_history_import_jobs SET phase='complete' WHERE " + leased + " AND phase='importing'"
    + " AND NOT EXISTS (SELECT 1 FROM ds_history_import_items WHERE job_id=?4 AND status='pending')").run();
}

export async function cancelJob(auth: VerifiedImportActor, job: JobRow) {
  await actorQuery(auth, "UPDATE ds_history_import_jobs SET phase='cancelled',lease=NULL,lease_until=0"
    + " WHERE " + owned + " AND phase IN ('uploading','scanning','ready','importing','failed')", job.id).run();
}

export async function retryJob(auth: VerifiedImportActor, job: JobRow) {
  assertWritable(job);
  if (job.phase === "importing") return;
  if (job.phase !== "complete") importError("IMPORT_PHASE_CHANGED");
  const results = await auth.db.batch([
    actorQuery(auth, "UPDATE ds_history_import_items SET status='pending',error=NULL WHERE job_id=?4 AND status='failed'"
      + " AND EXISTS (SELECT 1 FROM ds_history_import_jobs WHERE " + mutable + " AND phase='complete' AND lease_until<=unixepoch())", job.id),
    actorQuery(auth, "UPDATE ds_history_import_jobs SET phase='importing',error=NULL WHERE " + mutable + " AND phase='complete'"
      + " AND EXISTS (SELECT 1 FROM ds_history_import_items WHERE job_id=?4 AND status='pending')", job.id),
  ]);
  if (!results[0].meta.changes && (await findJob(auth, job.id)).phase !== "importing") importError("IMPORT_PHASE_CHANGED");
}
