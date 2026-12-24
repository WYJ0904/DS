import {
  addExactPriceAmounts, calculateQuotedSale, exactRatio, quoteDsMeter,
  type DsPriceQuote, type ExactPriceAmount, type PriceMeter, type PriceQuoteResult, type ReviewedPriceVersion,
} from "../contracts/ds-pricing";
import { deepSeekCurrency as cny, deepSeekPublicScopes, deepSeekUsdCurrency as usd, samePriceMeter } from "./deepseek";
import { currentUsdCnyFx, type ReviewedFxVersion } from "./fx";

/** Private server evidence. Public routes project their own field allowlist. */
export interface CnyQuoteLock {
  readonly price: DsPriceQuote;
  readonly fx: ReviewedFxVersion | null;
  readonly effectiveFrom: number;
  readonly verifiedAt: number;
  readonly validUntil: number;
}

export type CnySaleResult =
  | { status: "quoted"; lock: CnyQuoteLock; amount: ExactPriceAmount }
  | Extract<PriceQuoteResult, { status: "blocked" }>
  | { status: "blocked"; reason: "FX_UNVERIFIED" | "QUANTITY_INVALID" | "LOCKED_VERSION_MISMATCH" };

/** Recalculate with the server-held lock, including after expiry. Never accept lock terms from callers outside the server. */
export function replayCnySale(lock: CnyQuoteLock, quantity: string): ExactPriceAmount | null {
  const sale = calculateQuotedSale(lock.price, quantity);
  if (!sale) return null;
  if (sale.currency.code === "CNY") return lock.fx === null ? sale : null;
  if (!currentUsdCnyFx(lock.fx, lock.price.quotedAt)) return null;
  // Both ISO currencies have two minor-unit digits. USD cents * CNY/USD gives CNY fen.
  const rate = lock.fx.cnyPerUsd;
  return { currency: cny, minorUnits: exactRatio(
    BigInt(sale.minorUnits.numerator) * BigInt(rate.numerator), BigInt(sale.minorUnits.denominator) * BigInt(rate.denominator),
  ) };
}

export function quoteCnySale(
  versions: readonly ReviewedPriceVersion[], fx: ReviewedFxVersion | null, meter: PriceMeter, quantity: string, at: number,
): CnySaleResult {
  if (!meter) return { status: "blocked", reason: "PRICE_SCOPE_INVALID" };
  const hasCnyAuthority = deepSeekPublicScopes.some(scope => samePriceMeter(scope.meter, meter))
    || versions.some(version => samePriceMeter(version.meter, meter) && version.currency?.code === "CNY");
  const result = quoteDsMeter(versions, meter, hasCnyAuthority ? cny : usd, at);
  if (result.status === "blocked") return result;
  const price = result.quote;
  const rate = hasCnyAuthority ? null : fx;
  if (!hasCnyAuthority && !currentUsdCnyFx(rate, at)) return { status: "blocked", reason: "FX_UNVERIFIED" };
  const applicable = versions.filter(version => version.currency.code === price.currency.code
    && (version.id === price.versionId && samePriceMeter(version.meter, meter)
      || price.kind === "included" && version.id === price.billedPriceVersionId && samePriceMeter(version.meter, price.billedInMeter)));
  const lock = { price, fx: rate, effectiveFrom: Math.max(rate?.effectiveFrom ?? 0, ...applicable.map(version => version.effectiveFrom)),
    verifiedAt: Math.max(rate?.checkedAt ?? 0, ...applicable.map(version => version.reviewedAt)),
    validUntil: Math.min(price.validUntil, rate?.validUntil ?? price.validUntil) };
  const amount = replayCnySale(lock, quantity);
  return amount ? { status: "quoted", lock, amount } : { status: "blocked", reason: "QUANTITY_INVALID" };
}

/** Rehydrate by immutable IDs against the authoritative book as of the original instant. */
export interface CnyQuoteReference {
  readonly meter: PriceMeter;
  readonly quotedAt: number;
  readonly priceVersion: string;
  readonly fxVersion: string | null;
  readonly billedPriceVersion: string | null;
}

export function replayCnyVersions(
  versions: readonly ReviewedPriceVersion[], fx: ReviewedFxVersion | null, reference: CnyQuoteReference, quantity: string,
): CnySaleResult {
  const result = quoteCnySale(versions, fx, reference.meter, quantity, reference.quotedAt);
  if (result.status === "blocked") return result;
  const { price } = result.lock;
  if (price.versionId !== reference.priceVersion || (result.lock.fx?.id ?? null) !== reference.fxVersion
    || (price.kind === "included" ? price.billedPriceVersionId : null) !== reference.billedPriceVersion) {
    return { status: "blocked", reason: "LOCKED_VERSION_MISMATCH" };
  }
  return result;
}

/** Exact major-unit display. Repeating decimals use a reduced yuan fraction. */
export function formatCnyAmount(amount: ExactPriceAmount): string {
  if (amount.currency.code !== "CNY") throw new Error("PRICE_CURRENCY_MISMATCH");
  if (BigInt(amount.minorUnits.denominator) <= 0n || BigInt(amount.minorUnits.numerator) < 0n) throw new Error("SALE_AMOUNT_INVALID");
  const yuan = exactRatio(BigInt(amount.minorUnits.numerator), BigInt(amount.minorUnits.denominator) * 100n);
  const numerator = BigInt(yuan.numerator);
  const denominator = BigInt(yuan.denominator);
  let factor = denominator;
  for (const prime of [2n, 5n]) while (factor % prime === 0n) factor /= prime;
  if (factor !== 1n) return yuan.numerator + "/" + yuan.denominator;
  let remainder = numerator % denominator;
  let fraction = "";
  while (remainder) {
    remainder *= 10n;
    fraction += (remainder / denominator).toString();
    remainder %= denominator;
  }
  return (numerator / denominator).toString() + (fraction ? "." + fraction : "");
}

/** One nonnegative transaction total, rounded half up to integer fen once. Does not post a charge. */
export function roundCnyTotalToFen(lines: readonly ExactPriceAmount[]): string {
  if (lines.some(line => BigInt(line.minorUnits.denominator) <= 0n || BigInt(line.minorUnits.numerator) < 0n)) {
    throw new Error("SALE_AMOUNT_INVALID");
  }
  const amount = addExactPriceAmounts(cny, lines);
  const numerator = BigInt(amount.minorUnits.numerator);
  const denominator = BigInt(amount.minorUnits.denominator);
  return ((numerator * 2n + denominator) / (denominator * 2n)).toString();
}
