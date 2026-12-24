import { activeAdmin, adminArgs, type AdminActor } from "../ds-admin/actor";
import { deepSeekSource, type CatalogSource, type CatalogTariff } from "./authorities";
import { quoteDsMeter, type PricingCurrency, type ReviewedPriceVersion } from "../contracts/ds-pricing";
import {
  deepSeekCurrency, deepSeekPricingSource, deepSeekPublicScopes, priceScopeKey, type DeepSeekTariff,
} from "./deepseek";

import { beijingPricingDay, dsPricingDayMs, pricingHash } from "./source";
export { beijingPricingDay, dsPricingDayMs, pricingHash };
export const dsPricingSourceId = "deepseek_cny";
const nowValid = (at: number) => Number.isSafeInteger(at) && at >= 28_800_000;
const completeScopeKeys = new Set(deepSeekPublicScopes.map(scope => priceScopeKey(scope.meter)));

type PriceSyncState = "verified" | "source_unavailable" | "format_changed";
interface PriceObservation {
  dayStart: number;
  checkedAt: number;
  snapshotSha256: string | null;
  state: PriceSyncState;
  tariffs: readonly CatalogTariff[];
}

interface CurrentRow {
  id: string;
  meterKey: string;
  termsJson: string;
  effectiveFrom: number;
  checkedAt: number;
  snapshotSha256: string;
}

/** The published day is one atomic D1 transaction. Retried Cron invocations cannot overwrite it. */
export async function publishPriceObservation(db: D1Database, observation: PriceObservation,
  authority?: CatalogSource, reviewer?: AdminActor) {
  const source = authority ?? deepSeekSource;
  const { dayStart, checkedAt, snapshotSha256, state, tariffs } = observation;
  const verificationId = crypto.randomUUID();
  const keys = tariffs.map(({ meter }) => priceScopeKey(meter));
  const permitted = new Set(source.scopes.map(scope => priceScopeKey(scope.meter)));
  if (!nowValid(checkedAt) || beijingPricingDay(checkedAt) !== dayStart
    || ((state === "verified") !== (tariffs.length > 0)) || reviewer && tariffs.length !== 1
    || new Set(keys).size !== keys.length || keys.some(key => !permitted.has(key))) throw new Error("PRICE_OBSERVATION_INVALID");

  const args = [verificationId, source.id, dayStart, checkedAt, state, snapshotSha256];
  // The original DeepSeek writer also runs on deployed 0054 during staged upgrades.
  const legacy = !authority && !reviewer;
  const fields = legacy ? "" : ",source_url,review_scope,reviewed_by";
  const values = legacy ? "" : ",?7,?8,?9";
  if (!legacy) args.push(source.url, reviewer ? keys[0] : "", reviewer?.userId ?? null);
  let eligible = "NOT EXISTS (SELECT 1 FROM ds_price_sync_receipts WHERE source_id=?2 AND day_start_ms=?3 AND state='verified')";
  if (reviewer) {
    const adminFence = activeAdmin.replace(/\?([123])/gu, (_, n: string) => "?" + (Number(n) + 9));
    args.push(...adminArgs(reviewer));
    eligible = `NOT EXISTS (SELECT 1 FROM ds_price_sync_scopes s JOIN ds_price_sync_receipts r ON r.id=s.receipt_id
      WHERE r.source_id=?2 AND r.day_start_ms=?3 AND s.meter_key=?8) AND ${adminFence}`;
  } else if (!legacy && state === "verified") {
    // A retry after a partially parsed document may fill only previously missing scopes.
    args.push(JSON.stringify(keys));
    eligible = `EXISTS (SELECT 1 FROM json_each(?10) k WHERE NOT EXISTS (
      SELECT 1 FROM ds_price_sync_scopes s JOIN ds_price_sync_receipts r ON r.id=s.receipt_id
      WHERE r.source_id=?2 AND r.day_start_ms=?3 AND s.meter_key=k.value))`;
  } else if (!legacy) {
    eligible = `NOT EXISTS (SELECT 1 FROM ds_price_sync_receipts WHERE source_id=?2 AND checked_at_ms=?4
      AND state=?5 AND snapshot_sha256 IS ?6)`;
  }
  const receipt = db.prepare(`INSERT INTO ds_price_sync_receipts(id,source_id,day_start_ms,checked_at_ms,state,snapshot_sha256${fields})
    SELECT ?1,?2,?3,?4,?5,?6${values} WHERE ${eligible} ON CONFLICT DO NOTHING RETURNING id`).bind(...args);
  if (!tariffs.length) {
    const result = await receipt.all();
    return { recorded: result.results.length === 1, changedScopes: 0 };
  }

  const items = await Promise.all(tariffs.map(async (tariff, i) => {
    const terms = JSON.stringify(source.provider === "deepseek" ? tariff : { ...tariff, currency: "USD" });
    return { key: keys[i], id: crypto.randomUUID(), hash: await pricingHash(terms), terms };
  }));
  const batch = JSON.stringify(items);
  // Expand bounded provider snapshots in SQL. Large catalogs still publish atomically in three statements.
  const pending = `WITH pending AS (
    SELECT json_extract(value,'$.key') AS k,json_extract(value,'$.id') AS vid,
      json_extract(value,'$.hash') AS hash,json_extract(value,'$.terms') AS terms FROM json_each(?1)
    WHERE EXISTS (SELECT 1 FROM ds_price_sync_receipts WHERE id=?2)
      AND NOT EXISTS (SELECT 1 FROM ds_price_sync_scopes s JOIN ds_price_sync_receipts r ON r.id=s.receipt_id
        WHERE s.meter_key=json_extract(value,'$.key') AND r.day_start_ms=?4)
  )`;
  const results = await db.batch([receipt,
    db.prepare(pending + ` INSERT INTO ds_price_catalog_versions(id,meter_key,effective_from_ms,terms_sha256,terms_json)
      SELECT vid,k,?3,hash,terms FROM pending WHERE hash IS NOT
        (SELECT terms_sha256 FROM ds_price_catalog_versions WHERE meter_key=k ORDER BY effective_from_ms DESC LIMIT 1)
      RETURNING id`).bind(batch, verificationId, checkedAt, dayStart),
    db.prepare(pending + ` INSERT INTO ds_price_sync_scopes(receipt_id,meter_key,price_version_id)
      SELECT ?2,k,(SELECT id FROM ds_price_catalog_versions WHERE meter_key=k AND effective_from_ms<=?3
        ORDER BY effective_from_ms DESC LIMIT 1) FROM pending`).bind(batch, verificationId, checkedAt, dayStart),
  ]);
  return { recorded: results[0].results.length === 1, changedScopes: results[1].results.length };
}

/** Current tariffs only. Callers lock the returned immutable version IDs in their charge records. */
export async function loadCurrentReviewedPrices(
  db: D1Database, at = Date.now(), currency: PricingCurrency["code"] = "CNY",
): Promise<ReviewedPriceVersion[]> {
  // 0054 deliberately records only the CNY authority. Internal USD admission
  // uses the separately verified official source, never an older CNY snapshot.
  if (currency !== "CNY" || !nowValid(at)) return [];
  const day = beijingPricingDay(at);
  const { results } = await db.prepare(`SELECT v.id,v.meter_key AS meterKey,v.terms_json AS termsJson,
      v.effective_from_ms AS effectiveFrom,r.checked_at_ms AS checkedAt,r.snapshot_sha256 AS snapshotSha256
    FROM ds_price_sync_receipts r JOIN ds_price_sync_scopes s ON s.receipt_id=r.id
    JOIN ds_price_catalog_versions v ON v.meter_key=s.meter_key AND v.id=s.price_version_id
    WHERE r.source_id=?1 AND r.day_start_ms=?2 AND r.checked_at_ms<=?3 AND r.state='verified'
    ORDER BY v.meter_key`)
    .bind(dsPricingSourceId, day, at).all<CurrentRow>();
  return results.flatMap(row => {
    try {
      const tariff = JSON.parse(row.termsJson) as DeepSeekTariff;
      if (!tariff?.meter || priceScopeKey(tariff.meter) !== row.meterKey || !completeScopeKeys.has(row.meterKey)) return [];
      const receipt = { sourceUrl: deepSeekPricingSource, retrievedAt: row.checkedAt, snapshotSha256: row.snapshotSha256 };
      const version: ReviewedPriceVersion = {
        id: row.id, meter: tariff.meter, currency: deepSeekCurrency, reviewedAt: row.checkedAt,
        effectiveFrom: row.effectiveFrom, effectiveUntil: day + dsPricingDayMs, review: "verified_complete",
        terms: { kind: "priced", rates: tariff.rates.map(rate => ({ ...rate, receipt })) },
      };
      return quoteDsMeter([version], tariff.meter, deepSeekCurrency, at).status === "quoted" ? [version] : [];
    } catch {
      return [];
    }
  });
}
