import type { EligibilityActor } from "../ds-eligibility/store";
import { walletAdjustmentActor, walletFinanceTarget, walletFinancialStepUp } from "./authority";

type StaffActor = Pick<EligibilityActor, "userId" | "tokenDigest">;
type Correction = {
  ownerId: string;
  operationKey: string;
  /** Unique per independent correction decision, even if an HTTP request is retried. */
  businessRef: string;
  evidenceDigest: string;
  reason: string;
} & (
  | { kind: "refund"; sourcePostingId: string; amountMicros: string }
  | { kind: "reversal"; sourcePostingId: string }
  | { kind: "adjustment" | "gift"; direction: "credit" | "debit"; amountMicros: string }
);

type CorrectionReceipt = { postingId: string; amountMicros: string; paidMicros: string; giftMicros: string };
type CorrectionResult = ({ status: "posted" } & CorrectionReceipt)
  | { status: "invalid" | "denied_or_conflicting" | "insufficient_balance" | "source_conflict" };

const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:/-]{1,256}$/u.test(value);

// The caller cannot supply accounts for a refund or reversal. Both sides come from the immutable original.
const candidate = `WITH candidate AS (
  SELECT coalesce(src.user_id,u.id) AS user_id,
    CASE ?5 WHEN 'reversal' THEN src.credit_account WHEN 'refund' THEN 'usage_revenue'
      ELSE CASE ?7 WHEN 'credit' THEN 'wallet_adjustments' ELSE 'prepaid_liability' END END AS debit_account,
    CASE ?5 WHEN 'reversal' THEN src.debit_account WHEN 'refund' THEN 'prepaid_liability'
      ELSE CASE ?7 WHEN 'debit' THEN 'wallet_adjustments' ELSE 'prepaid_liability' END END AS credit_account,
    CASE ?5 WHEN 'reversal' THEN src.amount_micros ELSE ?8 END AS amount_micros,
    CASE ?5 WHEN 'gift' THEN ?8 WHEN 'reversal' THEN src.gift_micros
      WHEN 'refund' THEN max(0,?8-coalesce(refund.paid_micros,0)) ELSE 0 END AS gift_micros,
    CASE ?5 WHEN 'gift' THEN 'adjustment' ELSE ?5 END AS kind,
    max(CAST(round(unixepoch('subsec')*1000) AS INTEGER),1+coalesce(
      CASE WHEN src.kind='funding' AND src.created_at<100000000000 THEN 1000*src.created_at ELSE src.created_at END,0)) AS created_at
  FROM users u JOIN ds_wallet_owners owner ON owner.user_id=u.id AND owner.owner_id=u.id
  LEFT JOIN ds_wallet_postings src ON src.id=?6
  LEFT JOIN ds_wallet_usage_refundable_paid refund ON refund.id=src.id
  WHERE u.id=?4 AND ${walletFinanceTarget('u.id')}
    AND (?5 IN ('adjustment','gift') OR EXISTS(SELECT 1 FROM ds_wallet_owners o WHERE o.user_id=src.user_id AND o.owner_id=u.id))
    AND (?13=0 OR (?5='refund' AND src.kind='usage') OR (?5='reversal' AND src.kind IN ('usage','refund')))
    AND ${walletAdjustmentActor} AND ${walletFinancialStepUp}
)`;

/**
 * Internal finance operation. Gift grants and withdrawals use kind "gift".
 * A legacy "adjustment" is a paid-funds correction with independently verified
 * business evidence. The amount is in integer millionths of a yuan.
 */
export async function postWalletCorrection(db: D1Database, actor: StaffActor, input: Correction,
  policy?: "usage_only"): Promise<CorrectionResult> {
  if (!input || !identifier(input.ownerId) || !identifier(input.operationKey) || !identifier(input.businessRef)
    || typeof input.evidenceDigest !== "string" || !/^[0-9a-f]{64}$/u.test(input.evidenceDigest)
    || typeof input.reason !== "string" || !input.reason.trim() || input.reason.trim().length > 500
    || !["reversal", "refund", "adjustment", "gift"].includes(input.kind)) return { status: "invalid" };
  const unlinked = input.kind === "adjustment" || input.kind === "gift";
  const source = !unlinked && "sourcePostingId" in input ? input.sourcePostingId : null;
  if (!unlinked && !identifier(source)) return { status: "invalid" };
  const direction = unlinked && "direction" in input ? input.direction : null;
  if (unlinked && direction !== "debit" && direction !== "credit") return { status: "invalid" };
  let amount: number | null = null;
  if (input.kind !== "reversal") {
    if (typeof input.amountMicros !== "string" || !/^[1-9][0-9]{0,15}$/u.test(input.amountMicros)
      || BigInt(input.amountMicros) > 1_000_000_000_000_000n) return { status: "invalid" };
    amount = Number(input.amountMicros);
  }

  const values = [actor.tokenDigest, Math.floor(Date.now() / 1000), actor.userId, input.ownerId, input.kind, source, direction,
    amount, input.operationKey, input.businessRef, input.evidenceDigest, input.reason.trim(), policy === "usage_only" ? 1 : 0];
  try {
    // Read the receipt in the same transaction. A lost response can be replayed with the same decision and evidence.
    const [, receipt] = await db.batch<CorrectionReceipt>([
      db.prepare(candidate + ` INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
          source_posting_id,operation_key,business_ref,evidence_digest,reason,actor_id,created_at,gift_micros)
        SELECT ?14,user_id,kind,debit_account,credit_account,amount_micros,?6,?9,?10,?11,?12,?3,created_at,gift_micros
        FROM candidate WHERE amount_micros>0 AND NOT EXISTS(SELECT 1 FROM ds_wallet_postings
          WHERE operation_key=?9 OR business_ref=?10 OR (operation_key IS NOT NULL AND evidence_digest=?11))`)
        .bind(...values, crypto.randomUUID()),
      db.prepare(candidate + ` SELECT p.id AS postingId,cast(p.amount_micros AS TEXT) AS amountMicros,
          cast(p.gift_micros AS TEXT) AS giftMicros,cast(p.amount_micros-p.gift_micros AS TEXT) AS paidMicros
        FROM candidate c JOIN ds_wallet_postings p ON p.user_id=c.user_id AND p.debit_account=c.debit_account
          AND p.credit_account=c.credit_account AND p.amount_micros=c.amount_micros
        WHERE p.kind=c.kind AND p.source_posting_id IS ?6 AND p.operation_key=?9 AND p.business_ref=?10
          AND (?5 NOT IN ('gift','adjustment') OR (p.gift_micros=c.gift_micros AND p.gift_order_id IS NULL))
          AND p.evidence_digest=?11 AND p.reason=?12 AND p.actor_id=?3`).bind(...values),
    ]);
    const row = receipt.results[0];
    if (!row) return { status: "denied_or_conflicting" };
    return { status: "posted", ...row };
  } catch (error) {
    if (String(error).includes("DS_WALLET_BALANCE_INSUFFICIENT")) return { status: "insufficient_balance" };
    if (/DS_WALLET_(REFUND|REVERSAL)_UNSUPPORTED/u.test(String(error))) return { status: "source_conflict" };
    throw error;
  }
}
