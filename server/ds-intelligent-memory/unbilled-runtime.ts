import { accountEligibilityAvailable, accountEligibilityTerms, aerisAdapter, providerConfig } from "../auth/native-aeris";
import { freeUsageScope } from "../ds-chat/account-usage";
import { commercialEligibilityTerms, type DsUsageQualification } from "../contracts/ds-eligibility";
import { staffGeneration, type ChatQuotaEnvironment, type FreeScope } from "../ds-chat/quota";
import { evaluateEligibility } from "../ds-eligibility/service";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError, type HistoryEnvironment } from "../ds-history/auth";
import type { CredentialEnvironment } from "../ds-models/credentials";
import { isCurrentModel, resolveChatModel } from "../ds-models/store";
import { lockSponsoredPrices, sponsoredExposureLanes } from "../ds-tools/charging";
import { createProductionSponsoredToolCharging, type ProductionAdminToolEnvironment } from "../ds-tools/production-admission";
import type { WalletSpendingEnvironment } from "../ds-wallet/spending";
import { runtimePaused, type RuntimeSwitchEnvironment } from "../ds-security/switches";
import type { MemoryAutomationRuntime } from "./automation";
import { buildMemoryProviderRequest } from "./providers";
import { cancelUnbilledMemoryTask, runUnbilledMemoryTask, type AutomaticMemoryFunding } from "./tasks";
import { memoryOperationGuidance } from "./isolated-runtime";

type LiveEnvironment = HistoryEnvironment & ChatQuotaEnvironment & CredentialEnvironment;
const bytes = new TextEncoder();

export async function qualifiedMemoryUsage(request: Request, env: LiveEnvironment, db: D1Database, actor: EligibilityActor) {
  const url = new URL(request.url);
  const config = providerConfig(env, url);
  if (!config || !accountEligibilityAvailable(env, url)) throw new HistoryError("ELIGIBILITY_REQUIRED", 403);
  const [result, staff] = await Promise.all([
    evaluateEligibility(db, aerisAdapter(config), actor, { terms: accountEligibilityTerms(env), issueUsage: true }),
    db.prepare(`SELECT ${staffGeneration} AS staff WHERE ?3 IS NOT NULL`)
      .bind(null, null, actor.userId).first<number>("staff"),
  ]);
  if (!result?.usage) throw new HistoryError(result ? "ELIGIBILITY_REQUIRED" : "SESSION_INVALID", result ? 403 : 401);
  return { scope: freeUsageScope(env, result.usage, Boolean(staff)), staff: Boolean(staff),
    usage: result.usage, eligibilitySnapshot: result.eligibilitySnapshot };
}

export async function qualifiedUsageScope(request: Request, env: LiveEnvironment, db: D1Database, actor: EligibilityActor) {
  return (await qualifiedMemoryUsage(request, env, db, actor)).scope;
}

export function automaticMemoryFunding(env: WalletSpendingEnvironment & ProductionAdminToolEnvironment, origin: string,
  actor: EligibilityActor, usage: DsUsageQualification, eligibilitySnapshot: string): AutomaticMemoryFunding | undefined {
  if (env.DS_WALLET_CHARGING_ENABLED !== "true" || env.DS_WALLET_AUTOMATIC_CHARGING_ENABLED !== "true") return undefined;
  return {
    env,
    async supplierStock(model, caps) {
      if (model.provider !== "deepseek" || runtimePaused(env, "memory", model)) return null;
      const runtime = createProductionSponsoredToolCharging({
        env, requestOrigin: origin, actor, usage, eligibilitySnapshot, apiKey: model.apiKey, requested: true, consented: true,
      });
      const prepared = await runtime?.prepareSupplier({ accountId: actor.userId });
      if (prepared?.status !== "ready") return null;
      const prices = lockSponsoredPrices(prepared.lanes, caps.map(({ meter, units }) => ({ meter, maxUnits: units })), Date.now());
      if (!prices?.length) return null;
      const lanes = sponsoredExposureLanes(prices);
      return lanes?.length ? { observedAt: prices[0].observed.observedAt, lanes } : null;
    },
  };
}

export function createUnbilledMemoryRuntime(db: D1Database, actor: EligibilityActor, env: CredentialEnvironment & RuntimeSwitchEnvironment
  & { TASK70_AI_ENABLED?: string } & Pick<LiveEnvironment, "DS_ENV" | "DS_TERMS_VERSION">,
  scope: FreeScope | null, options?: { wallet?: AutomaticMemoryFunding; platformStaff?: boolean; recheckGrant?: () => Promise<boolean> }): MemoryAutomationRuntime {
  const flash = env.DS_TERMS_VERSION === commercialEligibilityTerms.version;
  const paidBackground = flash && !options?.platformStaff;
  return {
    async dispatch(input) {
      const { source, settings, kind, accountId, candidates, history } = input;
      if (accountId !== actor.userId || scope && !options?.wallet && input.model.provider !== "deepseek") {
        return { state: "authorization_required" };
      }
      const model = await resolveChatModel(db, env, actor, input.model.id);
      if (!model || runtimePaused(env, "memory", model) || scope && !options?.wallet && model.externalId !== "deepseek-flash"
        || flash && (model.provider !== "deepseek" || model.externalId !== "deepseek-flash" || !model.thinkingCapability.canDisable)) {
        return { state: "authorization_required" };
      }
      const maxOutputTokens = 1024;
      const data = JSON.stringify({
        kind, authorizedLayers: settings.layers, sensitivePreference: settings.sensitive,
        source: { text: source.content, timestamp: source.timestamp, roleRef: source.roleRef }, candidates, history,
      });
      const request = buildMemoryProviderRequest({ provider: model.provider, model: model.externalId,
        system: memoryOperationGuidance, input: data, maxOutputTokens }, true);
      if (!request) return { state: "authorization_required" };
      let receipt;
      const task = await runUnbilledMemoryTask(db, {
        accountId, task: kind, provider: model.provider, model: model.externalId, conversationId: source.conversationId,
        branchId: source.branchId, messageId: source.messageId, sourceRevision: source.historyRevision,
      }, {
        actor, scope, model, request, ...options, paidBackground, enforceOpenAiBudget: env.DS_ENV === "production" || env.TASK70_AI_ENABLED === "true",
        tokenHold: bytes.encode(JSON.stringify(request.body)).length + maxOutputTokens,
        recheck: async () => await input.recheckAuthorization() && await isCurrentModel(db, actor, model)
          && (!options?.recheckGrant || await options.recheckGrant()),
        async record(attribution, proposal) {
          receipt = await input.recordProposal(proposal, attribution.usageEventId);
          return receipt?.proposal?.id ?? null;
        },
      });
      return { state: task?.status ?? "failed", ...(receipt ? { receipt } : {}) };
    },
    cancel: (accountId, taskId) => accountId === actor.userId
      ? cancelUnbilledMemoryTask(db, accountId, taskId) : Promise.resolve(undefined),
  };
}
