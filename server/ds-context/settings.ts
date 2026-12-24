import type { ContextCompressionSettings, ContextSummaryScope } from "../contracts/ds-context";
import { builtinRoleRefs } from "../contracts/ds-roles";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { isId, owner, query } from "../ds-history/store";
import { retrievalActor } from "../ds-history-retrieval/settings";

const safeInteger = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
const invalid = () => new HistoryError("INVALID_REQUEST", 400);
const settingsProjection = "revision,enabled,authorized,model_mode AS modelMode,model_id AS modelId,"
  + "allow_cross_provider AS allowCrossProvider";
type SettingsRow = Omit<ContextCompressionSettings, "enabled" | "authorized" | "allowCrossProvider">
  & { enabled: number; authorized: number; allowCrossProvider: number };
const defaultSettings: ContextCompressionSettings = {
  revision: 0, enabled: false, authorized: false, modelMode: "current", modelId: null,
  allowCrossProvider: false,
};

export const summaryRole = "coalesce(c.role_ref,c.role_key)";
export const activeSummaryRole = "(" + summaryRole + " IN ('" + builtinRoleRefs.join("','") + "') OR EXISTS("
  + "SELECT 1 FROM ds_roles r WHERE r.id=c.role_ref AND r.user_id=c.user_id AND r.status='active'))";
export const summaryOwner = owner + " AND c.id=?4 AND c.active_branch_id=?5 AND c.revision=?6"
  + " AND (?7 IS NULL OR " + summaryRole + "=?7) AND c.deleted_at IS NULL AND c.archived_at IS NULL AND " + activeSummaryRole;
export const summaryConversationEnabled = "NOT EXISTS (SELECT 1 FROM ds_conversation_memory_settings m"
  + " WHERE m.conversation_id=c.id AND m.user_id=c.user_id AND m.enabled=0)";

export function contextScopeBindings(scope: ContextSummaryScope) {
  return [scope.conversationId, scope.branchId, scope.revision, scope.roleRef ?? null] as const;
}

export async function hasContextSummarySchema(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_context_summaries'").first());
}

function view(row: SettingsRow | null): ContextCompressionSettings {
  return row ? { ...row, enabled: row.enabled === 1, authorized: row.authorized === 1,
    allowCrossProvider: row.allowCrossProvider === 1 } : { ...defaultSettings };
}

export function parseContextCompressionSettings(body: Record<string, unknown>): ContextCompressionSettings {
  const { revision, enabled, authorized, modelMode, modelId, allowCrossProvider, ...extra } = body;
  // Ignore obsolete fields from clients that loaded an earlier release.
  if (Object.keys(extra).some(field => field !== "singleBudgetMicros" && field !== "dailyBudgetMicros" && field !== "periodBudgetMicros")
    || !safeInteger(revision, Number.MAX_SAFE_INTEGER - 1)
    || typeof enabled !== "boolean" || typeof authorized !== "boolean" || typeof allowCrossProvider !== "boolean"
    || (modelMode !== "current" && modelMode !== "specific")
    || (modelMode === "current" ? modelId !== null : !isId(modelId)) || (enabled && !authorized)) throw invalid();
  return { revision, enabled, authorized, modelMode, modelId: modelId as string | null, allowCrossProvider };
}

export async function readContextCompressionSettings(db: D1Database, actor: EligibilityActor) {
  if (!await query(db, actor, "SELECT 1 WHERE " + retrievalActor).first()) {
    throw new HistoryError("MEMORY_AUTOMATION_UNAVAILABLE", 409);
  }
  return view(await query(db, actor, "SELECT " + settingsProjection
    + " FROM ds_context_compression_settings WHERE user_id=?3 AND " + retrievalActor).first<SettingsRow>());
}

export async function writeContextCompressionSettings(db: D1Database, actor: EligibilityActor, input: ContextCompressionSettings) {
  const settings = parseContextCompressionSettings({ ...input });
  // Migration 0047 requires nonzero legacy columns while compression is on.
  const result = await query(db, actor,
    "INSERT INTO ds_context_compression_settings(user_id,revision,enabled,authorized,model_mode,model_id,allow_cross_provider,"
      + "single_budget_micros,daily_budget_micros,period_budget_micros)"
      + " SELECT ?3,?4+1,?5,?6,?7,?8,?9,?5,?5,?5 WHERE " + retrievalActor
      + " AND coalesce((SELECT revision FROM ds_context_compression_settings WHERE user_id=?3),0)=?4"
      + " ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,enabled=excluded.enabled,authorized=excluded.authorized,"
      + "model_mode=excluded.model_mode,model_id=excluded.model_id,allow_cross_provider=excluded.allow_cross_provider,"
      + "single_budget_micros=max(ds_context_compression_settings.single_budget_micros,excluded.single_budget_micros),"
      + "daily_budget_micros=max(ds_context_compression_settings.daily_budget_micros,excluded.daily_budget_micros),"
      + "period_budget_micros=max(ds_context_compression_settings.period_budget_micros,excluded.period_budget_micros),"
      + "updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
      + " RETURNING " + settingsProjection,
    settings.revision, Number(settings.enabled), Number(settings.authorized), settings.modelMode, settings.modelId,
    Number(settings.allowCrossProvider),
  ).first<SettingsRow>();
  if (!result) throw new HistoryError("MEMORY_REVISION_CONFLICT", 409);
  return view(result);
}

export async function compressionStatus(db: D1Database, actor: EligibilityActor, scope: ContextSummaryScope, runtimeAvailable = false) {
  if (!await hasContextSummarySchema(db)) return "disabled";
  const result = await query(db, actor, "SELECT p.enabled,p.authorized"
    + " FROM conversations c LEFT JOIN ds_context_compression_settings p ON p.user_id=c.user_id"
    + " WHERE " + summaryOwner + " AND " + summaryConversationEnabled, ...contextScopeBindings(scope))
    .first<{ enabled: number | null; authorized: number | null }>();
  if (!result?.enabled || !result.authorized) return "disabled";
  return runtimeAvailable ? "ready" : "paused";
}
