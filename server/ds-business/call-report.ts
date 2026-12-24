import type { BusinessCall, BusinessCallDetail, BusinessCallGroup, BusinessCallReport, BusinessFeature } from "../contracts/ds-business";
import type { ModelProvider } from "../contracts/ds-models";
import { addExactPriceAmounts, type ExactPriceAmount } from "../contracts/ds-pricing";
import { total } from "../ds-billing/common";
import { deepSeekCurrency } from "../ds-pricing/deepseek";
import { formatCnyAmount } from "../ds-pricing/quote";
import { projectCallSale, type CallSaleViewRow } from "../ds-pricing/sale-view";
import { modelUsageSnapshot } from "../ds-usage/model-usage";
import { callSource, type BusinessCallFilters, type BusinessRange } from "./usage";

const pageSize = 25;
// Exact amount summaries of high-cardinality ranges can require a narrower scope.
const maxAmountGroups = 1024;
const dayMs = 86_400_000;
const amountPattern = /^-?(?:0|[1-9]\d{0,41})(?:\.\d{1,48})?$/u;
const currencyPattern = /^[A-Z]{3}$/u;

interface Cost {
  currency: string;
  amount: string;
}

interface AmountGroup extends Cost {
  calls: number;
}

interface PurchaseCost extends Cost {
  source: "supplier" | "manual";
}

interface Review extends Cost {
  source: string;
  verifiedAt: number;
}

interface CostFields {
  amount: string | null;
  currency: string | null;
  reviewAmount: string | null;
  reviewCurrency: string | null;
  estimateMicros: string | null;
}

interface SaleFields {
  state: CallSaleViewRow["state"] | null;
  estimated: string | null;
  maximum: string | null;
  calculated: string | null;
}

const fields = `c.cost_amount AS amount, r.amount AS reviewAmount, r.currency AS reviewCurrency,
  CAST(b.settled_micros AS TEXT) AS estimateMicros,
  s.state, s.estimated_json AS estimated, s.maximum_json AS maximum, s.calculated_json AS calculated`;

function financialRows(where: string) {
  return `WITH calls AS (${callSource} WHERE ${where}), report AS (
    SELECT c.*, ${fields}, r.source_reference AS reviewSource, r.verified_at AS reviewVerifiedAt,
      s.quoted_at AS quotedAt, s.reason, s.lines_json AS locks, s.measured_lines_json AS measured
    FROM calls c
    LEFT JOIN ds_call_sales s ON s.call_id=c.id
    LEFT JOIN ds_supplier_call_reviews r ON r.rowid=(SELECT i.rowid FROM ds_supplier_call_reviews i
      WHERE i.call_id=c.id ORDER BY i.verified_at DESC, i.rowid DESC LIMIT 1)
    LEFT JOIN ds_openai_usage_reservations b ON c.provider='openai' AND NOT c.is_legacy
      AND b.request_id=c.reservation_id AND b.request_id=c.source_id AND b.user_id=c.account_id AND b.state='settled'
      AND NOT EXISTS (SELECT 1 FROM ds_supplier_calls sibling
        WHERE sibling.source_id=c.source_id AND sibling.account_id=c.account_id AND sibling.provider=c.provider
          AND sibling.reservation_id=c.reservation_id AND NOT sibling.id GLOB 'legacy_*' AND sibling.id<>c.id)
  )`;
}

const needsCost = "(amount IS NULL AND reviewAmount IS NULL)";
const unconfirmed = `(effective_evidence<>'measured' OR ${needsCost} OR state='reconciliation_required')`;

const columns = `id, account_id AS userId, provider, exact_model AS model, thinking AS reasoning, feature, activity,
  started_at AS startedAt, status, effective_evidence AS evidence,
  CASE WHEN effective_evidence='measured' THEN CAST(token_total AS TEXT) END AS tokens, is_legacy AS legacyRecord,
  amount, currency, reviewAmount, reviewCurrency, estimateMicros, state, estimated, maximum, calculated`;

interface CallRow extends CostFields, SaleFields {
  id: string;
  userId: string;
  provider: ModelProvider;
  model: string | null;
  reasoning: string | null;
  feature: BusinessFeature;
  activity: string;
  startedAt: number;
  status: string;
  evidence: string;
  tokens: string | null;
  legacyRecord: 0 | 1;
}

interface CallDetailRow extends CallRow {
  finishedAt: number | null;
  requestId: string;
  sourceId: string;
  supplierRequestId: string | null;
  meters: string | null;
  rawUsage: string | null;
  legacyEvidence: string | null;
  reviewSource: string | null;
  reviewVerifiedAt: number | null;
  quotedAt: number | null;
  reason: string | null;
  locks: string | null;
  measured: string | null;
}

interface CountTotals {
  calls: number;
  legacyRecords: number;
  pendingUsage: number;
  pendingCost: number;
  quotedCalls: number;
  calculatedCalls: number;
}

interface CostGroup extends CostFields { records: number; calls: number }
interface SaleGroup extends SaleFields { calls: number }

function purchaseCost(row: CostFields): PurchaseCost | null {
  if (row.amount !== null && row.currency !== null && amountPattern.test(row.amount) && currencyPattern.test(row.currency)) {
    return { currency: row.currency, amount: row.amount, source: "supplier" };
  }
  if (row.reviewAmount !== null && row.reviewCurrency !== null
    && amountPattern.test(row.reviewAmount) && currencyPattern.test(row.reviewCurrency)) {
    return { currency: row.reviewCurrency, amount: row.reviewAmount, source: "manual" };
  }
  return null;
}

function estimatedCost(micros: string | null): Cost | null {
  if (micros === null) return null;
  const digits = micros.padStart(7, "0");
  return { currency: "USD", amount: total([digits.slice(0, -6) + "." + digits.slice(-6)]) };
}

function saleAmount(value: string | null): ExactPriceAmount | null {
  if (value === null) return null;
  const parsed = JSON.parse(value) as Partial<ExactPriceAmount>;
  const ratio = parsed.minorUnits;
  return parsed.currency?.code === "CNY" && parsed.currency.minorUnitExponent === 2 && ratio
    && typeof ratio.numerator === "string" && /^(0|[1-9]\d*)$/u.test(ratio.numerator)
    && typeof ratio.denominator === "string" && /^[1-9]\d*$/u.test(ratio.denominator)
    ? { currency: deepSeekCurrency, minorUnits: ratio } : null;
}

function formattedSale(value: string | null) {
  const amount = saleAmount(value);
  return amount === null ? null : formatCnyAmount(amount);
}

function callView(row: CallRow): BusinessCall {
  const { id, userId, provider, model, reasoning, feature, activity, startedAt, status, evidence, tokens, legacyRecord,
    estimateMicros, state, estimated, maximum, calculated } = row;
  return {
    id, userId, provider, model, reasoning, feature, activity, startedAt, status, evidence, tokens, legacyRecord,
    purchaseCost: purchaseCost(row), estimatedCost: estimatedCost(estimateMicros),
    sale: state ? { state, quoted: formattedSale(estimated), maximum: formattedSale(maximum),
      calculated: state === "calculated" ? formattedSale(calculated) : null } : null,
  };
}

function includeCost(totals: Map<string, AmountGroup>, cost: Cost, calls: number) {
  const prior = totals.get(cost.currency);
  totals.set(cost.currency, {
    currency: cost.currency,
    amount: total([prior?.amount ?? "0", cost.amount]),
    calls: (prior?.calls ?? 0) + calls,
  });
}

function multiplied(amount: ExactPriceAmount, count: number): ExactPriceAmount {
  return { ...amount, minorUnits: { ...amount.minorUnits, numerator: (BigInt(amount.minorUnits.numerator) * BigInt(count)).toString() } };
}

function sumCosts(rows: readonly CostGroup[], pendingCost: number) {
  const actualCosts = new Map<string, AmountGroup>();
  const estimatedCosts = new Map<string, AmountGroup>();
  const costsLimited = rows.length > maxAmountGroups;
  let unconfirmed = 0;
  if (!costsLimited) for (const row of rows) {
    const cost = purchaseCost(row);
    if (cost) includeCost(actualCosts, cost, row.records);
    else unconfirmed += row.records;
    const estimate = estimatedCost(row.estimateMicros);
    if (estimate) includeCost(estimatedCosts, estimate, row.calls);
  }
  return { pendingCost: costsLimited ? pendingCost : unconfirmed, costsLimited,
    actualCosts: [...actualCosts.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    estimatedCosts: [...estimatedCosts.values()] };
}

function sumSales(rows: readonly SaleGroup[], { calls, quotedCalls, calculatedCalls }: CountTotals) {
  const quotes: ExactPriceAmount[] = [];
  const calculations: ExactPriceAmount[] = [];
  const amountsLimited = rows.length > maxAmountGroups;
  if (!amountsLimited) {
    quotedCalls = 0;
    calculatedCalls = 0;
    for (const row of rows) {
      const quote = saleAmount(row.estimated);
      if (quote) {
        quotes.push(multiplied(quote, row.calls));
        quotedCalls += row.calls;
      }
      const calculation = row.state === "calculated" ? saleAmount(row.calculated) : null;
      if (calculation) {
        calculations.push(multiplied(calculation, row.calls));
        calculatedCalls += row.calls;
      }
    }
  }
  return {
    quoted: quotes.length ? formatCnyAmount(addExactPriceAmounts(deepSeekCurrency, quotes)) : null,
    calculated: calculations.length ? formatCnyAmount(addExactPriceAmounts(deepSeekCurrency, calculations)) : null,
    quotedCalls, calculatedCalls, pendingCalls: calls - calculatedCalls, amountsLimited,
  };
}

export async function readBusinessCalls(db: D1Database, range: BusinessRange, filters: BusinessCallFilters): Promise<BusinessCallReport> {
  const conditions = ["c.started_at>=?", "c.started_at<?"];
  const values: (string | number)[] = [range.start, range.end];
  if (filters.day !== undefined) {
    const dayStart = Date.parse(filters.day + "T00:00:00+08:00");
    conditions.push("c.started_at>=?", "c.started_at<?");
    values.push(dayStart, dayStart + dayMs);
  }
  for (const [field, value, nullable] of [["c.provider", filters.provider], ["COALESCE(c.actual_model,c.model)", filters.model, true],
    ["c.thinking", filters.reasoning, true], ["c.account_id", filters.userId], ["c.activity", filters.activity]] as const) {
    if (value === undefined) continue;
    if (nullable && value === "") conditions.push(field + " IS NULL");
    else {
      conditions.push(field + "=?");
      values.push(value);
    }
  }
  const scope = financialRows(conditions.join(" AND "));
  const filter = [];
  if (filters.feature !== undefined) {
    filter.push("feature=?");
    values.push(filters.feature);
  }
  if (filters.pendingUsage) filter.push("effective_evidence<>'measured'");
  else if (filters.pending) filter.push(unconfirmed);
  const where = filter.length ? " WHERE " + filter.join(" AND ") : "";
  const page = filters.page ?? 1;
  const [calls, groups, counts, costs, sales] = await db.batch([
    db.prepare(`${scope} SELECT ${columns} FROM report${where}
      ORDER BY started_at DESC,id DESC LIMIT ? OFFSET ?`).bind(...values, pageSize + 1, (page - 1) * pageSize),
    db.prepare(`${scope} SELECT provider, exact_model AS model, thinking AS reasoning, feature,
      count(*) FILTER (WHERE NOT is_legacy) AS calls, count(*) FILTER (WHERE is_legacy) AS legacyRecords,
      CAST(sum(token_total) FILTER (WHERE NOT is_legacy AND effective_evidence='measured') AS TEXT) AS tokens,
      count(*) FILTER (WHERE effective_evidence<>'measured') AS pendingUsage,
      count(*) FILTER (WHERE ${needsCost}) AS pendingCost FROM report${where}
      GROUP BY provider, exact_model, thinking, feature ORDER BY calls DESC, provider, model, reasoning, feature LIMIT 101`).bind(...values),
    db.prepare(`${scope} SELECT count(*) FILTER (WHERE NOT is_legacy) AS calls,
      count(*) FILTER (WHERE is_legacy) AS legacyRecords,
      count(*) FILTER (WHERE effective_evidence<>'measured') AS pendingUsage,
      count(*) FILTER (WHERE ${needsCost}) AS pendingCost,
      count(*) FILTER (WHERE NOT is_legacy AND estimated IS NOT NULL) AS quotedCalls,
      count(*) FILTER (WHERE NOT is_legacy AND state='calculated') AS calculatedCalls FROM report${where}`).bind(...values),
    db.prepare(`${scope} SELECT amount, currency, reviewAmount, reviewCurrency, estimateMicros,
      count(*) AS records, count(*) FILTER (WHERE NOT is_legacy) AS calls FROM report${where}
      GROUP BY amount,currency,reviewAmount,reviewCurrency,estimateMicros LIMIT ?`).bind(...values, maxAmountGroups + 1),
    db.prepare(`${scope} SELECT state, estimated, calculated, count(*) AS calls FROM report
      WHERE NOT is_legacy AND (estimated IS NOT NULL OR state='calculated') ${filter.length ? " AND " + filter.join(" AND ") : ""}
      GROUP BY state,estimated,calculated LIMIT ?`).bind(...values, maxAmountGroups + 1),
  ]);
  const count = counts.results[0] as unknown as CountTotals;
  const { calls: callCount, legacyRecords, pendingUsage } = count;
  return {
    totals: { calls: callCount, legacyRecords, pendingUsage, ...sumCosts(costs.results as unknown as CostGroup[], count.pendingCost),
      sales: sumSales(sales.results as unknown as SaleGroup[], count) },
    groups: groups.results.slice(0, 100) as unknown as BusinessCallGroup[],
    groupsTruncated: groups.results.length > 100,
    calls: (calls.results.slice(0, pageSize) as unknown as CallRow[]).map(callView),
    page,
    hasMore: calls.results.length > pageSize,
  };
}

const evidenceFields = ["http_status", "duration_ms", "result_count", "page_count", "submitted_characters",
  "attempts", "input", "output", "cached_input", "reasoning", "cache_write"] as const;
const safeMeterName = /^[a-z][a-z0-9_]{0,80}$/u;
const unitsString = /^(0|[1-9][0-9]{0,63})$/u;

function evidenceObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function usageMeters(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap(record => {
    const row = evidenceObject(record);
    const scope = typeof row.meter === "string" ? row : evidenceObject(row.meter);
    const { meter, unit } = scope;
    if (typeof meter !== "string" || !safeMeterName.test(meter) || typeof unit !== "string" || !safeMeterName.test(unit)
      || typeof row.units !== "string" || !unitsString.test(row.units)) return [];
    const includedIn = typeof row.includedIn === "string" && safeMeterName.test(row.includedIn) ? row.includedIn : undefined;
    const priceVersionId = typeof row.priceVersionId === "string" && /^[\w./:-]{1,256}$/u.test(row.priceVersionId)
      ? row.priceVersionId : undefined;
    return [{ meter, unit, units: row.units, ...(includedIn ? { includedIn } : {}), ...(priceVersionId ? { priceVersionId } : {}) }];
  });
}

function usageEvidence(json: string | null) {
  if (json === null) return null;
  const row = evidenceObject(JSON.parse(json));
  const evidence = modelUsageSnapshot(row);
  for (const key of evidenceFields) {
    if (row[key] === null || Number.isSafeInteger(row[key]) && Number(row[key]) >= 0) evidence[key] = row[key];
  }
  if (typeof row.produced === "boolean" || row.produced === null) evidence.produced = row.produced;
  if (typeof row.filter_markdown === "boolean") evidence.filter_markdown = row.filter_markdown;
  if (row.purpose === "text_recognition") evidence.purpose = row.purpose;
  if (row.usage) evidence.usage = modelUsageSnapshot(row.usage);
  if (Array.isArray(row.meters)) evidence.meters = usageMeters(row.meters);
  return Object.keys(evidence).length ? evidence : null;
}

export async function readBusinessCall(db: D1Database, id: string): Promise<BusinessCallDetail | null> {
  const row = await db.prepare(`${financialRows("c.id=?")} SELECT ${columns}, finished_at AS finishedAt,
    request_id AS requestId, source_id AS sourceId, supplier_request_id AS supplierRequestId, meters_json AS meters,
    raw_usage_json AS rawUsage, legacy_evidence_json AS legacyEvidence, reviewSource, reviewVerifiedAt,
    quotedAt, reason, locks, measured FROM report`).bind(id).first<CallDetailRow>();
  if (!row) return null;
  const { finishedAt, requestId, sourceId, supplierRequestId, meters, rawUsage, legacyEvidence,
    reviewSource, reviewVerifiedAt, quotedAt, reason, locks, measured, ...call } = row;
  const review: Review | null = row.reviewAmount !== null && row.reviewCurrency !== null
    && reviewSource !== null && reviewVerifiedAt !== null
    ? { amount: row.reviewAmount, currency: row.reviewCurrency, source: reviewSource, verifiedAt: reviewVerifiedAt } : null;
  return {
    ...callView(call), finishedAt, requestId, sourceId, supplierRequestId,
    meters: usageMeters(JSON.parse(meters ?? "[]")), rawUsage: usageEvidence(rawUsage), legacyEvidence: usageEvidence(legacyEvidence),
    saleEvidence: locks && row.state ? { ...projectCallSale({ ...row, state: row.state, locks, measured }), quotedAt, reason } : null,
    review,
  };
}
