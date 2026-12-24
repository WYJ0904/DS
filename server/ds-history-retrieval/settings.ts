import { activeDsActor } from "../auth/store";
import type { HistoryRetrievalMode, HistoryRetrievalSettings } from "../contracts/ds-history-retrieval";
import { isBuiltinRoleRef } from "../contracts/ds-roles";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { query, uuidPattern } from "../ds-history/store";

export type HistoryRetrievalEnvironment = { DS_HISTORY_RETRIEVAL_ENABLED?: string };

const unlocked = "NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
export const retrievalActor = activeDsActor + " AND " + unlocked;
const availableRole = `(?5=1 OR EXISTS (
  SELECT 1 FROM ds_roles WHERE user_id=?3 AND id=?4 AND status='active'
))`;

export async function hasHistoryRetrievalPermissions(db: D1Database) {
  return Boolean(await db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_history_retrieval_settings'",
  ).first());
}

export function validRetrievalRole(value: unknown): value is string {
  return typeof value === "string" && (isBuiltinRoleRef(value) || uuidPattern.test(value));
}

export function validRetrievalMode(value: unknown): value is HistoryRetrievalMode {
  return value === "off" || value === "conversation" || value === "role";
}

export async function readRetrievalSettings(db: D1Database, actor: EligibilityActor, roleRef: string) {
  const result = await query(db, actor, `SELECT ?4 AS roleRef,coalesce(s.mode,'off') AS mode,coalesce(s.revision,0) AS revision
    FROM (SELECT 1) LEFT JOIN ds_history_retrieval_settings s ON s.user_id=?3 AND s.role_ref=?4
    WHERE ${retrievalActor} AND ${availableRole}`, roleRef, Number(isBuiltinRoleRef(roleRef)))
    .first<HistoryRetrievalSettings>();
  if (!result) throw new HistoryError("HISTORY_RETRIEVAL_SCOPE_UNAVAILABLE", 404);
  return result;
}

export async function updateRetrievalSettings(db: D1Database, actor: EligibilityActor, roleRef: string,
  mode: HistoryRetrievalMode, revision: number) {
  const result = await query(db, actor, `INSERT INTO ds_history_retrieval_settings(user_id,role_ref,mode,revision)
    SELECT ?3,?4,?6,?7+1 WHERE ${retrievalActor} AND ${availableRole}
      AND coalesce((SELECT revision FROM ds_history_retrieval_settings WHERE user_id=?3 AND role_ref=?4),0)=?7
    ON CONFLICT(user_id,role_ref) DO UPDATE SET mode=excluded.mode,revision=excluded.revision
    RETURNING role_ref AS roleRef,mode,revision`, roleRef, Number(isBuiltinRoleRef(roleRef)), mode, revision)
    .first<HistoryRetrievalSettings>();
  if (result) return result;
  await readRetrievalSettings(db, actor, roleRef);
  throw new HistoryError("HISTORY_RETRIEVAL_REVISION_CONFLICT", 409);
}
