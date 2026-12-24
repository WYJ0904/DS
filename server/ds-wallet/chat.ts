import { addExactPriceAmounts, calculateQuotedSale, quoteDsMeter, type ExactPriceAmount, type MinorUnitRatio } from "../contracts/ds-pricing";
import type { EligibilityActor } from "../ds-eligibility/store";
import { deepSeekChatMeters, deepSeekChatPriceMeter, deepSeekCurrency, deepSeekModelPrices } from "../ds-pricing/deepseek";
import { loadCurrentReviewedPrices } from "../ds-pricing/store";
import { fundedAmountMicros, fundedEvidenceDigest, reserveFundedUsage, retainFundedUsage, settleFundedUsage } from "./store";

type ChatMeter = typeof deepSeekChatMeters[number];
type ChatModel = typeof deepSeekModelPrices[number];

export interface FundedChatMetering {
  model: ChatModel;
  maxInput: number;
  maxOutput: number;
  rates: readonly { meter: ChatMeter; versionId: string; price: MinorUnitRatio }[];
}

function tokenCount(count: unknown): count is number {
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
}

function atLeast(first: ExactPriceAmount, second: ExactPriceAmount) {
  return BigInt(first.minorUnits.numerator) * BigInt(second.minorUnits.denominator)
    >= BigInt(second.minorUnits.numerator) * BigInt(first.minorUnits.denominator);
}

/** The HTTP caller must bind the approved ceiling, exact model and request to the current account. */
export async function reserveFundedChat(db: D1Database, actor: EligibilityActor, input: {
  requestId: string;
  provider: string;
  model: string;
  maxInput: number;
  maxOutput: number;
  approvedMaximumMicros: number;
  expiresAt: number;
}) {
  const model = input.provider === "deepseek" ? deepSeekModelPrices.find(item => item === input.model) : undefined;
  if (!model) return { status: "price_unverified" } as const;
  const { maxInput, maxOutput } = input;
  if (!tokenCount(maxInput) || !maxInput || !tokenCount(maxOutput) || !maxOutput
    || !Number.isSafeInteger(input.approvedMaximumMicros) || input.approvedMaximumMicros < 1
    || !Number.isSafeInteger(input.expiresAt)) return { status: "authorization_required" } as const;
  const now = Date.now();
  const versions = await loadCurrentReviewedPrices(db, now).catch(() => []);
  const caps: Partial<Record<ChatMeter, ExactPriceAmount>> = {};
  const rates: FundedChatMetering["rates"][number][] = [];
  let expiresAt = input.expiresAt;
  for (const meter of deepSeekChatMeters) {
    const quoted = quoteDsMeter(versions, deepSeekChatPriceMeter(model, meter), deepSeekCurrency, now);
    if (quoted.status !== "quoted" || quoted.quote.kind !== "priced") return { status: "price_unverified" } as const;
    const cap = calculateQuotedSale(quoted.quote, String(meter === "output" ? maxOutput : maxInput));
    if (!cap) return { status: "price_unverified" } as const;
    caps[meter] = cap;
    rates.push({ meter, versionId: quoted.quote.versionId, price: quoted.quote.dsMinorUnitsPerUnit });
    expiresAt = Math.min(expiresAt, quoted.quote.validUntil);
  }
  const cached = caps.cached_input!, uncached = caps.uncached_input!;
  const maximum = addExactPriceAmounts(deepSeekCurrency, [atLeast(cached, uncached) ? cached : uncached, caps.output!]);
  const micros = fundedAmountMicros(maximum);
  if (!micros || micros > input.approvedMaximumMicros) return { status: "budget_insufficient" } as const;
  const chatMetering = { model, maxInput, maxOutput, rates };
  return reserveFundedUsage(db, actor, { activity: "chat", usageEventId: input.requestId, operationKey: "chat:" + input.requestId,
    maximum, quoteDigest: await fundedEvidenceDigest(chatMetering), priceVersionIds: rates.map(rate => rate.versionId),
    chatMetering, expiresAt });
}

interface FinalChatMeasurement {
  quoteJson: string;
  quoteDigest: string;
  requestId: string | null;
  input: number | null;
  cached: number | null;
  output: number | null;
  reasoning: number | null;
  attempts: number;
}

function saleFromMeasurement(plan: FundedChatMetering, receipt: FinalChatMeasurement) {
  const { input, cached, output, reasoning, requestId, attempts } = receipt;
  if (!requestId || !/^[A-Za-z0-9._:/-]{1,128}$/u.test(requestId) || attempts !== 1
    || !tokenCount(input) || !tokenCount(cached) || !tokenCount(output)
    || cached > input || input > plan.maxInput || output > plan.maxOutput
    || reasoning !== null && (!tokenCount(reasoning) || reasoning > output)) return null;
  if (plan.rates.length !== deepSeekChatMeters.length || !deepSeekChatMeters.every(meter => plan.rates.some(rate => rate.meter === meter))) {
    return null;
  }
  const quantities = { cached_input: cached, uncached_input: input - cached, output };
  return addExactPriceAmounts(deepSeekCurrency, plan.rates.map(({ meter, price }) => ({
    currency: deepSeekCurrency, minorUnits: {
      numerator: (BigInt(price.numerator) * BigInt(quantities[meter])).toString(), denominator: price.denominator,
    },
  })));
}

/** Reuse the dispatch quote and the durable provider measurement, including after a later price sync. */
export async function settleFundedChat(db: D1Database, input: { accountId: string; usageEventId: string; reservationId: string }) {
  const scope = { ...input, activity: "chat" as const };
  try {
    const evidence = await db.prepare(`SELECT h.quote_json AS quoteJson,h.quote_digest AS quoteDigest,
        g.upstream_id AS requestId,g.input_tokens AS input,g.cached_input_tokens AS cached,
        g.output_tokens AS output,g.thinking_tokens AS reasoning,g.attempts
      FROM ds_wallet_holds h JOIN ds_generation_events g ON g.id=h.usage_event_id AND g.user_id=h.user_id
      WHERE h.id=? AND h.user_id=? AND h.activity='chat' AND h.usage_event_id=?
        AND h.state IN ('dispatched','unknown','settled') AND g.purpose='chat' AND g.finished_at IS NOT NULL
        AND g.provider='deepseek' AND g.external_model_id=json_extract(h.quote_json,'$.chatMetering.model')`)
      .bind(input.reservationId, input.accountId, input.usageEventId).first<FinalChatMeasurement>();
    if (!evidence) return null;
    const plan = (JSON.parse(evidence.quoteJson) as { chatMetering?: FundedChatMetering }).chatMetering;
    const actual = plan && await fundedEvidenceDigest(plan) === evidence.quoteDigest ? saleFromMeasurement(plan, evidence) : null;
    if (actual) {
      return await settleFundedUsage(db, { ...scope, actual,
        evidenceDigest: await fundedEvidenceDigest(["chat", input.usageEventId, evidence.requestId,
          evidence.input, evidence.cached, evidence.output, evidence.reasoning, evidence.quoteDigest]) });
    }
  } catch {
    // A transient read failure or ambiguous measurement must preserve liability.
  }
  await retainFundedUsage(db, scope);
  return null;
}
