import { taskActorSql } from "../auth/store";
import { digest, unixTime } from "../auth/tokens";
import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import { finishUnbilledUsage, reserveUnbilledUsage } from "../ds-chat/account-usage";
import { walletDispatchError } from "../ds-chat/paid";
import { GenerationError, upstreamError } from "../ds-chat/providers";
import { chatUsagePolicy, staffGeneration, type ChatQuotaEnvironment } from "../ds-chat/quota";
import { createContextBudget } from "../ds-context/budget";
import type { EligibilityActor } from "../ds-eligibility/store";
import type { HistoryEnvironment } from "../ds-history/auth";
import { parseMemoryProviderResponse } from "../ds-intelligent-memory/providers";
import { automaticMemoryFunding, qualifiedMemoryUsage } from "../ds-intelligent-memory/unbilled-runtime";
import type { CredentialEnvironment } from "../ds-models/credentials";
import { isCurrentModel, listChatModels, resolveChatModel } from "../ds-models/store";
import { modelSaleCaps } from "../ds-pricing/usage-sale";
import { runtimePaused, type RuntimeSwitchEnvironment } from "../ds-security/switches";
import type { ProductionAdminToolEnvironment } from "../ds-tools/production-admission";
import { beginSupplierCall, finishSupplierCall, SupplierDispatchDenied, supplierIdentifier, type SupplierCallAdmission } from "../ds-usage/calls";
import { modelUsageSnapshot, normalizeModelUsage } from "../ds-usage/model-usage";
import { readWalletSpendingPolicy, type WalletSpendingEnvironment } from "../ds-wallet/spending";
import { beginAuthorizedWalletSupplierCall, finishWalletSupplierCall, type WalletSupplierReservation } from "../ds-wallet/supplier-call";
import { readJsonObject } from "../http";

export type RoleModelEnvironment = HistoryEnvironment & ChatQuotaEnvironment & CredentialEnvironment & RuntimeSwitchEnvironment
  & WalletSpendingEnvironment & ProductionAdminToolEnvironment & { DS_CONTEXT_BACKGROUND_ENABLED?: string };
type RoleModelTask = "role_draft" | "history_inheritance";
type RoleModelInput = {
  request: Request;
  env: RoleModelEnvironment;
  db: D1Database;
  actor: EligibilityActor;
  taskId: string;
  kind: RoleModelTask;
  system: string;
  user: string;
  maxOutputTokens: number;
  beforeDispatch?: () => Promise<boolean>;
  /** Use anonymous bind slots or explicit slots beginning at ?4. */
  admission?: SupplierCallAdmission;
};

const flash = "deepseek-flash";
const bytes = new TextEncoder();
const dailyLimit: Record<RoleModelTask, number> = { role_draft: 12, history_inheritance: 6 };
const modelUnavailable = () => new GenerationError("ROLE_MODEL_UNAVAILABLE", 503);
const sourceChanged = () => new GenerationError("ROLE_MODEL_SOURCE_CHANGED", 409);

export async function resolveFlashModel(db: D1Database, env: RoleModelEnvironment, actor: EligibilityActor, id?: string | null) {
  const selected = id ?? (await listChatModels(db, actor)).find(model =>
    model.provider === "deepseek" && model.externalId === flash && model.availability === "ready")?.id;
  const model = selected ? await resolveChatModel(db, env, actor, selected) : null;
  return model?.provider === "deepseek" && model.externalId === flash && model.thinkingCapability.canDisable
    && !runtimePaused(env, "memory", model) ? model : null;
}

export async function runRoleTask(input: RoleModelInput) {
  const { request, env, db, actor, kind, taskId, system, user, maxOutputTokens, admission } = input;
  if (!system.trim() || !user.trim() || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 128) {
    throw new GenerationError("ROLE_MODEL_INPUT_LIMIT", 400);
  }
  if (runtimePaused(env, "memory", { provider: "deepseek", externalId: flash })) throw modelUnavailable();
  if (request.signal.aborted) throw sourceChanged();

  const { scope, staff, usage: qualification, eligibilitySnapshot } = await qualifiedMemoryUsage(request, env, db, actor);
  const commercial = env.DS_TERMS_VERSION === commercialEligibilityTerms.version;
  const paid = commercial && !staff;
  const policy = chatUsagePolicy(env, staff);
  if (!paid && policy.mode !== "free" && policy.mode !== "staff" && policy.mode !== "isolated") throw modelUnavailable();
  const model = await resolveFlashModel(db, env, actor, !paid && policy.mode === "free" ? policy.freeModelId : null);
  if (!model) throw modelUnavailable();

  const budget = createContextBudget(model, { outputTokens: maxOutputTokens, thinking: "off" });
  if (budget.outputTokens < 128) throw modelUnavailable();
  const body = JSON.stringify({
    model: flash, stream: false, max_tokens: budget.outputTokens, thinking: { type: "disabled" },
    response_format: { type: "json_object" },
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
  });
  const inputBound = bytes.encode(body).length + 256;
  if (inputBound > budget.inputTokens || inputBound > budget.maxBodyBytes) throw new GenerationError("ROLE_MODEL_INPUT_LIMIT", 400);

  const key = await digest(JSON.stringify([actor.userId, kind, taskId]));
  const usageId = kind + ":" + key;
  const callId = "role:" + key;
  const actorGuard = taskActorSql(actor) + " AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)"
    + (!paid && staff ? " AND " + staffGeneration : "");
  const actorBindings = () => [actor.tokenDigest, unixTime(), actor.userId];
  const authorized = async () => {
    if (!await db.prepare("SELECT 1 WHERE " + actorGuard).bind(...actorBindings()).first()
      || !await isCurrentModel(db, actor, model)) return false;
    return input.beforeDispatch ? input.beforeDispatch() : true;
  };

  const call = { id: callId, accountId: actor.userId, requestId: key, sourceId: usageId,
    provider: "deepseek", model: flash, activity: kind, thinking: "off" } as const;
  const saleCaps = modelSaleCaps(model, { inputCeiling: inputBound, outputTokens: budget.outputTokens });
  const dispatchAdmission = {
    select: "SELECT 1 WHERE " + actorGuard + (admission ? " AND EXISTS (" + admission.select + ")" : ""),
    bindings: [...actorBindings(), ...(admission?.bindings ?? [])],
  };
  let walletHold: WalletSupplierReservation | undefined;
  if (paid) {
    const wallet = automaticMemoryFunding(env, new URL(request.url).origin, actor, qualification, eligibilitySnapshot);
    const spending = await readWalletSpendingPolicy(db, actor, env);
    if (!spending?.enabled || !wallet) throw walletDispatchError("authorization_required");
    if (!saleCaps?.length) throw walletDispatchError("price_unverified");
    const supplierStock = await wallet.supplierStock(model, saleCaps);
    if (!supplierStock) throw new GenerationError("DEEPSEEK_BALANCE_UNAVAILABLE", 503);
    const started = await beginAuthorizedWalletSupplierCall(db, actor, call, saleCaps, {
      env, policy: spending, automatic: kind === "history_inheritance", giftEligible: false, supplierStock,
      recheck: authorized, admission: dispatchAdmission, signal: request.signal,
    });
    if (started.status !== "dispatched") throw walletDispatchError(started.status);
    walletHold = started.reservation;
  } else {
    await reserveUnbilledUsage(db, actor, { activity: kind, provider: "deepseek", model: flash,
      key, eventId: usageId, scope, tokenHold: inputBound + budget.outputTokens,
      ...(commercial ? {} : { perAccountPerDay: dailyLimit[kind] }) });
    let started = false;
    try {
      started = await beginSupplierCall(db, {
        ...call, funding: staff ? "platform_sponsored" : scope ? "free" : "unbilled",
        saleCaps, admission: dispatchAdmission,
      });
      if (!started || request.signal.aborted || !await authorized()) throw sourceChanged();
    } catch (error) {
      if (started) await finishSupplierCall(db, callId, { status: "canceled", incomplete: true, notDispatched: true });
      await finishUnbilledUsage(db, usageId, "released");
      if (error instanceof SupplierDispatchDenied) throw new GenerationError(error.code, error.status);
      throw error;
    }
  }

  let response: Response;
  try {
    // Once dispatched, retain supplier accounting even if the foreground request is canceled.
    response = await fetch("https://api.deepseek.com/chat/completions", { method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + model.apiKey },
      body, signal: AbortSignal.timeout(45_000) });
  } catch {
    if (walletHold) await finishWalletSupplierCall(db, walletHold, { status: "failed", incomplete: true });
    else {
      await finishSupplierCall(db, callId, { status: "failed", incomplete: true });
      await finishUnbilledUsage(db, usageId, "reconciliation_required");
    }
    throw new GenerationError("ROLE_MODEL_RECONCILIATION_REQUIRED", 503);
  }

  const raw = response.ok ? await readJsonObject(response, Math.min(1_000_000, Math.max(96_000, budget.outputTokens * 16))).catch(() => null) : null;
  if (!response.ok) await response.body?.cancel().catch(() => undefined);
  const parsed = parseMemoryProviderResponse("deepseek", raw, "unbilled");
  const upstreamId = supplierIdentifier(parsed.providerRequestId, [model.apiKey])
    ?? supplierIdentifier(response.headers.get("x-request-id"), [model.apiKey]);
  const snapshot = raw?.usage ? modelUsageSnapshot(raw.usage) : undefined;
  const normalized = normalizeModelUsage("deepseek", snapshot);
  const usage = parsed.providerModel === flash ? parsed.usage : null;
  const result = { ...normalized, status: response.ok ? "completed" as const : "failed" as const,
    incomplete: normalized.incomplete || !usage, rawUsage: snapshot, requestId: upstreamId,
    actualModel: supplierIdentifier(parsed.providerModel, [model.apiKey]) };
  const settled = walletHold ? await finishWalletSupplierCall(db, walletHold, result) : null;
  if (!walletHold) await finishSupplierCall(db, callId, result);
  if (walletHold && !settled) throw new GenerationError("ROLE_MODEL_RECONCILIATION_REQUIRED", 503);
  if (!usage) {
    const rejected = response.status >= 400 && response.status < 500;
    await finishUnbilledUsage(db, usageId, rejected ? "released" : "reconciliation_required", { supplierRequestId: upstreamId });
    if (rejected) throw upstreamError(response.status);
    throw new GenerationError("ROLE_MODEL_RECONCILIATION_REQUIRED", 503);
  }
  if (!walletHold) await finishUnbilledUsage(db, usageId, "settled", {
    tokens: usage.inputTokens + usage.outputTokens, supplierRequestId: upstreamId,
    usage: normalized.meters.map(({ meter, unit, units }) => ({ meter: { meter, unit }, units })),
  });
  if (!await authorized()) throw sourceChanged();
  if (!parsed.proposal) throw new GenerationError("ROLE_MODEL_RESPONSE_INVALID", 502);
  return { output: parsed.proposal, usageId: callId, chargedMicros: settled?.chargedMicros ?? "0" };
}
