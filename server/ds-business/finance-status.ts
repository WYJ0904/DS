import type { Comparison, SyncView } from "../ds-billing/service";
import type { BusinessBudgetPeriod, BusinessComparison, BusinessFinanceProvider, BusinessPriceCheck, BusinessSync } from "../contracts/ds-business-finance";
import { openAiBudgetTotals } from "../ds-models/openai-budget";
import { catalogSources } from "../ds-pricing/authorities";
import { currentUsdCnyFx, fxSourceUrl, type ReviewedFxVersion } from "../ds-pricing/fx";
import { beijingPricingDay, dsPricingDayMs } from "../ds-pricing/source";

export const financeProviders = ["deepseek", "openai", "google"] as const;
export const billingSyncFields = `id,provider,status,source,scope,started_at AS startedAt,finished_at AS finishedAt,
  period_start AS periodStart,period_end AS periodEnd,through_at AS throughAt,trigger`;
export const financeProvider = (provider: string) => provider === "gemini" ? "google" : provider as BusinessFinanceProvider;

type SyncRow = Omit<SyncView, "errorCode"> & { comparisonJson: string | null };
function syncView(row: SyncRow): BusinessSync {
  const { id, provider, status, source, scope, startedAt, finishedAt, periodStart, periodEnd, throughAt, trigger } = row;
  return { id, status, source, scope: provider === "deepseek" ? null : scope, startedAt, finishedAt,
    periodStart, periodEnd, throughAt, trigger, provider: financeProvider(provider) };
}

export async function readBusinessSyncStatus(db: D1Database, providers: readonly BusinessFinanceProvider[]) {
  const scopes = JSON.stringify(providers.map(p => p === "google" ? "gemini" : p));
  const result = await db.prepare(`WITH ranked AS (
    SELECT ${billingSyncFields},comparison_json AS comparisonJson,
      row_number() OVER(PARTITION BY provider ORDER BY started_at DESC,rowid DESC) AS attemptRank,
      row_number() OVER(PARTITION BY provider ORDER BY status='posted' DESC,started_at DESC,rowid DESC) AS postedRank
    FROM ds_billing_syncs WHERE provider IN (SELECT value FROM json_each(?))
  ) SELECT * FROM ranked WHERE attemptRank=1 OR (postedRank=1 AND status='posted')`).bind(scopes)
    .all<SyncRow & { attemptRank: number; postedRank: number }>();
  return providers.map(provider => {
    const rows = result.results.filter(row => financeProvider(row.provider) === provider);
    const latest = rows.find(row => row.attemptRank === 1);
    const posted = rows.find(row => row.postedRank === 1 && row.status === "posted");
    const evidence = latest?.status === "awaiting_posting" ? latest : posted;
    const comparison = (evidence?.comparisonJson ? JSON.parse(evidence.comparisonJson) as Comparison[] : [])
      .map(({ scope, periodStart, periodEnd, currency, officialAmount, localAmount, difference, status,
        balanceChange, localCalls, pendingCostRows }): BusinessComparison => ({ provider,
        scope: provider === "deepseek" ? null : scope, periodStart, periodEnd, currency, officialAmount, localAmount,
        difference, status, balanceChange, localCalls, pendingCostRows }));
    return { provider, status: latest?.status ?? "missing", lastSync: latest ? syncView(latest) : null,
      lastPosted: posted ? syncView(posted) : null, comparison };
  });
}

export async function readBusinessBudget(db: D1Database, start: number, end: number, now: number) {
  // Grant availability and configured budget have separate lifecycles. The admission CTE
  // applies reservations and settlements once against the manually verified grant snapshot.
  const result = await db.prepare(`${openAiBudgetTotals}, observed AS (
    SELECT *, verified=1 AND balance_verified_at<ends_at AS known,
      starts_at<=?2 AND ends_at>?2 AS current FROM budgets
  ) SELECT id,organization_id AS organization,project_id AS project,starts_at AS startsAt,ends_at AS endsAt,
    CASE WHEN ends_at<=?2 THEN 'expired' WHEN starts_at>?2 THEN 'future'
      WHEN known THEN 'active' ELSE 'unverified' END AS status,
    CAST(CASE WHEN known THEN granted_micros END AS TEXT) AS grantMicros,
    CAST(CASE WHEN known THEN confirmed_upstream_usage_micros END AS TEXT) AS confirmedUpstreamUsageMicros,
    CASE WHEN known THEN balance_verified_at END AS verifiedAt,
    CAST(CASE WHEN known AND current THEN max(0,gift_remaining) END AS TEXT) AS availableGrantMicros,
    enabled,CAST(monthly_budget_micros AS TEXT) AS monthlyBudgetMicros,
    CAST(daily_budget_micros AS TEXT) AS dailyBudgetMicros,CAST(period_spend AS TEXT) AS localCommittedMicros,
    CAST(unknown_micros AS TEXT) AS unknownMicros,
    CAST(CASE WHEN enabled=1 AND known AND current THEN max(0,min(monthly_remaining,daily_remaining,gift_remaining)) END AS TEXT)
      AS estimatedBudgetRemainingMicros,'manual_upstream_confirmation' AS source
  FROM observed WHERE (starts_at<?3 AND ends_at>?1) OR current OR enabled=1
  ORDER BY starts_at DESC,id`).bind(start, now, end).all<Omit<BusinessBudgetPeriod, "budgetEnabled"> & { enabled: number }>();
  return result.results.map(({ enabled, ...row }): BusinessBudgetPeriod => ({ ...row, budgetEnabled: enabled === 1 }));
}

export async function readBusinessPricing(db: D1Database, providers: readonly BusinessFinanceProvider[], now: number) {
  const day = beijingPricingDay(now);
  const [receipts, scopes, fixing] = await db.batch([
    db.prepare(`WITH ranked AS (SELECT source_id AS id,state,day_start_ms AS dayStart,checked_at_ms AS checkedAt,
      row_number() OVER(PARTITION BY source_id ORDER BY checked_at_ms DESC,rowid DESC) AS rank
      FROM ds_price_sync_receipts WHERE checked_at_ms<=?) SELECT id,state,dayStart,checkedAt FROM ranked WHERE rank=1`).bind(now),
    db.prepare(`SELECT r.source_id AS id,count(DISTINCT s.meter_key) AS covered FROM ds_price_sync_receipts r
      JOIN ds_price_sync_scopes s ON s.receipt_id=r.id WHERE r.day_start_ms=? AND r.checked_at_ms<=? AND r.state='verified'
      GROUP BY r.source_id`).bind(day, now),
    db.prepare(`WITH latest AS (SELECT * FROM ds_price_fx_checks WHERE checked_at_ms<=?1 ORDER BY checked_at_ms DESC,id DESC LIMIT 1),
      current_verified AS (SELECT * FROM ds_price_fx_checks WHERE checked_at_ms<=?1 AND day_start_ms=?2 AND state='verified')
      SELECT day_start_ms AS dayStart,checked_at_ms AS checkedAt,state,fx_json AS evidence,0 AS currentVerified FROM latest
      UNION ALL SELECT day_start_ms,checked_at_ms,state,fx_json,1 FROM current_verified`).bind(now, day),
  ]);
  type Receipt = { id: string; checkedAt: number; dayStart: number; state: string };
  const attempts = new Map((receipts.results as unknown as Receipt[]).map(row => [row.id, row]));
  const coverage = new Map((scopes.results as unknown as { id: string; covered: number }[]).map(row => [row.id, row.covered]));
  const checks = catalogSources.filter(source => providers.includes(financeProvider(source.provider)))
    .map(({ id, provider, url, scopes }): BusinessPriceCheck => {
      const latest = attempts.get(id);
      const covered = coverage.get(id) ?? 0;
      const status = covered === scopes.length ? "verified" : covered > 0 ? "partial"
        : !latest ? "missing" : latest.dayStart < day ? "expired" : "failed";
      return { id, provider: financeProvider(provider), source: url, status, checkedAt: latest?.checkedAt ?? null,
        validUntil: status === "verified" ? day + dsPricingDayMs : null,
        lastAttemptFailed: latest?.dayStart === day && latest.state !== "verified" };
    });
  if (providers.some(provider => provider !== "deepseek")) {
    const rows = fixing.results as unknown as (Receipt & { evidence: string | null; currentVerified: number })[];
    const latest = rows.find(row => row.currentVerified === 0);
    const verified = rows.find(row => row.currentVerified === 1)?.evidence;
    const fx = verified ? JSON.parse(verified) as ReviewedFxVersion : null;
    const valid = currentUsdCnyFx(fx, now);
    const status = valid ? "verified" : !latest ? "missing" : latest.dayStart < day || latest.state === "stale"
      || latest.state === "verified" ? "expired" : "failed";
    checks.push({ id: "usd_cny", provider: null, source: fxSourceUrl, status, checkedAt: valid ? fx.checkedAt : latest?.checkedAt ?? null,
      validUntil: valid ? fx.validUntil : null, lastAttemptFailed: latest?.dayStart === day && latest.state !== "verified" });
  }
  return checks;
}
