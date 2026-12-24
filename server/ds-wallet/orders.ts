import type { BonusQuote } from "../ds-recharge/bonus";
import { activeDsActor } from "../auth/store";
import { rechargeBonusFen } from "../contracts/ds-recharge";
import { unixTime } from "../auth/tokens";
import type { CollectionOrder, CollectionProvider, CollectionReceipt, Money } from "../contracts/billing";
import type { EligibilityActor } from "../ds-eligibility/store";
import { pricingHash as sha256 } from "../ds-pricing/store";
import { walletFinanceActor, walletFinanceTarget, walletFinancialStepUp } from "./authority";
import { ordinaryRechargeOwner, walletOwnerEligible } from "./eligibility";

type Actor = Pick<EligibilityActor, "tokenDigest" | "userId">;
type OrderInput = { provider: CollectionProvider; amount: Money; idempotencyKey: string };
type ReviewInput = { orderId: string } & (
  { status: "rejected"; reason: string } | { status: "confirmed"; transactionReference: string }
);

/** Only a server-controlled receiving-account statement reader supplies these fields.
 * The adapter matches the order reference in the receiving record and identifies one settled credit.
 * Its digest covers a single source transaction, even when a statement contains multiple transactions.
 */
export interface ReceivingAccountCredit extends CollectionReceipt {
  source: "receiving_account_statement";
  direction: "credit";
  state: "settled";
  matchedOrderId: string;
  receivingAccountDigest: string;
  verificationDigest: string;
}
export type ReadReceivingCredit = (provider: CollectionProvider, transactionReference: string) => Promise<ReceivingAccountCredit | null>;

const ownerActor = `${activeDsActor}
  AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)
  AND NOT EXISTS(SELECT 1 FROM ds_admin_deletions WHERE user_id=?3 AND restored_at IS NULL)`;
const orderFields = "h.id,h.provider,h.amount_micros AS amountMicros,h.state AS reviewStatus";
type OrderRow = Pick<CollectionOrder, "id" | "provider" | "reviewStatus"> & { amountMicros: number };
const isProvider = (value: unknown): value is CollectionProvider => value === "wechat_pay" || value === "alipay";
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const isKey = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9._:/-]{1,128}$/u.test(value);
function amountMicros(value: Money | undefined) {
  if (value?.currency !== "CNY" || !Number.isSafeInteger(value.minorUnits)
    || value.minorUnits <= 0 || value.minorUnits > 100_000_000_000) return null;
  return value.minorUnits * 10_000;
}
function publicOrder(row: OrderRow): CollectionOrder {
  return { id: row.id, provider: row.provider, amount: { currency: "CNY", minorUnits: row.amountMicros / 10_000 },
    reviewStatus: row.reviewStatus };
}

export async function readWalletOrder(db: D1Database, actor: Actor, orderId: string): Promise<CollectionOrder | null> {
  const row = await db.prepare(`SELECT ${orderFields} FROM ds_wallet_order_history h
    JOIN ds_wallet_owners m ON m.user_id=h.user_id WHERE h.id=?4 AND m.owner_id=?3 AND ${ownerActor}`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, orderId).first<OrderRow>();
  return row && publicOrder(row);
}

/** Internal wallet primitive, with no payment or end-user order-creation route in Task 27. */
export async function createWalletOrder(db: D1Database, actor: Actor, input: OrderInput,
  promotion?: "fixed_888_recharge_bonus", rechargeAdmission?: "ordinary_only", quote?: BonusQuote): Promise<CollectionOrder | null> {
  const micros = amountMicros(input.amount);
  if (!isProvider(input.provider) || micros === null || !isKey(input.idempotencyKey)) return null;
  // Only the server recharge catalog opts in. The client never supplies the bonus.
  if (promotion !== undefined && (promotion !== "fixed_888_recharge_bonus" || micros !== 888_000_000)) return null;
  const giftBonusMicros = promotion ? quote?.micros ?? rechargeBonusFen * 10_000 : 0;
  const versioned = promotion && quote && quote.version > 0;
  const extraColumns = versioned ? ",bonus_version,bonus_paid_member" : "";
  const extraValues = versioned ? ",?10,?11" : "";
  const binding = versioned ? [quote.version, Number(quote.paidMember)] : [];
  const eligibleOwner = (rechargeAdmission === "ordinary_only" ? ordinaryRechargeOwner : walletOwnerEligible)("?3");
  const args = [actor.tokenDigest, unixTime(), actor.userId, input.idempotencyKey] as const;
  const [, result] = await db.batch<OrderRow & { giftBonusMicros: number }>([
    db.prepare(`INSERT INTO ds_wallet_orders(id,user_id,provider,amount_micros,operation_key,created_at,gift_bonus_micros${extraColumns})
      SELECT ?5,?3,?6,?7,?4,?8,?9${extraValues} WHERE ${activeDsActor} AND ${eligibleOwner} AND NOT EXISTS(
        SELECT 1 FROM ds_wallet_orders WHERE user_id=?3 AND operation_key=?4)`)
      .bind(...args, crypto.randomUUID(), input.provider, micros, Date.now(), giftBonusMicros, ...binding),
    db.prepare(`SELECT ${orderFields},o.gift_bonus_micros AS giftBonusMicros FROM ds_wallet_orders o JOIN ds_wallet_order_history h ON h.id=o.id
      WHERE o.user_id=?3 AND o.operation_key=?4 AND ${ownerActor}
      ${rechargeAdmission === "ordinary_only" ? "AND " + eligibleOwner : ""}`).bind(...args),
  ]);
  const row = result.results[0];
  if (!row || row.amountMicros !== micros || row.provider !== input.provider) return null;
  // Replays retain their original pre-cutover package.
  return row.giftBonusMicros === giftBonusMicros || (promotion && row.giftBonusMicros === 122_000_000)
    ? publicOrder(row) : null;
}

// The permission and target predicates are checked again by the actual write after any asynchronous lookup.
const reviewFrom = `FROM ds_wallet_orders o JOIN ds_wallet_owners m ON m.user_id=o.user_id
  LEFT JOIN ds_wallet_order_reviews prior ON prior.order_id=o.id
  WHERE o.id=?4 AND ${walletFinanceActor} AND ${walletFinancialStepUp} AND ${walletFinanceTarget("m.owner_id")}`;

interface OrderReview {
  orderId: string;
  reviewerUserId: string;
  status: "confirmed" | "rejected";
  reviewedAt: number;
}

export async function reviewWalletOrder(db: D1Database, reviewer: Actor, input: ReviewInput,
  readReceivingCredit?: ReadReceivingCredit, rechargeClaim?: { paymentReference: string | null }): Promise<OrderReview | null> {
  if (!isKey(input.orderId) || Object.keys(input).length !== 3) return null;
  const reason = input.status === "rejected" && typeof input.reason === "string" ? input.reason.trim() : null;
  const transactionDigest = input.status === "confirmed" && isKey(input.transactionReference) ? await sha256(input.transactionReference) : null;
  if (!(reason && reason.length <= 500) && !transactionDigest) return null;
  const args = () => [reviewer.tokenDigest, unixTime(), reviewer.userId, input.orderId] as const;
  const order = await db.prepare(`SELECT o.provider,o.amount_micros AS micros,o.created_at AS createdAt,
    prior.decision,prior.reviewer_user_id AS reviewer,prior.reviewed_at AS reviewedAt,
    prior.reason,prior.transaction_digest AS transactionDigest ${reviewFrom}`).bind(...args()).first<{
      provider: CollectionProvider; micros: number; createdAt: number; decision: OrderReview["status"] | null;
      reviewer: string | null; reviewedAt: number; reason: string | null; transactionDigest: string | null;
    }>();
  if (!order) return null;
  if (order.decision !== null) {
    if (order.reviewer !== reviewer.userId || order.decision !== input.status || order.reason !== reason
      || order.transactionDigest !== transactionDigest) return null;
    return { orderId: input.orderId, reviewerUserId: reviewer.userId, status: order.decision, reviewedAt: order.reviewedAt };
  }
  let receivingDigest = null, verificationDigest = null, receivedAt = null;
  if (input.status === "confirmed") {
    if (!readReceivingCredit) return null;
    const credit = await readReceivingCredit(order.provider, input.transactionReference);
    if (credit?.source !== "receiving_account_statement" || credit.direction !== "credit" || credit.state !== "settled"
      || credit.provider !== order.provider || credit.matchedOrderId !== input.orderId
      || credit.transactionReference !== input.transactionReference || amountMicros(credit.receivedAmount) !== order.micros
      || !isDigest(credit.receivingAccountDigest) || !isDigest(credit.verificationDigest)) return null;
    receivedAt = Date.parse(credit.receivedAt);
    // Some receiving statements timestamp only whole seconds.
    if (!Number.isSafeInteger(receivedAt) || receivedAt <= 0 || receivedAt > Date.now()
      || Math.floor(receivedAt / 1000) < Math.floor(order.createdAt / 1000)) return null;
    receivingDigest = credit.receivingAccountDigest;
    verificationDigest = credit.verificationDigest;
  }

  const values = [...args(), input.status, reason, receivingDigest, transactionDigest, verificationDigest, receivedAt,
    rechargeClaim?.paymentReference ?? null] as const;
  // The receiving adapter saw a particular user claim. A correction while it
  // was reading cannot fall through and post against the superseded claim.
  const currentClaim = rechargeClaim
    ? "AND EXISTS(SELECT 1 FROM ds_recharge_order_flow f WHERE f.order_id=o.id AND f.payment_reference IS ?11)"
    : "AND ?11 IS NULL";
  // A replay to another order is refused even when its amount and channel match the first order.
  const [, result] = await db.batch<OrderReview>([
    db.prepare(`INSERT INTO ds_wallet_order_reviews(order_id,reviewer_user_id,decision,reason,receiving_account_digest,
      transaction_digest,verification_digest,received_at,reviewed_at)
      SELECT o.id,?3,?5,?6,?7,?8,?9,?10,?12 ${reviewFrom} ${currentClaim}
      AND NOT EXISTS(SELECT 1 FROM ds_wallet_order_reviews WHERE order_id=o.id)
      AND NOT EXISTS(SELECT 1 FROM ds_wallet_funding_receipts WHERE verification_digest=?9
        OR (provider=o.provider AND transaction_digest=?8))`).bind(...values, Date.now()),
    db.prepare(`SELECT v.order_id AS orderId,v.reviewer_user_id AS reviewerUserId,v.decision AS status,v.reviewed_at AS reviewedAt
      FROM ds_wallet_order_reviews v WHERE v.order_id IN(SELECT o.id ${reviewFrom} ${currentClaim}) AND v.reviewer_user_id=?3 AND v.decision=?5
      AND v.reason IS ?6 AND v.receiving_account_digest IS ?7 AND v.transaction_digest IS ?8
      AND v.verification_digest IS ?9 AND v.received_at IS ?10`).bind(...values),
  ]);
  return result.results[0] ?? null;
}
