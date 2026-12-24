export type PricingCurrency =
  | { readonly code: "CNY"; readonly minorUnitExponent: 2 }
  | { readonly code: "USD"; readonly minorUnitExponent: 2 };

// Integer strings preserve exact values through JSON and keep sub-minor-unit
// tariffs representable. Settlement chooses its own explicit rounding rule.
export interface MinorUnitRatio {
  readonly numerator: string;
  readonly denominator: string;
}

export interface ExactPriceAmount {
  readonly currency: PricingCurrency;
  readonly minorUnits: MinorUnitRatio;
}

export function addExactPriceAmounts(currency: PricingCurrency, amounts: readonly ExactPriceAmount[]): ExactPriceAmount {
  let numerator = 0n;
  let denominator = 1n;
  for (const amount of amounts) {
    if (amount.currency.code !== currency.code) throw new Error("PRICE_CURRENCY_MISMATCH");
    const next = BigInt(amount.minorUnits.denominator);
    numerator = numerator * next + BigInt(amount.minorUnits.numerator) * denominator;
    denominator *= next;
    let factor = numerator;
    let remainder = denominator;
    while (remainder !== 0n) [factor, remainder] = [remainder, factor % remainder];
    numerator /= factor;
    denominator /= factor;
  }
  return { currency, minorUnits: { numerator: numerator.toString(), denominator: denominator.toString() } };
}

export interface PriceMeter {
  readonly provider: string;
  readonly service: string;
  readonly model: string | null;
  readonly meter: string;
  readonly unit: string;
}

export interface OfficialPricingAuthority {
  readonly provider: string;
  readonly origins: readonly string[];
}

export const officialPricingAuthorities = [
  { provider: "deepseek", origins: ["https://api-docs.deepseek.com"] },
  { provider: "openai", origins: ["https://developers.openai.com", "https://platform.openai.com", "https://openai.com"] },
  { provider: "google", origins: ["https://ai.google.dev", "https://aistudio.google.com"] },
] as const satisfies readonly OfficialPricingAuthority[];

export interface PricingReceipt {
  readonly sourceUrl: string;
  readonly retrievedAt: number;
  readonly snapshotSha256: string;
}

export interface OfficialRate {
  readonly id: string;
  readonly basis: "list" | "promotion" | "subscription" | "credit" | "batch_discount";
  readonly priceForUnits: string;
  readonly priceMinorUnits: MinorUnitRatio;
  readonly receipt: PricingReceipt;
}

export interface ReviewedPriceVersion {
  readonly id: string;
  readonly meter: PriceMeter;
  readonly currency: PricingCurrency;
  readonly reviewedAt: number;
  readonly effectiveFrom: number;
  readonly effectiveUntil: number;
  readonly review: "verified_complete" | "unverified" | "revoked";
  readonly terms: { readonly kind: "priced"; readonly rates: readonly OfficialRate[] }
    | { readonly kind: "included"; readonly billedInMeter: PriceMeter; readonly receipt: PricingReceipt };
}

interface QuotedPrice {
  readonly meter: PriceMeter;
  readonly currency: PricingCurrency;
  readonly versionId: string;
  readonly quotedAt: number;
  readonly reviewedAt: number;
  readonly validUntil: number;
  readonly receipt: PricingReceipt;
}

export type DsPriceQuote =
  | (QuotedPrice & {
    readonly kind: "priced";
    readonly officialRateId: string;
    readonly officialMinorUnitsPerUnit: MinorUnitRatio;
    readonly dsMinorUnitsPerUnit: MinorUnitRatio;
  })
  | (QuotedPrice & { readonly kind: "included"; readonly billedInMeter: PriceMeter; readonly billedPriceVersionId: string });

type BlockReason = "PRICE_SCOPE_INVALID" | "PRICE_UNVERIFIED" | "PRICE_VERSION_CONFLICT" | "NO_CURRENT_OFFICIAL_RATE";
export type PriceQuoteResult = { readonly status: "quoted"; readonly quote: DsPriceQuote }
  | { readonly status: "blocked"; readonly reason: BlockReason };

export type SupplierCostEvidence =
  | { readonly status: "unconfirmed"; readonly supplierRequestId: string | null }
  | { readonly status: "confirmed"; readonly supplierRequestId: string; readonly receiptId: string;
    // Metered provider cost after applicable vendor pricing discounts and before credits.
    readonly actualCost: ExactPriceAmount };

export interface SupplierPriceAdjustment {
  readonly id: string;
  readonly receiptId: string;
  readonly kind: "grant_credit" | "subscription_discount" | "promotion" | "batch_discount" | "refund";
  readonly amount: ExactPriceAmount;
}

export interface DsSaleAdjustment {
  readonly id: string;
  readonly receiptId: string;
  readonly kind: "gift_credit" | "promotion_discount" | "refund";
  readonly amount: ExactPriceAmount;
}

export interface DsChargeEvidence {
  readonly requestId: string;
  readonly quotedPrice: DsPriceQuote;
  readonly billableUnits: string;
  readonly dsSaleAmount: ExactPriceAmount;
  readonly dsSaleAdjustments: readonly DsSaleAdjustment[];
  readonly supplierCost: SupplierCostEvidence;
  readonly supplierAdjustments: readonly SupplierPriceAdjustment[];
  readonly realizedRevenue: ExactPriceAmount | null;
  readonly grossMargin: ExactPriceAmount | null;
}

const key = (value: string) => typeof value === "string" && /^[A-Za-z0-9._:/-]{1,128}$/u.test(value);
const sha256 = /^[a-f0-9]{64}$/u;
const rateBases = new Set<OfficialRate["basis"]>(["list", "promotion", "subscription", "credit", "batch_discount"]);
const instant = (value: number) => Number.isSafeInteger(value) && value >= 0;
const blocked = (reason: BlockReason): PriceQuoteResult => ({ status: "blocked", reason });

function unsignedInteger(value: string, maxDigits = 64) {
  return typeof value === "string" && value.length <= maxDigits && /^(0|[1-9][0-9]*)$/u.test(value) ? BigInt(value) : null;
}

function ratio(value: MinorUnitRatio, maxDigits = 64, allowNegative = false) {
  if (!value || typeof value.numerator !== "string") return null;
  const negative = allowNegative && value.numerator.startsWith("-");
  const magnitude = unsignedInteger(negative ? value.numerator.slice(1) : value.numerator, maxDigits);
  const denominator = unsignedInteger(value.denominator, maxDigits);
  return magnitude !== null && !(negative && magnitude === 0n) && denominator !== null && denominator > 0n
    ? { numerator: negative ? -magnitude : magnitude, denominator }
    : null;
}

export function exactRatio(numerator: bigint, denominator: bigint): MinorUnitRatio {
  let factor = numerator < 0n ? -numerator : numerator;
  let remainder = denominator;
  while (remainder !== 0n) {
    [factor, remainder] = [remainder, factor % remainder];
  }
  return { numerator: String(numerator / factor), denominator: String(denominator / factor) };
}

function validCurrency(currency: PricingCurrency) {
  return currency && (currency.code === "USD" || currency.code === "CNY") && currency.minorUnitExponent === 2;
}

function validMeter(meter: PriceMeter) {
  return meter && key(meter.provider) && key(meter.service) && (meter.model === null || key(meter.model)) && key(meter.meter) && key(meter.unit);
}

function sameMeter(a: PriceMeter, b: PriceMeter) {
  return a.provider === b.provider && a.service === b.service && a.model === b.model && a.meter === b.meter && a.unit === b.unit;
}

function reviewedReceipt(receipt: PricingReceipt, origins: readonly string[], reviewedAt: number) {
  if (!receipt || !instant(receipt.retrievedAt) || receipt.retrievedAt > reviewedAt || !sha256.test(receipt.snapshotSha256)) return false;
  try {
    const url = new URL(receipt.sourceUrl);
    return url.protocol === "https:" && !url.username && !url.password && origins.includes(url.origin);
  } catch {
    return false;
  }
}

function currentVersions(versions: readonly ReviewedPriceVersion[], meter: PriceMeter, currency: PricingCurrency, at: number) {
  return versions.filter(version => validMeter(version.meter) && sameMeter(version.meter, meter)
    && version.currency?.code === currency.code && version.effectiveFrom <= at && at < version.effectiveUntil);
}

/** Called with the server's reviewed price history and approved provider origins. */
export function quoteDsMeter(
  versions: readonly ReviewedPriceVersion[], meter: PriceMeter, currency: PricingCurrency, at: number,
  authorities: readonly OfficialPricingAuthority[] = officialPricingAuthorities,
): PriceQuoteResult {
  if (!validMeter(meter) || !validCurrency(currency) || !instant(at)) return blocked("PRICE_SCOPE_INVALID");
  const current = currentVersions(versions, meter, currency, at);
  if (current.length !== 1) return blocked(current.length ? "PRICE_VERSION_CONFLICT" : "NO_CURRENT_OFFICIAL_RATE");
  const [version] = current;
  const sameVersion = versions.filter(entry => entry.id === version.id && validMeter(entry.meter)
    && sameMeter(entry.meter, meter) && entry.currency?.code === currency.code);
  if (sameVersion.length !== 1) return blocked("PRICE_VERSION_CONFLICT");
  const providers = authorities.filter(authority => authority.provider === meter.provider);
  if (providers.length !== 1 || version.review !== "verified_complete" || !key(version.id) || !validCurrency(version.currency)
    || !instant(version.reviewedAt) || version.reviewedAt > at || !instant(version.effectiveFrom) || !instant(version.effectiveUntil)) {
    return blocked("PRICE_UNVERIFIED");
  }
  const origins = providers[0].origins;
  const common = { meter: { ...meter }, currency: { ...currency }, versionId: version.id, quotedAt: at,
    reviewedAt: version.reviewedAt, validUntil: version.effectiveUntil };
  if (version.terms?.kind === "included") {
    const { billedInMeter, receipt } = version.terms;
    if (!validMeter(billedInMeter) || billedInMeter.provider !== meter.provider || sameMeter(billedInMeter, meter)
      || !reviewedReceipt(receipt, origins, version.reviewedAt)) return blocked("PRICE_UNVERIFIED");
    const governing = currentVersions(versions, billedInMeter, currency, at);
    if (governing.length !== 1 || governing[0].terms?.kind !== "priced") return blocked("NO_CURRENT_OFFICIAL_RATE");
    const billed = quoteDsMeter(versions, billedInMeter, currency, at, authorities);
    if (billed.status === "blocked") return billed;
    return { status: "quoted", quote: { ...common, kind: "included", billedInMeter: { ...billedInMeter },
      billedPriceVersionId: billed.quote.versionId, validUntil: Math.min(common.validUntil, billed.quote.validUntil),
      receipt: { ...receipt } } };
  }
  if (version.terms?.kind !== "priced" || !Array.isArray(version.terms.rates)) return blocked("PRICE_UNVERIFIED");

  const usedIds = new Set<string>();
  let highest: { rate: OfficialRate; numerator: bigint; denominator: bigint } | undefined;
  for (const rate of version.terms.rates) {
    const units = unsignedInteger(rate.priceForUnits);
    const amount = ratio(rate.priceMinorUnits);
    if (!key(rate.id) || usedIds.has(rate.id) || !rateBases.has(rate.basis) || !units || !amount
      || !reviewedReceipt(rate.receipt, origins, version.reviewedAt)) return blocked("PRICE_UNVERIFIED");
    usedIds.add(rate.id);
    if (rate.basis !== "list") continue;
    const numerator = amount.numerator;
    const denominator = amount.denominator * units;
    if (!highest || numerator * highest.denominator > highest.numerator * denominator
      || (numerator * highest.denominator === highest.numerator * denominator && rate.id < highest.rate.id)) {
      highest = { rate, numerator, denominator };
    }
  }
  if (!highest) return blocked("NO_CURRENT_OFFICIAL_RATE");
  return { status: "quoted", quote: {
    ...common, kind: "priced", officialRateId: highest.rate.id, receipt: { ...highest.rate.receipt },
    officialMinorUnitsPerUnit: exactRatio(highest.numerator, highest.denominator),
    dsMinorUnitsPerUnit: exactRatio(highest.numerator * 2n, highest.denominator),
  } };
}

/** Calculates against the saved quote, including one from an earlier price version. */
export function calculateQuotedSale(quote: DsPriceQuote, quantity: string): ExactPriceAmount | null {
  const units = unsignedInteger(quantity);
  if (!quote || units === null || !validCurrency(quote.currency)) return null;
  if (quote.kind === "included") {
    return { currency: { ...quote.currency }, minorUnits: exactRatio(0n, 1n) };
  }
  const official = ratio(quote.officialMinorUnitsPerUnit, 128);
  const rate = ratio(quote.dsMinorUnitsPerUnit, 128);
  if (!official || !rate || rate.numerator * official.denominator !== 2n * official.numerator * rate.denominator) return null;
  return { currency: { ...quote.currency }, minorUnits: exactRatio(rate.numerator * units, rate.denominator) };
}

/** Gross margin uses realized revenue and documented metered provider cost. */
export function calculateGrossMargin(revenue: ExactPriceAmount | null, cost: SupplierCostEvidence): ExactPriceAmount | null {
  if (!revenue || cost.status !== "confirmed" || !key(cost.receiptId) || !key(cost.supplierRequestId)
    || !validCurrency(revenue.currency) || !validCurrency(cost.actualCost.currency)
    || revenue.currency.code !== cost.actualCost.currency.code) return null;
  const earned = ratio(revenue.minorUnits, 256, true);
  const spent = ratio(cost.actualCost.minorUnits, 256);
  if (!earned || !spent) return null;
  return { currency: { ...revenue.currency }, minorUnits: exactRatio(
    earned.numerator * spent.denominator - spent.numerator * earned.denominator, earned.denominator * spent.denominator,
  ) };
}
