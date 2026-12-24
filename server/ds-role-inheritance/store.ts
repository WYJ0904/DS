import { digest } from "../auth/tokens";
import type { InheritanceRun, InheritanceSource, InheritanceStatus, InheritanceSuggestion } from "../contracts/ds-role-inheritance";
import type { RoleInput } from "../contracts/ds-roles";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { query } from "../ds-history/store";
import { retrievalActor } from "../ds-history-retrieval/settings";
import { getRole } from "../ds-roles/store";
import {
  inheritanceModelInput, profileInheritanceAllowed, readInheritanceExcerpts, readSelectedSources,
  roleInheritanceAllowed, selectedSourcesValid, type InheritanceExcerpt, type SelectedSource,
} from "./sources";

export interface InheritanceRow {
  id: string;
  status: InheritanceStatus;
  execution: "legacy" | "batched";
  sourceCount: number;
  selectionScope: string | null;
  processedSources: number;
  batchCount: number;
  chargedMicros: string;
  userId: string;
  sessionDigest: string;
  selectionDigest: string;
  roleId: string | null;
  targetRevision: number | null;
  targetVersion: number | null;
  resultRoleId: string | null;
  resultRevision: number | null;
  dispatchedAt: number | null;
  attempts: number;
  usageId: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  suggestions: string | null;
  applied: string | null;
  confirmationDigest: string | null;
  sources: string;
  baseFields: string | null;
}

const selected = () => `j.id,j.status,j.execution,j.source_count AS sourceCount,j.selection_scope AS selectionScope,j.batch_count AS batchCount,
  (SELECT count(*) FROM ds_role_inheritance_branch_work WHERE run_id=j.id AND processed=1) AS processedSources,
  cast(coalesce((SELECT sum(charged_micros) FROM ds_role_inheritance_batches WHERE run_id=j.id),0) AS TEXT) AS chargedMicros,
  j.user_id AS userId,j.session_digest AS sessionDigest,j.selection_digest AS selectionDigest,
  j.target_role_id AS roleId,j.target_revision AS targetRevision,j.target_version AS targetVersion,j.result_role_id AS resultRoleId,
  j.result_revision AS resultRevision,j.dispatched_at AS dispatchedAt,j.attempts,j.usage_id AS usageId,j.error_code AS error,j.created_at AS createdAt,
  j.updated_at AS updatedAt,j.expires_at AS expiresAt,
  CASE WHEN j.status='review' AND ${inheritanceLive} THEN j.suggestions_json END AS suggestions,j.applied_json AS applied,
  j.confirmation_digest AS confirmationDigest,
  (SELECT json_group_array(json_object('conversationId',id,'title',title,'updatedAt',updated_at)) FROM (
    SELECT DISTINCT c.id,c.title,c.updated_at FROM ds_role_inheritance_sources pick
      JOIN conversations c ON c.id=pick.conversation_id AND c.user_id=j.user_id
    WHERE pick.run_id=j.id AND c.deleted_at IS NULL AND c.archived_at IS NULL
    ORDER BY c.updated_at DESC,c.id LIMIT 20)) AS sources,
  (SELECT CASE WHEN length(settings_json)<=4000 THEN settings_json END
    FROM ds_role_versions v WHERE v.role_id=j.target_role_id AND v.version=j.target_version
    AND EXISTS (SELECT 1 FROM ds_roles r WHERE r.id=v.role_id AND r.user_id=j.user_id AND r.status='active'))
    AS baseFields`;

export const ownRun = "j.user_id=?3 AND " + retrievalActor;
const liveTarget = `(j.target_role_id IS NULL OR EXISTS (SELECT 1 FROM ds_roles r WHERE r.id=j.target_role_id
  AND r.user_id=j.user_id AND r.status='active' AND r.revision=j.target_revision))`;
const memoryAllowed = (run = "j") => `${profileInheritanceAllowed(`${run}.user_id`)}
  AND ${roleInheritanceAllowed(`${run}.user_id`, `${run}.target_role_id`)}`;
export const inheritanceLive = `${liveTarget} AND ${memoryAllowed()} AND ${selectedSourcesValid()} AND j.expires_at>?2`;
const unconfirmed = "('ready','queued','running','paused','review','failed')";
const replayable = "('ready','failed','cancelled','revoked')";
export const expirationSeconds = 7 * 86_400;
const leaseSeconds = 90;
const dailyDispatches = 4;
const maxAttempts = 4;

export const inheritanceConflict = () => new HistoryError("INHERITANCE_RUN_CONFLICT", 409);

export function retryableInheritance(row: InheritanceRow) {
  return row.attempts < maxAttempts && (row.status === "ready" || row.status === "failed")
    && (row.dispatchedAt === null || row.error === "PROVIDER_QUOTA");
}

export async function hasInheritanceSchema(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_role_inheritance_runs'").first());
}

export async function scrubExpiredInheritance(db: D1Database) {
  if (!await hasInheritanceSchema(db)) return;
  await db.prepare(`UPDATE ds_role_inheritance_runs
    SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,error_code='INHERITANCE_EXPIRED',updated_at=unixepoch()
    WHERE id IN (SELECT id FROM ds_role_inheritance_runs WHERE status IN ${unconfirmed}
      AND expires_at<=unixepoch() ORDER BY expires_at LIMIT 128)`).run();
}

export async function maintainInheritanceRuns(db: D1Database, actor: EligibilityActor) {
  await db.batch([
    query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,
      error_code='INHERITANCE_EXPIRED',updated_at=?2 WHERE ${ownRun} AND expires_at<=?2 AND status IN ${unconfirmed}`),
    query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='failed',lease=NULL,lease_until=NULL,
      error_code='INHERITANCE_INTERRUPTED',updated_at=?2 WHERE ${ownRun} AND execution='legacy' AND status='running' AND lease_until<=?2`),
    query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='revoked',suggestions_json=NULL,
      lease=NULL,lease_until=NULL,error_code='INHERITANCE_SOURCE_UNAVAILABLE',updated_at=?2
      WHERE ${ownRun} AND j.status IN ${unconfirmed} AND NOT (${inheritanceLive})`),
  ]);
}

export async function findRun(db: D1Database, actor: EligibilityActor, key: string, column: "id" | "selection_digest") {
  return query(db, actor, `SELECT ${selected()} FROM ds_role_inheritance_runs j WHERE j.${column}=?4 AND ${ownRun}`,
    key).first<InheritanceRow>();
}

export async function readInheritanceRun(db: D1Database, actor: EligibilityActor, id: string) {
  const row = await findRun(db, actor, id, "id");
  if (!row) throw new HistoryError("INHERITANCE_NOT_FOUND", 404);
  return row;
}

export function viewInheritanceRun(row: InheritanceRow, actor: EligibilityActor): InheritanceRun {
  const reviewable = row.status === "review" && row.expiresAt > Date.now() / 1000;
  return {
    id: row.id, status: row.status, roleId: row.roleId, resultRoleId: row.resultRoleId, error: row.error,
    createdAt: new Date(row.createdAt * 1000).toISOString(), updatedAt: new Date(row.updatedAt * 1000).toISOString(),
    expiresAt: new Date(row.expiresAt * 1000).toISOString(),
    canAnalyze: row.expiresAt > Date.now() / 1000 && (row.execution === "batched"
      ? row.status === "ready" || row.status === "paused" : row.sessionDigest === actor.tokenDigest && retryableInheritance(row)),
    sources: JSON.parse(row.sources) as InheritanceSource[],
    suggestions: reviewable && row.suggestions ? JSON.parse(row.suggestions) as InheritanceSuggestion[] : [],
    baseFields: reviewable && row.baseFields ? JSON.parse(row.baseFields) as RoleInput : null,
    ...(row.execution === "batched" ? { progress: { sources: row.sourceCount, processedSources: row.processedSources,
      batches: row.batchCount, chargedMicros: row.chargedMicros } } : {}),
  };
}

export async function listInheritanceRuns(db: D1Database, actor: EligibilityActor) {
  const { results } = await query(db, actor, `SELECT ${selected()} FROM ds_role_inheritance_runs j WHERE ${ownRun}
    AND (j.expires_at>?2 OR j.status IN ('confirmed','undone')) ORDER BY j.updated_at DESC,j.id DESC LIMIT 16`).all<InheritanceRow>();
  return results.map(row => viewInheritanceRun(row, actor));
}

async function selectionDigest(roleId: string | null, excerpts: InheritanceExcerpt[]) {
  return digest(JSON.stringify([roleId, excerpts.map(row => [
    row.source.conversationId, row.source.branchId, row.messageId, row.attemptId, row.createdAt, row.text,
  ])]));
}

export async function requireInheritanceScope(db: D1Database, actor: EligibilityActor, roleId: string | null) {
  const allowed = await query(db, actor, `SELECT 1 WHERE ${retrievalActor}
    AND ${profileInheritanceAllowed("?3")} AND ${roleInheritanceAllowed("?3", "?4")}`, roleId).first();
  if (!allowed) throw new HistoryError("INHERITANCE_MEMORY_DISABLED", 409);
  if (roleId === null) return null;
  const role = await getRole(db, actor, roleId);
  if (role.status !== "active") throw new HistoryError("ROLE_INACTIVE", 409);
  return role;
}

export async function prepareInheritance(db: D1Database, actor: EligibilityActor, ids: string[], roleId: string | null) {
  const target = await requireInheritanceScope(db, actor, roleId);
  const sources = await readSelectedSources(db, actor, ids);
  const key = await selectionDigest(roleId, await readInheritanceExcerpts(db, actor, sources));
  const existing = await findRun(db, actor, key, "selection_digest");
  if (existing && (existing.dispatchedAt !== null || existing.status === "running" || existing.status === "review"
    || existing.status === "confirmed" || existing.status === "undone")) return existing;
  const sourceJson = JSON.stringify(sources.map(({ conversationId, branchId, importRevision }) =>
    ({ conversationId, branchId, importRevision })));
  const id = existing?.id ?? crypto.randomUUID();
  await db.batch([
    query(db, actor, `INSERT INTO ds_role_inheritance_runs(id,user_id,session_digest,selection_digest,source_count,
      target_role_id,target_revision,target_version,created_at,updated_at,expires_at)
    SELECT ?4,?3,?1,?5,?6,?7,?8,?9,?2,?2,?2+${expirationSeconds} WHERE ${retrievalActor}
      AND (SELECT count(*) FROM ds_role_inheritance_runs j WHERE j.user_id=?3 AND j.updated_at>?2-86400)<64
    ON CONFLICT(user_id,selection_digest) DO UPDATE SET session_digest=excluded.session_digest,source_count=excluded.source_count,
      target_revision=excluded.target_revision,target_version=excluded.target_version,status='ready',
      error_code=NULL,updated_at=?2,expires_at=?2+${expirationSeconds}
    WHERE ds_role_inheritance_runs.dispatched_at IS NULL AND ds_role_inheritance_runs.status IN ${replayable}`,
    id, key, sources.length, roleId, target?.revision ?? null, target?.version ?? null),
    query(db, actor, `INSERT INTO ds_role_inheritance_sources(run_id,conversation_id,branch_id,import_revision)
    SELECT j.id,src.value->>'$.conversationId',src.value->>'$.branchId',src.value->>'$.importRevision'
    FROM ds_role_inheritance_runs j JOIN json_each(?5) src WHERE j.selection_digest=?4 AND ${ownRun}
      AND j.status='ready' AND j.session_digest=?1 AND j.dispatched_at IS NULL
    ON CONFLICT(run_id,conversation_id) DO UPDATE SET branch_id=excluded.branch_id,import_revision=excluded.import_revision`,
    key, sourceJson),
  ]);
  const result = await findRun(db, actor, key, "selection_digest");
  if (!result) throw new HistoryError("INHERITANCE_BUDGET", 429);
  return result;
}

export async function reconstructInheritance(db: D1Database, actor: EligibilityActor, row: InheritanceRow) {
  const sourceRows = JSON.parse(row.sources) as SelectedSource[];
  if (!sourceRows.length) throw new HistoryError("INHERITANCE_SOURCE_UNAVAILABLE", 409);
  const sources = await readSelectedSources(db, actor, sourceRows.map(source => source.conversationId));
  const excerpts = await readInheritanceExcerpts(db, actor, sources);
  if (await selectionDigest(row.roleId, excerpts) !== row.selectionDigest) {
    throw new HistoryError("INHERITANCE_SOURCE_UNAVAILABLE", 409);
  }
  return { excerpts, user: inheritanceModelInput(excerpts) };
}

export async function beginInheritance(db: D1Database, actor: EligibilityActor, row: InheritanceRow, lease: string) {
  if (row.expiresAt <= Date.now() / 1000) throw new HistoryError("INHERITANCE_EXPIRED", 409);
  const result = await query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='running',lease=?5,
    lease_until=?2+${leaseSeconds},updated_at=?2,error_code=NULL,attempts=attempts+1
    WHERE j.id=?4 AND ${ownRun} AND j.session_digest=?1 AND j.status IN ('ready','failed') AND attempts<${maxAttempts}
      AND (j.dispatched_at IS NULL OR j.error_code='PROVIDER_QUOTA')
      AND ${inheritanceLive} AND (SELECT count(*) FROM ds_role_inheritance_runs previous
        WHERE previous.user_id=?3 AND previous.id<>j.id
          AND (previous.dispatched_at>?2-86400 OR previous.status='running'))<${dailyDispatches}
    RETURNING id`, row.id, lease).first();
  if (result) return true;
  const latest = await readInheritanceRun(db, actor, row.id);
  if (latest.status !== row.status || !retryableInheritance(latest) || latest.sessionDigest !== actor.tokenDigest) return false;
  const target = await requireInheritanceScope(db, actor, row.roleId);
  if (target && target.revision !== row.targetRevision) throw new HistoryError("INHERITANCE_ROLE_CHANGED", 409);
  const valid = await query(db, actor, `SELECT 1 FROM ds_role_inheritance_runs j
    WHERE j.id=?4 AND ${ownRun} AND ${selectedSourcesValid()}`, row.id).first();
  if (!valid) throw new HistoryError("INHERITANCE_SOURCE_UNAVAILABLE", 409);
  throw new HistoryError("INHERITANCE_BUDGET", 429);
}

export const runningFence = `j.status='running' AND j.lease_until>?2 AND j.session_digest=?1 AND ${inheritanceLive}`;

export async function authorizeInheritanceDispatch(db: D1Database, actor: EligibilityActor, id: string, lease: string) {
  return Boolean(await query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET dispatched_at=coalesce(dispatched_at,?2)
    WHERE j.id=?4 AND j.lease=?5 AND ${ownRun} AND ${runningFence} RETURNING id`, id, lease).first());
}

export async function reviewInheritance(db: D1Database, actor: EligibilityActor, id: string, lease: string,
  suggestions: InheritanceSuggestion[], usageId: string) {
  return Boolean(await query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='review',lease=NULL,lease_until=NULL,
    suggestions_json=?6,usage_id=?7,updated_at=?2
    WHERE j.id=?4 AND j.lease=?5 AND ${ownRun} AND ${runningFence} RETURNING id`,
  id, lease, JSON.stringify(suggestions), usageId).first());
}

export async function failInheritance(db: D1Database, actor: EligibilityActor, id: string, lease: string, error: string) {
  await query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='failed',lease=NULL,lease_until=NULL,
    suggestions_json=NULL,error_code=?6,updated_at=?2 WHERE j.id=?4 AND j.lease=?5 AND ${ownRun} AND j.status='running'`,
  id, lease, error).run();
}

export async function stopInheritance(db: D1Database, actor: EligibilityActor, id: string, status: "cancelled" | "revoked") {
  await query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status=?5,lease=NULL,lease_until=NULL,suggestions_json=NULL,
    error_code=NULL,updated_at=?2 WHERE j.id=?4 AND ${ownRun} AND status NOT IN ('confirmed','undone','revoked')`,
  id, status).run();
  return readInheritanceRun(db, actor, id);
}
