import { total } from "../ds-billing/common";
import type { BusinessAmountKind, BusinessAmountRow, BusinessBalance, BusinessBillingKind, BusinessBillingLine,
  BusinessCoverageRow, BusinessFinanceAnomaly, BusinessFinanceProvider, BusinessFinanceView } from "../contracts/ds-business-finance";
import { financeProvider, financeProviders, readBusinessBudget, readBusinessPricing, readBusinessSyncStatus } from "./finance-status";

const businessAmountKinds = ["projectCost", "modelCost", "platformCost", "unclassifiedCost", "credits",
  "adjustments", "taxes", "rounding"] as const satisfies readonly BusinessAmountKind[];
export const businessBillingKinds = ["balance", "usage", ...businessAmountKinds] as const;

export interface BusinessFinanceQuery {
  start: number;
  end: number;
  provider?: BusinessFinanceProvider | "gemini";
  page?: number;
  currency?: string;
  scope?: string;
  kind?: BusinessBillingKind;
  fullBucketsOnly?: boolean;
}

type BillingRow = Omit<BusinessBillingLine, "provider" | "fullBucket" | "evidence"> & {
  provider: "deepseek" | "openai" | "gemini"; fullBucket: number; rawEvidence: string;
};

const utcDay = 86_400;
const pageSize = 25;
const rollupLimit = 2_000;

// Repeated Task 25 fetches overlap 31 UTC days. Pick an entire published snapshot per scope/day,
// including days with no line in that snapshot, so late postings and corrections replace older observations.
const billingSelection = `WITH RECURSIVE utc_days(start) AS (
  SELECT ?1-?1%86400 UNION ALL SELECT start+86400 FROM utc_days WHERE start+86400<?2
), candidates AS (
  SELECT d.start,s.id,s.provider,s.scope,s.source,s.finished_at,
    row_number() OVER(PARTITION BY s.provider,s.scope,d.start ORDER BY s.started_at DESC,s.rowid DESC) AS rank
  FROM utc_days d JOIN ds_billing_syncs s ON s.period_start<=d.start AND s.period_end>=d.start+86400
  WHERE s.status='posted' AND s.provider IN ('openai','gemini') AND s.scope IS NOT NULL
    AND (?3 IS NULL OR s.provider=?3)
), selected AS (
  SELECT * FROM candidates WHERE rank=1
), money_and_usage AS (
  SELECT s.id AS syncId,l.line_no AS lineNo,s.provider,s.source,s.scope,l.period_start AS periodStart,
    l.period_end AS periodEnd,s.finished_at AS syncedAt,
    CASE WHEN s.provider='gemini' THEN json_extract(l.evidence_json,'$.exportTime') END AS postedAt,
    l.category,l.metric,l.quantity,l.unit,l.currency,l.label,l.evidence_json AS rawEvidence,
    s.start>=?1 AND s.start+86400<=?2 AS fullBucket,
    CASE WHEN l.category='project_usage' THEN 'usage'
      WHEN s.provider='openai' AND l.category='project_cost' AND l.metric='posted_amount' THEN 'projectCost'
      WHEN s.provider='gemini' AND l.metric='posted_credit' THEN 'credits'
      WHEN s.provider='gemini' AND l.metric='posted_cost' THEN CASE
        WHEN json_extract(l.evidence_json,'$.costType')='adjustment'
          OR nullif(json_extract(l.evidence_json,'$.adjustmentId'),'') IS NOT NULL THEN 'adjustments'
        WHEN json_extract(l.evidence_json,'$.costType')='tax' THEN 'taxes'
        WHEN json_extract(l.evidence_json,'$.costType') IN ('rounding error','rounding_error') THEN 'rounding'
        WHEN json_extract(l.evidence_json,'$.costType')='regular' AND l.category='model_api' THEN 'modelCost'
        WHEN json_extract(l.evidence_json,'$.costType')='regular' AND l.category='infrastructure' THEN 'platformCost'
        ELSE 'unclassifiedCost' END END AS kind
  FROM selected s JOIN ds_billing_lines l ON l.sync_id=s.id AND l.period_start=s.start AND l.period_end=s.start+86400
), deepseek_snapshot AS (
  SELECT id,provider,source,finished_at FROM ds_billing_syncs
  WHERE provider='deepseek' AND status='posted' AND (?3 IS NULL OR ?3='deepseek')
  ORDER BY started_at DESC,rowid DESC LIMIT 1
), billing_rows AS (
  SELECT * FROM money_and_usage WHERE kind IS NOT NULL
  UNION ALL
  SELECT s.id,l.line_no,s.provider,s.source,NULL,l.period_start,l.period_end,s.finished_at,NULL,
    l.category,l.metric,l.quantity,l.unit,l.currency,l.label,l.evidence_json,0,'balance'
  FROM deepseek_snapshot s JOIN ds_billing_lines l ON l.sync_id=s.id WHERE l.category='balance'
)`;

const allowedEvidence = {
  deepseek: ["currency", "is_available"],
  openai: ["object", "project_id", "line_item", "model", "quantity", "quantity_unit"],
  gemini: ["project", "serviceId", "service", "skuId", "sku", "invoice", "costType", "creditId", "creditType", "adjustmentId", "exportTime"],
} as const;

function viewLine({ rawEvidence, fullBucket, ...row }: BillingRow): BusinessBillingLine {
  const raw = JSON.parse(rawEvidence) as Record<string, unknown>;
  const evidence: BusinessBillingLine["evidence"] = {};
  for (const key of allowedEvidence[row.provider]) {
    const value = raw?.[key];
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number" || value === null) evidence[key] = value;
  }
  // Preserve the supplier's original meter reference alongside its exact normalized quantity.
  const original = row.provider === "deepseek" ? raw?.[row.metric] : raw?.amount;
  if (row.provider === "deepseek" && typeof original === "string") evidence.original = original;
  if (row.provider === "openai" && row.kind === "projectCost" && original && typeof original === "object") {
    const { currency, value } = original as { currency: unknown; value: unknown };
    if (typeof currency === "string") evidence.amountCurrency = currency;
    if (typeof value === "string" || typeof value === "number") evidence.amountValue = value;
  }
  if (row.provider === "openai" && row.kind === "usage") {
    const usage = raw?.[row.metric];
    if (typeof usage === "number") evidence.original = usage;
  }
  return { ...row, provider: financeProvider(row.provider), fullBucket: fullBucket === 1, evidence };
}

type MoneyRow = { provider: BillingRow["provider"]; scope: string; kind: BusinessAmountKind; currency: string; quantity: string };
function postedAmounts(rows: MoneyRow[]): BusinessAmountRow[] | null {
  if (rows.length > rollupLimit) return null;
  const groups = new Map<string, { dimensions: Pick<BusinessAmountRow, "provider" | "scope" | "currency">; values: Map<BusinessAmountKind, string[]> }>();
  for (const { provider, scope, currency, kind, quantity } of rows) {
    const key = JSON.stringify([provider, scope, currency]);
    let group = groups.get(key);
    if (!group) {
      group = { dimensions: { provider: financeProvider(provider), scope, currency }, values: new Map() };
      groups.set(key, group);
    }
    const values = group.values.get(kind);
    if (values) values.push(quantity);
    else group.values.set(kind, [quantity]);
  }
  return [...groups.values()].map(({ dimensions, values }) => ({ ...dimensions,
    ...Object.fromEntries(businessAmountKinds.map(kind => {
      const amounts = values.get(kind);
      return [kind, amounts ? total(amounts) : null];
    })) as Record<BusinessAmountKind, string | null>,
  }));
}

function balanceSnapshots(lines: BusinessBillingLine[]): BusinessBalance[] | null {
  const balances = new Map<string, BusinessBalance>();
  for (const { currency, metric, quantity, periodEnd, evidence } of lines) {
    if (!currency) continue;
    const balance = balances.get(currency) ?? { currency, total: null, granted: null, toppedUp: null,
      isAvailable: typeof evidence.is_available === "boolean" ? evidence.is_available : null, observedAt: periodEnd };
    if (metric === "total_balance") balance.total = quantity;
    if (metric === "granted_balance") balance.granted = quantity;
    if (metric === "topped_up_balance") balance.toppedUp = quantity;
    balances.set(currency, balance);
  }
  return balances.size ? [...balances.values()] : null;
}

async function readPostedBilling(db: D1Database, query: BusinessFinanceQuery, start: number, end: number) {
  const provider = query.provider ? financeProvider(query.provider) : null;
  const args = [start, end, provider === "google" ? "gemini" : provider];
  const [amounts, coverage, lines, balances] = await db.batch<Record<string, unknown>>([
    db.prepare(`${billingSelection} SELECT provider,scope,kind,currency,quantity FROM money_and_usage
      WHERE fullBucket=1 AND kind IS NOT NULL AND kind<>'usage' AND currency IS NOT NULL
      ORDER BY provider,scope,currency,kind,periodStart,syncId,lineNo LIMIT ${rollupLimit + 1}`).bind(...args),
    db.prepare(`${billingSelection} SELECT provider,scope,count(*) FILTER (WHERE start>=?1 AND start+86400<=?2) AS coveredUtcDays
      FROM selected GROUP BY provider,scope ORDER BY provider,scope`).bind(...args),
    db.prepare(`${billingSelection} SELECT * FROM billing_rows WHERE (?4 IS NULL OR scope=?4)
      AND (?5 IS NULL OR currency=?5) AND (?6 IS NULL OR kind=?6) AND (?7=0 OR fullBucket=1)
      ORDER BY periodEnd DESC,provider,scope,syncId,lineNo LIMIT ${pageSize + 1} OFFSET ?8`)
      .bind(...args, query.scope ?? null, query.currency ?? null, query.kind ?? null, query.fullBucketsOnly ? 1 : 0,
        ((query.page ?? 1) - 1) * pageSize),
    db.prepare(`${billingSelection} SELECT * FROM billing_rows WHERE kind='balance' ORDER BY currency,lineNo`).bind(...args),
  ]);
  const expectedUtcDays = Math.max(0, Math.floor(end / utcDay) - Math.ceil(start / utcDay));
  return { amounts: postedAmounts(amounts.results as unknown as MoneyRow[]),
    coverage: (coverage.results as unknown as (Omit<BusinessCoverageRow, "provider" | "expectedUtcDays"> & { provider: string })[])
      .map(row => ({ ...row, provider: financeProvider(row.provider), expectedUtcDays })),
    lines: (lines.results.slice(0, pageSize) as unknown as BillingRow[]).map(viewLine), hasMore: lines.results.length > pageSize,
    balances: balanceSnapshots((balances.results as unknown as BillingRow[]).map(viewLine)) };
}

export async function readBusinessFinance(db: D1Database, query: BusinessFinanceQuery, now = Date.now()): Promise<BusinessFinanceView> {
  const providers = query.provider ? [financeProvider(query.provider)] : financeProviders;
  const start = Math.ceil(query.start / 1_000);
  const end = Math.ceil(query.end / 1_000);
  const nowSeconds = Math.floor(now / 1_000);
  const [billing, syncs, budgets, pricing] = await Promise.all([
    readPostedBilling(db, query, start, end), readBusinessSyncStatus(db, providers),
    providers.includes("openai") ? readBusinessBudget(db, start, end, nowSeconds) : [],
    readBusinessPricing(db, providers, now),
  ]);
  const { balances, ...report } = billing;
  const suppliers = syncs.map(supplier => ({ ...supplier, balances: supplier.provider === "deepseek" ? balances : null }));
  const anomalies: BusinessFinanceAnomaly[] = [];
  for (const { provider, lastSync, lastPosted, status, comparison } of suppliers) {
    const reference = lastSync?.id ?? null;
    if (status === "missing" || status === "failed" || status === "unconfigured" || status === "awaiting_posting") {
      anomalies.push({ code: "BILLING_" + status.toUpperCase(), provider, sourceId: "supplier_billing", reference });
    }
    if (status === "running" && lastSync && lastSync.startedAt < nowSeconds - 900) {
      anomalies.push({ code: "BILLING_INTERRUPTED", provider, sourceId: "supplier_billing", reference });
    }
    if (comparison.some(item => item.status === "aggregate_difference" && item.difference !== null && item.difference !== "0")) {
      anomalies.push({ code: "COST_DIFFERENCE", provider, sourceId: "supplier_billing", reference: lastPosted?.id ?? null });
    }
  }
  if (balances?.some(row => row.isAvailable === false)) {
    anomalies.push({ code: "BALANCE_UNAVAILABLE", provider: "deepseek", sourceId: "supplier_billing",
      reference: suppliers.find(supplier => supplier.provider === "deepseek")?.lastPosted?.id ?? null });
  }
  for (const period of budgets) {
    const base = { provider: "openai" as const, reference: period.id, sourceId: "openai_budget" };
    if (period.budgetEnabled && period.status !== "active") anomalies.push({ ...base, code: "BUDGET_" + period.status.toUpperCase() });
    if (period.budgetEnabled && period.estimatedBudgetRemainingMicros === "0") anomalies.push({ ...base, code: "BUDGET_EXHAUSTED" });
    if (period.availableGrantMicros === "0") anomalies.push({ ...base, code: "GRANT_EXHAUSTED" });
    if (period.unknownMicros !== "0") anomalies.push({ ...base, code: "BUDGET_USAGE_UNRECONCILED" });
  }
  if (providers.includes("openai") && !budgets.some(period => period.status === "active")) {
    anomalies.push({ code: "GRANT_UNVERIFIED", provider: "openai", sourceId: "openai_budget", reference: null });
  }
  for (const { status, provider, id, lastAttemptFailed } of pricing) {
    const code = status !== "verified" ? "PRICE_" + status.toUpperCase() : lastAttemptFailed ? "PRICE_RECHECK_FAILED" : null;
    if (code) anomalies.push({ code, provider, sourceId: id, reference: null });
  }
  const detailFilter = query.provider || query.kind || query.currency || query.scope || query.fullBucketsOnly ? {
    provider: query.provider ? financeProvider(query.provider) : null, kind: query.kind ?? null, currency: query.currency ?? null,
  } : null;
  return { ...report, suppliers, budgets, pricing, anomalies, detailFilter };
}
