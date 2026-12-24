-- The amount and accounts remain the existing balanced posting. The split
-- identifies which part of the prepaid liability is non-cash platform credit.
ALTER TABLE ds_wallet_postings ADD COLUMN gift_micros INTEGER NOT NULL DEFAULT 0
  CHECK(gift_micros BETWEEN 0 AND amount_micros);
ALTER TABLE ds_wallet_postings ADD COLUMN gift_order_id TEXT REFERENCES ds_wallet_orders(id);
CREATE UNIQUE INDEX ds_wallet_one_order_gift ON ds_wallet_postings(gift_order_id) WHERE gift_order_id IS NOT NULL;
CREATE INDEX ds_wallet_gift_postings ON ds_wallet_postings(user_id) WHERE gift_micros>0;
ALTER TABLE ds_wallet_orders ADD COLUMN gift_bonus_micros INTEGER NOT NULL DEFAULT 0
  CHECK(gift_bonus_micros=0 OR (amount_micros=888000000 AND gift_bonus_micros=122000000));

CREATE TABLE ds_wallet_hold_gifts (
  hold_id TEXT PRIMARY KEY REFERENCES ds_wallet_holds(id),
  gift_micros INTEGER NOT NULL CHECK(gift_micros>=0)
) STRICT;
CREATE TRIGGER ds_wallet_hold_gift_no_update BEFORE UPDATE ON ds_wallet_hold_gifts
BEGIN SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_hold_gift_no_delete BEFORE DELETE ON ds_wallet_hold_gifts
BEGIN SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE'); END;

CREATE VIEW ds_wallet_split_balances AS
WITH split AS (
  SELECT b.*,
    (SELECT coalesce(sum(CASE p.credit_account WHEN 'prepaid_liability'
        THEN p.gift_micros ELSE -p.gift_micros END),0)
      FROM ds_wallet_postings p WHERE p.gift_micros>0 AND p.user_id IN (
        SELECT user_id FROM ds_wallet_owners WHERE owner_id=b.owner_id)) AS gift_micros,
    (SELECT coalesce(sum(g.gift_micros),0)
      FROM ds_wallet_effective_holds h JOIN ds_wallet_hold_gifts g ON g.hold_id=h.id
      WHERE h.user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=b.owner_id)) AS gift_reserved_micros
  FROM ds_wallet_balances b
)
SELECT *,
  balance_micros-gift_micros AS paid_micros,
  reserved_micros-gift_reserved_micros AS paid_reserved_micros,
  gift_micros-gift_reserved_micros AS gift_available_micros,
  available_micros-(gift_micros-gift_reserved_micros) AS paid_available_micros
FROM split;

-- Cash-only and mixed reservations compete only for each source's available
-- funds. Old holds and any request without explicit gift consent stay all paid.
CREATE TRIGGER ds_wallet_hold_requires_split_balance BEFORE INSERT ON ds_wallet_holds
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NOT EXISTS (
    SELECT 1 FROM ds_wallet_split_balances b WHERE b.owner_id=NEW.user_id
      AND NEW.maximum_micros <= b.paid_available_micros +
        CASE WHEN NEW.activity='supplier_call' AND json_type(NEW.quote_json,'$.supplierCall.consent.giftEligible')='true'
          THEN max(0,b.gift_available_micros) ELSE 0 END);
END;
CREATE TRIGGER ds_wallet_hold_gift_source BEFORE INSERT ON ds_wallet_hold_gifts
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_hold_gifts WHERE hold_id=NEW.hold_id)
    OR NOT EXISTS (SELECT 1 FROM ds_wallet_holds h
      JOIN ds_wallet_split_balances b ON b.owner_id=h.user_id WHERE h.id=NEW.hold_id AND h.state='held'
        AND h.activity='supplier_call' AND json_type(h.quote_json,'$.supplierCall.consent.giftEligible')='true'
        AND NEW.gift_micros=min(h.maximum_micros,max(0,b.gift_available_micros)));
END;
CREATE TRIGGER ds_wallet_hold_gift_record AFTER INSERT ON ds_wallet_holds
WHEN NEW.activity='supplier_call' AND json_type(NEW.quote_json,'$.supplierCall.consent.giftEligible')='true'
BEGIN
  INSERT INTO ds_wallet_hold_gifts(hold_id,gift_micros)
    SELECT NEW.id,min(NEW.maximum_micros,max(0,b.gift_available_micros))
    FROM ds_wallet_split_balances b WHERE b.owner_id=NEW.user_id;
END;

-- The settled amount consumes the gift reserved for this hold first.
DROP TRIGGER ds_wallet_call_receipt_post;
CREATE TRIGGER ds_wallet_call_receipt_post AFTER INSERT ON ds_wallet_call_settlements
BEGIN
  INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,hold_id,evidence_digest,
    created_at,exact_sale_json,gift_micros)
    SELECT NEW.posting_id,h.user_id,'usage','prepaid_liability','usage_revenue',NEW.charged_micros,h.id,NEW.evidence_digest,
      max(h.dispatched_at,CAST(round(unixepoch('subsec')*1000) AS INTEGER)),json_extract(NEW.evidence_json,'$.actual'),
      min(NEW.charged_micros,coalesce(g.gift_micros,0))
    FROM ds_wallet_holds h LEFT JOIN ds_wallet_hold_gifts g ON g.hold_id=h.id WHERE h.id=NEW.hold_id;
END;

-- The unrefunded paid part can be restored only to the paid pool. Once that
-- part has been refunded, any further refund restores the original gift pool.
CREATE VIEW ds_wallet_usage_refundable_paid AS
SELECT p.id,p.amount_micros-p.gift_micros-(
  SELECT coalesce(sum(r.amount_micros-r.gift_micros),0) FROM ds_wallet_postings r
  WHERE r.kind='refund' AND r.source_posting_id=p.id
    AND NOT EXISTS (SELECT 1 FROM ds_wallet_postings rev WHERE rev.kind='reversal' AND rev.source_posting_id=r.id)
) AS paid_micros
FROM ds_wallet_postings p WHERE p.kind='usage';

CREATE TRIGGER ds_wallet_posting_gift_source BEFORE INSERT ON ds_wallet_postings
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_GIFT_SOURCE_INVALID') WHERE
    (NEW.kind='funding' AND NEW.gift_micros<>0)
    OR (NEW.kind='adjustment' AND NEW.gift_micros NOT IN (0,NEW.amount_micros))
    OR (NEW.kind='usage' AND NEW.gift_micros<>min(NEW.amount_micros,coalesce(
      (SELECT gift_micros FROM ds_wallet_hold_gifts WHERE hold_id=NEW.hold_id),0)));
  SELECT RAISE(ABORT,'DS_WALLET_REFUND_UNSUPPORTED') WHERE NEW.kind='refund'
    AND NEW.gift_micros<>max(0,NEW.amount_micros-coalesce(
      (SELECT paid_micros FROM ds_wallet_usage_refundable_paid WHERE id=NEW.source_posting_id),0));
  SELECT RAISE(ABORT,'DS_WALLET_REVERSAL_UNSUPPORTED') WHERE NEW.kind='reversal' AND (
    NEW.gift_micros IS NOT (SELECT gift_micros FROM ds_wallet_postings WHERE id=NEW.source_posting_id)
    OR EXISTS (
      SELECT 1 FROM ds_wallet_postings cash JOIN ds_wallet_funding_receipts fr ON fr.id=cash.funding_receipt_id
      JOIN ds_wallet_postings gift ON gift.gift_order_id=fr.order_id WHERE cash.id=NEW.source_posting_id
        AND NOT EXISTS (SELECT 1 FROM ds_wallet_postings rev WHERE rev.kind='reversal' AND rev.source_posting_id=gift.id)));
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NEW.operation_key IS NOT NULL
    AND NEW.debit_account='prepaid_liability' AND NOT EXISTS (
      SELECT 1 FROM ds_wallet_owners o JOIN ds_wallet_split_balances b ON b.owner_id=o.owner_id
      WHERE o.user_id=NEW.user_id AND NEW.gift_micros<=b.gift_available_micros
        AND NEW.amount_micros-NEW.gift_micros<=b.paid_available_micros);
  SELECT RAISE(ABORT,'DS_WALLET_GIFT_SOURCE_INVALID') WHERE NEW.gift_order_id IS NOT NULL AND (
    NEW.kind<>'adjustment' OR NEW.credit_account<>'prepaid_liability' OR NEW.gift_micros<>NEW.amount_micros
    OR EXISTS (SELECT 1 FROM ds_wallet_postings WHERE gift_order_id=NEW.gift_order_id)
    OR NOT EXISTS (
      SELECT 1 FROM ds_wallet_orders o JOIN ds_wallet_order_reviews v ON v.order_id=o.id
        JOIN ds_wallet_funding_receipts fr ON fr.order_id=o.id
      WHERE o.id=NEW.gift_order_id AND o.user_id=NEW.user_id AND o.gift_bonus_micros=NEW.gift_micros
        AND v.decision='confirmed' AND NEW.actor_id=v.reviewer_user_id AND NEW.evidence_digest=fr.verification_digest
        AND NEW.created_at=CASE WHEN fr.verified_at<100000000000 THEN 1000*fr.verified_at ELSE fr.verified_at END
        AND NEW.id='order-gift:'||o.id
        AND NEW.operation_key=NEW.id AND NEW.business_ref=NEW.id));
END;

-- The confirmed receipt and any locked bonus post in the same statement. A
-- retry can neither fund the order a second time nor issue a second bonus.
DROP TRIGGER ds_wallet_funding_record;
CREATE TRIGGER ds_wallet_funding_record AFTER INSERT ON ds_wallet_funding_receipts
BEGIN
  INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
    funding_receipt_id,evidence_digest,created_at)
  VALUES('funding:'||NEW.id,NEW.user_id,'funding','cash','prepaid_liability',NEW.amount_micros,
    NEW.id,NEW.verification_digest,NEW.verified_at);
  INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,evidence_digest,
    created_at,operation_key,business_ref,actor_id,reason,gift_micros,gift_order_id)
    SELECT 'order-gift:'||o.id,o.user_id,'adjustment','wallet_adjustments','prepaid_liability',o.gift_bonus_micros,
      NEW.verification_digest,CASE WHEN NEW.verified_at<100000000000 THEN 1000*NEW.verified_at ELSE NEW.verified_at END,
      'order-gift:'||o.id,'order-gift:'||o.id,v.reviewer_user_id,
      'recharge_package_bonus',o.gift_bonus_micros,o.id
    FROM ds_wallet_orders o JOIN ds_wallet_order_reviews v ON v.order_id=o.id
    WHERE o.id=NEW.order_id AND o.gift_bonus_micros>0;
END;

-- A split of previously merged wallets must leave both sources solvent.
CREATE TRIGGER ds_wallet_split_merge_compensation AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state='COMMITTED' AND NEW.state='COMPENSATING'
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_MERGE_RECONCILIATION_REQUIRED') WHERE EXISTS (
    SELECT 1 FROM ds_account_merge_members m JOIN ds_wallet_split_balances b ON b.owner_id=m.user_id
    WHERE m.merge_id=NEW.id AND (b.paid_available_micros<0 OR b.gift_available_micros<0));
END;
