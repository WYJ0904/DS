import type { MemoryAutomationModelOption, MemoryAutomationSettings } from "../contracts/ds-memory-automation";
import { staffGeneration } from "../ds-chat/quota";
import { HistoryError, type HistoryEnvironment } from "../ds-history/auth";
import { isId, query } from "../ds-history/store";
import { retrievalActor } from "../ds-history-retrieval/settings";
import type { EligibilityActor } from "../ds-eligibility/store";
import { listChatModels } from "../ds-models/store";
import { supportsMemoryProviderModel } from "./providers";

export type MemoryAutomationEnvironment = HistoryEnvironment & {
  DS_PLATFORM_USAGE_ONLY?: string;
  DS_CHAT_FREE_MODEL_ID?: string;
  DS_CHAT_FREE_TIME_ZONE?: string;
  DS_INTELLIGENT_MEMORY_ENABLED?: string;
  DS_OPENAI_GENERATION_ENABLED?: string;
};

export function memoryManagementEnabled(env: MemoryAutomationEnvironment) {
  return (env.DS_ENV === "local" || env.DS_ENV === "preview" || env.DS_ENV === "production") && env.DS_CHAT_HISTORY_ENABLED === "true"
    && env.DS_INTELLIGENT_MEMORY_ENABLED === "true";
}

export async function hasMemoryManagementSchema(db: D1Database) {
  const row = await db.prepare("SELECT count(*) AS present FROM sqlite_schema WHERE type='table' "
    + "AND name IN ('ds_intelligent_memory_proposals','ds_intelligent_memory_facts','ds_intelligent_memory_changes',"
    + "'ds_intelligent_memory_tasks','ds_memory_automation_settings','ds_memory_automation_cursors')").first<number>("present");
  return row === 6;
}

type SettingsRow = {
  revision: number;
  auto_extract: 0 | 1;
  auto_update: 0 | 1;
  confirm_new: 0 | 1;
  sensitive: MemoryAutomationSettings["sensitive"];
  allow_profile: 0 | 1;
  allow_role: 0 | 1;
  allow_conversation: 0 | 1;
  model_id: string;
  allow_cross_provider: 0 | 1;
  enabled_since: string | null;
};

const projection = "revision,auto_extract,auto_update,confirm_new,sensitive,allow_profile,allow_role,allow_conversation,"
  + "model_id,allow_cross_provider,enabled_since";

export function memoryAutomationSettings(row?: SettingsRow | null): MemoryAutomationSettings {
  return {
    revision: row?.revision ?? 0, autoExtract: row?.auto_extract === 1, autoUpdate: row?.auto_update === 1,
    confirmNew: row?.confirm_new !== 0, sensitive: row?.sensitive ?? "require_confirmation",
    layers: { profile: row?.allow_profile === 1, role: row?.allow_role === 1, conversation: row?.allow_conversation === 1 },
    modelId: row?.model_id ?? "current", allowCrossProvider: row?.allow_cross_provider === 1,
  };
}

export async function readMemoryAutomationSettings(db: D1Database, actor: EligibilityActor) {
  const authorized = await query(db, actor, "SELECT 1 WHERE " + retrievalActor).first();
  if (!authorized) throw new HistoryError("MEMORY_AUTOMATION_UNAVAILABLE", 409);
  const row = await query(db, actor, "SELECT " + projection
    + " FROM ds_memory_automation_settings WHERE user_id=?3 AND " + retrievalActor).first<SettingsRow>();
  return memoryAutomationSettings(row);
}

const integer = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseMemoryAutomationSettings(value: unknown): MemoryAutomationSettings {
  const invalid = () => new HistoryError("INVALID_REQUEST", 400);
  if (!record(value)) throw invalid();
  const { revision, autoExtract, autoUpdate, confirmNew, sensitive, layers, modelId, allowCrossProvider, ...extra } = value;
  // Ignore obsolete fields from clients that loaded an earlier release.
  if (Object.keys(extra).some(field => field !== "dailyBudgetMicros" && field !== "periodBudgetMicros")
    || !integer(revision, Number.MAX_SAFE_INTEGER - 1)
    || typeof autoExtract !== "boolean" || typeof autoUpdate !== "boolean" || typeof confirmNew !== "boolean"
    || (sensitive !== "require_confirmation" && sensitive !== "skip") || !record(layers) || Object.keys(layers).length !== 3
    || typeof layers.profile !== "boolean" || typeof layers.role !== "boolean" || typeof layers.conversation !== "boolean"
    || !isId(modelId) || typeof allowCrossProvider !== "boolean"
    || (autoExtract && !(layers.profile || layers.role || layers.conversation))) throw invalid();
  return { revision, autoExtract, autoUpdate, confirmNew, sensitive,
    layers: { profile: layers.profile, role: layers.role, conversation: layers.conversation },
    modelId, allowCrossProvider };
}

export async function memoryAutomationModels(db: D1Database, actor: EligibilityActor,
  env: MemoryAutomationEnvironment): Promise<MemoryAutomationModelOption[]> {
  if (env.DS_PLATFORM_USAGE_ONLY === "true"
    && !await query(db, actor, "SELECT 1 WHERE " + retrievalActor + " AND " + staffGeneration).first()) return [];
  const models = await listChatModels(db, actor, env.DS_OPENAI_GENERATION_ENABLED === "true");
  return models.filter(model => model.availability === "ready" && supportsMemoryProviderModel(model.provider, model.externalId))
    .map(({ id, name: label, provider }) => ({ id, label, provider }));
}

export async function writeMemoryAutomationSettings(db: D1Database, actor: EligibilityActor,
  env: MemoryAutomationEnvironment, settings: MemoryAutomationSettings) {
  if (settings.modelId !== "current" && !(await memoryAutomationModels(db, actor, env)).some(model => model.id === settings.modelId)) {
    const current = await readMemoryAutomationSettings(db, actor);
    if (settings.autoExtract || settings.modelId !== current.modelId) throw new HistoryError("MEMORY_MODEL_UNAVAILABLE", 409);
  }
  const { revision, autoExtract, autoUpdate, confirmNew, sensitive, layers, modelId, allowCrossProvider } = settings;
  // Migration 0046 requires nonzero legacy columns while extraction is on.
  const row = await query(db, actor, `INSERT INTO ds_memory_automation_settings
    (user_id,revision,auto_extract,auto_update,confirm_new,sensitive,allow_profile,allow_role,allow_conversation,
      model_id,allow_cross_provider,daily_budget_micros,period_budget_micros,enabled_since,updated_at)
    SELECT ?3,?4+1,?5,?6,?7,?8,?9,?10,?11,?12,?13,?5,?5,
      CASE WHEN ?5=1 THEN coalesce(
        (SELECT enabled_since FROM ds_memory_automation_settings WHERE user_id=?3 AND auto_extract=1),
        strftime('%Y-%m-%dT%H:%M:%fZ','now')) END,strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE ${retrievalActor} AND coalesce((SELECT revision FROM ds_memory_automation_settings WHERE user_id=?3),0)=?4
    ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,auto_extract=excluded.auto_extract,
      auto_update=excluded.auto_update,confirm_new=excluded.confirm_new,sensitive=excluded.sensitive,
      allow_profile=excluded.allow_profile,allow_role=excluded.allow_role,allow_conversation=excluded.allow_conversation,
      model_id=excluded.model_id,daily_budget_micros=max(ds_memory_automation_settings.daily_budget_micros,excluded.daily_budget_micros),
      period_budget_micros=max(ds_memory_automation_settings.period_budget_micros,excluded.period_budget_micros),
      allow_cross_provider=excluded.allow_cross_provider,enabled_since=excluded.enabled_since,updated_at=excluded.updated_at
    RETURNING ${projection}`, revision, Number(autoExtract), Number(autoUpdate), Number(confirmNew), sensitive, Number(layers.profile),
    Number(layers.role), Number(layers.conversation), modelId, Number(allowCrossProvider))
    .first<SettingsRow>();
  if (!row) throw new HistoryError("MEMORY_AUTOMATION_REVISION_CONFLICT", 409);
  return memoryAutomationSettings(row);
}
