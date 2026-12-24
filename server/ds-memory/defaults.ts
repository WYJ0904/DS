import { isBuiltinRoleRef } from "../contracts/ds-roles";
import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import type { EligibilityActor } from "../ds-eligibility/store";
import { query } from "../ds-history/store";
import { retrievalActor } from "../ds-history-retrieval/settings";

export interface MemoryDefaultsEnvironment {
  DS_TERMS_VERSION?: string;
  DS_PLATFORM_USAGE_ONLY?: string;
  DS_USER_MEMORY_ENABLED?: string;
  DS_ROLE_MEMORY_ENABLED?: string;
  DS_CONVERSATION_MEMORY_ENABLED?: string;
  DS_HISTORY_RETRIEVAL_ENABLED?: string;
  DS_INTELLIGENT_MEMORY_ENABLED?: string;
  DS_CONTEXT_COMPRESSION_ENABLED?: string;
}

/** An existing row, including an explicit opt-out after account creation, always wins. */
export async function ensureMemoryDefaults(db: D1Database, actor: EligibilityActor, env: MemoryDefaultsEnvironment,
  scope: { roleRef?: string; conversationId?: string } = {}) {
  const commercial = env.DS_TERMS_VERSION === commercialEligibilityTerms.version;
  if (env.DS_PLATFORM_USAGE_ONLY !== "true" && !commercial) return;
  const writes: D1PreparedStatement[] = [];
  if (env.DS_USER_MEMORY_ENABLED === "true") writes.push(query(db, actor, `INSERT INTO ds_profile_memory_settings(user_id,enabled,revision)
    SELECT ?3,1,1 WHERE ${retrievalActor} ON CONFLICT(user_id) DO NOTHING`));
  if (env.DS_INTELLIGENT_MEMORY_ENABLED === "true") writes.push(query(db, actor, `INSERT INTO ds_memory_automation_settings
    (user_id,revision,auto_extract,auto_update,confirm_new,sensitive,allow_profile,allow_role,allow_conversation,
      model_id,daily_budget_micros,period_budget_micros,allow_cross_provider,enabled_since,updated_at)
    SELECT ?3,1,1,1,?4,'require_confirmation',1,1,1,'current',1,1,0,
      strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE ${retrievalActor} ON CONFLICT(user_id) DO NOTHING`, commercial ? 0 : 1));
  if (env.DS_CONTEXT_COMPRESSION_ENABLED === "true") writes.push(query(db, actor, `INSERT INTO ds_context_compression_settings
    (user_id,revision,enabled,authorized,model_mode,allow_cross_provider,single_budget_micros,daily_budget_micros,period_budget_micros)
    SELECT ?3,1,1,1,'current',0,1,1,1 WHERE ${retrievalActor} ON CONFLICT(user_id) DO NOTHING`));
  if (scope.conversationId && env.DS_CONVERSATION_MEMORY_ENABLED === "true") writes.push(query(db, actor,
    `INSERT INTO ds_conversation_memory_settings(conversation_id,user_id,enabled)
    SELECT ?4,?3,1 WHERE ${retrievalActor} AND EXISTS (
      SELECT 1 FROM conversations WHERE user_id=?3 AND id=?4 AND deleted_at IS NULL AND archived_at IS NULL
    ) ON CONFLICT(conversation_id) DO NOTHING`, scope.conversationId));
  if (scope.roleRef) {
    const permittedRole = `${retrievalActor} AND (?5=1 OR EXISTS (
      SELECT 1 FROM ds_roles WHERE user_id=?3 AND id=?4 AND status='active'))`;
    const role = [scope.roleRef, Number(isBuiltinRoleRef(scope.roleRef))] as const;
    if (env.DS_ROLE_MEMORY_ENABLED === "true") writes.push(query(db, actor,
      `INSERT INTO ds_role_memory_settings(user_id,role_ref,enabled,revision)
      SELECT ?3,?4,1,1 WHERE ${permittedRole} ON CONFLICT(user_id,role_ref) DO NOTHING`, ...role));
    if (env.DS_HISTORY_RETRIEVAL_ENABLED === "true") writes.push(query(db, actor,
      `INSERT INTO ds_history_retrieval_settings(user_id,role_ref,mode,revision)
      SELECT ?3,?4,'role',1 WHERE ${permittedRole} ON CONFLICT(user_id,role_ref) DO NOTHING`, ...role));
  }
  if (writes.length) await db.batch(writes);
}
