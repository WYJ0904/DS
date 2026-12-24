import { modelSaleCaps, type CallSaleCap } from "../ds-pricing/usage-sale";
import { createContextBudget } from "../ds-context/budget";
import { beginSupplierCall, finishSupplierCall, SupplierDispatchDenied, supplierIdentifier } from "../ds-usage/calls";
import { modelUsageSnapshot, normalizeModelUsage } from "../ds-usage/model-usage";
import type { ExactPriceAmount, PricingCurrency, ReviewedPriceVersion, SupplierCostEvidence } from "../contracts/ds-pricing";
import { builtinRoleRefs } from "../contracts/ds-roles";
import { finishUnbilledUsage, reserveUnbilledUsage } from "../ds-chat/account-usage";
import { GenerationError } from "../ds-chat/providers";
import { walletDispatchError } from "../ds-chat/paid";
import { staffGeneration, type FreeScope } from "../ds-chat/quota";
import { taskActorSql } from "../auth/store";
import { beginAuthorizedWalletSupplierCall, finishWalletSupplierCall, type WalletSupplierReservation } from "../ds-wallet/supplier-call";
import { readWalletSpendingPolicy, type WalletSpendingEnvironment } from "../ds-wallet/spending";
import type { SupplierStock } from "../ds-wallet/store";
import { walletOwnerEligible } from "../ds-wallet/eligibility";
import type { EligibilityActor } from "../ds-eligibility/store";
import type { ResolvedModel } from "../ds-models/store";
import { dispatchOpenAiBudget, finishOpenAiBudget, reserveOpenAiBudget } from "../ds-models/openai-budget";
import { readJsonObject } from "../http";
import {
  measureMemoryTask, memorySaleWithin, quoteMemoryTask, type MeasuredMemoryTask, type MemoryMeterCap, type MemoryTaskAttribution,
  type MemoryTaskQuote,
} from "../ds-memory/model-cost";
import { parseMemoryProviderResponse, supportsMemoryProviderModel, type MemoryProviderRequest } from "./providers";

export type MemoryTaskInput = Omit<MemoryTaskAttribution, "jobId" | "usageEventId">;
export type MemoryTaskStatus = "pending" | "authorization_required" | "budget_reserved" | "dispatched" | "completed"
  | "reconciliation_required" | "canceled" | "failed";

export interface MemoryTaskAuthorization {
  id: string;
  expiresAt: number;
  currency: PricingCurrency;
  dailyLimitMinorUnits?: string;
  periodLimitMinorUnits?: string;
  dailyLimitMicros?: string;
  periodLimitMicros?: string;
  singleLimitMicros?: string;
}

interface PreparedMemoryTask {
  authorization: MemoryTaskAuthorization;
  versions: readonly ReviewedPriceVersion[];
  caps: readonly MemoryMeterCap[];
  request: MemoryProviderRequest;
}

export interface MemoryWalletAdmission {
  quote: MemoryTaskQuote;
  authorization: MemoryTaskAuthorization;
  idempotencyKey: string;
}

interface MemoryReservation {
  id: string;
  expiresAt: number;
}

export type MemoryReservationResult =
  | { status: "reserved"; reservation: MemoryReservation }
  | { status: "authorization_required" | "balance_insufficient" | "budget_insufficient" | "wallet_unavailable" };

export interface MemoryWalletPort {
  // Both reservation paths enforce the user authorization and the wallet's shared limit.
  // Reserve atomically covers competitive/concurrent requests.
  canReserve(request: MemoryWalletAdmission): Promise<boolean>;
  reserve(request: MemoryWalletAdmission): Promise<MemoryReservationResult>;
  release(request: { attribution: MemoryTaskAttribution; reservationId: string | null; idempotencyKey: string }): Promise<void>;
  settle(request: { usage: MeasuredMemoryTask; reservationId: string; idempotencyKey: string }): Promise<{ id: string } | null>;
}

export type MemoryTransportResult =
  | { status: "response"; response: unknown; supplierCost?: SupplierCostEvidence }
  | { status: "not_sent" }
  | { status: "unknown"; providerRequestId?: string };

export interface MemoryTaskRuntime {
  mode: "isolated_mock";
  compressionSettingsRevision?: number;
  // Caller resolves current consent, approved model, authoritative source
  // context and reviewed prices on every call. This method does no paid work.
  prepare(attribution: MemoryTaskAttribution): Promise<PreparedMemoryTask | null>;
  wallet: MemoryWalletPort;
  transport: {
    send(request: MemoryProviderRequest, attribution: MemoryTaskAttribution): Promise<MemoryTransportResult>;
    lookup?(attribution: MemoryTaskAttribution, providerRequestId: string | null): Promise<MemoryTransportResult>;
  };
  // The application validates the operation and authorizes the source again.
  // The opaque result is deduplicated by job ID in application storage.
  recordProposal?(attribution: MemoryTaskAttribution, proposal: unknown): Promise<string | null>;
  now?: () => number;
}

export interface MemoryTaskView {
  id: string;
  usageEventId: string;
  task: MemoryTaskInput["task"];
  provider: MemoryTaskInput["provider"];
  model: string;
  status: MemoryTaskStatus;
  reason: string | null;
  conversationId: string;
  branchId: string;
  messageId: string;
  sourceRevision: number;
  maximumSale: ExactPriceAmount | null;
  sale: ExactPriceAmount | null;
  proposalId: string | null;
  cancelRequested: boolean;
  createdAt: number;
  updatedAt: number;
}

interface TaskRow extends MemoryTaskAttribution {
  status: MemoryTaskStatus;
  reason: string | null;
  revision: number;
  authorizationId: string | null;
  authorizationJson: string | null;
  reservationId: string | null;
  reservationExpiresAt: number | null;
  quoteJson: string | null;
  requestDigest: string | null;
  dispatchDeadline: number | null;
  providerRequestId: string | null;
  measuredJson: string | null;
  settlementId: string | null;
  proposalId: string | null;
  proposalDigest: string | null;
  cancelRequested: 0 | 1;
  createdAt: number;
  updatedAt: number;
}

const columns = `id AS jobId,account_id AS accountId,usage_event_id AS usageEventId,task,provider,model,
  conversation_id AS conversationId,branch_id AS branchId,message_id AS messageId,source_revision AS sourceRevision,
  status,reason,revision,authorization_id AS authorizationId,authorization_json AS authorizationJson,reservation_id AS reservationId,
  reservation_expires_at AS reservationExpiresAt,quote_json AS quoteJson,request_digest AS requestDigest,
  dispatch_deadline AS dispatchDeadline,provider_request_id AS providerRequestId,measured_json AS measuredJson,
  settlement_id AS settlementId,proposal_id AS proposalId,proposal_digest AS proposalDigest,
  cancel_requested AS cancelRequested,created_at AS createdAt,updated_at AS updatedAt`;
const encoder = new TextEncoder();
const key = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:/-]{1,128}$/u.test(value);
const clock = (runtime: MemoryTaskRuntime) => runtime.now?.() ?? Date.now();
const isMock = (runtime: MemoryTaskRuntime | null): runtime is MemoryTaskRuntime => runtime?.mode === "isolated_mock";
const dispatchTimeoutMs = 60_000;

async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function attribution(row: MemoryTaskAttribution): MemoryTaskAttribution {
  const { accountId, jobId, usageEventId, task, provider, model, conversationId, branchId, messageId, sourceRevision } = row;
  return { accountId, jobId, usageEventId, task, provider, model, conversationId, branchId, messageId, sourceRevision };
}

function parse<T>(raw: string | null) {
  return raw === null ? null : JSON.parse(raw) as T;
}

function view(row: TaskRow): MemoryTaskView {
  const { jobId, usageEventId, task, provider, model, status, reason, conversationId, branchId, messageId, sourceRevision,
    proposalId, createdAt, updatedAt } = row;
  return { id: jobId, usageEventId, task, provider, model, status, reason, conversationId, branchId, messageId, sourceRevision,
    maximumSale: parse<MemoryTaskQuote>(row.quoteJson)?.maximumSale ?? null,
    sale: row.settlementId ? parse<MeasuredMemoryTask>(row.measuredJson)?.sale ?? null : null,
    proposalId, cancelRequested: row.cancelRequested === 1, createdAt, updatedAt };
}

// Background work accepts the same durably qualified owners as the wallet.
const sourceOwnerAuthority = walletOwnerEligible("c.user_id");
const sourceAuthority = `SELECT 1 FROM conversations c
  JOIN chat_history_branch_messages b ON b.conversation_id=c.id AND b.branch_id=?3 AND b.message_id=?4
  JOIN chat_messages m ON m.conversation_id=c.id AND m.id=b.message_id AND m.role='user'
  WHERE c.user_id=?1 AND c.id=?2 AND c.active_branch_id=?3 AND c.revision=?5
  AND c.deleted_at IS NULL AND c.archived_at IS NULL AND ${sourceOwnerAuthority}
  AND (coalesce(c.role_ref,c.role_key) IN ('${builtinRoleRefs.join("','")}') OR EXISTS(
    SELECT 1 FROM ds_roles r WHERE r.user_id=c.user_id AND r.id=c.role_ref AND r.status='active'))
  AND NOT EXISTS(SELECT 1 FROM ds_deepseek_source_messages h WHERE h.native_message_id=m.id)
  AND NOT EXISTS(SELECT 1 FROM ds_deepseek_source_sessions h WHERE h.conversation_id=c.id)
  AND NOT EXISTS(SELECT 1 FROM ds_history_retrieval_boundaries p WHERE p.user_id=c.user_id
    AND ((p.scope='profile' AND p.scope_key='') OR (p.scope='role' AND p.scope_key=coalesce(c.role_ref,c.role_key))
      OR (p.scope='conversation' AND p.scope_key=c.id)) AND julianday(m.created_at)<=julianday(p.through))
  AND NOT EXISTS(SELECT 1 FROM ds_profile_memory_settings p WHERE p.user_id=c.user_id AND p.automation_blocked_until>0
    AND julianday(m.created_at)<=julianday(p.automation_blocked_until-2592000,'unixepoch'))
  AND NOT EXISTS(SELECT 1 FROM ds_role_memories r WHERE r.user_id=c.user_id AND r.role_ref=coalesce(c.role_ref,c.role_key)
    AND r.deleted_at IS NOT NULL AND julianday(m.created_at)<=julianday(r.deleted_at))
  AND NOT EXISTS(SELECT 1 FROM ds_role_memory_clear_tokens t WHERE t.user_id=c.user_id AND t.role_ref=coalesce(c.role_ref,c.role_key)
    AND t.consumed=1 AND t.count>0 AND julianday(m.created_at)<=julianday(t.expires_at,'unixepoch'))
  AND NOT EXISTS(SELECT 1 FROM ds_conversation_memories d WHERE d.user_id=c.user_id AND d.conversation_id=c.id
    AND d.deleted_at IS NOT NULL AND julianday(m.created_at)<=julianday(d.deleted_at))`;

function sourceParameters(source: MemoryTaskInput) {
  return [source.accountId, source.conversationId, source.branchId, source.messageId, source.sourceRevision] as const;
}

async function sourceAvailable(db: D1Database, source: MemoryTaskInput) {
  return Boolean(await db.prepare(sourceAuthority).bind(...sourceParameters(source)).first());
}

export interface UnbilledMemoryExecution {
  actor: EligibilityActor;
  scope: FreeScope | null;
  model: ResolvedModel;
  request: MemoryProviderRequest;
  tokenHold: number;
  enforceOpenAiBudget?: boolean;
  recheck: () => Promise<boolean>;
  recheckAfterDispatch?: () => Promise<boolean>;
  record: (task: MemoryTaskAttribution, proposal: unknown) => Promise<string | null>;
  wallet?: AutomaticMemoryFunding;
  platformStaff?: boolean;
  paidBackground?: boolean;
}

export interface AutomaticMemoryFunding {
  env: WalletSpendingEnvironment;
  supplierStock(model: ResolvedModel, caps: readonly CallSaleCap[]): Promise<SupplierStock | null>;
}

export async function runUnbilledMemoryTask(db: D1Database, input: MemoryTaskInput, execution: UnbilledMemoryExecution) {
  const { actor, scope, model, request, tokenHold, recheck, record, wallet, platformStaff } = execution;
  if (input.accountId !== actor.userId || model.provider !== input.provider || model.externalId !== input.model
    || request.model !== input.model || request.provider !== input.provider
    || !await sourceAvailable(db, input) || !await recheck()) return null;
  const jobId = await digest([input.accountId, input.task, input.conversationId, input.branchId, input.messageId]);
  const usageEventId = "memory:" + jobId;
  const now = Date.now();
  const task = { ...input, jobId, usageEventId };
  await db.prepare(`INSERT OR IGNORE INTO ds_intelligent_memory_tasks(
    id,account_id,usage_event_id,task,provider,model,conversation_id,branch_id,message_id,source_revision,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ` + guardedSource(12)).bind(jobId, input.accountId, usageEventId, input.task,
    input.provider, input.model, input.conversationId, input.branchId, input.messageId, input.sourceRevision, now, now,
    ...sourceParameters(input)).run();
  // An append advances the conversation revision without changing this message's task or usage event.
  const claimed = await db.prepare(`UPDATE ds_intelligent_memory_tasks SET status='dispatched',
    revision=revision+1,updated_at=?1,source_revision=?6,reason=NULL
    WHERE id=?2 AND account_id=?3 AND provider=?4 AND model=?5
    AND (source_revision=?6 OR (source_revision<?6 AND (task IN ('extract','interpret') OR (task='compress'
      AND NOT EXISTS (SELECT 1 FROM ds_supplier_calls WHERE id='hidden:'||ds_intelligent_memory_tasks.id)))))
    AND (status IN ('pending','authorization_required') OR (status='canceled' AND task='compress' AND reason='source_unavailable'
      AND NOT EXISTS (SELECT 1 FROM ds_supplier_calls WHERE id='hidden:'||ds_intelligent_memory_tasks.id)))
    AND cancel_requested=0 AND reservation_id IS NULL
    AND ` + guardedSource(6) + " RETURNING id")
    .bind(now, jobId, actor.userId, model.provider, model.externalId, input.sourceRevision, ...sourceParameters(input)).first();
  if (!claimed) return getMemoryTask(db, actor.userId, jobId);
  const update = (status: MemoryTaskStatus, reason: string | null, providerRequestId: string | null = null, proposalId: string | null = null) =>
    db.prepare(`UPDATE ds_intelligent_memory_tasks SET status=CASE WHEN cancel_requested=1 THEN 'canceled' ELSE ? END,
      reason=?,provider_request_id=?,proposal_id=?,revision=revision+1,updated_at=?
      WHERE id=? AND account_id=? AND status='dispatched'`)
      .bind(status, reason, providerRequestId, proposalId, Date.now(), jobId, actor.userId).run();
  const callId = "hidden:" + jobId;
  const explicitThinking = model.provider === "deepseek" && request.body.thinking ? "off" : "default";
  const generation = request.body.generationConfig as { maxOutputTokens?: number } | undefined;
  const output = request.body.max_tokens ?? request.body.max_output_tokens ?? generation?.maxOutputTokens;
  const outputTokens = typeof output === "number" && Number.isSafeInteger(output) && output > 0 ? output : undefined;
  const saleCaps = outputTokens === undefined ? undefined : modelSaleCaps(model, {
    inputCeiling: Math.min(tokenHold, createContextBudget(model, { outputTokens }).inputCeiling), outputTokens,
  });
  const call = { id: callId, accountId: actor.userId, sourceId: usageEventId, requestId: jobId,
    provider: model.provider, model: model.externalId, activity: input.task, thinking: explicitThinking };
  const signal = AbortSignal.timeout(120_000);
  const current = async (check = recheck) => await check().catch(() => false)
    && (await readTask(db, actor.userId, jobId))?.cancelRequested === 0
    && (!platformStaff || Boolean(await db.prepare(`SELECT 1 WHERE ${taskActorSql(actor)} AND ${staffGeneration}`)
      .bind(actor.tokenDigest, Math.floor(Date.now() / 1000), actor.userId).first()));
  const admission = (walletClaim = false) => ({
    select: "SELECT 1 WHERE " + taskActorSql(actor) + (platformStaff ? " AND " + staffGeneration : "")
      + " AND EXISTS(SELECT 1 FROM ds_intelligent_memory_tasks WHERE id=?4 AND account_id=?3"
      + " AND status='dispatched' AND cancel_requested=0) AND " + guardedSource(4, walletClaim),
    bindings: [actor.tokenDigest, Math.floor(Date.now() / 1000), actor.userId, jobId, ...sourceParameters(input)],
  });
  let unbilled = false;
  let walletHold: WalletSupplierReservation | undefined;
  let openAiPriceVersion: string | undefined;
  let project: Awaited<ReturnType<typeof dispatchOpenAiBudget>> | undefined;
  try {
    if (!execution.paidBackground && (!scope || model.provider === "deepseek" && model.externalId === "deepseek-flash")) {
      try {
        await reserveUnbilledUsage(db, actor, { activity: input.task === "compress" ? "compression" : "memory",
          provider: model.provider, model: model.externalId, key: jobId, eventId: usageEventId, tokenHold, scope });
        unbilled = true;
      } catch (error) {
        if (!wallet || !(error instanceof GenerationError) || error.code !== "FREE_MONTHLY_LIMIT") throw error;
      }
    }
    if (!await current()) {
      if (unbilled) await finishUnbilledUsage(db, usageEventId, "released");
      await update("canceled", "source_unavailable");
      return getMemoryTask(db, actor.userId, jobId);
    }
    if (unbilled) {
      if ((platformStaff || execution.enforceOpenAiBudget) && model.provider === "openai") {
        if (outputTokens === undefined || !saleCaps?.length) throw new GenerationError("OPENAI_CONTEXT_LIMIT", 400);
        const reserved = await reserveOpenAiBudget(db, actor, { requestId: jobId, externalModelId: model.externalId,
          inputTokenBound: tokenHold - outputTokens, outputTokenCap: outputTokens, purpose: "chat" });
        openAiPriceVersion = reserved.priceVersion;
      }
      const started = await beginSupplierCall(db, { ...call, admission: admission(),
        funding: platformStaff ? "platform_sponsored" : scope ? "free" : "unbilled", saleCaps,
        priceVersionId: openAiPriceVersion, reservationId: openAiPriceVersion ? jobId : undefined });
      if (!started) throw new GenerationError("SESSION_INVALID", 401);
      try {
        signal.throwIfAborted();
        if (!await current()) throw new GenerationError("SESSION_INVALID", 401);
        if (openAiPriceVersion) project = await dispatchOpenAiBudget(db, actor, jobId, model);
      } catch (error) {
        await finishSupplierCall(db, callId, { status: "failed", incomplete: true, notDispatched: true });
        throw error;
      }
    } else {
      // The wallet-only background adapter has no project-bound GPT dispatch.
      if (execution.enforceOpenAiBudget && model.provider === "openai")
        throw new GenerationError("OPENAI_DISPATCH_UNAVAILABLE", 409);
      if (!wallet || !saleCaps?.length) throw new GenerationError("WALLET_AUTHORIZATION_REQUIRED", 403);
      const policy = await readWalletSpendingPolicy(db, actor, wallet.env);
      if (!policy?.automatic) throw new GenerationError("WALLET_AUTHORIZATION_REQUIRED", 403);
      const supplierStock = await wallet.supplierStock(model, saleCaps);
      if (!supplierStock) throw new GenerationError("DEEPSEEK_BALANCE_UNAVAILABLE", 503);
      const started = await beginAuthorizedWalletSupplierCall(db, actor, call, saleCaps, {
        env: wallet.env, policy, signal, giftEligible: !execution.paidBackground && explicitThinking === "off",
        automatic: true, supplierStock, recheck: () => current(), admission: admission(true),
      });
      if (started.status !== "dispatched") throw walletDispatchError(started.status);
      walletHold = started.reservation;
    }
  } catch (error) {
    if (openAiPriceVersion) await finishOpenAiBudget(db, jobId, null, true);
    if (unbilled) await finishUnbilledUsage(db, usageEventId, "released");
    const supplierDenied = error instanceof SupplierDispatchDenied;
    await update(supplierDenied ? "failed" : "authorization_required",
      supplierDenied || error instanceof GenerationError ? error.code : "usage_unavailable");
    return getMemoryTask(db, actor.userId, jobId);
  }
  let response: Response;
  try {
    response = await fetch(request.endpoint, { method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/json",
        ...(model.provider === "google" ? { "x-goog-api-key": model.apiKey } : { Authorization: "Bearer " + model.apiKey }),
        ...(project ? { "OpenAI-Organization": project.organizationId, "OpenAI-Project": project.projectId } : {}) },
      body: JSON.stringify(request.body), signal });
  } catch {
    if (project) await finishOpenAiBudget(db, jobId, null);
    if (walletHold) await finishWalletSupplierCall(db, walletHold, { status: "failed" });
    else {
      await finishSupplierCall(db, callId, { status: "failed" });
      await finishUnbilledUsage(db, usageEventId, "reconciliation_required");
    }
    await update("reconciliation_required", "dispatch_unknown");
    return getMemoryTask(db, actor.userId, jobId);
  }
  const body = response.ok ? await readJsonObject(response, 2_000_000).catch(() => null) : null;
  if (!response.ok) await response.body?.cancel().catch(() => undefined);
  const parsed = parseMemoryProviderResponse(model.provider, body, "unbilled");
  parsed.providerRequestId = supplierIdentifier(parsed.providerRequestId, [model.apiKey])
    ?? supplierIdentifier(response.headers.get("x-request-id"), [model.apiKey]);
  const raw = body?.[model.provider === "google" ? "usageMetadata" : "usage"];
  const snapshot = raw ? modelUsageSnapshot(raw) : undefined;
  const normalized = normalizeModelUsage(model.provider, snapshot);
  const result = { ...normalized, status: response.ok ? "completed" as const : "failed" as const,
    incomplete: normalized.incomplete || Boolean(walletHold && !parsed.usage),
    rawUsage: snapshot, requestId: parsed.providerRequestId,
    actualModel: supplierIdentifier(parsed.providerModel, [model.apiKey]),
    serviceTier: parsed.serviceTier,
    standardTier: model.provider === "openai" ? parsed.serviceTier === "default" || parsed.serviceTier === "standard" : undefined };
  const settled = walletHold ? await finishWalletSupplierCall(db, walletHold, result) : null;
  if (!walletHold) await finishSupplierCall(db, callId, result);
  const usage = parsed.usage;
  if (project) await finishOpenAiBudget(db, jobId, usage && {
    upstreamId: parsed.providerRequestId, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens ?? null, cacheWriteTokens: usage.cacheWriteTokens,
    thinkingTokens: usage.reasoningTokens ?? null, openAiStandardTier: result.standardTier,
  });
  if (!usage) {
    const rejected = response.status >= 400 && response.status < 500;
    if (unbilled) await finishUnbilledUsage(db, usageEventId, rejected ? "released" : "reconciliation_required",
      { supplierRequestId: parsed.providerRequestId, tokens: normalized.tokens ?? undefined });
    await update(rejected && !walletHold ? "failed" : "reconciliation_required", rejected ? "provider_rejected" : "usage_unconfirmed",
      parsed.providerRequestId);
    return getMemoryTask(db, actor.userId, jobId);
  }
  const cached = model.provider === "google"
    ? normalized.meters.find(item => item.meter === "cached_input")?.units : usage.cachedInputTokens;
  const meters = [
    ["input", usage.inputTokens], ["cached_input", cached], ["cache_write", usage.cacheWriteTokens],
    ["output", usage.outputTokens], ["reasoning", usage.reasoningTokens],
  ].flatMap(([meter, units]) => units === undefined ? [] : [{ meter: { meter, unit: "token" }, units: String(units) }]);
  if (unbilled) await finishUnbilledUsage(db, usageEventId, "settled", { tokens: usage.inputTokens + usage.outputTokens,
    usage: meters, supplierRequestId: parsed.providerRequestId });
  const recordedSettlement = settled && await db.prepare(`UPDATE ds_intelligent_memory_tasks
    SET settlement_id=?1,revision=revision+1,updated_at=?2
    WHERE id=?3 AND account_id=?4 AND status='dispatched' AND settlement_id IS NULL
      AND EXISTS(SELECT 1 FROM ds_wallet_call_settlements s JOIN ds_wallet_holds h ON h.id=s.hold_id
        WHERE s.posting_id=?1 AND s.call_id=?5 AND h.user_id=?4)
    RETURNING id`).bind(settled.id, Date.now(), jobId, actor.userId, callId).first();
  const reconciliationRequired = Boolean(walletHold && !recordedSettlement);
  const proposalId = !reconciliationRequired && parsed.proposal && await current(execution.recheckAfterDispatch)
    ? await record(task, parsed.proposal).catch(() => null) : null;
  await update(reconciliationRequired ? "reconciliation_required" : "completed",
    reconciliationRequired ? "usage_unconfirmed" : proposalId ? "proposal_recorded" : "no_proposal", parsed.providerRequestId, proposalId);
  return getMemoryTask(db, actor.userId, jobId);
}

export async function cancelUnbilledMemoryTask(db: D1Database, accountId: string, jobId: string) {
  const row = await db.prepare(`UPDATE ds_intelligent_memory_tasks SET cancel_requested=1,
    status=CASE WHEN status='dispatched' THEN status ELSE 'canceled' END,revision=revision+1,updated_at=?
    WHERE id=? AND account_id=? AND status IN ('pending','authorization_required','dispatched') AND reservation_id IS NULL
    RETURNING status`).bind(Date.now(), jobId, accountId).first<MemoryTaskStatus>("status");
  return row ?? undefined;
}

function readTask(db: D1Database, accountId: string, jobId: string) {
  return db.prepare("SELECT " + columns + " FROM ds_intelligent_memory_tasks WHERE account_id=? AND id=?")
    .bind(accountId, jobId).first<TaskRow>();
}

export async function getMemoryTask(db: D1Database, accountId: string, jobId: string) {
  const row = await readTask(db, accountId, jobId);
  return row ? view(row) : null;
}

export async function listMemoryTasks(db: D1Database, accountId: string) {
  const { results } = await db.prepare("SELECT " + columns
    + " FROM ds_intelligent_memory_tasks WHERE account_id=? ORDER BY created_at DESC,id DESC LIMIT 30")
    .bind(accountId).all<TaskRow>();
  return results.map(view);
}

function guardedSource(offset: number, walletClaim = false) {
  // The funded dispatch compare-and-set already contains walletOwnerEligible.
  // Avoid nesting that predicate twice in the same SQLite statement.
  const predicate = walletClaim ? sourceAuthority.replace(sourceOwnerAuthority, "1") : sourceAuthority;
  return "EXISTS(" + predicate.replace(/\?([1-5])/gu, (_, slot: string) => "?" + (offset + Number(slot))) + ")";
}

async function change(
  db: D1Database, row: TaskRow, at: number, set: string, params: readonly (string | number | null)[], guard = false,
  compressionSettingsRevision?: number,
) {
  const condition = guard ? " AND " + guardedSource(params.length + 5) : "";
  const compression = guard && row.task === "compress";
  const authorizedCompression = compression ? " AND EXISTS(SELECT 1 FROM ds_context_compression_settings c"
    + " WHERE c.user_id=ds_intelligent_memory_tasks.account_id AND c.revision=? AND c.enabled=1 AND c.authorized=1)" : "";
  return db.prepare("UPDATE ds_intelligent_memory_tasks SET " + set + ",revision=revision+1,updated_at=?"
    + " WHERE account_id=? AND id=? AND revision=? AND status=?" + condition + authorizedCompression + " RETURNING " + columns)
    .bind(...params, at, row.accountId, row.jobId, row.revision, row.status, ...(guard ? sourceParameters(row) : []),
      ...(compression ? [compressionSettingsRevision ?? null] : [])).first<TaskRow>();
}

type Admission = { status: "ready"; prepared: PreparedMemoryTask; wallet: MemoryWalletAdmission; requestDigest: string }
  | { status: "authorization_required" | "price_unknown" | "budget_insufficient" | "model_unavailable" };

function fitsAuthorizedBudget(quote: MemoryTaskQuote, authorization: MemoryTaskAuthorization) {
  const { dailyLimitMicros, periodLimitMicros, dailyLimitMinorUnits, periodLimitMinorUnits, singleLimitMicros } = authorization;
  if (singleLimitMicros !== undefined && (quote.maximumSale.currency.code !== "USD"
    || !memorySaleWithin(quote.maximumSale, singleLimitMicros, 10_000n))) return false;
  if (dailyLimitMicros !== undefined || periodLimitMicros !== undefined) {
    return quote.maximumSale.currency.code === "USD" && dailyLimitMicros !== undefined && periodLimitMicros !== undefined
      && memorySaleWithin(quote.maximumSale, dailyLimitMicros, 10_000n)
      && memorySaleWithin(quote.maximumSale, periodLimitMicros, 10_000n);
  }
  if (dailyLimitMinorUnits === undefined && periodLimitMinorUnits === undefined) return true;
  return dailyLimitMinorUnits !== undefined && periodLimitMinorUnits !== undefined
    && memorySaleWithin(quote.maximumSale, dailyLimitMinorUnits) && memorySaleWithin(quote.maximumSale, periodLimitMinorUnits);
}

async function admission(runtime: MemoryTaskRuntime, task: MemoryTaskAttribution): Promise<Admission> {
  const at = clock(runtime);
  const prepared = await runtime.prepare(attribution(task)).catch(() => null);
  if (!prepared || !key(prepared.authorization.id) || !Number.isSafeInteger(prepared.authorization.expiresAt)
    || prepared.authorization.expiresAt <= at) return { status: "authorization_required" };
  if (!supportsMemoryProviderModel(task.provider, task.model)
    || prepared.request.provider !== task.provider || prepared.request.model !== task.model) return { status: "model_unavailable" };
  const quote = quoteMemoryTask(attribution(task), prepared.caps, prepared.versions, prepared.authorization.currency, at);
  if (!quote) return { status: "price_unknown" };
  if (!fitsAuthorizedBudget(quote, prepared.authorization)) return { status: "budget_insufficient" };
  const requestDigest = await digest(prepared.request);
  const wallet = { quote, authorization: prepared.authorization, idempotencyKey: task.jobId };
  return { status: "ready", prepared, wallet, requestDigest };
}

export async function stageMemoryTask(db: D1Database, input: MemoryTaskInput, runtime: MemoryTaskRuntime | null) {
  if (!isMock(runtime) || ![input.accountId, input.conversationId, input.branchId, input.messageId, input.model].every(key)
    || input.task === "embedding" || input.task === "rerank" || !Number.isSafeInteger(input.sourceRevision) || input.sourceRevision < 1) return null;
  const jobId = await digest([input.accountId, input.task, input.conversationId, input.branchId, input.messageId]);
  const existing = await readTask(db, input.accountId, jobId);
  if (existing) return existing.provider === input.provider && existing.model === input.model ? view(existing) : null;
  if (!await sourceAvailable(db, input)) return null;
  const task = {...input, jobId, usageEventId: "memory:" + jobId };
  const ready = await admission(runtime, task);
  if (ready.status !== "ready" || !await runtime.wallet.canReserve(ready.wallet).catch(() => false)) return null;
  const now = clock(runtime);
  const nowValid = now < Math.min(ready.wallet.quote.validUntil, ready.prepared.authorization.expiresAt);
  if (!nowValid || !await sourceAvailable(db, input)) return null;
  await db.prepare(`INSERT OR IGNORE INTO ds_intelligent_memory_tasks(
    id,account_id,usage_event_id,task,provider,model,conversation_id,branch_id,message_id,source_revision,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ` + guardedSource(12)).bind(jobId, input.accountId, task.usageEventId, input.task, input.provider, input.model,
    input.conversationId, input.branchId, input.messageId, input.sourceRevision, now, now, ...sourceParameters(input)).run();
  const row = await readTask(db, input.accountId, jobId);
  return row?.provider === input.provider && row.model === input.model ? view(row) : null;
}

function sameLockedPrice(a: MemoryTaskQuote, b: MemoryTaskQuote) {
  const comparable = (locked: MemoryTaskQuote) => locked.meters.map(({ quote, ...meter }) => {
    const { quotedAt: _, ...tariff } = quote;
    return { ...meter, tariff };
  });
  return JSON.stringify(comparable(a)) === JSON.stringify(comparable(b));
}

async function reserve(db: D1Database, row: TaskRow, runtime: MemoryTaskRuntime, ready: Extract<Admission, {status: "ready"}>) {
  const outcome = await runtime.wallet.reserve(ready.wallet).catch(() => ({ status: "wallet_unavailable" } as const));
  const at = clock(runtime);
  if (outcome.status !== "reserved") {
    await change(db, row, at, "status='authorization_required',reason=?", [outcome.status]);
    return null;
  }
  const { reservation } = outcome;
  if (!key(reservation.id) || !Number.isSafeInteger(reservation.expiresAt) || reservation.expiresAt <= at) {
    await change(db, row, at, "status='reconciliation_required',reason='reservation_unknown'", []);
    return null;
  }
  const next = await change(db, row, at, `status='budget_reserved',reason=NULL,authorization_id=?,authorization_json=?,reservation_id=?,
    reservation_expires_at=?,quote_json=?,request_digest=?`,
  [ready.prepared.authorization.id, JSON.stringify(ready.prepared.authorization), reservation.id,
    reservation.expiresAt, JSON.stringify(ready.wallet.quote), ready.requestDigest]);
  if (!next) {
    const latest = await readTask(db, row.accountId, row.jobId);
    if (latest && (latest.status === "canceled" || latest.reason === "reservation_release_pending")) {
      await finishRelease(db, latest, runtime, reservation.id);
    }
  }
  return next;
}

function release(row: TaskRow, runtime: MemoryTaskRuntime, reservationId = row.reservationId) {
  return runtime.wallet.release({ attribution: attribution(row), reservationId, idempotencyKey: row.jobId + ":release" });
}

async function finishRelease(db: D1Database, row: TaskRow, runtime: MemoryTaskRuntime, reservationId = row.reservationId) {
  try {
    await release(row, runtime, reservationId);
    if (row.reason === "reservation_release_pending") {
      await change(db, row, clock(runtime), "status=?,reason='reservation_released'",
        [row.cancelRequested ? "canceled" : "failed"]);
    }
  } catch {
    if (row.status !== "reconciliation_required") {
      await change(db, row, clock(runtime), "status='reconciliation_required',reason='reservation_release_pending'", []);
    }
  }
}

async function cancelBeforeDispatch(db: D1Database, row: TaskRow, runtime: MemoryTaskRuntime, reason: string) {
  const canceled = await change(db, row, clock(runtime), "status='canceled',reason=?,cancel_requested=1,request_digest=NULL", [reason]);
  if (canceled) await finishRelease(db, canceled, runtime);
}

async function settle(db: D1Database, row: TaskRow, runtime: MemoryTaskRuntime) {
  if (row.settlementId) return row;
  const measured = parse<MeasuredMemoryTask>(row.measuredJson);
  if (!measured || !row.reservationId) return null;
  const receipt = await runtime.wallet.settle({
    usage: measured, reservationId: row.reservationId, idempotencyKey: row.jobId + ":settle",
  }).catch(() => null);
  if (!receipt || !key(receipt.id)) return null;
  return change(db, row, clock(runtime), "settlement_id=?,reason='proposal_pending'", [receipt.id]);
}

async function finishPaidResult(db: D1Database, row: TaskRow, runtime: MemoryTaskRuntime, proposal?: unknown) {
  const settled = await settle(db, row, runtime);
  if (!settled) return;
  let proposalId = null;
  let reason = "no_proposal";
  if (settled.cancelRequested) {
    reason = "canceled_after_dispatch";
  } else if (settled.proposalDigest) {
    const consent = await runtime.prepare(attribution(settled)).catch(() => null);
    if (consent?.authorization.id !== settled.authorizationId || consent.authorization.expiresAt <= clock(runtime)
      || !await sourceAvailable(db, settled)) {
      reason = "proposal_source_unavailable";
    } else if (!proposal || !runtime.recordProposal || await digest(proposal) !== settled.proposalDigest) {
      await change(db, settled, clock(runtime), "reason='proposal_recovery_required'", []);
      return;
    } else {
      // Settlement is already durable. A failed proposal write never replays the
      // supplier dispatch, and the application uses the stable job to dedupe.
      const recorded = await runtime.recordProposal(attribution(settled), proposal).catch(() => undefined);
      if (recorded === undefined) {
        await change(db, settled, clock(runtime), "reason='proposal_recovery_required'", []);
        return;
      }
      proposalId = key(recorded) ? recorded : null;
      reason = proposalId ? "proposal_recorded" : "proposal_rejected";
    }
  }
  await change(db, settled, clock(runtime), "status='completed',reason=?,proposal_id=?,request_digest=NULL,proposal_digest=NULL",
    [reason, proposalId]);
}

async function recordOutcome(db: D1Database, row: TaskRow, runtime: MemoryTaskRuntime, result: MemoryTransportResult) {
  const current = await readTask(db, row.accountId, row.jobId);
  if (!current || (current.status !== "dispatched" && current.status !== "reconciliation_required") || current.measuredJson) return;
  if (result.status === "not_sent") {
    if (current.providerRequestId) return;
    const failed = await change(db, current, clock(runtime), "status=?,reason='provider_not_sent',request_digest=NULL",
      [current.cancelRequested ? "canceled" : "failed"]);
    if (failed) await finishRelease(db, failed, runtime);
    return;
  }
  if (result.status === "unknown") {
    const requestId = key(result.providerRequestId) ? result.providerRequestId : null;
    await change(db, current, clock(runtime), "status='reconciliation_required',reason='dispatch_unknown',provider_request_id=coalesce(provider_request_id,?)",
      [requestId]);
    return;
  }
  const raw = parseMemoryProviderResponse(current.provider, result.response);
  const requestId = key(raw.providerRequestId) ? raw.providerRequestId : null;
  const quote = parse<MemoryTaskQuote>(current.quoteJson);
  const cost = result.supplierCost ?? { status: "unconfirmed", supplierRequestId: requestId } as const;
  const supplierMatched = cost.supplierRequestId === requestId;
  const measurement = quote && raw.usage && requestId && raw.providerModel === current.model && supplierMatched
    && (!current.providerRequestId || current.providerRequestId === requestId) ? measureMemoryTask(quote, raw.usage, cost) : null;
  if (!measurement) {
    await change(db, current, clock(runtime), "status='reconciliation_required',reason='usage_unconfirmed',provider_request_id=coalesce(provider_request_id,?)",
      [requestId]);
    return;
  }
  const recorded = await change(db, current, clock(runtime), `status='reconciliation_required',reason='settlement_pending',
    provider_request_id=?,measured_json=?,proposal_digest=?`,
  [requestId, JSON.stringify(measurement), raw.proposal && runtime.recordProposal ? await digest(raw.proposal) : null]);
  if (recorded) await finishPaidResult(db, recorded, runtime, raw.proposal);
}

export async function runMemoryTask(db: D1Database, accountId: string, jobId: string, runtime: MemoryTaskRuntime | null) {
  let row = await readTask(db, accountId, jobId);
  if (!row) return null;
  if (!isMock(runtime)) return view(row);
  if (row.status === "dispatched" || row.status === "reconciliation_required") {
    return reconcileMemoryTask(db, accountId, jobId, runtime);
  }
  if (row.status === "canceled" || row.status === "failed") {
    await finishRelease(db, row, runtime);
    return getMemoryTask(db, accountId, jobId);
  }
  if (row.status === "completed") return view(row);
  const result = () => getMemoryTask(db, accountId, jobId);
  if (!await sourceAvailable(db, row)) {
    await cancelBeforeDispatch(db, row, runtime, "source_unavailable");
    return result();
  }
  let ready = await admission(runtime, row);
  if (row.status !== "budget_reserved") {
    if (ready.status !== "ready") {
      await change(db, row, clock(runtime), "status='authorization_required',reason=?", [ready.status]);
      return result();
    }
    row = await reserve(db, row, runtime, ready);
    if (!row) return result();
  }
  const walletReady = ready.status === "ready" && await runtime.wallet.canReserve(ready.wallet).catch(() => false);
  if (walletReady) ready = await admission(runtime, row);
  const locked = parse<MemoryTaskQuote>(row.quoteJson);
  const auth = parse<MemoryTaskAuthorization>(row.authorizationJson);
  let at = clock(runtime);
  if (!walletReady || ready.status !== "ready" || !locked || !row.reservationExpiresAt || row.reservationExpiresAt <= at || locked.validUntil <= at
    || !auth || row.authorizationId !== ready.prepared.authorization.id || !sameLockedPrice(locked, ready.wallet.quote)
    || auth.dailyLimitMinorUnits !== ready.prepared.authorization.dailyLimitMinorUnits
    || auth.periodLimitMinorUnits !== ready.prepared.authorization.periodLimitMinorUnits
    || auth.dailyLimitMicros !== ready.prepared.authorization.dailyLimitMicros
    || auth.periodLimitMicros !== ready.prepared.authorization.periodLimitMicros
    || auth.singleLimitMicros !== ready.prepared.authorization.singleLimitMicros
    || row.requestDigest !== ready.requestDigest) {
    const reason = ready.status !== "ready" ? ready.status : walletReady ? "dispatch_authorization_changed" : "budget_insufficient";
    await cancelBeforeDispatch(db, row, runtime, reason);
    return result();
  }
  at = clock(runtime);
  if (Math.min(locked.validUntil, row.reservationExpiresAt, ready.prepared.authorization.expiresAt) <= at) {
    await cancelBeforeDispatch(db, row, runtime, "dispatch_authorization_changed");
    return result();
  }
  const active = await change(db, row, at, "status='dispatched',dispatch_deadline=?", [at + dispatchTimeoutMs], true,
    runtime.compressionSettingsRevision);
  if (!active) {
    const latest = await readTask(db, accountId, jobId);
    if (latest?.revision === row.revision) await cancelBeforeDispatch(db, latest, runtime, "source_unavailable");
    return result();
  }
  const response = await runtime.transport.send(ready.prepared.request, attribution(active)).catch(() => ({ status: "unknown" }) as const);
  await recordOutcome(db, active, runtime, response);
  return result();
}

export async function cancelMemoryTask(db: D1Database, accountId: string, jobId: string, runtime: MemoryTaskRuntime | null) {
  const row = await readTask(db, accountId, jobId);
  if (!row) return null;
  if (row.status === "pending" || row.status === "authorization_required" || row.status === "budget_reserved"
    || row.reason === "reservation_unknown") {
    if (isMock(runtime)) await cancelBeforeDispatch(db, row, runtime, "user_canceled");
    else await change(db, row, Date.now(), "status='canceled',reason='user_canceled',cancel_requested=1,request_digest=NULL", []);
  } else if (row.status === "dispatched" || row.status === "reconciliation_required") {
    await change(db, row, isMock(runtime) ? clock(runtime) : Date.now(), "cancel_requested=1", []);
  } else if (isMock(runtime) && row.status === "canceled") {
    await finishRelease(db, row, runtime);
  }
  return getMemoryTask(db, accountId, jobId);
}

export async function reconcileMemoryTask(db: D1Database, accountId: string, jobId: string, runtime: MemoryTaskRuntime | null) {
  let row = await readTask(db, accountId, jobId);
  if (!row) return null;
  if (!isMock(runtime)) return view(row);
  if (row.status === "dispatched" && row.dispatchDeadline !== null && row.dispatchDeadline <= clock(runtime)) {
    const changed = await change(db, row, clock(runtime), "status='reconciliation_required',reason='dispatch_unknown'", []);
    if (!changed) return getMemoryTask(db, accountId, jobId);
    row = changed;
  }
  if (row.status !== "reconciliation_required") return view(row);
  if (row.reason === "reservation_release_pending") {
    await finishRelease(db, row, runtime);
  } else if (row.measuredJson) {
    let proposal: unknown;
    if (row.proposalDigest && !row.cancelRequested && runtime.transport.lookup) {
      const recovered = await runtime.transport.lookup(attribution(row), row.providerRequestId)
        .catch(() => ({ status: "unknown" }) as const);
      if (recovered.status === "response") {
        const raw = parseMemoryProviderResponse(row.provider, recovered.response);
        if (raw.providerRequestId === row.providerRequestId && raw.providerModel === row.model) proposal = raw.proposal;
      }
    }
    await finishPaidResult(db, row, runtime, proposal);
  } else if (row.reservationId && runtime.transport.lookup) {
    const result = await runtime.transport.lookup(attribution(row), row.providerRequestId).catch(() => ({ status: "unknown" }) as const);
    await recordOutcome(db, row, runtime, result);
  }
  return getMemoryTask(db, accountId, jobId);
}
