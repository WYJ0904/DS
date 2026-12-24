import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import { exactRatio } from "../contracts/ds-pricing";
import { saleQuoteHeader, type PublicSaleQuote } from "../contracts/ds-sale-quote";
import { voiceLimits } from "../contracts/ds-voice";
import type { ChatThinkingSelection } from "../contracts/task11-chat";
import { resolveChatThinking } from "../ds-chat/context";
import { canUseWalletGift } from "../ds-chat/paid";
import { GenerationError } from "../ds-chat/providers";
import { uuidPattern as requestIdPattern } from "../contracts/ds-history";
import type { ChatEnvironment } from "../ds-chat/routes";
import { createContextBudget } from "../ds-context/budget";
import { generationOutputTokens } from "../ds-context/generation-capacity";
import type { EligibilityActor } from "../ds-eligibility/store";
import { requireHistoryActor } from "../ds-history/auth";
import { resolveChatModel, type ResolvedModel } from "../ds-models/store";
import { issueUploadQuote } from "../ds-files/upload-quote";
import { runtimePaused } from "../ds-security/switches";
import { readWalletSpendingFunds, readWalletSpendingPolicy, type WalletSpendingEnvironment,
  type WalletSpendingPolicy } from "../ds-wallet/spending";
import { fundedAmountMicros } from "../ds-wallet/store";
import { formatWalletDebitCeiling } from "../ds-wallet/supplier-quote";
import type { MeteredToolOperation } from "../ds-tools/charging";
import { apiJson, methodNotAllowed, readJsonObject } from "../http";
import { priceScopeKey } from "./deepseek";
import { formatCnyAmount } from "./quote";
import { modelSaleCaps, narrowCallSale, voiceSaleCaps, prepareCallSale, type CallSaleCap, type PreparedCallSale } from "./usage-sale";
import { quoteWalletTools } from "./wallet-tool-quotes";

type Activity = "chat" | "voice_asr" | "voice_tts";
type ChatQuoteBounds = { inputCeiling: number; outputTokens: number; thinking?: ChatThinkingSelection };
type ClaimedConsumerQuote = PreparedCallSale & {
  chatBounds?: ChatQuoteBounds;
  chatHash?: string;
  walletTools?: Partial<Record<MeteredToolOperation, PreparedCallSale>>;
};
const unavailable = () => new GenerationError("PRICE_QUOTE_SCOPE_UNAVAILABLE", 409);
const invalid = () => new GenerationError("INVALID_REQUEST", 400);
const quoteLifetime = 5 * 60_000;

export function assertQuoteCaps(sale: PreparedCallSale, caps: readonly CallSaleCap[]) {
  if (!caps.length || caps.some(cap => {
    const key = priceScopeKey(cap.meter);
    const line = sale.lines.find(item => priceScopeKey(item.reference.meter) === key);
    return line?.units == null || BigInt(line.units) < BigInt(cap.units);
  })) throw new GenerationError("PRICE_QUOTE_CAP_CHANGED", 409);
}

function quoteLines(sale: PreparedCallSale, paid: boolean): PublicSaleQuote["lines"] {
  return sale.lines.flatMap(({ reference, units, amount }) => {
    if (units === null) return [];
    const line = { meter: reference.meter, maximumUnits: units, priceVersion: reference.priceVersion, fxVersion: reference.fxVersion };
    if (!paid) return [line];
    if (!amount || BigInt(units) === 0n) throw unavailable();
    const { numerator, denominator } = amount.minorUnits;
    const unitPriceYuan = formatCnyAmount({
      currency: amount.currency, minorUnits: exactRatio(BigInt(numerator), BigInt(denominator) * BigInt(units)),
    });
    return [{ ...line, unitPriceYuan, maximumAmount: formatCnyAmount(amount) }];
  });
}

export async function readConsumerQuote(db: D1Database, actor: EligibilityActor,
  request: Request, activity: Activity, requestId: string, modelId: string | null,
  walletRevision?: number, requireToolPayment = false, chatHash?: string) {
  const id = request.headers.get(saleQuoteHeader);
  if (id === null) return undefined;
  if (!requestIdPattern.test(id)) throw invalid();
  const where = `id=?4 AND account_id=?3 AND request_id=?5 AND activity=?6 AND model_id IS ?7
    AND expires_at>?8 AND claimed_at IS NULL AND ${activeDsActor}`;
  // Legacy isolated environments can still quote before the spending migration.
  // Production always checks the quote's payment purpose whenever the schema has it.
  const spending = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_wallet_spending_consent'").first();
  if (walletRevision !== undefined && !spending) throw unavailable();
  const purpose = spending ? " AND wallet_spending_revision IS ?9 AND (?10=0 OR json_type(sale_json,'$.walletTools')='object')" : "";
  const values = () => [actor.tokenDigest, unixTime(), actor.userId, id, requestId, activity, modelId, Date.now(),
    ...(spending ? [walletRevision ?? null, Number(requireToolPayment)] : [])];
  const stored = await db.prepare(`SELECT sale_json AS sale FROM ds_consumer_quotes WHERE ${where}${purpose}`).bind(...values()).first<string>("sale");
  if (!stored) throw new GenerationError("PRICE_QUOTE_EXPIRED", 409);
  const sale = JSON.parse(stored) as ClaimedConsumerQuote;
  if (sale.chatHash !== undefined && sale.chatHash !== chatHash) throw new GenerationError("PRICE_QUOTE_CAP_CHANGED", 409);
  return { sale, async claim(caps: readonly CallSaleCap[]) {
    assertQuoteCaps(sale, caps);
    const claimed = await db.prepare(`UPDATE ds_consumer_quotes SET claimed_at=?8 WHERE ${where}${purpose} RETURNING id`)
      .bind(...values()).first("id");
    if (!claimed) throw new GenerationError("PRICE_QUOTE_EXPIRED", 409);
    return sale;
  } };
}

export async function claimConsumerQuote(db: D1Database, actor: EligibilityActor,
  request: Request, activity: Activity, requestId: string, modelId: string | null, caps: readonly CallSaleCap[],
  walletRevision?: number) {
  const quote = await readConsumerQuote(db, actor, request, activity, requestId, modelId, walletRevision);
  return quote?.claim(caps);
}

async function affordableChatQuote(db: D1Database, actor: EligibilityActor, model: ResolvedModel,
  sale: PreparedCallSale, bounds: ChatQuoteBounds, policy: WalletSpendingPolicy) {
  const maximum = sale.maximum && fundedAmountMicros(sale.maximum);
  if (!maximum) throw unavailable();
  if (policy.unlimitedTestFunds) return { sale, bounds };
  const giftEligible = bounds.thinking !== undefined && canUseWalletGift(model, bounds.thinking, Boolean(policy.termsVersion));
  const balance = await readWalletSpendingFunds(db, actor, giftEligible);
  const remainingBudget = policy.budgetMicros === "0" ? null : BigInt(policy.budgetMicros) - BigInt(policy.committedMicros);
  const budgetLimits = remainingBudget !== null && remainingBudget <= balance;
  const available = budgetLimits ? remainingBudget : balance;
  const denied = () => new GenerationError(budgetLimits ? "WALLET_BUDGET_INSUFFICIENT" : "WALLET_BALANCE_INSUFFICIENT", 402);
  if (available <= 0n) throw denied();
  if (available >= BigInt(maximum)) return { sale, bounds };

  // Scale both quantities against the same rounded-up monetary ceiling. All
  // locked tariffs are linear in their units, so flooring cannot exceed funds.
  const affordableUnits = (units: number) => Number(BigInt(units) * available / BigInt(maximum));
  const affordable = {
    ...bounds, inputCeiling: affordableUnits(bounds.inputCeiling), outputTokens: affordableUnits(bounds.outputTokens),
  };
  if (affordable.inputCeiling < 1 || affordable.outputTokens < (model.provider === "openai" ? 16 : 1)) throw denied();
  const reduced = await narrowCallSale(db, sale, modelSaleCaps(model, affordable));
  const reducedMicros = reduced?.maximum && fundedAmountMicros(reduced.maximum);
  if (!reduced || !reducedMicros || BigInt(reducedMicros) > available) throw unavailable();
  return { sale: reduced, bounds: affordable };
}

interface ConsumerQuoteIssue {
  requestId: string;
  activity: Activity;
  modelId: string | null;
  policy: WalletSpendingPolicy | null;
  sale: PreparedCallSale;
  chatBounds?: ChatQuoteBounds;
  chatHash?: string;
  toolGroups?: Awaited<ReturnType<typeof quoteWalletTools>>;
  toolCallBounds?: Readonly<Partial<Record<MeteredToolOperation, number>>>;
  paymentSource?: PublicSaleQuote["paymentSource"];
}

async function issueConsumerQuote(db: D1Database, actor: EligibilityActor, input: ConsumerQuoteIssue) {
  const { quote, walletTools, expiresAt } = presentConsumerQuote(input);
  const { requestId, activity, modelId, policy, sale, chatBounds, chatHash } = input;
  const at = sale.quotedAt;
  const args = [actor.tokenDigest, unixTime(), actor.userId, quote.quoteId, requestId, activity, modelId,
    expiresAt, JSON.stringify({ ...sale, validUntil: expiresAt, chatBounds, chatHash, walletTools })] as const;
  const spending = policy || await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_wallet_spending_consent'").first();
  const revisionColumn = spending ? ",wallet_spending_revision" : "";
  const revisionValue = spending ? ",?10" : "";
  const revisionUpdate = spending ? ",wallet_spending_revision=excluded.wallet_spending_revision" : "";
  const replaceUnstartedReference = policy && activity === "chat" ? ` OR (
    ds_consumer_quotes.wallet_spending_revision IS NULL AND NOT EXISTS(
      SELECT 1 FROM ds_generation_events g WHERE g.id=ds_consumer_quotes.request_id))` : "";
  await db.prepare("DELETE FROM ds_consumer_quotes WHERE account_id=? AND expires_at<=?").bind(actor.userId, at).run();
  const inserted = await db.prepare(`INSERT INTO ds_consumer_quotes(id,account_id,request_id,activity,model_id,expires_at,sale_json${revisionColumn})
    SELECT ?4,?3,?5,?6,?7,?8,?9${revisionValue} WHERE ${activeDsActor}
    ON CONFLICT(account_id,activity,request_id) DO UPDATE SET id=excluded.id,model_id=excluded.model_id,
      expires_at=excluded.expires_at,sale_json=excluded.sale_json,claimed_at=NULL${revisionUpdate}
    WHERE ds_consumer_quotes.claimed_at IS NULL${replaceUnstartedReference}
    RETURNING id`).bind(...args, ...(spending ? [policy?.revision ?? null] : [])).first("id");
  if (!inserted) throw new GenerationError("PRICE_QUOTE_EXPIRED", 409);
  return apiJson(quote);
}

function presentConsumerQuote({ sale, policy, toolGroups, toolCallBounds, paymentSource }: ConsumerQuoteIssue) {
  if (!sale.maximum || toolGroups?.length === 0) throw unavailable();
  const expiresAt = Math.min(sale.validUntil, sale.quotedAt + quoteLifetime, ...(toolGroups ?? []).map(group => group.sale.validUntil));
  const remainingMicros = policy && policy.budgetMicros !== "0"
    ? BigInt(policy.budgetMicros) - BigInt(policy.committedMicros) : null;
  const remainingBudgetYuan = remainingMicros === null ? null : formatCnyAmount({
    currency: sale.maximum.currency, minorUnits: exactRatio(remainingMicros < 0n ? 0n : remainingMicros, 10_000n),
  });
  const walletTools = toolGroups ? Object.fromEntries(toolGroups.flatMap(group => group.operations.map(operation =>
    [operation, { ...group.sale, validUntil: expiresAt }]))) : undefined;
  const modelMicros = policy && toolCallBounds ? fundedAmountMicros(sale.maximum) : null;
  let operationMaximumAmount: string | undefined;
  if (modelMicros !== null && toolCallBounds && toolGroups) {
    let total = BigInt(modelMicros);
    // Each physical wallet call is rounded independently before settlement.
    for (const { operations, sale } of toolGroups) {
      const ceiling = fundedAmountMicros(sale.maximum);
      if (ceiling === null) throw unavailable();
      for (const operation of operations) total += BigInt(ceiling) * BigInt(toolCallBounds[operation] ?? 0);
    }
    operationMaximumAmount = formatCnyAmount({ currency: sale.maximum.currency, minorUnits: exactRatio(total, 10_000n) });
  }
  const quote = { quoteId: crypto.randomUUID(), currency: "CNY", expiresAt, ...(policy ? { payment: "wallet" } as const : {}),
    ...(paymentSource ? { paymentSource } : {}),
    ...(operationMaximumAmount !== undefined ? { operationMaximumAmount } : {}),
    ...(toolGroups ? { toolPayments: true as const, remainingBudgetYuan,
      toolQuotes: toolGroups.map(({ operations, sale }) => ({ operations, lines: quoteLines(sale, true),
        maximumAmount: formatWalletDebitCeiling(sale.maximum) })) } : {}),
    estimatedAmount: sale.estimated ? formatCnyAmount(sale.estimated) : null,
    maximumAmount: policy ? formatWalletDebitCeiling(sale.maximum) : formatCnyAmount(sale.maximum),
    lines: quoteLines(sale, Boolean(policy)),
  } satisfies PublicSaleQuote;
  return { quote, walletTools, expiresAt };
}

export async function prepareSizedChatQuote(db: D1Database, actor: EligibilityActor, model: ResolvedModel,
  input: { requestId: string; bounds: ChatQuoteBounds; estimate: { inputTokens: number; outputTokens: number };
    policy: WalletSpendingPolicy | null; tools?: readonly MeteredToolOperation[]; chatHash?: string;
    toolCallBounds?: ConsumerQuoteIssue["toolCallBounds"] }) {
  const { requestId, bounds, estimate, policy, tools, chatHash, toolCallBounds } = input;
  const at = Date.now();
  const giftEligible = bounds.thinking !== undefined && canUseWalletGift(model, bounds.thinking, Boolean(policy?.termsVersion));
  let selected = bounds;
  let sale = await prepareCallSale(db, actor.userId, modelSaleCaps(model, bounds, estimate), at);
  if (!sale?.maximum) throw unavailable();
  if (policy && !policy.unlimitedTestFunds) {
    const balance = await readWalletSpendingFunds(db, actor, giftEligible);
    const remaining = policy.budgetMicros === "0" ? null : BigInt(policy.budgetMicros) - BigInt(policy.committedMicros);
    const budgetLimits = remaining !== null && remaining <= balance;
    const available = budgetLimits ? remaining : balance;
    const denied = () => new GenerationError(budgetLimits ? "WALLET_BUDGET_INSUFFICIENT" : "WALLET_BALANCE_INSUFFICIENT", 402);
    const maximum = fundedAmountMicros(sale.maximum);
    if (!maximum) throw unavailable();
    if (available <= 0n) throw denied();
    if (BigInt(maximum) > available) {
      const output = sale.lines.find(line => line.reference.meter.meter === "output")?.amount?.minorUnits;
      if (!output) throw unavailable();
      const maximumInputAndOutput = sale.maximum.minorUnits;
      // Remove only output cost from the exact aggregate; measured input
      // cannot shrink to make an existing prompt affordable.
      const totalDenominator = BigInt(maximumInputAndOutput.denominator);
      const outputNumerator = BigInt(output.numerator);
      const remainingForOutput = (available * totalDenominator - 10_000n * BigInt(maximumInputAndOutput.numerator))
        * BigInt(output.denominator) + 10_000n * outputNumerator * totalDenominator;
      if (remainingForOutput <= 0n || outputNumerator <= 0n) throw denied();
      const outputTokens = Number(remainingForOutput * BigInt(bounds.outputTokens) / (10_000n * outputNumerator * totalDenominator));
      if (outputTokens < Math.min(bounds.outputTokens, 256)) throw denied();
      selected = { ...bounds, outputTokens };
      sale = await prepareCallSale(db, actor.userId, modelSaleCaps(model, selected, estimate), at);
      const reduced = sale?.maximum && fundedAmountMicros(sale.maximum);
      if (!sale || !reduced || BigInt(reduced) > available) throw denied();
    }
  }
  const toolGroups = policy && tools?.length ? await quoteWalletTools(db, actor.userId, at, tools) : undefined;
  if (toolGroups && tools?.some(operation => !toolGroups.some(group => group.operations.some(item => item === operation)))) throw unavailable();
  const issue: ConsumerQuoteIssue = { requestId, activity: "chat", modelId: model.id, policy, sale, chatBounds: selected,
    chatHash, toolGroups, toolCallBounds, paymentSource: policy ? giftEligible ? "gift_then_wallet" : "wallet" : "platform" };
  return {
    bounds: selected,
    issue: () => issueConsumerQuote(db, actor, issue),
    sale: { ...sale, walletTools: toolGroups ? Object.fromEntries(toolGroups.flatMap(group =>
      group.operations.map(operation => [operation, group.sale]))) : undefined },
  };
}

export async function consumerQuoteRoute(request: Request, env: ChatEnvironment & WalletSpendingEnvironment) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  try {
    if (new URL(request.url).search) throw invalid();
    const { db, actor } = await requireHistoryActor(request, env);
    const body = await readJsonObject(request, 1024).catch(() => null);
    if (body?.activity === "file_upload") return await issueUploadQuote(request, env, db, actor, body);
    const requestId = body?.requestId;
    const activity = body?.activity;
    if (!body || typeof requestId !== "string" || !requestIdPattern.test(requestId)) throw invalid();
    const paid = body.payment === "wallet";
    if (Object.hasOwn(body, "payment") && !paid) throw invalid();
    const toolPayments = paid && activity === "chat" && body.tools === true;
    if (Object.hasOwn(body, "tools") && !toolPayments) throw invalid();
    const policy = paid && env.DS_WALLET_CHARGING_ENABLED === "true" ? await readWalletSpendingPolicy(db, actor, env) : null;
    if (paid && !policy?.enabled) throw new GenerationError("WALLET_AUTHORIZATION_REQUIRED", 403);
    const hasThinking = Object.hasOwn(body, "thinking");
    if (hasThinking && (!paid || activity !== "chat")) throw invalid();
    const fields = 3 + Number(paid) + Number(toolPayments) + Number(hasThinking);

    let modelId: string | null = null;
    let chatQuote: { model: ResolvedModel; bounds: ChatQuoteBounds } | undefined;
    let caps: CallSaleCap[];
    if (activity === "chat") {
      if (typeof body.modelId !== "string" || !requestIdPattern.test(body.modelId) || Object.keys(body).length !== fields) throw invalid();
      if (runtimePaused(env, "generation")) throw unavailable();
      modelId = body.modelId;
      const model = await resolveChatModel(db, env, actor, modelId);
      if (!model || runtimePaused(env, "generation", model)
        || model.provider === "openai" && env.DS_OPENAI_GENERATION_ENABLED !== "true") throw unavailable();
      // These are protocol ceilings. The normal dispatch still checks the sender's eligibility,
      // token budget, selected mode and fit before contacting the supplier.
      const budget = createContextBudget(model, { outputTokens: generationOutputTokens(model) });
      const bounds: ChatQuoteBounds = { inputCeiling: createContextBudget(model, { outputTokens: 1 }).inputCeiling,
        outputTokens: budget.outputTokens,
        ...(hasThinking ? { thinking: resolveChatThinking(model.thinkingCapability, body.thinking) } : {}) };
      if (policy) chatQuote = { model, bounds };
      caps = modelSaleCaps(model, bounds);
      if (!caps.some(cap => cap.meter.meter === "output") || !caps.some(cap => cap.meter.meter === "uncached_input")) throw unavailable();
    } else if (activity === "voice_asr" || activity === "voice_tts") {
      const max = activity === "voice_asr" ? voiceLimits.maxDurationSeconds : 2 * voiceLimits.maxTextCharacters;
      if (Object.keys(body).length !== fields || typeof body.units !== "string" || !/^[1-9][0-9]{0,4}$/u.test(body.units)
        || Number(body.units) > max) throw invalid();
      caps = voiceSaleCaps(activity, Number(body.units));
    } else {
      throw invalid();
    }

    const at = Date.now();
    const initialSale = await prepareCallSale(db, actor.userId, caps, at);
    if (!initialSale?.maximum) throw unavailable();
    const chat = chatQuote && policy && await affordableChatQuote(db, actor, chatQuote.model, initialSale, chatQuote.bounds, policy);
    const sale = chat ? chat.sale : initialSale;
    if (!sale.maximum) throw unavailable();
    const toolGroups = toolPayments ? await quoteWalletTools(db, actor.userId, at) : undefined;
    return await issueConsumerQuote(db, actor, { requestId, activity, modelId, policy, sale, chatBounds: chat?.bounds, toolGroups });
  } catch (error) {
    if (error instanceof GenerationError) return apiJson({ error: error.code }, error.status);
    return apiJson({ error: "PRICE_QUOTE_UNAVAILABLE" }, 503);
  }
}
