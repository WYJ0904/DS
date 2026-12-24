import { commercialEligibilityTerms, dsUsagePolicy, type DsUsageQualification } from "../contracts/ds-eligibility";
import { chatLimits, type ChatUsagePolicy } from "../contracts/task11-chat";
import type { ResolvedModel } from "../ds-models/store";
import { canonicalDeepSeekPriceModel } from "../ds-pricing/deepseek";
import { GenerationError } from "./providers";
import type { GenerationConfiguration } from "./usage";

export interface ChatQuotaEnvironment {
  DS_ENV?: string;
  DS_PLATFORM_USAGE_ONLY?: string;
  DS_CHAT_LEGACY_TRIAL_ENABLED?: string;
  DS_CHAT_FREE_ENABLED?: string;
  DS_CHAT_FREE_MODEL_ID?: string;
  DS_CHAT_FREE_TIME_ZONE?: string;
  DS_TERMS_VERSION?: string;
}

export type FreeScope = { timeZone: string; userKey: string; emailKey: string; users: string[]; emails: string[]; tokenHold: number; chatOnly?: true };
export type ChatAccess = { mode: "staff" | "isolated" | "legacy" | "paid" } | { mode: "free"; scope: FreeScope };
export const legacyTrialLimits = { userPerDay: 20, totalPerDay: 50, windowSeconds: 86_400 } as const;
export const staffGeneration = "EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role IN ('admin','super_admin'))";

export function freeMonth(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit" }).formatToParts(now);
  return parts.find(part => part.type === "year")!.value + "-" + parts.find(part => part.type === "month")!.value;
}

export function chatUsagePolicy(env: ChatQuotaEnvironment, staff: boolean): ChatUsagePolicy {
  if (staff) return { mode: "staff" };
  if (env.DS_PLATFORM_USAGE_ONLY !== "true" && env.DS_CHAT_FREE_ENABLED !== "true") {
    if (env.DS_ENV === "production" && env.DS_CHAT_LEGACY_TRIAL_ENABLED === "true") return { mode: "legacy" };
    return { mode: env.DS_ENV === "local" || env.DS_ENV === "preview" ? "isolated" : "unavailable" };
  }
  if (!env.DS_CHAT_FREE_MODEL_ID || (!env.DS_CHAT_FREE_TIME_ZONE && env.DS_PLATFORM_USAGE_ONLY !== "true")) return { mode: "unavailable" };
  try {
    freeMonth(new Date(), env.DS_CHAT_FREE_TIME_ZONE ?? "Asia/Hong_Kong");
  } catch {
    return { mode: "unavailable" };
  }
  const thinking = env.DS_PLATFORM_USAGE_ONLY === "true" && env.DS_TERMS_VERSION !== commercialEligibilityTerms.version ? "low" : "off";
  return { mode: "free", freeModelId: env.DS_CHAT_FREE_MODEL_ID, thinking };
}

export const supportsFreeThinking = (model: Pick<ResolvedModel["snapshot"], "thinkingCapability">, thinking: "off" | "low") =>
  thinking === "off" ? model.thinkingCapability.canDisable : model.thinkingCapability.levels.includes(thinking);

export function sponsoredModelAvailable(model: Pick<ResolvedModel["snapshot"], "id" | "provider" | "externalId" | "availability" | "thinkingCapability">,
  policy: ChatUsagePolicy) {
  if (model.availability !== "ready") return false;
  if (policy.mode === "staff" && model.provider !== "deepseek") return true;
  if (model.provider !== "deepseek" || !canonicalDeepSeekPriceModel(model.externalId)) return false;
  if (policy.mode === "free") return model.id === policy.freeModelId && supportsFreeThinking(model, policy.thinking);
  return policy.mode === "legacy" || policy.mode === "staff";
}

export function authorizeChatAccess(policy: ChatUsagePolicy, env: ChatQuotaEnvironment,
  usage: DsUsageQualification, model: ResolvedModel, configuration: GenerationConfiguration, hasFiles: boolean,
  sponsoredPlatformTools = false): ChatAccess {
  if (policy.mode === "staff" || policy.mode === "isolated") return { mode: policy.mode };
  if (policy.mode === "legacy") {
    if (!sponsoredPlatformTools && (hasFiles || configuration.webMode)) throw new GenerationError("PAID_CHAT_UNAVAILABLE", 503);
    return { mode: "legacy" };
  }
  if (policy.mode !== "free") throw new GenerationError("FREE_CHAT_UNAVAILABLE", 503);
  if (model.id !== policy.freeModelId || configuration.selection.choice !== policy.thinking
    || env.DS_PLATFORM_USAGE_ONLY !== "true" && !sponsoredPlatformTools && (hasFiles || configuration.webMode)) {
    throw new GenerationError("PAID_CHAT_UNAVAILABLE", 503);
  }
  if (model.provider !== "deepseek" || model.externalId !== "deepseek-flash") {
    throw new GenerationError("FREE_CHAT_UNAVAILABLE", 503);
  }
  const { userKey, emailKey, sourceUserKeys, relatedEmailKeys } = usage;
  // The application caps admitted UTF-8 input. Reserve its full budget, the
  // message envelope, and the configured output until supplier usage settles.
  return { mode: "free", scope: {
    ...freeChatScope(env), userKey, emailKey,
    users: [userKey, ...sourceUserKeys], emails: [emailKey, ...relatedEmailKeys],
    tokenHold: chatLimits.inputBytes + 1024 + configuration.outputTokenCap,
  } };
}

export function freeChatScope(env: ChatQuotaEnvironment): Pick<FreeScope, "timeZone" | "chatOnly"> {
  return env.DS_TERMS_VERSION === commercialEligibilityTerms.version
    ? { timeZone: "Asia/Hong_Kong", chatOnly: true }
    : { timeZone: env.DS_CHAT_FREE_TIME_ZONE ?? "Asia/Hong_Kong" };
}

export const legacyFreeUsageTotals = `SELECT count(*) AS questions,coalesce(sum(CASE
    WHEN outcome='completed' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL
      THEN input_tokens+output_tokens ELSE free_token_hold END),0) AS tokens
  FROM ds_generation_events WHERE outcome IN ('started','completed') AND id IN (
    SELECT id FROM ds_generation_events WHERE access_class='free' AND free_month=json_extract(?12,'$.month')
      AND free_user_key IN (SELECT value FROM json_each(?12,'$.users'))
    UNION
    SELECT id FROM ds_generation_events WHERE access_class='free' AND free_month=json_extract(?12,'$.month')
      AND free_email_key IN (SELECT value FROM json_each(?12,'$.emails'))
  )`;

export const freeUsageTotals = `SELECT
    coalesce(sum(questions),0) AS questions,coalesce(sum(tokens),0) AS tokens FROM (
    SELECT count(*) FILTER (WHERE coalesce(json_extract(thinking_config_json,'$.quotaMessage'),1)=1) AS questions,coalesce(sum(CASE
      WHEN outcome='started' AND lease_until>unixepoch() THEN free_token_hold
      ELSE (SELECT CASE WHEN count(*)=0 THEN g.input_tokens+g.output_tokens ELSE sum(c.token_total) END
        FROM ds_supplier_calls c WHERE c.source_id=g.id AND c.account_id=g.user_id
          AND c.activity='chat' AND c.id GLOB 'generation:*') END),0) AS tokens
    FROM ds_generation_events g WHERE g.id IN (
      SELECT id FROM ds_generation_events WHERE access_class='free' AND free_month=json_extract(?12,'$.month')
        AND free_user_key IN (SELECT value FROM json_each(?12,'$.users'))
      UNION
      SELECT id FROM ds_generation_events WHERE access_class='free' AND free_month=json_extract(?12,'$.month')
        AND free_email_key IN (SELECT value FROM json_each(?12,'$.emails'))
    )
    UNION ALL
    SELECT 0,coalesce(sum(CASE WHEN tokens IS NOT NULL THEN tokens
      WHEN state='dispatched' AND created_at>unixepoch()*1000-1800000 THEN token_hold ELSE 0 END),0)
    FROM ds_unbilled_usage WHERE json_extract(?12,'$.chatOnly') IS NOT 1 AND id IN (
      SELECT id FROM ds_unbilled_usage WHERE free_month=json_extract(?12,'$.month')
        AND free_user_key IN (SELECT value FROM json_each(?12,'$.users'))
      UNION
      SELECT id FROM ds_unbilled_usage WHERE free_month=json_extract(?12,'$.month')
        AND free_email_key IN (SELECT value FROM json_each(?12,'$.emails'))
    )
  )`;

export const monthlyFree = dsUsagePolicy.monthlyFree;
