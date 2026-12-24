import { adminArgs, type AdminActor } from "../ds-admin/actor";
import { walletAdjustmentActor, walletAuditActor, walletFinanceActor, walletFinanceTarget } from "./authority";

/** Finance staff can trace a posting on a closed account through its original receipt. */
export async function readWalletAudit(db: D1Database, actor: AdminActor, ownerId: string, page: number) {
  const args = [...adminArgs(actor), ownerId];
  const visible = `${walletAuditActor} AND EXISTS (SELECT 1 FROM users WHERE id=?4)
    AND (?3=?4 OR EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role='super_admin')
      OR NOT EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?4 AND role IN ('admin','super_admin')))`;
  const { results: walletViews } = await db.prepare("SELECT name FROM sqlite_schema WHERE type='view' "
    + "AND name IN ('ds_wallet_split_balances','ds_wallet_failed_call_candidates','ds_wallet_shared_postings')").all<{ name: string }>();
  const splitReady = walletViews.some(({ name }) => name === "ds_wallet_split_balances");
  const sharedReady = walletViews.some(({ name }) => name === "ds_wallet_shared_postings");
  const reconciliationReady = walletViews.some(({ name }) => name === "ds_wallet_failed_call_candidates");
  const reconciliation = walletFinanceActor + " AND " + walletFinanceTarget("?4");
  const split = splitReady ? db.prepare(`SELECT CAST(balance_micros AS TEXT) AS balanceMicros,
      CAST(available_micros AS TEXT) AS availableMicros,CAST(reserved_micros AS TEXT) AS reservedMicros,
      CAST(paid_micros AS TEXT) AS paidMicros,CAST(gift_micros AS TEXT) AS giftMicros,
      CAST(paid_available_micros AS TEXT) AS paidAvailableMicros,CAST(gift_available_micros AS TEXT) AS giftAvailableMicros,
      CAST(frozen_micros AS TEXT) AS frozenMicros
    FROM ds_wallet_split_balances WHERE owner_id=?4 AND ${visible}`).bind(...args) : null;
  const walletRows = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT EXISTS(SELECT 1 FROM ds_access_roles WHERE user_id=?4 AND role IN ('admin','super_admin')) AS unlimited,
      (${walletAdjustmentActor} AND ${walletFinanceTarget("?4")}) AS canAdjust WHERE ${visible}`).bind(...args),
    db.prepare(`SELECT p.id,p.user_id AS originalUserId,p.kind,p.debit_account AS debitAccount,
        p.credit_account AS creditAccount,CAST(p.amount_micros AS TEXT) AS amountMicros,p.currency,
        CASE WHEN p.kind='funding' AND p.created_at<100000000000 THEN 1000*p.created_at ELSE p.created_at END AS createdAt,
        p.business_ref AS businessRef,p.source_posting_id AS originalPostingId,p.reason,
        coalesce(p.actor_id,v.reviewer_user_id) AS operatorId,p.evidence_digest AS evidenceDigest,
        r.order_id AS orderId,r.id AS fundingReceiptId,h.id AS holdId,h.usage_event_id AS usageEventId,h.quote_digest AS quoteDigest
        ${splitReady ? ",CAST(p.gift_micros AS TEXT) AS giftMicros,CAST(p.amount_micros-p.gift_micros AS TEXT) AS paidMicros,p.gift_order_id AS giftOrderId" : ""}
      FROM ds_wallet_postings p LEFT JOIN ds_wallet_funding_receipts r ON r.id=p.funding_receipt_id
      LEFT JOIN ds_wallet_order_reviews v ON v.order_id=r.order_id LEFT JOIN ds_wallet_holds h ON h.id=p.hold_id
      WHERE p.user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=?4) AND ${visible}
      ${sharedReady ? `UNION ALL
      SELECT j.id,j.user_id,j.kind,j.debit_account,j.credit_account,CAST(j.amount_micros AS TEXT),'CNY',j.created_at,
        j.operation_id,NULL,j.business,NULL,NULL,j.order_id,NULL,NULL,j.operation_id,NULL,
        CAST(j.gift_micros AS TEXT),CAST(j.amount_micros-j.gift_micros AS TEXT),NULL
      FROM ds_wallet_shared_postings j WHERE j.user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=?4)
        AND ${visible}` : ""}
      ORDER BY createdAt DESC,id LIMIT 21 OFFSET ?5`).bind(...args, (page-1)*20),
    ...(split ? [split] : []),
    ...(reconciliationReady ? [db.prepare(`SELECT hold_id AS holdId,call_id AS callId,request_id AS requestId,
      model,provider,CAST(maximum_micros AS TEXT) AS amountMicros, failed_at AS failedAt, can_waive AS canWaive
      FROM ds_wallet_failed_call_candidates WHERE owner_id=?4 AND ${reconciliation}
      ORDER BY failed_at,hold_id LIMIT 20`).bind(...args)] : []),
  ]);
  const [access, postings] = walletRows;
  const amounts = split ? walletRows[2] : null;
  const candidates = reconciliationReady ? walletRows[split ? 3 : 2].results : [];
  const record = access.results[0];
  return record ? {
    records: postings.results.slice(0, 20), page, hasMore: postings.results.length > 20,
    entitlement: record.unlimited === 1 ? "unlimited" : "wallet",
    canAdjust: splitReady && record.canAdjust === 1,
    failedCalls: candidates.map(row => ({ ...row, canWaive: row.canWaive === 1 })),
    summary: amounts?.results[0] ?? null,
  } : null;
}
