import { catalogSources } from "./authorities";
import { fxSourceUrl, readUsdCnyFx } from "./fx";
import { beijingPricingDay, dsPricingDayMs } from "./store";
import { synchronizePriceSource } from "./sync";

async function synchronizeFx(db: D1Database, day: number, fetcher: typeof fetch, now: () => number) {
  const { state, checkedAt, snapshotSha256, fx } = await readUsdCnyFx(fetcher, now);
  if (beijingPricingDay(checkedAt) !== day) throw new Error("PRICE_SYNC_SCHEDULE_INVALID");
  await db.prepare(`INSERT INTO ds_price_fx_checks(day_start_ms,checked_at_ms,state,source_url,snapshot_sha256,fx_json)
    SELECT ?1,?2,?3,?4,?5,?6 WHERE NOT EXISTS
    (SELECT 1 FROM ds_price_fx_checks WHERE day_start_ms=?1 AND checked_at_ms=?2 AND state=?3 AND snapshot_sha256 IS ?5)
    ON CONFLICT DO NOTHING`)
    .bind(day, checkedAt, state, fxSourceUrl, snapshotSha256, fx ? JSON.stringify(fx) : null).run();
  return { source: "usd_cny", state };
}

export async function synchronizePriceCatalog(db: D1Database, scheduledTime: number, fetcher = fetch, now = Date.now) {
  const startedAt = now();
  if (!Number.isSafeInteger(scheduledTime) || scheduledTime < dsPricingDayMs ||
    beijingPricingDay(startedAt) !== scheduledTime || beijingPricingDay(scheduledTime) !== scheduledTime) {
    throw new Error("PRICE_SYNC_SCHEDULE_INVALID");
  }
  const jobs = catalogSources.map(async source => ({ source: source.id,
    ...await synchronizePriceSource(db, scheduledTime, fetcher, now, source) }));
  // Each source commits independently. A D1 failure is visible to Cron after all siblings finish.
  const results = await Promise.allSettled([...jobs, synchronizeFx(db, scheduledTime, fetcher, now)]);
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}
