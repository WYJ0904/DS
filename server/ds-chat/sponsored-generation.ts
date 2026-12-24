import type { DsPriceQuote } from "../contracts/ds-pricing";
import type { EligibilityActor } from "../ds-eligibility/store";
import type { ResolvedModel } from "../ds-models/store";
import { canonicalDeepSeekPriceModel, deepSeekChatMeters, deepSeekChatPriceMeter } from "../ds-pricing/deepseek";
import { lockSponsoredPrices, measure, sameSponsoredPrices, sharedSponsorBudgetFence, sponsoredExposureLanes, sponsorBudgetAudit,
  supplierMicros, type ToolLockedPrice, type SponsoredLockedPrice } from "../ds-tools/charging";
import { productionSupplierActorFence, productionSupplierToolReady, supplierBalanceFreshnessMs,
  type ProductionSponsoredToolRuntime } from "../ds-tools/production-admission";
import { GenerationError, type GenerationEvidence } from "./providers";
import { staffGeneration } from "./quota";

const maxWindowMs = 240_000;

export interface SponsoredGenerationHold {
  quote: ToolLockedPrice;
  prices: readonly SponsoredLockedPrice[];
  requestId: string;
  accountId: string;
  expiresAt: number;
}

function inputPriceAtLeast(first: DsPriceQuote | undefined, second: DsPriceQuote | undefined) {
  if (first?.kind !== "priced" || second?.kind !== "priced") return false;
  const a = first.officialMinorUnitsPerUnit, b = second.officialMinorUnitsPerUnit;
  return BigInt(a.numerator) * BigInt(b.denominator) >= BigInt(b.numerator) * BigInt(a.denominator);
}

export type StockFunding = "sponsored" | "wallet" | "staff";

const currentGeneration = (attempts: 0 | 1, funding: StockFunding) => `EXISTS (SELECT 1 FROM ds_generation_events g
  WHERE g.id=?4 AND g.user_id=?3 AND g.outcome='started' AND g.provider='deepseek'
    AND g.lease_until>unixepoch() AND g.stop_requested_at IS NULL AND g.attempts=${attempts}
    AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)
    AND ${funding === "staff" ? `g.access_class='staff' AND ${staffGeneration}` :
      `g.purpose='chat' AND json_extract(g.thinking_config_json,'${funding === "wallet" ? "$.walletPaid" : "$.platformSponsoredTools"}')=1`})`;

function budgetFull(code = "PLATFORM_TOOL_BUDGET_UNAVAILABLE"): never {
  throw new GenerationError(code, 503);
}

function coveredInputMaximum(quote: ToolLockedPrice) {
  const cached = quote.meters.find(item => item.quote.meter.meter === "cached_input")?.quote;
  const uncached = quote.meters.find(item => item.quote.meter.meter === "uncached_input")?.quote;
  const omit = inputPriceAtLeast(cached, uncached) ? "uncached_input" : "cached_input";
  return supplierMicros({ ...quote, meters: quote.meters.filter(item => item.quote.meter.meter !== omit) });
}

export async function reserveSponsoredGeneration(db: D1Database, actor: EligibilityActor, runtime: ProductionSponsoredToolRuntime,
  requestId: string, model: ResolvedModel, inputTokens: number, outputTokens: number,
  funding: StockFunding = "sponsored"): Promise<SponsoredGenerationHold> {
  const modelId = model.provider === "deepseek" ? canonicalDeepSeekPriceModel(model.externalId) : undefined;
  if (!modelId || !productionSupplierToolReady(runtime) || !runtime.verifiesCredential(model.apiKey)
    || runtime.db !== db || runtime.actor.userId !== actor.userId || runtime.actor.tokenDigest !== actor.tokenDigest) budgetFull();
  const admission = await runtime.prepareSupplier({ accountId: actor.userId });
  if (admission.status !== "ready") budgetFull(admission.status === "price_unverified" ? "PRICE_UNVERIFIED" : admission.status);
  const caps = deepSeekChatMeters.map(meter => ({ meter: deepSeekChatPriceMeter(modelId, meter),
    maxUnits: String(meter === "output" ? outputTokens : inputTokens) }));
  const now = runtime.now();
  const prices = lockSponsoredPrices(admission.lanes, caps, now);
  if (!prices) budgetFull("PRICE_UNVERIFIED");
  const lanes = sponsoredExposureLanes(prices, coveredInputMaximum);
  if (!lanes) budgetFull("PRICE_UNVERIFIED");
  if (lanes.some(lane => BigInt(lane.balanceMicros) < BigInt(lane.reservedMicros))) budgetFull("DEEPSEEK_BALANCE_INSUFFICIENT");
  const observedAt = prices[0].observed.observedAt;
  if (observedAt + supplierBalanceFreshnessMs <= now) budgetFull("DEEPSEEK_BALANCE_UNAVAILABLE");
  const expires = Math.min(now + maxWindowMs, ...admission.lanes.map(item => item.authorization.expiresAt),
    ...prices.map(item => item.quote.validUntil));
  if (expires <= now) budgetFull("PRICE_UNVERIFIED");
  // A pre-dispatch hold may expire safely. Any dispatch admitted before that
  // fence remains a liability until the provider measurement is saved.
  await db.prepare("UPDATE ds_sponsored_generation_holds SET state='released',updated_at=max(updated_at,?1)"
    + " WHERE state='reserved' AND expires_at<=?1").bind(now).run();
  const held = await db.prepare(`INSERT INTO ds_sponsored_generation_holds(
      request_id,account_id,currency,reserved_micros,quote_json,state,created_at,expires_at,updated_at)
    SELECT ?4,?3,?5,?6,?8,'reserved',?2,?7,?2
    WHERE ?7>?2 AND ${productionSupplierActorFence(runtime, "?1", "?9")} AND ${currentGeneration(0, funding)}
      AND NOT EXISTS (SELECT 1 FROM ds_sponsored_generation_holds WHERE request_id=?4)
      AND ${sharedSponsorBudgetFence({ observedAt: "?10", lanes: "?11" })}
    RETURNING request_id`)
    .bind(actor.tokenDigest, now, actor.userId, requestId, lanes[0].currency, lanes[0].reservedMicros, expires,
      JSON.stringify(sponsorBudgetAudit(prices, lanes)), runtime.eligibilityFence, observedAt, JSON.stringify(lanes)).first();
  if (!held) budgetFull("DEEPSEEK_BALANCE_INSUFFICIENT");
  return { quote: prices[0].quote, prices, requestId, accountId: actor.userId, expiresAt: expires };
}

export async function dispatchSponsoredGeneration(db: D1Database, actor: EligibilityActor,
  runtime: ProductionSponsoredToolRuntime, hold: SponsoredGenerationHold, funding: StockFunding = "sponsored") {
  const admission = await runtime.prepareSupplier({ accountId: actor.userId });
  if (admission.status !== "ready") budgetFull(admission.status === "price_unverified" ? "PRICE_UNVERIFIED" : admission.status);
  const now = runtime.now();
  const caps = hold.quote.meters.map(({ quote, maxUnits }) => ({ meter: quote.meter, maxUnits }));
  const prices = lockSponsoredPrices(admission.lanes, caps, now);
  if (!prices || !sameSponsoredPrices(hold.prices, prices)) budgetFull("PRICE_UNVERIFIED");
  const observedAt = prices[0].observed.observedAt;
  if (observedAt + supplierBalanceFreshnessMs <= now) budgetFull("DEEPSEEK_BALANCE_UNAVAILABLE");
  const lanes = sponsoredExposureLanes(prices, () => 0);
  if (!lanes) budgetFull("PRICE_UNVERIFIED");
  // The earlier hold is already included here. Recheck its complete exposure
  // against the supplier's fresh balances without reserving the same call twice.
  const selected = await db.prepare(`UPDATE ds_sponsored_generation_holds SET state='dispatched',updated_at=max(updated_at,?2)
    WHERE request_id=?4 AND account_id=?3 AND currency=?5 AND state='reserved' AND expires_at>?2
      AND ${productionSupplierActorFence(runtime, "?1", "?7")} AND ${currentGeneration(1, funding)}
      AND ${sharedSponsorBudgetFence({ observedAt: "?6", lanes: "?8" })}
    RETURNING request_id`)
    .bind(actor.tokenDigest, now, actor.userId, hold.requestId, lanes[0].currency, observedAt,
      runtime.eligibilityFence, JSON.stringify(lanes)).first();
  if (!selected) budgetFull("DEEPSEEK_BALANCE_INSUFFICIENT");
}

function measuredGeneration(quote: ToolLockedPrice, evidence: GenerationEvidence) {
  const { upstreamId, inputTokens, cachedInputTokens, outputTokens, thinkingTokens } = evidence;
  if (!upstreamId || inputTokens === null || cachedInputTokens === null || outputTokens === null
    || [inputTokens, cachedInputTokens, outputTokens].some(count => !Number.isSafeInteger(count) || count < 0)
    || cachedInputTokens > inputTokens || thinkingTokens !== null && thinkingTokens > outputTokens) return null;
  const bounds = quote.meters.filter(item => item.quote.meter.meter !== "output");
  if (bounds.some(item => inputTokens > Number(item.maxUnits))) return null;
  const counts: Record<string, number> = { cached_input: cachedInputTokens, uncached_input: inputTokens - cachedInputTokens, output: outputTokens };
  return measure(quote, quote.meters.map(({ quote: item }) => ({ meter: item.meter, units: String(counts[item.meter.meter]) })),
    { status: "unconfirmed", supplierRequestId: upstreamId });
}

export async function finishSponsoredGeneration(db: D1Database, hold: SponsoredGenerationHold, evidence: GenerationEvidence,
  walletTransportStarted?: boolean) {
  const now = Date.now();
  const measured = walletTransportStarted === undefined || walletTransportStarted && evidence.terminalUsage === true
    ? measuredGeneration(hold.quote, evidence) : null;
  await db.batch([
    db.prepare("UPDATE ds_sponsored_generation_holds SET state='released',updated_at=max(updated_at,?3)"
      + " WHERE request_id=?1 AND account_id=?2 AND state='reserved'").bind(hold.requestId, hold.accountId, now),
    db.prepare("UPDATE ds_sponsored_generation_holds SET state=?4,measured_json=?5,updated_at=max(updated_at,?3)"
      + " WHERE request_id=?1 AND account_id=?2 AND state='dispatched'")
      .bind(hold.requestId, hold.accountId, now, walletTransportStarted === false ? "released" : measured ? "settled" : "reconciliation_required",
        measured ? JSON.stringify(measured) : null),
  ]);
}
