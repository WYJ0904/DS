import {
  calculateQuotedSale, quoteDsMeter, type DsPriceQuote, type ExactPriceAmount, type PriceMeter,
  type PricingCurrency, type ReviewedPriceVersion, type SupplierCostEvidence,
} from "../contracts/ds-pricing";

export type MemoryModelTask = "interpret" | "extract" | "summarize" | "resolve_conflict" | "compress" | "embedding" | "rerank" | "merge";

interface IndependentMemoryTask {
  accountId: string;
  usageEventId: string;
  task: MemoryModelTask;
  provider: string;
  model: string;
}

interface BillingAdmission {
  independentTasksEnabled: boolean;
  walletOnline: boolean;
  authorizationId: string | null;
  quote: DsPriceQuote | null;
  reservationId: string | null;
  maxUnits: string;
  availableMinorUnits: string;
  now: number;
}

type MemoryModelWork =
  | {mode: "existing_generation"; accountId: string; generationEventId: string}
  | ({mode: "independent"} & IndependentMemoryTask);

type AdmissionFailure = "BILLING_NOT_READY" | "AUTHORIZATION_REQUIRED" | "PRICE_UNKNOWN" | "RESERVATION_REQUIRED" | "BUDGET_INSUFFICIENT";

export interface MemoryUsageAuthorization extends IndependentMemoryTask {
  authorizationId: string;
  reservationId: string;
  priceVersionId: string;
  quote: DsPriceQuote;
  maxUnits: string;
  reservedSale: ExactPriceAmount;
}

/** Contract for Task 25–28. Task 18 has no dispatcher that enables independent work. */
export function authorizeMemoryModelWork(work: MemoryModelWork, billing: BillingAdmission) {
  if (work.mode === "existing_generation") {
    return {status:"included_in_generation", accountId:work.accountId, chargeEventId:work.generationEventId} as const;
  }
  const fail = (reason: AdmissionFailure) => ({status:"blocked", reason} as const);
  if (!billing.independentTasksEnabled || !billing.walletOnline) return fail("BILLING_NOT_READY");
  if (!billing.authorizationId) return fail("AUTHORIZATION_REQUIRED");
  const quote = billing.quote;
  if (quote?.kind !== "priced" || quote.meter.provider !== work.provider || quote.meter.model !== work.model
    || quote.quotedAt > billing.now || quote.validUntil <= billing.now) return fail("PRICE_UNKNOWN");
  if (!billing.reservationId) return fail("RESERVATION_REQUIRED");
  const reservedSale = calculateQuotedSale(quote, billing.maxUnits);
  if (!reservedSale || !/^[0-9]{1,20}$/u.test(billing.availableMinorUnits)
    || BigInt(reservedSale.minorUnits.numerator) >
      BigInt(billing.availableMinorUnits) * BigInt(reservedSale.minorUnits.denominator)) return fail("BUDGET_INSUFFICIENT");
  const event: MemoryUsageAuthorization = {
    accountId:work.accountId, usageEventId:work.usageEventId, task:work.task, provider:work.provider, model:work.model,
    authorizationId:billing.authorizationId, reservationId:billing.reservationId, priceVersionId:quote.versionId,
    quote, maxUnits:billing.maxUnits, reservedSale,
  };
  return {status:"authorized", event} as const;
}

export function memoryModelSettlement(event: MemoryUsageAuthorization, units: string, supplierCost: SupplierCostEvidence) {
  const sale = calculateQuotedSale(event.quote, units);
  if (!sale || BigInt(units) > BigInt(event.maxUnits)) return {status:"reconciliation_required"} as const;
  return {status:"measured", accountId:event.accountId, usageEventId:event.usageEventId,
    reservationId:event.reservationId, priceVersionId:event.priceVersionId, units, sale, supplierCost} as const;
}

export type MemoryProvider = "deepseek" | "google" | "openai";

export interface MemoryTaskAttribution {
  accountId: string;
  jobId: string;
  usageEventId: string;
  task: MemoryModelTask;
  provider: MemoryProvider;
  model: string;
  conversationId: string;
  branchId: string;
  messageId: string;
  sourceRevision: number;
}

export interface MemoryMeterCap {
  meter: string;
  unit: string;
  maxUnits: string;
}

export interface MemoryProviderUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  additional?: readonly { meter: string; unit: string; units: string }[];
}

interface MemoryQuotedMeter {
  quote: DsPriceQuote;
  maxUnits: string;
  maximumSale: ExactPriceAmount;
}

export interface MemoryTaskQuote {
  attribution: MemoryTaskAttribution;
  meters: readonly MemoryQuotedMeter[];
  maximumSale: ExactPriceAmount;
  validUntil: number;
}

export interface MeasuredMemoryTask {
  attribution: MemoryTaskAttribution;
  usage: MemoryProviderUsage;
  meters: readonly { meter: PriceMeter; priceVersionId: string; units: string; sale: ExactPriceAmount }[];
  sale: ExactPriceAmount;
  supplierCost: SupplierCostEvidence;
}

const services: Record<MemoryProvider, string> = {
  deepseek: "chat_completions",
  google: "generate_content",
  openai: "responses",
};
const tokenMeters = ["uncached_input", "cached_input", "cache_write", "output", "reasoning"] as const;
const quantityPattern = /^(0|[1-9][0-9]{0,19})$/u;
const meterKey = (meter: { meter: string; unit: string }) => JSON.stringify([meter.meter, meter.unit]);
const sectionMeter = (meter: string) => meterKey({ meter, unit: "token" });
const nonnegative = (value: number) => Number.isSafeInteger(value) && value >= 0;
const id = (value: string) => typeof value === "string" && /^[A-Za-z0-9._:/-]{1,128}$/u.test(value);

export function memoryTokenMeterCaps(maxInputTokens: number, maxOutputTokens: number): MemoryMeterCap[] {
  return tokenMeters.map(meter => ({
    meter, unit: "token",
    maxUnits: String(meter === "output" || meter === "reasoning" ? maxOutputTokens : maxInputTokens),
  }));
}

function addAmounts(currency: PricingCurrency, amounts: readonly ExactPriceAmount[]): ExactPriceAmount {
  let numerator = 0n;
  let denominator = 1n;
  for (const amount of amounts) {
    const nextDenominator = BigInt(amount.minorUnits.denominator);
    numerator = numerator * nextDenominator + BigInt(amount.minorUnits.numerator) * denominator;
    denominator *= nextDenominator;
    let factor = numerator;
    let remainder = denominator;
    while (remainder !== 0n) [factor, remainder] = [remainder, factor % remainder];
    numerator /= factor;
    denominator /= factor;
  }
  return { currency, minorUnits: { numerator: String(numerator), denominator: String(denominator) } };
}

function billingSubset(meter: string) {
  if (meter === "cached_input" || meter === "cache_write") return "uncached_input";
  if (meter === "reasoning") return "output";
  return null;
}

export function quoteMemoryTask(
  attribution: MemoryTaskAttribution, caps: readonly MemoryMeterCap[], versions: readonly ReviewedPriceVersion[],
  currency: PricingCurrency, now: number,
): MemoryTaskQuote | null {
  const service = services[attribution.provider];
  if (!service || ![attribution.model, attribution.accountId, attribution.jobId, attribution.usageEventId,
    attribution.conversationId, attribution.branchId, attribution.messageId].every(id)
    || !nonnegative(attribution.sourceRevision) || caps.length > 16) return null;
  const capsByKey = new Map(caps.map(cap => [meterKey(cap), cap]));
  if (capsByKey.size !== caps.length || tokenMeters.some(meter => !capsByKey.has(sectionMeter(meter)))) return null;
  const meters: MemoryQuotedMeter[] = [];
  for (const [key, cap] of Array.from(capsByKey).sort(([a], [b]) => a.localeCompare(b))) {
    if (!quantityPattern.test(cap.maxUnits) || typeof cap.maxUnits !== "string") return null;
    const result = quoteDsMeter(versions, {
      provider: attribution.provider, model: attribution.model, service, meter: cap.meter, unit: cap.unit,
    }, currency, now);
    if (result.status !== "quoted") return null;
    const quote = result.quote;
    if (quote.kind === "included") {
      const governing = capsByKey.get(meterKey(quote.billedInMeter));
      const parent = cap.unit === "token" ? billingSubset(cap.meter) : null;
      if (!governing || quote.billedInMeter.service !== service || quote.billedInMeter.model !== attribution.model
        || (tokenMeters.some(meter => sectionMeter(meter) === key) &&
          (parent === null || meterKey(quote.billedInMeter) !== sectionMeter(parent)
            || BigInt(governing.maxUnits) < BigInt(cap.maxUnits)))) return null;
    }
    const maximumSale = calculateQuotedSale(quote, cap.maxUnits);
    if (!maximumSale) return null;
    meters.push({ quote, maxUnits: cap.maxUnits, maximumSale });
  }
  const maximumSale = addAmounts(currency, meters.map(meter => meter.maximumSale));
  return { attribution, meters, maximumSale, validUntil: Math.min(...meters.map(meter => meter.quote.validUntil)) };
}

export function memorySaleWithin(amount: ExactPriceAmount, limitMinorUnits: string, unitsPerMinor = 1n) {
  return typeof limitMinorUnits === "string" && quantityPattern.test(limitMinorUnits)
    && BigInt(amount.minorUnits.numerator) * unitsPerMinor <= BigInt(limitMinorUnits) * BigInt(amount.minorUnits.denominator);
}

function verifiedSupplierCost(cost: SupplierCostEvidence): SupplierCostEvidence | null {
  if (cost.status === "unconfirmed") {
    return cost.supplierRequestId === null || id(cost.supplierRequestId)
      ? { status: "unconfirmed", supplierRequestId: cost.supplierRequestId } : null;
  }
  if (cost.status !== "confirmed" || !cost.actualCost?.currency || !cost.actualCost.minorUnits) return null;
  const { supplierRequestId, receiptId, actualCost } = cost;
  const { code, minorUnitExponent } = actualCost.currency;
  const { numerator, denominator } = actualCost.minorUnits;
  if (!id(supplierRequestId) || !id(receiptId) || (code !== "USD" && code !== "CNY") || minorUnitExponent !== 2
    || typeof numerator !== "string" || !/^(0|[1-9][0-9]{0,127})$/u.test(numerator)
    || typeof denominator !== "string" || !/^[1-9][0-9]{0,127}$/u.test(denominator)) return null;
  return { status: "confirmed", supplierRequestId, receiptId,
    actualCost: { currency: { code, minorUnitExponent }, minorUnits: { numerator, denominator } } };
}

export function measureMemoryTask(
  locked: MemoryTaskQuote, usage: MemoryProviderUsage, supplierCost: SupplierCostEvidence,
): MeasuredMemoryTask | null {
  const { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens } = usage;
  if (![inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens].every(nonnegative)
    || cachedInputTokens > inputTokens || cacheWriteTokens > inputTokens - cachedInputTokens || reasoningTokens > outputTokens) return null;
  const cost = verifiedSupplierCost(supplierCost);
  if (!cost) return null;
  const tariff = new Map(locked.meters.map(row => [meterKey(row.quote.meter), row]));
  const separatelyBilled = (name: typeof tokenMeters[number]) => tariff.get(sectionMeter(name))?.quote.kind === "priced";
  const units = new Map<string, string>([
    [sectionMeter("uncached_input"), String(inputTokens - Number(separatelyBilled("cached_input")) * cachedInputTokens
      - Number(separatelyBilled("cache_write")) * cacheWriteTokens)],
    [sectionMeter("cached_input"), String(cachedInputTokens)],
    [sectionMeter("cache_write"), String(cacheWriteTokens)],
    [sectionMeter("output"), String(outputTokens - Number(separatelyBilled("reasoning")) * reasoningTokens)],
    [sectionMeter("reasoning"), String(reasoningTokens)],
  ]);
  for (const additional of usage.additional ?? []) {
    const key = meterKey(additional);
    if (!tariff.has(key) || units.has(key) || typeof additional.units !== "string" || !quantityPattern.test(additional.units)) return null;
    units.set(key, additional.units);
  }
  const meters: MeasuredMemoryTask["meters"][number][] = [];
  for (const { quote, maxUnits } of locked.meters) {
    const quantity = units.get(meterKey(quote.meter));
    if (quantity === undefined || BigInt(quantity) > BigInt(maxUnits)) return null;
    const sale = calculateQuotedSale(quote, quantity);
    if (!sale) return null;
    meters.push({ meter: quote.meter, priceVersionId: quote.versionId, units: quantity, sale });
  }
  return { attribution: locked.attribution, usage, meters,
    sale: addAmounts(locked.maximumSale.currency, meters.map(meter => meter.sale)), supplierCost: cost };
}
