import type { PriceMeter, ReviewedPriceVersion } from "../contracts/ds-pricing";
import { loadPriceBook } from "./catalog-store";
import type { ReviewedFxVersion } from "./fx";
import { quoteCnySale } from "./quote";

// Private, before markup. Only the reviewed price book supplies rates or FX.
// A cache hit replaces an input unit, it does not create a second unit.
export function peakResourceRate(versions: readonly ReviewedPriceVersion[], fx: ReviewedFxVersion | null,
  meter: PriceMeter, at: number) {
  const scope = meter.meter === "cached_input" ? { ...meter, meter: "uncached_input" } : meter;
  const result = quoteCnySale(versions, fx, scope, "1", at);
  if (result.status !== "quoted") throw new Error(result.reason);
  const { price, fx: fixing, effectiveFrom, validUntil, verifiedAt } = result.lock;
  if (price.kind !== "priced") throw new Error("USE_PARENT_METER");
  const rate = price.officialMinorUnitsPerUnit;
  return {
    policy: "ds-peak.v1", ...scope, version: price.versionId, rateId: price.officialRateId,
    currency: price.currency.code, ...price.receipt, effectiveFrom, validUntil, verifiedAt,
    microsPerUnit: { numerator: String(BigInt(rate.numerator) * 10_000n), denominator: rate.denominator },
    fx: fixing && { id: fixing.id, source: fixing.sourceUrl, ...fixing.cnyPerUsd,
      observationDate: fixing.observationDate, snapshotSha256: fixing.snapshotSha256,
      effectiveFrom: fixing.checkedAt, validUntil: fixing.validUntil },
  } as const;
}

export async function dsResourceCatalog(db: D1Database, meters: readonly PriceMeter[], at = Date.now()) {
  if (!meters.length || meters.length > 32) throw new Error("PRICE_SCOPE_INVALID");
  const book = await loadPriceBook(db, at);
  return meters.map(meter => peakResourceRate(book.versions, book.fx, meter, at));
}
