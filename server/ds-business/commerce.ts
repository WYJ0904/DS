import type { BusinessCommerceReport, BusinessWalletMovement } from "../contracts/ds-business";
import { total } from "../ds-billing/common";
import { readBusinessCalls } from "./call-report";
import type { businessRange } from "./range";

type Range = NonNullable<ReturnType<typeof businessRange>>;
type Ledger = NonNullable<BusinessCommerceReport["ledger"]>;
type LedgerDay = Ledger["days"][number];

// Funding rows written before the wallet migration used Unix seconds.
const ledgerScope = (hasTests: boolean) => `WITH postings AS (
  SELECT p.*,CASE WHEN p.kind='funding' AND p.created_at<100000000000 THEN 1000*p.created_at
    ELSE p.created_at END AS posted_at
  FROM ds_wallet_postings p
), amounts AS (
  SELECT p.posted_at,p.debit_account,p.credit_account,p.kind,p.amount_micros,
    (p.amount_micros-p.gift_micros)*CASE WHEN p.credit_account='prepaid_liability' THEN 1 ELSE -1 END AS paid_change,
    p.gift_micros*CASE WHEN p.credit_account='prepaid_liability' THEN 1 ELSE -1 END AS gift_change,
    r.revenue_micros,r.promotion_used_micros,original.kind AS original_kind,
    ${hasTests ? `EXISTS (SELECT 1 FROM ds_wallet_test_credits t
      WHERE t.owner_id=p.user_id AND t.created_at<=p.posted_at)` : "0"} AS test
  FROM postings p LEFT JOIN ds_wallet_realized_revenue r ON r.posting_id=p.id
  LEFT JOIN ds_wallet_postings original ON p.kind='reversal' AND original.id=p.source_posting_id
  WHERE p.posted_at<?2
)`;

const movement = `
  CAST(coalesce(sum(amount_micros) FILTER (WHERE debit_account='cash'),0) AS TEXT) AS cashReceivedMicros,
  CAST(coalesce(sum(amount_micros) FILTER (WHERE credit_account='cash'),0) AS TEXT) AS cashReversedMicros,
  CAST(coalesce(sum(revenue_micros) FILTER (WHERE NOT test),0) AS TEXT) AS realizedRevenueMicros,
  CAST(coalesce(sum(promotion_used_micros) FILTER (WHERE NOT test),0) AS TEXT) AS promotionUsedMicros,
  CAST(coalesce(sum(amount_micros) FILTER (WHERE kind='refund' AND NOT test),0) AS TEXT) AS walletRefundMicros,
  CAST(coalesce(sum(amount_micros) FILTER (WHERE original_kind='refund' AND NOT test),0) AS TEXT) AS walletRefundReversedMicros,
  CAST(coalesce(sum(paid_change) FILTER (WHERE NOT test),0) AS TEXT) AS paidLiabilityChangeMicros,
  CAST(coalesce(sum(gift_change) FILTER (WHERE NOT test),0) AS TEXT) AS giftBalanceChangeMicros`;

async function readLedger(db: D1Database, { start, end }: Range): Promise<Ledger | null> {
  // The reporting panel can be deployed ahead of the Task 28 migrations.
  const ready = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='ds_wallet_realized_revenue'").first();
  if (!ready) return null;
  const testCredits = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_wallet_test_credits'").first();
  const scope = ledgerScope(Boolean(testCredits));
  const testUsage = testCredits ? ",CAST(coalesce(sum(amount_micros) FILTER (WHERE test AND kind='usage'),0) AS TEXT) AS testUsageMicros" : "";
  type Balance = Pick<Ledger, "openingPaidLiabilityMicros" | "closingPaidLiabilityMicros">;
  const [balances, changes, days] = await db.batch<Balance | BusinessWalletMovement | LedgerDay>([
    db.prepare(`${scope}
      SELECT CAST(coalesce(sum(paid_change) FILTER (WHERE posted_at<?1 AND NOT test),0) AS TEXT) AS openingPaidLiabilityMicros,
        CAST(coalesce(sum(paid_change) FILTER (WHERE NOT test),0) AS TEXT) AS closingPaidLiabilityMicros FROM amounts`).bind(start, end),
    db.prepare(`${scope} SELECT ${movement}${testUsage} FROM amounts WHERE posted_at>=?1`).bind(start, end),
    db.prepare(`${scope} SELECT date(posted_at/1000,'unixepoch','+8 hours') AS day,${movement}${testUsage}
      FROM amounts WHERE posted_at>=?1 GROUP BY day ORDER BY day`).bind(start, end),
  ]);
  const balance = balances.results[0] as Balance;
  return { ...balance, movement: changes.results[0] as BusinessWalletMovement, days: days.results as LedgerDay[] };
}

function cnyFromMicros(micros: string) {
  const digits = micros.replace(/^-/, "").padStart(7, "0");
  return (micros.startsWith("-") ? "-" : "") + digits.slice(0, -6) + "." + digits.slice(-6);
}

export async function readBusinessCommerce(db: D1Database, range: Range): Promise<BusinessCommerceReport> {
  const [ledger, { totals }] = await Promise.all([
    readLedger(db, range),
    readBusinessCalls(db, range, {}),
  ]);
  const { actualCosts, estimatedCosts, pendingCost, costsLimited } = totals;
  // A margin requires complete actual costs in the ledger's currency.
  const amount = actualCosts.length === 1 && actualCosts[0].currency === "CNY" ? actualCosts[0].amount : null;
  const grossMarginCny = ledger && amount !== null && pendingCost === 0 && !costsLimited && !totals.legacyRecords
    ? total([cnyFromMicros(ledger.movement.realizedRevenueMicros), amount.startsWith("-") ? amount.slice(1) : "-" + amount])
    : null;
  return {
    currency: "CNY", range: { from: range.from, to: range.to }, ledger,
    purchase: { actualCosts, estimatedCosts, pendingCost, costsLimited }, grossMarginCny,
  };
}
