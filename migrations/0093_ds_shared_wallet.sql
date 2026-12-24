-- Preserve immutable order snapshots, IDs and child FKs as in 0072. One D1 transaction.
PRAGMA defer_foreign_keys=ON;
CREATE TABLE ds_v1_order_copy AS SELECT rowid AS position,* FROM ds_wallet_orders;
CREATE TABLE ds_v1_flow_copy AS SELECT * FROM ds_recharge_order_flow;
DROP TABLE ds_recharge_order_flow;
DROP TABLE ds_wallet_orders;
CREATE TABLE ds_wallet_orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL CHECK(provider IN ('wechat_pay','alipay')),
  amount_micros INTEGER NOT NULL CHECK(amount_micros BETWEEN 10000 AND 1000000000000000 AND amount_micros%10000=0),
  operation_key TEXT NOT NULL CHECK(length(operation_key) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL CHECK(created_at>0),
  gift_bonus_micros INTEGER NOT NULL DEFAULT 0 CHECK(gift_bonus_micros=0 OR (amount_micros=888000000 AND gift_bonus_micros IN (112000000,122000000))),
  UNIQUE(user_id,operation_key)
) STRICT;
CREATE INDEX ds_wallet_orders_owner ON ds_wallet_orders(user_id,created_at DESC,id);
INSERT INTO ds_wallet_orders(rowid,id,user_id,provider,amount_micros,operation_key,created_at,gift_bonus_micros)
  SELECT * FROM ds_v1_order_copy;
DROP TABLE ds_v1_order_copy;
CREATE TABLE ds_recharge_order_flow (
  order_id TEXT PRIMARY KEY REFERENCES ds_wallet_orders(id),
  expires_at INTEGER NOT NULL,
  qr_variant TEXT NOT NULL CHECK(qr_variant IN ('a','b')),
  instructions TEXT NOT NULL,
  fixed_contract INTEGER NOT NULL DEFAULT 0 CHECK(fixed_contract IN (0,1)),
  gift_minor_units INTEGER NOT NULL DEFAULT 0 CHECK(gift_minor_units IN (0,11200,12200)),
  matching_code TEXT CHECK(length(matching_code)=6 AND matching_code NOT GLOB '*[^0-9]*'),
  matching_reported_at INTEGER,
  evidence_requested_at INTEGER,
  payment_evidence_key TEXT,
  payment_evidence_sha256 TEXT CHECK(length(payment_evidence_sha256)=64 AND payment_evidence_sha256 NOT GLOB '*[^0-9a-f]*'),
  payment_reference TEXT,
  paid_at INTEGER,
  payment_submitted_at INTEGER,
  cancelled_at INTEGER,
  dispute_reason TEXT CHECK(dispute_reason IN ('wrong_payment','duplicate_payment','late_payment','other')),
  dispute_note TEXT,
  disputed_at INTEGER,
  resolution TEXT CHECK(resolution IN ('resolved','refund_required')),
  resolution_note TEXT,
  resolved_at INTEGER,
  resolution_reviewer_id TEXT REFERENCES users(id),
  CHECK((payment_evidence_key IS NULL)=(payment_evidence_sha256 IS NULL)),
  CHECK(matching_reported_at IS NULL OR matching_code IS NOT NULL),
  CHECK(fixed_contract=0 OR payment_submitted_at IS NULL OR matching_reported_at IS NOT NULL OR payment_evidence_key IS NOT NULL),
  CHECK(fixed_contract=0 OR payment_reference IS NULL OR payment_evidence_key IS NOT NULL),
  CHECK((payment_reference IS NULL AND paid_at IS NULL AND payment_submitted_at IS NULL)
     OR (payment_reference IS NOT NULL AND paid_at IS NOT NULL AND payment_submitted_at IS NOT NULL)),
  CHECK((dispute_reason IS NULL AND dispute_note IS NULL AND disputed_at IS NULL)
     OR (dispute_reason IS NOT NULL AND dispute_note IS NOT NULL AND disputed_at IS NOT NULL)),
  CHECK((resolution IS NULL AND resolution_note IS NULL AND resolved_at IS NULL AND resolution_reviewer_id IS NULL)
     OR (dispute_reason IS NOT NULL AND resolution IS NOT NULL AND resolution_note IS NOT NULL
       AND resolved_at IS NOT NULL AND resolution_reviewer_id IS NOT NULL))
) STRICT;

CREATE INDEX ds_recharge_active_matching_codes ON ds_recharge_order_flow(matching_code,expires_at)
WHERE matching_code IS NOT NULL;
INSERT INTO ds_recharge_order_flow SELECT * FROM ds_v1_flow_copy;
DROP TABLE ds_v1_flow_copy;
CREATE TRIGGER ds_wallet_order_insert BEFORE INSERT ON ds_wallet_orders BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_ORDER_EXISTS') WHERE EXISTS(
    SELECT 1 FROM ds_wallet_orders WHERE id=NEW.id OR (user_id=NEW.user_id AND operation_key=NEW.operation_key))
    OR EXISTS(SELECT 1 FROM ds_wallet_funding_receipts WHERE order_id=NEW.id);
END;
CREATE TRIGGER ds_wallet_order_no_update BEFORE UPDATE ON ds_wallet_orders
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ORDER_IMMUTABLE'); END;


CREATE TRIGGER ds_wallet_order_no_delete BEFORE DELETE ON ds_wallet_orders
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ORDER_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_erasure_fence_order BEFORE INSERT ON ds_wallet_orders
WHEN EXISTS(SELECT 1 FROM ds_wallet_owners o JOIN ds_active_wallet_erasure_fences f ON f.owner_id=o.owner_id
  WHERE o.user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ERASURE_PREPARED'); END;
CREATE TRIGGER ds_recharge_archive_reference AFTER UPDATE OF payment_reference ON ds_recharge_order_flow
WHEN OLD.payment_reference IS NOT NULL AND NEW.payment_reference IS NOT OLD.payment_reference
BEGIN
  INSERT INTO ds_recharge_reference_history(order_id,previous_reference,corrected_at)
  VALUES(OLD.order_id,OLD.payment_reference,CAST(round(unixepoch('subsec')*1000) AS INTEGER));
END;

-- Snapshot terms in the same statement in which the wallet allocates the immutable order.
-- The prefix is reserved for Task 29 and keeps old wallet orders on their original contract.
CREATE TRIGGER ds_recharge_snapshot_order AFTER INSERT ON ds_wallet_orders
WHEN substr(NEW.operation_key,1,9)='recharge:' BEGIN
  INSERT INTO ds_recharge_order_flow(order_id,expires_at,qr_variant,instructions)
  SELECT NEW.id,NEW.created_at+validity_minutes*60000,qr_variant,instructions
  FROM ds_recharge_channels
  WHERE provider=NEW.provider AND enabled=1
    AND (NEW.amount_micros/10000 BETWEEN custom_min AND custom_max
      OR NEW.amount_micros/10000 IN (SELECT value FROM json_each(presets)));
  SELECT RAISE(ABORT,'DS_RECHARGE_CHANNEL_UNAVAILABLE') WHERE changes()<>1;
END;

-- A code is an order reference, with no role in authorization. SQLite serializes
-- writers, so this collision check also holds for concurrent order creation.
CREATE TRIGGER ds_recharge_snapshot_fixed_order AFTER INSERT ON ds_wallet_orders
WHEN substr(NEW.operation_key,1,11)='recharge-b:' BEGIN
  SELECT RAISE(ABORT,'DS_RECHARGE_CHANNEL_UNAVAILABLE') WHERE
    NEW.amount_micros NOT IN (1000000,6000000,30000000,68000000,128000000,328000000,648000000,888000000)
    OR NEW.gift_bonus_micros<>CASE WHEN NEW.amount_micros=888000000 THEN 112000000 ELSE 0 END;
  INSERT INTO ds_recharge_order_flow(order_id,expires_at,qr_variant,instructions,fixed_contract,gift_minor_units,matching_code)
    VALUES (NEW.id,NEW.created_at+86400000,'a','',1,
      NEW.gift_bonus_micros/10000,
      CASE WHEN NEW.provider='wechat_pay' THEN printf('%06d',(random() & 2147483647)%1000000) END);
  SELECT RAISE(ABORT,'DS_RECHARGE_CODE_COLLISION') WHERE EXISTS (
    SELECT 1 FROM ds_recharge_order_flow fresh JOIN ds_recharge_order_flow earlier
      ON earlier.matching_code=fresh.matching_code AND earlier.order_id<>fresh.order_id
    WHERE fresh.order_id=NEW.id AND earlier.expires_at>NEW.created_at);
END;
CREATE TRIGGER ds_recharge_queue_review AFTER UPDATE ON ds_recharge_order_flow
WHEN NEW.fixed_contract=1 AND (NEW.payment_submitted_at IS NOT NULL OR NEW.matching_reported_at IS NOT NULL)
BEGIN
  INSERT INTO ds_recharge_review_events(order_id,created_at)
    VALUES (NEW.order_id,coalesce(NEW.payment_submitted_at,NEW.matching_reported_at))
    ON CONFLICT(order_id) DO NOTHING;
END;
CREATE TRIGGER ds_wallet_v1_no_legacy_bonus BEFORE INSERT ON ds_wallet_orders WHEN NEW.gift_bonus_micros=122000000
BEGIN SELECT RAISE(ABORT,'DS_WALLET_LEGACY_BONUS'); END;
CREATE UNIQUE INDEX ds_wallet_v1_provider_transfer ON ds_wallet_funding_receipts(provider,transaction_digest)
  WHERE transaction_digest IS NOT NULL;

-- All amounts in CNY micros. A root and each resolution are immutable.
CREATE TABLE ds_wallet_operations (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  issuer TEXT NOT NULL, subject TEXT NOT NULL, order_id TEXT NOT NULL UNIQUE,
  business TEXT NOT NULL CHECK(business IN ('membership','resource','expansion','model')),
  quote_id TEXT NOT NULL, request_json TEXT NOT NULL CHECK(json_valid(request_json)),
  maximum INTEGER NOT NULL CHECK(maximum BETWEEN 0 AND 1000000000000000),
  gift INTEGER NOT NULL CHECK(gift BETWEEN 0 AND maximum AND (business<>'membership' OR gift=0)),
  credit INTEGER NOT NULL CHECK(credit BETWEEN 0 AND 1000000000000000 AND (business='membership' OR credit=0)),
  created_at INTEGER NOT NULL, expires_at INTEGER,
  CHECK((business='membership')=(expires_at IS NULL)),
  CHECK(expires_at IS NULL OR (expires_at>created_at AND expires_at<=created_at+86400000))
) STRICT;
CREATE INDEX ds_wallet_operations_owner ON ds_wallet_operations(user_id);
CREATE TABLE ds_wallet_upgrade_sources (
  source_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES ds_wallet_operations(id),
  amount INTEGER NOT NULL CHECK(amount>0)
) STRICT;
CREATE TABLE ds_wallet_actions (
  seq INTEGER PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES ds_wallet_operations(id),
  state TEXT NOT NULL CHECK(state IN ('reserved','dispatched','settled','released','refunded')),
  amount INTEGER NOT NULL CHECK(amount>=0), created_at INTEGER NOT NULL,
  UNIQUE(operation_id,state)
) STRICT;
CREATE INDEX ds_wallet_actions_latest ON ds_wallet_actions(operation_id,seq DESC);
CREATE VIEW ds_wallet_current AS
SELECT o.*,a.amount,a.created_at AS changed_at,
  CASE WHEN a.state='reserved' AND o.expires_at<=CAST(round(unixepoch('subsec')*1000) AS INTEGER)
    THEN 'expired' ELSE a.state END AS state
FROM ds_wallet_operations o JOIN ds_wallet_actions a ON a.seq=(
  SELECT max(seq) FROM ds_wallet_actions WHERE operation_id=o.id);

-- A posting is a deterministic projection of one durable action. Refunds append
-- inverse legs and never rewrite the sale. Membership proration is separate.
CREATE VIEW ds_wallet_shared_postings AS
SELECT 'aeris:'||a.seq||':sale' id,o.id operation_id,o.user_id,a.created_at,o.order_id,o.business,
  CASE a.state WHEN 'settled' THEN 'usage' ELSE 'refund' END kind,
  CASE a.state WHEN 'settled' THEN 'prepaid_liability' ELSE 'usage_revenue' END debit_account,
  CASE a.state WHEN 'settled' THEN 'usage_revenue' ELSE 'prepaid_liability' END credit_account,
  a.amount amount_micros,min(o.gift,a.amount) gift_micros
FROM ds_wallet_actions a JOIN ds_wallet_operations o ON o.id=a.operation_id
WHERE a.state IN ('settled','refunded') AND a.amount>0
UNION ALL
SELECT 'aeris:'||a.seq||':upgrade',o.id,o.user_id,a.created_at,o.order_id,o.business,'adjustment',
  CASE a.state WHEN 'settled' THEN 'membership_proration' ELSE 'prepaid_liability' END,
  CASE a.state WHEN 'settled' THEN 'prepaid_liability' ELSE 'membership_proration' END,o.credit,0
FROM ds_wallet_actions a JOIN ds_wallet_operations o ON o.id=a.operation_id
WHERE a.state IN ('settled','refunded') AND o.credit>0;
CREATE VIEW ds_wallet_journal AS
SELECT 'ds' product,p.id,p.user_id,p.kind,p.debit_account,p.credit_account,p.amount_micros,p.gift_micros,
  coalesce(h.activity,p.kind) business,coalesce(r.order_id,p.gift_order_id,h.usage_event_id,p.business_ref,p.id) order_id,
  coalesce(h.operation_key,p.operation_key,r.id,p.id) operation_id,'posted' state,p.created_at
FROM ds_wallet_postings p LEFT JOIN ds_wallet_holds h ON h.id=p.hold_id
LEFT JOIN ds_wallet_funding_receipts r ON r.id=p.funding_receipt_id
UNION ALL SELECT 'aeris',id,user_id,kind,debit_account,credit_account,amount_micros,gift_micros,
  business,order_id,operation_id,'posted',created_at FROM ds_wallet_shared_postings;

-- 0092 had no gift expiry. Snapshot only the net unspent liability once.
-- Earlier debits and reversals are already removed. No paid funds enter a lot.
CREATE TABLE ds_wallet_gift_lots (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  initial INTEGER NOT NULL CHECK(initial>=0), expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ds_wallet_lots_owner ON ds_wallet_gift_lots(user_id,expires_at,id);
INSERT INTO ds_wallet_gift_lots
SELECT 'legacy:'||b.owner_id,b.owner_id,b.gift_micros,CAST(round(unixepoch('subsec')*1000) AS INTEGER)+7776000000
FROM ds_wallet_split_balances b WHERE EXISTS (SELECT 1 FROM ds_wallet_postings p
  JOIN ds_wallet_owners m ON m.user_id=p.user_id WHERE m.owner_id=b.owner_id AND p.gift_micros>0);

CREATE TABLE ds_wallet_lot_holds (
  product TEXT NOT NULL CHECK(product IN ('ds','aeris')), hold_id TEXT NOT NULL,
  lot TEXT NOT NULL REFERENCES ds_wallet_gift_lots(id), amount INTEGER NOT NULL CHECK(amount>0),
  prior INTEGER NOT NULL CHECK(prior>=0), PRIMARY KEY(product,hold_id,lot)
) STRICT;
INSERT INTO ds_wallet_lot_holds
SELECT 'ds',h.id,'legacy:'||o.owner_id,g.gift_micros,0 FROM ds_wallet_effective_holds h
JOIN ds_wallet_hold_gifts g ON g.hold_id=h.id JOIN ds_wallet_owners o ON o.user_id=h.user_id WHERE g.gift_micros>0;

CREATE TABLE ds_wallet_lot_changes (
  posting TEXT NOT NULL REFERENCES ds_wallet_postings(id), lot TEXT NOT NULL REFERENCES ds_wallet_gift_lots(id),
  delta INTEGER NOT NULL CHECK(delta<>0), PRIMARY KEY(posting,lot)
) STRICT;
CREATE INDEX ds_wallet_lot_changes_by_lot ON ds_wallet_lot_changes(lot);
CREATE INDEX ds_wallet_lot_holds_by_lot ON ds_wallet_lot_holds(lot);
CREATE VIEW ds_wallet_lot_funds AS
SELECT l.*,o.owner_id,l.initial+coalesce((SELECT sum(delta) FROM ds_wallet_lot_changes c WHERE c.lot=l.id),0)
  -coalesce((SELECT sum(min(h.amount,max(0,s.amount-h.prior))) FROM ds_wallet_lot_holds h
    JOIN ds_wallet_current s ON s.id=h.hold_id WHERE h.product='aeris' AND h.lot=l.id AND s.state='settled'),0) remaining,
  coalesce((SELECT sum(h.amount) FROM ds_wallet_lot_holds h JOIN ds_wallet_effective_holds d ON d.id=h.hold_id
    WHERE h.lot=l.id AND h.product='ds'),0)
  +coalesce((SELECT sum(h.amount) FROM ds_wallet_lot_holds h JOIN ds_wallet_current s ON s.id=h.hold_id
    WHERE h.lot=l.id AND h.product='aeris' AND s.state IN ('reserved','dispatched')),0) locked
FROM ds_wallet_gift_lots l JOIN ds_wallet_owners o ON o.user_id=l.user_id;
CREATE VIEW ds_wallet_lot_order AS
SELECT id,owner_id,remaining-locked free,coalesce(sum(remaining-locked) OVER (
  PARTITION BY owner_id ORDER BY expires_at,id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) prior
FROM ds_wallet_lot_funds WHERE expires_at>CAST(round(unixepoch('subsec')*1000) AS INTEGER) AND remaining>locked;

-- Reuse the existing public balance interfaces for both products. Expired
-- amounts held at dispatch remain locked until an evidenced resolution.
DROP VIEW ds_wallet_split_balances;
DROP VIEW ds_wallet_balances;
CREATE VIEW ds_wallet_funds AS
SELECT u.id owner_id,
  coalesce((SELECT sum((amount_micros-gift_micros)*CASE credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END)
    FROM ds_wallet_journal WHERE user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)),0) paid_micros,
  coalesce((SELECT sum(CASE WHEN expires_at>CAST(round(unixepoch('subsec')*1000) AS INTEGER) THEN remaining ELSE locked END)
    FROM ds_wallet_lot_funds WHERE owner_id=u.id),0) gift_micros,
  coalesce((SELECT sum(maximum_micros) FROM ds_wallet_effective_holds WHERE user_id IN (
    SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)),0)
  +coalesce((SELECT sum(maximum) FROM ds_wallet_current WHERE state IN ('reserved','dispatched')
    AND user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)),0) reserved_micros,
  coalesce((SELECT sum(g.gift_micros) FROM ds_wallet_effective_holds h JOIN ds_wallet_hold_gifts g ON g.hold_id=h.id
    WHERE h.user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)),0)
  +coalesce((SELECT sum(gift) FROM ds_wallet_current WHERE state IN ('reserved','dispatched')
    AND user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)),0) gift_reserved_micros,
  coalesce((SELECT sum(maximum_micros) FROM ds_wallet_effective_holds WHERE state='unknown'
    AND user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)),0) frozen_micros,
  coalesce((SELECT sum(amount_micros) FROM ds_wallet_postings WHERE kind='funding'
    AND user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)),0) funding_micros,
  coalesce((SELECT sum(amount_micros) FROM ds_wallet_journal WHERE kind='usage'
    AND user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)),0) usage_micros
FROM users u WHERE EXISTS (SELECT 1 FROM ds_wallet_owners WHERE user_id=u.id AND owner_id=u.id);
CREATE VIEW ds_wallet_split_balances AS
SELECT *,paid_micros+gift_micros balance_micros,paid_micros+gift_micros-reserved_micros available_micros,
  reserved_micros-gift_reserved_micros paid_reserved_micros,gift_micros-gift_reserved_micros gift_available_micros,
  paid_micros-reserved_micros+gift_reserved_micros paid_available_micros FROM ds_wallet_funds;
CREATE VIEW ds_wallet_balances AS
SELECT owner_id,balance_micros,reserved_micros,frozen_micros,funding_micros,usage_micros,available_micros
FROM ds_wallet_split_balances;

CREATE TRIGGER ds_wallet_lot_reserve AFTER INSERT ON ds_wallet_hold_gifts WHEN NEW.gift_micros>0
BEGIN
  INSERT INTO ds_wallet_lot_holds SELECT 'ds',NEW.hold_id,id,min(free,NEW.gift_micros-prior),prior
  FROM ds_wallet_lot_order WHERE owner_id=(SELECT user_id FROM ds_wallet_holds WHERE id=NEW.hold_id)
    AND prior<NEW.gift_micros;
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NEW.gift_micros<>coalesce((
    SELECT sum(amount) FROM ds_wallet_lot_holds WHERE product='ds' AND hold_id=NEW.hold_id),0);
END;

-- DS corrections restore original lots, never a fresh lifetime. Older receipts
-- have a common cutover expiry. Refunded amounts already reversed are excluded.
CREATE TRIGGER ds_wallet_lot_post AFTER INSERT ON ds_wallet_postings WHEN NEW.gift_micros>0
BEGIN
  INSERT INTO ds_wallet_gift_lots SELECT 'grant:'||NEW.id,NEW.user_id,NEW.gift_micros,NEW.created_at+7776000000
    WHERE NEW.kind='adjustment' AND NEW.credit_account='prepaid_liability';
  INSERT INTO ds_wallet_lot_changes SELECT NEW.id,id,-min(free,NEW.gift_micros-prior)
    FROM ds_wallet_lot_order WHERE NEW.kind='adjustment' AND NEW.debit_account='prepaid_liability'
      AND owner_id=(SELECT owner_id FROM ds_wallet_owners WHERE user_id=NEW.user_id) AND prior<NEW.gift_micros;
  INSERT INTO ds_wallet_lot_changes SELECT NEW.id,lot,-min(amount,NEW.gift_micros-prior)
    FROM ds_wallet_lot_holds WHERE product='ds' AND hold_id=NEW.hold_id AND prior<NEW.gift_micros;
  INSERT INTO ds_wallet_lot_changes SELECT NEW.id,lot,-delta FROM ds_wallet_lot_changes
    WHERE NEW.kind='reversal' AND posting=NEW.source_posting_id;
  INSERT INTO ds_wallet_lot_changes SELECT NEW.id,id,-NEW.gift_micros FROM ds_wallet_gift_lots
    WHERE NEW.kind='reversal' AND id='grant:'||NEW.source_posting_id;
  INSERT INTO ds_wallet_lot_changes
    SELECT NEW.id,lot,min(rest,NEW.gift_micros-prior) FROM (
      SELECT lot,rest,coalesce(sum(rest) OVER (ORDER BY expires_at,lot ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) prior
      FROM (
        SELECT c.lot,l.expires_at,-c.delta-coalesce((SELECT sum(rc.delta) FROM ds_wallet_postings r
          JOIN ds_wallet_lot_changes rc ON rc.posting=r.id AND rc.lot=c.lot
          WHERE r.kind='refund' AND r.source_posting_id=c.posting
          AND NOT EXISTS(SELECT 1 FROM ds_wallet_postings v WHERE v.kind='reversal' AND v.source_posting_id=r.id)),0) rest
        FROM ds_wallet_lot_changes c JOIN ds_wallet_gift_lots l ON l.id=c.lot
        WHERE NEW.kind='refund' AND c.posting=NEW.source_posting_id
      ) WHERE rest>0
    ) WHERE prior<NEW.gift_micros;
  INSERT INTO ds_wallet_lot_changes SELECT NEW.id,'legacy:'||owner_id,
    CASE NEW.credit_account WHEN 'prepaid_liability' THEN NEW.gift_micros ELSE -NEW.gift_micros END
    FROM ds_wallet_owners WHERE user_id=NEW.user_id AND NEW.kind IN ('reversal','refund')
    AND NOT EXISTS(SELECT 1 FROM ds_wallet_lot_changes WHERE posting IN (NEW.id,NEW.source_posting_id));
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE
    NOT (NEW.kind='adjustment' AND NEW.credit_account='prepaid_liability')
    AND NEW.gift_micros<>coalesce((SELECT abs(sum(delta)) FROM ds_wallet_lot_changes WHERE posting=NEW.id),0);
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NEW.kind IN ('reversal','adjustment')
    AND EXISTS(SELECT 1 FROM ds_wallet_lot_funds WHERE id IN (
      SELECT lot FROM ds_wallet_lot_changes WHERE posting=NEW.id) AND remaining<locked);
END;

CREATE TRIGGER ds_wallet_operation_admit BEFORE INSERT ON ds_wallet_operations
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_CONFLICT') WHERE EXISTS(
    SELECT 1 FROM ds_wallet_operations WHERE order_id=NEW.order_id OR id=NEW.id);
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NOT EXISTS(
    SELECT 1 FROM ds_wallet_split_balances b WHERE b.owner_id=NEW.user_id
      AND NEW.maximum-NEW.gift<=b.paid_available_micros+NEW.credit AND NEW.gift<=b.gift_available_micros);
  SELECT RAISE(ABORT,'DS_WALLET_CONFLICT') WHERE NEW.expires_at<=CAST(round(unixepoch('subsec')*1000) AS INTEGER);
END;
CREATE TRIGGER ds_wallet_operation_open AFTER INSERT ON ds_wallet_operations
BEGIN
  -- Direct payment evidence is bound by Task67. Wallet-funded proration
  -- additionally requires an unreversed original sale on this same subject.
  SELECT RAISE(ABORT,'DS_WALLET_CONFLICT') WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.request_json,'$.credits') c
    WHERE json_extract(c.value,'$.sourceId') LIKE 'wallet:%' AND NOT EXISTS(
      SELECT 1 FROM ds_wallet_current s WHERE s.id=substr(json_extract(c.value,'$.sourceId'),8)
      AND s.user_id=NEW.user_id AND s.subject=NEW.subject AND s.issuer=NEW.issuer
      AND s.business='membership' AND s.state='settled' AND s.amount>=json_extract(c.value,'$.amountMicros')));
  INSERT INTO ds_wallet_upgrade_sources SELECT json_extract(value,'$.sourceId'),NEW.id,json_extract(value,'$.amountMicros')
    FROM json_each(NEW.request_json,'$.credits');
  SELECT RAISE(ABORT,'DS_WALLET_CONFLICT') WHERE NEW.credit<>coalesce((
    SELECT sum(amount) FROM ds_wallet_upgrade_sources WHERE operation_id=NEW.id),0);
  INSERT INTO ds_wallet_lot_holds SELECT 'aeris',NEW.id,id,min(free,NEW.gift-prior),prior
    FROM ds_wallet_lot_order WHERE owner_id=NEW.user_id AND prior<NEW.gift;
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NEW.gift<>coalesce((
    SELECT sum(amount) FROM ds_wallet_lot_holds WHERE product='aeris' AND hold_id=NEW.id),0);
  INSERT INTO ds_wallet_actions(operation_id,state,amount,created_at)
    VALUES(NEW.id,CASE NEW.business WHEN 'membership' THEN 'settled' ELSE 'reserved' END,NEW.maximum,NEW.created_at);
END;
CREATE TRIGGER ds_wallet_action_guard BEFORE INSERT ON ds_wallet_actions
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_CONFLICT') WHERE NOT EXISTS(
    SELECT 1 FROM ds_wallet_operations o LEFT JOIN ds_wallet_current p ON p.id=o.id WHERE o.id=NEW.operation_id
      AND ((p.id IS NULL AND NEW.amount=o.maximum AND NEW.state=CASE o.business WHEN 'membership' THEN 'settled' ELSE 'reserved' END)
        OR (p.state='reserved' AND NEW.state='dispatched' AND NEW.amount=o.maximum)
        OR (p.state IN ('reserved','dispatched') AND NEW.state='released' AND NEW.amount=0)
        OR (p.state='dispatched' AND NEW.state='settled' AND NEW.amount BETWEEN 1 AND o.maximum)
        OR (p.state='settled' AND NEW.state='refunded' AND NEW.amount=p.amount)));
  SELECT RAISE(ABORT,'DS_WALLET_CONFLICT') WHERE NEW.state='refunded' AND EXISTS(
    SELECT 1 FROM ds_wallet_upgrade_sources u JOIN ds_wallet_current c ON c.id=u.operation_id
    WHERE u.source_id='wallet:'||NEW.operation_id AND c.state='settled');
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NEW.state='refunded' AND EXISTS(
    SELECT 1 FROM ds_wallet_current p JOIN ds_wallet_split_balances b ON b.owner_id=p.user_id
    WHERE p.id=NEW.operation_id AND p.credit>b.paid_available_micros+p.amount);
END;
CREATE TRIGGER ds_wallet_action_revision AFTER INSERT ON ds_wallet_actions
BEGIN
  INSERT INTO ds_wallet_erasure_revisions(owner_id,revision)
    SELECT user_id,lower(hex(randomblob(16))) FROM ds_wallet_operations WHERE id=NEW.operation_id
    ON CONFLICT(owner_id) DO UPDATE SET revision=excluded.revision;
END;
CREATE TRIGGER ds_wallet_shared_erasure BEFORE INSERT ON ds_wallet_erasure_preparations
WHEN EXISTS(SELECT 1 FROM ds_wallet_current WHERE user_id=NEW.owner_id AND state IN ('reserved','dispatched'))
BEGIN SELECT RAISE(ABORT,'DS_WALLET_RECONCILIATION_REQUIRED'); END;
CREATE TRIGGER ds_wallet_shared_merge BEFORE INSERT ON ds_account_merge_locks
WHEN EXISTS(SELECT 1 FROM ds_wallet_current WHERE user_id=NEW.user_id AND state IN ('reserved','dispatched'))
BEGIN SELECT RAISE(ABORT,'DS_WALLET_RECONCILIATION_REQUIRED'); END;
CREATE TRIGGER ds_wallet_operations_no_update BEFORE UPDATE ON ds_wallet_operations
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_operations_no_delete BEFORE DELETE ON ds_wallet_operations
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_actions_no_update BEFORE UPDATE ON ds_wallet_actions
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_actions_no_delete BEFORE DELETE ON ds_wallet_actions
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_upgrade_sources_no_update BEFORE UPDATE ON ds_wallet_upgrade_sources
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_upgrade_sources_no_delete BEFORE DELETE ON ds_wallet_upgrade_sources
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_gift_lots_no_update BEFORE UPDATE ON ds_wallet_gift_lots
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_gift_lots_no_delete BEFORE DELETE ON ds_wallet_gift_lots
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_lot_holds_no_update BEFORE UPDATE ON ds_wallet_lot_holds
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_lot_holds_no_delete BEFORE DELETE ON ds_wallet_lot_holds
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_lot_changes_no_update BEFORE UPDATE ON ds_wallet_lot_changes
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_lot_changes_no_delete BEFORE DELETE ON ds_wallet_lot_changes
BEGIN SELECT RAISE(ABORT,'DS_WALLET_IMMUTABLE'); END;
