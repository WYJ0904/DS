import type { PriceMeter, ReviewedPriceVersion } from "../contracts/ds-pricing";
import { deepSeekCurrency, deepSeekUsdCurrency, priceScopeKey } from "./deepseek";
import type { CatalogTariff } from "./authorities";
import { currentUsdCnyFx, type ReviewedFxVersion } from "./fx";
import { beijingPricingDay, dsPricingDayMs, loadCurrentReviewedPrices } from "./store";
import { quoteCnySale, replayCnyVersions, type CnyQuoteReference } from "./quote";

interface VersionRow {
  id: string;
  meterKey: string;
  terms: string;
  effectiveFrom: number;
  checkedAt: number;
  digest: string;
  url: string;
}

/** The original day and receipt cutoff also reconstruct a historical price book. */
export async function loadPriceBook(db: D1Database, at: number) {
  if (!Number.isSafeInteger(at) || at < dsPricingDayMs) return { versions: [], fx: null, expanded: false };
  // Before the staged schema is promoted, the existing production catalog stays readable.
  const expanded = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_price_fx_checks'").first();
  if (!expanded) return { versions: await loadCurrentReviewedPrices(db, at), fx: null, expanded: false };
  const day = beijingPricingDay(at);
  const [prices, fixing] = await db.batch([
    db.prepare(`SELECT v.id,v.meter_key AS meterKey,v.terms_json AS terms,v.effective_from_ms AS effectiveFrom,
        r.checked_at_ms AS checkedAt,r.snapshot_sha256 AS digest,r.source_url AS url
      FROM ds_price_sync_receipts r JOIN ds_price_sync_scopes s ON s.receipt_id=r.id
      JOIN ds_price_catalog_versions v ON v.id=s.price_version_id AND v.meter_key=s.meter_key
      WHERE r.day_start_ms=?1 AND r.checked_at_ms<=?2 AND r.state='verified' ORDER BY v.meter_key`).bind(day, at),
    db.prepare("SELECT fx_json AS fixing, (SELECT MIN(h.checked_at_ms) FROM ds_price_fx_checks h WHERE h.state='verified' AND json_extract(h.fx_json,'$.id')=json_extract(f.fx_json,'$.id')) AS firstEffective FROM ds_price_fx_checks f WHERE day_start_ms=? AND checked_at_ms<=? AND state='verified'").bind(day, at),
  ]);
  const versions: ReviewedPriceVersion[] = [];
  for (const row of prices.results as unknown as VersionRow[]) {
    const tariff = JSON.parse(row.terms) as CatalogTariff & { currency?: string };
    if (priceScopeKey(tariff.meter) !== row.meterKey) continue;
    // 0054 rows predate the explicit currency field and exclusively represent DeepSeek CNY.
    const currency = tariff.currency ?? (tariff.meter.provider === "deepseek" ? "CNY" : null);
    if (currency !== "USD" && currency !== "CNY") continue;
    const receipt = { sourceUrl: row.url, retrievedAt: row.checkedAt, snapshotSha256: row.digest };
    versions.push({ id: row.id, meter: tariff.meter, currency: currency === "USD" ? deepSeekUsdCurrency : deepSeekCurrency,
      effectiveFrom: row.effectiveFrom, effectiveUntil: day + dsPricingDayMs, reviewedAt: row.checkedAt, review: "verified_complete",
      terms: "rates" in tariff ? { kind: "priced", rates: tariff.rates.map(rate => ({ ...rate, receipt })) }
        : { kind: "included", billedInMeter: tariff.billedInMeter, receipt } });
  }
  const record = fixing.results[0] as { fixing: string; firstEffective: number } | undefined;
  const fx: ReviewedFxVersion | null = record ? { ...JSON.parse(record.fixing), effectiveFrom: record.firstEffective } : null;
  return { versions, fx: currentUsdCnyFx(fx, at) ? fx : null, expanded: true };
}

export async function quoteCurrentSale(db: D1Database, meter: PriceMeter, quantity: string, at = Date.now()) {
  const book = await loadPriceBook(db, at);
  return quoteCnySale(book.versions, book.fx, meter, quantity, at);
}

export async function replayLockedSale(db: D1Database, reference: CnyQuoteReference, quantity: string) {
  const book = await loadPriceBook(db, reference.quotedAt);
  return replayCnyVersions(book.versions, book.fx, reference, quantity);
}
