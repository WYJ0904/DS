export const supplierBalanceFreshnessMs = 15_000;

interface SharedSupplierBudgetSqlBase {
  currency: string;
  balance: string;
  ceiling: string;
  includeGeneration: boolean;
}

type SharedSupplierBudgetSql = SharedSupplierBudgetSqlBase & ({ day: string; daily: string } | { observedAt: string });

export async function sponsoredGenerationHoldsReady(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_sponsored_generation_holds'").first());
}

function supplierLiabilities(settlementRace: string, includeGeneration: boolean) {
  const counted = "t.state IN ('reserved','dispatched','settlement_pending','reconciliation_required','release_pending')"
    + " OR (t.state='settled' AND t.updated_at>=" + settlementRace + ")";
  const extract = (table: string, inheritedCurrency: string, inheritedMicros: string, scope = "1") =>
    "SELECT json_extract(l.value,'$.currency') AS metered_currency, json_extract(l.value,'$.reservedMicros') AS amount"
    + " FROM " + table + " t,json_each(CASE WHEN json_array_length(t.quote_json,'$.supplierBudget.lanes')>0"
    + " THEN json_extract(t.quote_json,'$.supplierBudget.lanes') ELSE json_array(json_object('currency',"
    + inheritedCurrency + ",'reservedMicros'," + inheritedMicros + ")) END) l WHERE " + scope + " AND (" + counted + ")";
  const tool = extract("ds_tool_charge_events", "json_extract(t.quote_json,'$.supplierBudget.currency')",
    "json_extract(t.quote_json,'$.supplierBudget.reservedMicros')",
    "(json_extract(t.quote_json,'$.fundingMode') IN ('admin_supplier','platform_sponsored')"
    + " OR (json_extract(t.quote_json,'$.fundingMode')='account_funded'"
    + " AND json_type(t.quote_json,'$.supplierBudget')='object'))");
  if (!includeGeneration) return tool;
  const directWallet = "SELECT json_extract(l.value,'$.currency') AS metered_currency,"
    + " json_extract(l.value,'$.reservedMicros') AS amount FROM ds_wallet_holds h,"
    + " json_each(h.quote_json,'$.supplierCall.supplierBudget.lanes') l WHERE h.activity='supplier_call' AND ("
    + " h.state IN ('dispatched','unknown') OR (h.state='held' AND h.expires_at>CAST(round(unixepoch('subsec')*1000) AS INTEGER))"
    + " OR (h.state='settled' AND h.finished_at>=" + settlementRace + "))";
  return tool + " UNION ALL " + extract("ds_sponsored_generation_holds", "t.currency", "t.reserved_micros")
    + " UNION ALL " + directWallet;
}

/** Single-denomination legacy paths preserve their existing daily allowance. */
export function sharedSupplierBudgetFence(options: SharedSupplierBudgetSql) {
  const { currency, balance, ceiling, includeGeneration } = options;
  const settlementRace = "day" in options ? options.day : "(" + options.observedAt + "-" + supplierBalanceFreshnessMs + ")";
  const available = "CAST(" + balance + " AS INTEGER)";
  const bound = "daily" in options ? "min(" + options.daily + "," + available + ")" : available;
  return "(SELECT CASE WHEN count(*) FILTER(WHERE metered_currency IS NOT " + currency
    + " OR typeof(amount)<>'integer' OR amount<0)>0 THEN 0 ELSE coalesce(sum(amount),0)<="
    + bound + "-" + ceiling + " END FROM (" + supplierLiabilities(settlementRace, includeGeneration) + "))=1";
}

/** Compare every possible debit against its own balance in one reservation write. */
export function sharedSponsorBudgetFence({ observedAt, lanes }: { observedAt: string; lanes: string }) {
  const all = supplierLiabilities("(" + observedAt + "-" + supplierBalanceFreshnessMs + ")", true);
  return "(WITH liabilities AS (" + all + "), candidate AS (SELECT json_extract(value,'$.currency') AS currency,"
    + " CAST(json_extract(value,'$.balanceMicros') AS INTEGER) AS balance,"
    + " json_extract(value,'$.reservedMicros') AS requested FROM json_each(" + lanes + "))"
    + " SELECT EXISTS(SELECT 1 FROM candidate) AND NOT EXISTS(SELECT 1 FROM liabilities l WHERE"
    + " typeof(l.amount)<>'integer' OR l.amount<0 OR NOT EXISTS(SELECT 1 FROM candidate c WHERE c.currency=l.metered_currency))"
    + " AND NOT EXISTS(SELECT 1 FROM candidate c WHERE coalesce((SELECT sum(l.amount) FROM liabilities l"
    + " WHERE l.metered_currency=c.currency),0)>c.balance-c.requested))";
}
