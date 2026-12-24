import { activeDsActor } from "../auth/store";
import { uuidPattern } from "../ds-history/store";
import type { VerifiedImportActor } from "./job-store";
import { actorQuery } from "./job-store";

export const maxOriginalBytes = 100 * 1024 * 1024;
export const originalObjectPrefix = "ds-history-original/v1/";
const receiptRetentionSeconds = 7 * 86400;
const maxOriginalObjectBytes = maxOriginalBytes + 4096;
// Each 1 MiB frame adds 28 bytes. Cast the frame count because D1 can bind bytes as REAL.
const physicalBytes = (value: string) => "(" + value + "+cast((" + value + "+1048575)/1048576 AS INTEGER)*28)";
export const physicalOriginalBytes = (value: number) => value + Math.ceil(value / (1024 * 1024)) * 28;
const states = "('reserved','staged','ready')";
const owner = activeDsActor.replace("?2", "unixepoch()") +
  " AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
const activeJob = "EXISTS (SELECT 1 FROM ds_history_import_jobs j JOIN ds_history_import_items i ON i.job_id=j.id " +
  "WHERE j.id=?4 AND j.user_id=?3 AND j.lease=?5 AND j.lease_until>unixepoch() AND j.expires_at>unixepoch() " +
  "AND j.phase='importing' AND i.source_session_id=?6 AND i.selected=1 AND i.status='pending')";
const canWrite = owner + " AND " + activeJob;

export type OriginalMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export type OriginalScope = { id: string; lease: string; sessionId: string };
export type OriginalCandidate = { sourceFileId: string; name: string; mime: OriginalMime; bytes: number };
export type OriginalRow = OriginalCandidate & {
  id: string; sourceSessionId: string; conversationId: string | null; objectKey: string;
  sha256: string | null; state: "reserved" | "staged" | "ready" | "failed";
  failure: string | null; jobId: string; jobLease: string; attempts: number; retryable: number;
};
export type LegacyOriginal = Pick<OriginalCandidate, "name" | "mime" | "sourceFileId" | "bytes"> & { id: string };
export type ReserveOriginalResult = { original: OriginalRow; write: boolean } |
  { reason: "storage_limit"; remainingBytes?: number } | { reason: "source_conflict" | "retry_limit" | "lease_lost" };

const fields = "id,source_session_id AS sourceSessionId,source_file_id AS sourceFileId,conversation_id AS conversationId," +
  "name,mime,bytes,sha256,object_key AS objectKey,state,failure,job_id AS jobId,job_lease AS jobLease,attempts,retryable";
const accountBytes = "(coalesce((SELECT sum(bytes) FROM ds_history_originals WHERE user_id=?3 AND state IN " + states + "),0)" +
  "+coalesce((SELECT sum(bytes) FROM ds_history_original_legacy_sizes WHERE user_id=?3),0))";
const siteBytes = "(coalesce((SELECT sum(" + physicalBytes("bytes") + ") FROM ds_history_originals WHERE state IN " + states + "),0)" +
  "+coalesce((SELECT sum(bytes) FROM ds_history_original_legacy_sizes),0)" +
  "+coalesce((SELECT sum(bytes) FROM ds_history_original_deletions WHERE deleted_at IS NULL),0))";
type Bindings = (string | number | null)[];
const scopeArgs = ({ id, lease, sessionId }: OriginalScope) => [id, lease, sessionId] as const;

export function hasOriginalLedger(db: D1Database) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_history_originals'").first().then(Boolean);
}

export async function originalCapacity(auth: VerifiedImportActor, siteLimitBytes: number) {
  const usage = await actorQuery(auth, "SELECT " + accountBytes + " AS accountUsed," + siteBytes + " AS siteUsed WHERE " + owner)
    .first<{ accountUsed: number; siteUsed: number }>();
  if (!usage) return null;
  return { ...usage, accountLimit: siteLimitBytes, siteLimit: siteLimitBytes,
    accountRemaining: Math.max(0, siteLimitBytes - usage.accountUsed),
    siteRemaining: Math.max(0, siteLimitBytes - usage.siteUsed) };
}

export async function loadOriginals(auth: VerifiedImportActor, sessionId: string) {
  const { results } = await actorQuery(auth, "SELECT " + fields + " FROM ds_history_originals " +
    "WHERE user_id=?3 AND source_session_id=?4 AND " + owner, sessionId).all<OriginalRow>();
  return results;
}

export async function loadLegacyOriginals(auth: VerifiedImportActor, sessionId: string): Promise<LegacyOriginal[]> {
  const { results } = await actorQuery(auth, "SELECT a.id,a.name,a.mime,l.bytes,n.original_json AS originalJson " +
    "FROM ds_deepseek_source_sessions s JOIN conversations c ON c.id=s.conversation_id " +
    "JOIN ds_deepseek_source_messages n ON n.conversation_id=c.id " +
    "JOIN json_each(n.display_json,'$.attachments') f " +
    "JOIN ds_history_import_attachments a ON a.id=f.value->>'$.downloadId' AND a.conversation_id=c.id " +
    "JOIN ds_history_original_legacy_sizes l ON l.id=a.id " +
    "WHERE s.user_id=?3 AND c.user_id=?3 AND c.deleted_at IS NULL AND s.source_session_id=?4 AND " + owner, sessionId)
    .all<Omit<LegacyOriginal, "sourceFileId"> & { originalJson: string }>();
  return results.flatMap(({ originalJson, ...row }) => {
    const original = JSON.parse(originalJson) as { fragments: { type?: string; files?: unknown[] }[] };
    const matches = original.fragments.flatMap(fragment => fragment?.type === "FILE" && Array.isArray(fragment.files)
      ? fragment.files.filter((entry): entry is { id: string } => {
        if (typeof entry !== "object" || !entry || !("id" in entry) || typeof entry.id !== "string" ||
          !("file_name" in entry) || typeof entry.file_name !== "string") return false;
        return entry.file_name.normalize("NFC").trim() === row.name &&
          (!("file_size" in entry) || entry.file_size === null || entry.file_size === row.bytes);
      }).map(entry => entry.id) : []);
    const identities = new Set(matches);
    return identities.size === 1 ? [{ ...row, sourceFileId: matches[0] }] : [];
  });
}

async function scopedRead(auth: VerifiedImportActor, scope: OriginalScope, sourceFileId: string) {
  return actorQuery(auth, "SELECT " + fields + " FROM ds_history_originals " +
    "WHERE user_id=?3 AND source_session_id=?6 AND source_file_id=?7 AND " + canWrite,
  ...scopeArgs(scope), sourceFileId).first<OriginalRow>();
}

export async function originalSiteRemaining(auth: VerifiedImportActor, siteLimitBytes: number, scope?: OriginalScope) {
  const siteUsed = await actorQuery(auth, "SELECT " + siteBytes + " AS siteUsed WHERE " + (scope ? canWrite : owner),
    ...(scope ? scopeArgs(scope) : [])).first<number>("siteUsed");
  return siteUsed === null ? null : Math.max(0, siteLimitBytes - siteUsed);
}

export async function reserveOriginal(auth: VerifiedImportActor, scope: OriginalScope, candidate: OriginalCandidate,
  siteLimitBytes: number): Promise<ReserveOriginalResult> {
  if (!Number.isSafeInteger(candidate.bytes) || candidate.bytes < 1 || candidate.bytes > maxOriginalBytes ||
    !Number.isSafeInteger(siteLimitBytes) || siteLimitBytes < 0) return { reason: "storage_limit" };
  if (!candidate.sourceFileId || [...candidate.sourceFileId].length > 256 || /\p{Cc}/u.test(candidate.sourceFileId) ||
    !candidate.name || [...candidate.name].length > 120 || !candidate.name.isWellFormed() ||
    /[/\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(candidate.name)) return { reason: "source_conflict" };
  for (let race = 0; race < 3; race++) {
    const prior = await scopedRead(auth, scope, candidate.sourceFileId);
    if (prior) {
      const sameOriginal = prior.bytes === candidate.bytes && prior.name === candidate.name && prior.mime === candidate.mime;
      if (!sameOriginal) return { reason: "source_conflict" };
      if (prior.state === "ready" || (prior.state === "staged" && prior.jobId === scope.id)) return { original: prior, write: false };
      if (prior.state === "reserved" && prior.jobId === scope.id && prior.jobLease === scope.lease) {
        return { original: prior, write: true };
      }
      if (prior.jobId === scope.id && prior.state === "failed" && !prior.retryable) return { original: prior, write: false };
      if (prior.jobId === scope.id && prior.attempts >= 3) return { reason: "retry_limit" };
    }
    const id = prior?.id ?? crypto.randomUUID();
    const key = originalObjectPrefix + crypto.randomUUID();
    const common = [...scopeArgs(scope), candidate.sourceFileId, id, key, candidate.name, candidate.mime, candidate.bytes,
      siteLimitBytes] as const;
    const saved = prior
      ? await actorQuery(auth, "UPDATE ds_history_originals AS o SET object_key=?9,state='reserved',sha256=NULL," +
          "job_id=?4,job_lease=?5,failure=NULL,retryable=0,attempts=CASE WHEN o.job_id=?4 THEN o.attempts+1 ELSE 1 END," +
          "updated_at=unixepoch() WHERE o.user_id=?3 AND o.source_session_id=?6 AND o.source_file_id=?7 AND o.id=?8 " +
          "AND o.object_key=?14 AND o.state=?15 AND o.name=?10 AND o.mime=?11 AND o.bytes=?12 AND " + canWrite +
          " AND (o.state='failed' OR NOT EXISTS (SELECT 1 FROM ds_history_import_jobs previous " +
          "WHERE previous.id=o.job_id AND previous.phase='importing' AND previous.lease=o.job_lease " +
          "AND previous.lease_until>unixepoch() AND previous.expires_at>unixepoch()))" +
          " AND " + siteBytes + "+" +
          physicalBytes("?12") + "<=?13 RETURNING " + fields,
        ...common, prior.objectKey, prior.state).first<OriginalRow>()
      : await actorQuery(auth, "INSERT INTO ds_history_originals(id,user_id,source_session_id,source_file_id,name,mime,bytes," +
          "object_key,state,job_id,job_lease) SELECT ?8,?3,?6,?7,?10,?11,?12,?9,'reserved',?4,?5 WHERE " + canWrite +
          " AND " + siteBytes +
          "+" + physicalBytes("?12") + "<=?13 ON CONFLICT(user_id,source_session_id,source_file_id) DO NOTHING RETURNING " + fields,
        ...common).first<OriginalRow>();
    if (saved) return { original: saved, write: true };
    const remainingBytes = await originalSiteRemaining(auth, siteLimitBytes, scope);
    if (remainingBytes === null) return { reason: "lease_lost" };
    if (physicalOriginalBytes(candidate.bytes) > remainingBytes) {
      const now = await scopedRead(auth, scope, candidate.sourceFileId);
      if (now?.objectKey !== prior?.objectKey) continue;
      return { reason: "storage_limit", remainingBytes };
    }
  }
  return { reason: "lease_lost" };
}

export async function finishOriginal(auth: VerifiedImportActor, scope: OriginalScope, id: string, objectKey: string, sha256: string) {
  if (!/^[a-f0-9]{64}$/u.test(sha256)) return false;
  const saved = await actorQuery(auth, "UPDATE ds_history_originals SET state='staged',sha256=?9,updated_at=unixepoch() " +
    "WHERE user_id=?3 AND source_session_id=?6 AND job_id=?4 AND job_lease=?5 AND id=?7 AND object_key=?8 AND state='reserved' " +
    "AND " + canWrite + " RETURNING id", ...scopeArgs(scope), id, objectKey, sha256).first();
  return !!saved;
}

export async function rejectOriginal(auth: VerifiedImportActor, scope: OriginalScope, id: string, objectKey: string,
  failure: string, retryable = false) {
  if (!/^[a-z_]{1,60}$/u.test(failure)) return false;
  const saved = await actorQuery(auth, "UPDATE ds_history_originals SET state='failed',sha256=NULL,failure=?9,retryable=?10,updated_at=unixepoch() " +
    "WHERE user_id=?3 AND source_session_id=?6 AND job_id=?4 AND job_lease=?5 AND id=?7 AND object_key=?8 AND state='reserved' " +
    "AND " + canWrite + " RETURNING id", ...scopeArgs(scope), id, objectKey, failure, Number(retryable)).first();
  return !!saved;
}

export function originalAttachmentWrites(db: D1Database, scope: OriginalScope, conversationId: string,
  fence: { sql: string; bindings: Bindings }, usedIds: ReadonlySet<string>) {
  if (!usedIds.size) return [];
  return [db.prepare("UPDATE ds_history_originals AS o SET state='ready',conversation_id=?3,updated_at=unixepoch() " +
    "WHERE o.state='staged' AND o.job_id=?4 AND o.source_session_id=?5 AND " +
    "o.id IN (SELECT value FROM json_each(?6)) AND o.user_id=(SELECT user_id FROM conversations WHERE id=?3 AND deleted_at IS NULL) " +
    "AND EXISTS (SELECT 1 FROM ds_history_import_jobs j WHERE j.id=?4 AND j.user_id=o.user_id AND j.lease=?7 " +
    "AND j.lease_until>unixepoch() AND j.expires_at>unixepoch() AND j.phase='importing') AND " + fence.sql)
    .bind(...fence.bindings, conversationId, scope.id, scope.sessionId, JSON.stringify([...usedIds]), scope.lease)];
}

export async function readOwnedOriginal(auth: VerifiedImportActor, id: string) {
  if (!uuidPattern.test(id)) return null;
  return actorQuery(auth, "SELECT id,name,mime,bytes,sha256,object_key AS objectKey FROM ds_history_originals o " +
    "WHERE o.id=?4 AND o.user_id=?3 AND o.state='ready' AND " + owner +
    " AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=o.conversation_id AND c.user_id=?3 AND c.deleted_at IS NULL)",
  id).first<Pick<OriginalRow, "id" | "name" | "mime" | "bytes" | "sha256" | "objectKey">>();
}

export async function queueExpiredOriginals(db: D1Database) {
  await db.batch([
    db.prepare("UPDATE ds_history_originals SET state='failed',sha256=NULL,failure='import_expired',retryable=1,updated_at=unixepoch() " +
      "WHERE id IN (SELECT o.id FROM ds_history_originals o LEFT JOIN ds_history_import_jobs j ON j.id=o.job_id " +
      "WHERE o.state IN ('reserved','staged') AND (j.id IS NULL OR j.expires_at<=unixepoch() OR j.phase IN ('cancelled','complete')) " +
      "ORDER BY o.updated_at LIMIT 128)"),
    db.prepare("DELETE FROM ds_history_originals WHERE id IN (SELECT o.id FROM ds_history_originals o WHERE o.state='failed' " +
      "AND o.updated_at<=unixepoch()-? AND NOT EXISTS (SELECT 1 FROM ds_history_import_jobs WHERE id=o.job_id AND expires_at>unixepoch()) " +
      "ORDER BY o.updated_at LIMIT 128)").bind(receiptRetentionSeconds),
    db.prepare("DELETE FROM ds_history_original_deletions WHERE object_key IN (" +
      "SELECT object_key FROM ds_history_original_deletions WHERE deleted_at<=unixepoch()-? ORDER BY deleted_at LIMIT 128)")
      .bind(receiptRetentionSeconds),
  ]);
}

export async function queueOriginalOrphans(db: D1Database,
  objects: readonly { objectKey: string; bytes: number; uploadedAt: number }[], graceSeconds = 600) {
  const bounded = objects.slice(0, 256).filter(object => object.objectKey.startsWith(originalObjectPrefix) &&
    uuidPattern.test(object.objectKey.slice(originalObjectPrefix.length)) && Number.isSafeInteger(object.bytes) &&
    object.bytes > 0 && Number.isSafeInteger(object.uploadedAt));
  if (!bounded.length) return;
  await db.prepare("INSERT INTO ds_history_original_deletions(object_key,bytes) " +
    "SELECT object.value->>'$.objectKey',min(object.value->>'$.bytes',?2) FROM json_each(?1) object " +
    "WHERE (object.value->>'$.uploadedAt')<=unixepoch()-?3 AND NOT EXISTS (SELECT 1 FROM ds_history_originals o " +
    "WHERE o.object_key=object.value->>'$.objectKey' AND o.state IN " + states + ") " +
    "ON CONFLICT(object_key) DO UPDATE SET bytes=max(bytes,excluded.bytes),deleted_at=NULL," +
    "next_attempt_at=iif(deleted_at IS NULL,next_attempt_at,unixepoch())," +
    "queued_at=iif(deleted_at IS NULL,queued_at,unixepoch()) WHERE deleted_at IS NOT NULL OR excluded.bytes>bytes")
    .bind(JSON.stringify(bounded), maxOriginalObjectBytes, Math.max(600, graceSeconds)).run();
}

export async function pendingOriginalDeletes(db: D1Database) {
  const { results } = await db.prepare("SELECT object_key AS objectKey FROM ds_history_original_deletions " +
    "WHERE deleted_at IS NULL AND next_attempt_at<=unixepoch() ORDER BY next_attempt_at,queued_at,object_key LIMIT 64")
    .all<{ objectKey: string }>();
  return results;
}

export async function confirmOriginalDeleted(db: D1Database, objectKey: string) {
  return db.prepare("UPDATE ds_history_original_deletions SET deleted_at=unixepoch(),attempts=attempts+1 WHERE object_key=? AND deleted_at IS NULL")
    .bind(objectKey).run();
}

export async function noteOriginalDeleteFailure(db: D1Database, objectKey: string) {
  return db.prepare("UPDATE ds_history_original_deletions SET attempts=attempts+1," +
    "next_attempt_at=unixepoch()+min(3600,60*(attempts+1)) WHERE object_key=? AND deleted_at IS NULL")
    .bind(objectKey).run();
}
