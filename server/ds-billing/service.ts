import { openAiBilling, deepSeekBalance } from "./providers";
import { googleBilling } from "./google";
import { BillingError, total, type BillingEnvironment, type Sample, type Supplier } from "./common";

const sources = { deepseek: "DeepSeek /user/balance", openai: "OpenAI Projects / Usage / Costs",
  gemini: "Google Cloud Billing Export / BigQuery" } as const;
const adapters = { deepseek: deepSeekBalance, openai: openAiBilling, gemini: googleBilling };
export interface Comparison {
  provider: Supplier; scope: string; periodStart: number; periodEnd: number; currency: string | null;
  balanceChange?: string | null; localCalls?: number; pendingCostRows?: number; officialAmount: string | null; localAmount: string | null; difference: string | null; status: string;
}
async function localCosts(db: D1Database, provider: "deepseek" | "google", start: number, end: number, currency: string) {
  const counts = await db.prepare(`SELECT count(*) AS localCalls,count(CASE WHEN cost_amount IS NULL THEN 1 END) AS pendingCostRows
    FROM ds_supplier_calls WHERE id NOT GLOB 'legacy_*' AND provider=? AND started_at>=? AND started_at<?`)
    .bind(provider, start * 1000, end * 1000).first<{ localCalls: number; pendingCostRows: number }>();
  const { localCalls, pendingCostRows } = counts ?? { localCalls: 0, pendingCostRows: 0 };
  let localAmount: string | null = null;
  if (localCalls && !pendingCostRows) {
    const values = await db.prepare(`SELECT cost_amount AS amount FROM ds_supplier_calls WHERE id NOT GLOB 'legacy_*' AND provider=?
      AND started_at>=? AND started_at<? AND currency=?`).bind(provider, start * 1000, end * 1000, currency)
      .all<{ amount: string }>();
    if (values.results.length) localAmount = total(values.results.map(row => row.amount));
  }
  return { localCalls, pendingCostRows, localAmount };
}
async function compare(db: D1Database, provider: Supplier, sample: Sample): Promise<Comparison[]> {
  const { scope, periodStart, periodEnd } = sample;
  const base = { provider, scope, periodStart, periodEnd, localAmount: null, difference: null };
  if (provider === "deepseek") {
    const prior = await db.prepare(`SELECT id,through_at AS at FROM ds_billing_syncs WHERE provider='deepseek'
      AND scope=? AND status='posted' AND through_at<? ORDER BY through_at DESC LIMIT 1`)
      .bind(scope, periodEnd).first<{ id: string; at: number }>();
    const balances = sample.lines.filter(l => l.metric === "total_balance" && l.currency);
    return Promise.all(balances.map(async balance => {
      const currency = balance.currency!;
      const previous = prior && await db.prepare("SELECT quantity FROM ds_billing_lines WHERE sync_id=? AND currency=? AND metric='total_balance'")
        .bind(prior.id, currency).first<{ quantity: string }>();
      const local = prior && await localCosts(db, "deepseek", prior.at, periodEnd, currency);
      // A balance movement includes top-ups and grant changes; it cannot establish supplier spend.
      return { ...base, ...local, periodStart: prior?.at ?? periodEnd, currency, officialAmount: null, difference: null,
        balanceChange: previous ? total([previous.quantity, balance.quantity.startsWith("-") ? balance.quantity.slice(1) : "-" + balance.quantity]) : null, status: "balance_only" };
    }));
  }
  const charges = sample.lines.filter(l => provider === "openai" ? l.category === "project_cost"
    : provider === "gemini" && l.category === "model_api" && l.metric === "posted_cost");
  const currencies = [...new Set(charges.map(line => line.currency))];
  if (!currencies.length) return [{ ...base, currency: null, officialAmount: null,
    status: "awaiting_cost" }];
  if (provider === "gemini") return Promise.all(currencies.map(async currency => ({ ...base, ...await localCosts(db, "google", periodStart, periodEnd, currency!), currency,
    officialAmount: total(charges.filter(l => l.currency === currency).map(l => l.quantity)), status: "local_scope_unverified" })));
  const [org, project] = scope.split("/");
  const local = await db.prepare(`SELECT CAST(sum(r.settled_micros) AS TEXT) AS micros,
    count(CASE WHEN r.state NOT IN ('settled','released') THEN 1 END) AS pending
    FROM ds_openai_usage_reservations r JOIN ds_openai_budget_periods p ON p.id=r.period_id
    WHERE p.organization_id=? AND p.project_id=? AND r.started_at>=? AND r.started_at<?`)
    .bind(org, project, periodStart, periodEnd).first<{ micros: string | null; pending: number }>();
  return currencies.map(currency => {
    const officialAmount = total(charges.filter(line => line.currency === currency).map(line => line.quantity));
    if (currency !== "USD" || !local || local.pending || local.micros === null) return {
      ...base, currency, officialAmount, status: "local_usage_pending" };
    const digits = local.micros.padStart(7, "0");
    const localAmount = total([digits.slice(0, -6) + "." + digits.slice(-6)]);
    const difference = total([officialAmount, "-" + localAmount]);
    return { ...base, currency, officialAmount, localAmount, difference,
      status: difference === "0" ? "aggregate_matches_estimate" : "aggregate_difference" };
  });
}

export async function refreshBilling(env: BillingEnvironment, provider: Supplier, trigger: "scheduled" | "manual",
  fetcher: typeof fetch = fetch, now = Math.floor(Date.now() / 1000)) {
  const { DB: db } = env;
  const id = crypto.randomUUID();
  const [, claim] = await db.batch([
    db.prepare(`UPDATE ds_billing_syncs SET status='failed',finished_at=?,error_code='INTERRUPTED'
      WHERE provider=? AND status='running' AND started_at<?`).bind(now, provider, now - 900),
    db.prepare(`INSERT INTO ds_billing_syncs(id,provider,source,trigger,started_at,status) VALUES(?,?,?,?,?,'running')
      ON CONFLICT DO NOTHING`).bind(id, provider, sources[provider], trigger, now),
  ]);
  if (!claim.meta.changes) {
    const active = await db.prepare("SELECT id,status FROM ds_billing_syncs WHERE provider=? ORDER BY started_at DESC,rowid DESC LIMIT 1")
      .bind(provider).first<{ id: string; status: string }>();
    return { id: active?.id, provider, status: active?.status ?? "running", errorCode: null };
  }
  try {
    const sample = await adapters[provider](env, now, fetcher);
    const comparison = await compare(db, provider, sample);
    // Rows only become visible once every page has been validated and persisted.
    const insert = db.prepare(`INSERT INTO ds_billing_lines(sync_id,line_no,period_start,period_end,category,metric,quantity,
      unit,currency,label,evidence_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    for (let offset = 0; offset < sample.lines.length; offset += 50) {
      await db.batch(sample.lines.slice(offset, offset + 50).map((l, i) => insert.bind(id, offset + i,
        l.periodStart, l.periodEnd, l.category, l.metric, l.quantity, l.unit, l.currency, l.label, JSON.stringify(l.evidence))));
    }
    const status = sample.lines.length ? "posted" : "awaiting_posting";
    const write = await db.prepare(`UPDATE ds_billing_syncs SET status=?,finished_at=unixepoch(),scope=?,period_start=?,
      period_end=?,through_at=?,comparison_json=? WHERE id=? AND status='running'`).bind(status, sample.scope,
        sample.periodStart, sample.periodEnd, sample.throughAt, JSON.stringify(comparison), id).run();
    if (!write.meta.changes) return { id, provider, status: "failed", errorCode: "INTERRUPTED" };
    return { id, provider, status, errorCode: null };
  } catch (error) {
    // Transport exceptions and vendor response bodies can contain credentials or customer identifiers.
    const errorCode = error instanceof BillingError ? error.message : "SYNC_UNAVAILABLE";
    const status = errorCode.startsWith("MISSING_") ? "unconfigured" : "failed";
    await db.prepare("UPDATE ds_billing_syncs SET status=?,finished_at=unixepoch(),error_code=? WHERE id=? AND status='running'")
      .bind(status, errorCode, id).run();
    return { id, provider, status, errorCode };
  }
}

export interface SyncView {
  id: string; provider: Supplier; status: string; source: string; scope: string | null;
  startedAt: number; finishedAt: number | null; periodStart: number | null; periodEnd: number | null;
  throughAt: number | null; trigger: string; errorCode: string | null;
}
export interface OfficialLine {
  provider: Supplier; source: string; scope: string; periodStart: number; periodEnd: number; category: string;
  metric: string; quantity: string; unit: string; currency: string | null; label: string;
}
export async function readBillingDashboard(db: D1Database) {
  const recent = `WITH recent AS (SELECT *,row_number() OVER(PARTITION BY provider ORDER BY started_at DESC,rowid DESC) AS rank
    FROM ds_billing_syncs WHERE status IN ('posted','awaiting_posting'))`;
  const syncs = await db.prepare(`SELECT id,provider,status,source,scope,started_at AS startedAt,finished_at AS finishedAt,
    period_start AS periodStart,period_end AS periodEnd,through_at AS throughAt,trigger,error_code AS errorCode FROM (
    SELECT *,row_number() OVER(PARTITION BY provider ORDER BY started_at DESC,rowid DESC) AS rank FROM ds_billing_syncs)
    WHERE rank<=5 ORDER BY started_at DESC`).all<SyncView>();
  const lines = await db.prepare(`${recent}, ranked_lines AS (
    SELECT r.provider,r.source,r.scope,l.period_start AS periodStart,l.period_end AS periodEnd,l.category,l.metric,
      l.quantity,l.unit,l.currency,l.label,row_number() OVER(PARTITION BY r.provider ORDER BY l.period_end DESC,
        CASE WHEN l.unit='currency' THEN 0 ELSE 1 END,l.line_no) AS position
    FROM recent r JOIN ds_billing_lines l ON l.sync_id=r.id WHERE rank=1)
    SELECT provider,source,scope,periodStart,periodEnd,category,metric,quantity,unit,currency,label
      FROM ranked_lines WHERE position<=200 ORDER BY provider,position`).all<OfficialLine>();
  const comparisons = await db.prepare(`${recent} SELECT comparison_json AS value FROM recent WHERE rank=1`).all<{ value: string }>();
  return { syncs: syncs.results, lines: lines.results, comparison: comparisons.results.flatMap(r => JSON.parse(r.value) as Comparison[]) };
}
