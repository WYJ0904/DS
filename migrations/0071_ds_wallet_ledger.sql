-- An old committed merge locked its source without recording DS wallet consent.
-- Run legacy-merge-preflight.sql against the baseline to locate affected owners.
CREATE TABLE ds_wallet_legacy_merge_gate (
  source_user_id TEXT NOT NULL CONSTRAINT DS_WALLET_LEGACY_MERGE_RECONCILIATION_REQUIRED CHECK(source_user_id IS NULL)
) STRICT;
INSERT INTO ds_wallet_legacy_merge_gate(source_user_id)
  SELECT m.user_id FROM ds_account_merge_members m JOIN ds_account_merges j ON j.id=m.merge_id
  WHERE j.state='COMMITTED' AND m.user_id<>j.keep_user_id AND (
    (SELECT coalesce(sum(CASE kind WHEN 'funding' THEN amount_micros ELSE -amount_micros END),0)
       FROM ds_wallet_postings WHERE user_id=m.user_id)<>0
    OR EXISTS (SELECT 1 FROM ds_wallet_postings WHERE user_id=m.user_id AND kind='usage' AND amount_micros>0)
    OR EXISTS (SELECT 1 FROM ds_wallet_holds WHERE user_id=m.user_id AND
      (state IN ('dispatched','unknown') OR (state='held'
        AND (dispatched_at IS NOT NULL OR expires_at>CAST(round(unixepoch('subsec')*1000) AS INTEGER))))))
  LIMIT 1;
DROP TABLE ds_wallet_legacy_merge_gate;

-- Extend DS administrator roles with the existing billing:reconcile capability.
-- Deploying the schema grants no finance privileges.
ALTER TABLE ds_access_roles ADD COLUMN billing_reconcile INTEGER NOT NULL DEFAULT 0
  CHECK(billing_reconcile IN (0,1));
ALTER TABLE ds_access_roles ADD COLUMN billing_adjust INTEGER NOT NULL DEFAULT 0
  CHECK(billing_adjust IN (0,1));

CREATE TRIGGER ds_wallet_finance_role_demoted AFTER UPDATE OF role ON ds_access_roles
WHEN NEW.role='user' AND (NEW.billing_reconcile=1 OR NEW.billing_adjust=1)
BEGIN
  UPDATE ds_access_roles SET billing_reconcile=0,billing_adjust=0 WHERE user_id=NEW.user_id;
END;
CREATE TRIGGER ds_wallet_finance_grant_insert BEFORE INSERT ON ds_access_roles
WHEN (NEW.billing_reconcile=1 OR NEW.billing_adjust=1) AND NEW.role='user'
BEGIN SELECT RAISE(ABORT,'DS_WALLET_FINANCE_ADMIN_REQUIRED'); END;
CREATE TRIGGER ds_wallet_finance_grant_update BEFORE UPDATE OF billing_reconcile,billing_adjust ON ds_access_roles
WHEN (NEW.billing_reconcile=1 OR NEW.billing_adjust=1) AND NEW.role='user'
BEGIN SELECT RAISE(ABORT,'DS_WALLET_FINANCE_ADMIN_REQUIRED'); END;

-- The original receiving, booking and hold identities never change. A legacy
-- authorization to reconcile Aeris transactions conveys no DS spending rights.
ALTER TABLE ds_account_merge_members ADD COLUMN wallet_consent_until INTEGER
  CHECK(wallet_consent_until>0);

CREATE TABLE ds_wallet_merge_consent_events (
  seq INTEGER PRIMARY KEY CHECK(seq>0),
  merge_id TEXT NOT NULL,
  member_user_id TEXT NOT NULL,
  merge_version TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose='ds_wallet_ownership_v1'),
  action TEXT NOT NULL CHECK(action IN ('grant','renew','withdraw')),
  previous_expiry INTEGER,
  new_expiry INTEGER,
  occurred_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK(previous_expiry IS NOT new_expiry),
  FOREIGN KEY(merge_id,member_user_id) REFERENCES ds_account_merge_members(merge_id,user_id)
) STRICT;
CREATE TRIGGER ds_wallet_merge_consent_audit AFTER UPDATE OF wallet_consent_until ON ds_account_merge_members
WHEN NEW.wallet_consent_until IS NOT OLD.wallet_consent_until
BEGIN
  INSERT INTO ds_wallet_merge_consent_events(merge_id,member_user_id,merge_version,purpose,action,previous_expiry,new_expiry)
    SELECT NEW.merge_id,NEW.user_id,j.version,'ds_wallet_ownership_v1',
      CASE WHEN NEW.wallet_consent_until IS NULL THEN 'withdraw'
        WHEN OLD.wallet_consent_until>unixepoch() THEN 'renew' ELSE 'grant' END,
      OLD.wallet_consent_until,NEW.wallet_consent_until
    FROM ds_account_merges j WHERE j.id=NEW.merge_id;
END;
CREATE TRIGGER ds_wallet_merge_consent_event_no_replace BEFORE INSERT ON ds_wallet_merge_consent_events
WHEN EXISTS(SELECT 1 FROM ds_wallet_merge_consent_events WHERE seq=NEW.seq)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_MERGE_CONSENT_EVENT_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_merge_consent_event_no_update BEFORE UPDATE ON ds_wallet_merge_consent_events
BEGIN SELECT RAISE(ABORT,'DS_WALLET_MERGE_CONSENT_EVENT_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_merge_consent_event_no_delete BEFORE DELETE ON ds_wallet_merge_consent_events
BEGIN SELECT RAISE(ABORT,'DS_WALLET_MERGE_CONSENT_EVENT_IMMUTABLE'); END;

CREATE VIEW ds_wallet_owners(user_id,owner_id) AS
  SELECT u.id,u.id FROM users u WHERE NOT EXISTS (
    SELECT 1 FROM ds_account_merge_locks l JOIN ds_account_merges j ON j.id=l.merge_id
    JOIN ds_account_merge_members m ON m.merge_id=j.id AND m.user_id=l.user_id
    WHERE l.user_id=u.id AND j.state='COMMITTED' AND j.keep_user_id<>u.id
      AND m.wallet_consent_until IS NOT NULL)
  UNION ALL
  SELECT l.user_id,j.keep_user_id FROM ds_account_merges j
    JOIN ds_account_merge_locks l ON l.merge_id=j.id
    JOIN ds_account_merge_members m ON m.merge_id=j.id AND m.user_id=l.user_id
    WHERE j.state='COMMITTED' AND l.user_id<>j.keep_user_id AND m.wallet_consent_until IS NOT NULL;

CREATE TRIGGER ds_wallet_merge_consent_closed BEFORE UPDATE OF wallet_consent_until ON ds_account_merge_members
WHEN EXISTS (SELECT 1 FROM ds_account_merges j WHERE j.id=OLD.merge_id AND
  j.state IN ('COMMITTED','COMPENSATING','COMPENSATED','CANCELLED'))
BEGIN SELECT RAISE(ABORT,'DS_WALLET_MERGE_CLOSED'); END;

-- Expand the 0053 kind constraint while retaining every existing posting.
DROP TRIGGER ds_wallet_hold_requires_balance;
DROP TRIGGER ds_wallet_hold_transition;
DROP TRIGGER ds_wallet_funding_record;
CREATE TABLE ds_wallet_postings_next (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK(kind IN ('funding','usage','refund','reversal','adjustment')),
  debit_account TEXT NOT NULL,
  credit_account TEXT NOT NULL,
  amount_micros INTEGER NOT NULL CHECK(amount_micros BETWEEN 0 AND 1000000000000000),
  funding_receipt_id TEXT UNIQUE REFERENCES ds_wallet_funding_receipts(id),
  hold_id TEXT UNIQUE REFERENCES ds_wallet_holds(id),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK(currency='CNY'),
  exact_sale_json TEXT CHECK(exact_sale_json IS NULL OR (kind='usage' AND json_valid(exact_sale_json))),
  source_posting_id TEXT REFERENCES ds_wallet_postings_next(id),
  operation_key TEXT UNIQUE CHECK(length(operation_key) BETWEEN 1 AND 256),
  business_ref TEXT UNIQUE CHECK(length(business_ref) BETWEEN 1 AND 256),
  actor_id TEXT REFERENCES users(id),
  reason TEXT CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  CHECK((kind IN ('refund','reversal','adjustment'))=(operation_key IS NOT NULL)),
  CHECK((operation_key IS NULL)=(business_ref IS NULL)),
  CHECK((operation_key IS NULL)=(actor_id IS NULL)),
  CHECK((operation_key IS NULL)=(reason IS NULL)),
  CHECK((kind IN ('refund','reversal'))=(source_posting_id IS NOT NULL)),
  CHECK(kind IN ('funding','usage') OR (amount_micros>0 AND funding_receipt_id IS NULL AND hold_id IS NULL)),
  CHECK((kind='funding' AND debit_account='cash' AND credit_account='prepaid_liability'
          AND amount_micros>0 AND funding_receipt_id IS NOT NULL AND hold_id IS NULL)
     OR (kind='usage' AND debit_account='prepaid_liability' AND credit_account='usage_revenue'
          AND hold_id IS NOT NULL AND funding_receipt_id IS NULL)
     OR (kind='refund' AND debit_account='usage_revenue' AND credit_account='prepaid_liability')
     OR (kind='adjustment' AND ((debit_account='wallet_adjustments' AND credit_account='prepaid_liability')
          OR (debit_account='prepaid_liability' AND credit_account='wallet_adjustments')))
     OR kind='reversal')
) STRICT;
INSERT INTO ds_wallet_postings_next(id,user_id,kind,debit_account,credit_account,amount_micros,
  funding_receipt_id,hold_id,evidence_digest,created_at)
SELECT id,user_id,kind,debit_account,credit_account,amount_micros,funding_receipt_id,hold_id,evidence_digest,created_at
FROM ds_wallet_postings;
DROP TABLE ds_wallet_postings;
ALTER TABLE ds_wallet_postings_next RENAME TO ds_wallet_postings;
CREATE INDEX ds_wallet_postings_owner ON ds_wallet_postings(user_id,kind,created_at DESC,id);
CREATE INDEX ds_wallet_posting_source_idx ON ds_wallet_postings(source_posting_id) WHERE source_posting_id IS NOT NULL;
CREATE UNIQUE INDEX ds_wallet_one_reversal ON ds_wallet_postings(source_posting_id) WHERE kind='reversal';
CREATE UNIQUE INDEX ds_wallet_correction_evidence ON ds_wallet_postings(evidence_digest) WHERE operation_key IS NOT NULL;

-- Unclaimed holds stop reserving funds at expiry. Dispatched holds need a verifiable outcome.
CREATE VIEW ds_wallet_effective_holds AS
SELECT * FROM ds_wallet_holds WHERE state IN ('held','dispatched','unknown')
  AND (state<>'held' OR dispatched_at IS NOT NULL
    OR expires_at>CAST(round(unixepoch('subsec')*1000) AS INTEGER));

-- Keep each sum scoped to this owner's original, immutable user IDs.
CREATE VIEW ds_wallet_balances AS
SELECT *,balance_micros-reserved_micros AS available_micros FROM (
  SELECT u.id AS owner_id,
    (SELECT coalesce(sum(CASE credit_account WHEN 'prepaid_liability' THEN amount_micros ELSE -amount_micros END),0)
     FROM ds_wallet_postings WHERE user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)) AS balance_micros,
    (SELECT coalesce(sum(maximum_micros),0) FROM ds_wallet_effective_holds
     WHERE user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)) AS reserved_micros,
    (SELECT coalesce(sum(maximum_micros),0) FROM ds_wallet_effective_holds WHERE state='unknown'
     AND user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)) AS frozen_micros,
    (SELECT coalesce(sum(amount_micros),0) FROM ds_wallet_postings WHERE kind='funding'
     AND user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)) AS funding_micros,
    (SELECT coalesce(sum(amount_micros),0) FROM ds_wallet_postings WHERE kind='usage'
     AND user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=u.id)) AS usage_micros
  FROM users u WHERE EXISTS (SELECT 1 FROM ds_wallet_owners WHERE user_id=u.id AND owner_id=u.id)
);
-- Explicitly nonpaying sources retain their original treatment even if a later caller supplies a quote.
CREATE VIEW ds_wallet_nonchargeable_events(activity,usage_event_id,user_id) AS
  SELECT 'chat',id,user_id FROM ds_generation_events WHERE access_class IN ('free','staff') OR purpose<>'chat'
    OR json_extract(thinking_config_json,'$.platformSponsoredTools')=1
    OR json_extract(thinking_config_json,'$.adminSupplierSelfTest')=1
  UNION ALL SELECT 'tool',id,account_id FROM ds_tool_charge_events
    WHERE json_extract(quote_json,'$.fundingMode') IN ('platform_sponsored','admin_supplier')
  UNION ALL SELECT 'tool',id,account_id FROM ds_unbilled_usage;
CREATE TRIGGER ds_wallet_hold_requires_balance BEFORE INSERT ON ds_wallet_holds
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_holds WHERE id=NEW.id OR (activity=NEW.activity AND usage_event_id=NEW.usage_event_id)
      OR (user_id=NEW.user_id AND operation_key=NEW.operation_key)
  );
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_INVALID') WHERE NEW.state<>'held'
    OR NEW.dispatched_at IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.evidence_digest IS NOT NULL;
  SELECT RAISE(ABORT,'DS_WALLET_NONCHARGEABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_nonchargeable_events WHERE user_id=NEW.user_id AND activity=NEW.activity
      AND usage_event_id=NEW.usage_event_id)
    OR (NEW.activity='chat' AND EXISTS (
      SELECT 1 FROM ds_generation_events WHERE id=NEW.usage_event_id AND user_id=NEW.user_id AND outcome<>'started'));
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NEW.maximum_micros>
    coalesce((SELECT available_micros FROM ds_wallet_balances WHERE owner_id=NEW.user_id),0);
END;

CREATE TRIGGER ds_wallet_hold_transition BEFORE UPDATE ON ds_wallet_holds
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE') WHERE
    NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.activity IS NOT OLD.activity
    OR NEW.usage_event_id IS NOT OLD.usage_event_id OR NEW.operation_key IS NOT OLD.operation_key
    OR NEW.quote_digest IS NOT OLD.quote_digest OR NEW.quote_json IS NOT OLD.quote_json
    OR NEW.maximum_micros IS NOT OLD.maximum_micros OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
    OR (OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS NOT OLD.dispatched_at);
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_TRANSITION') WHERE NOT (
    (OLD.state='held' AND NEW.state IN ('dispatched','released'))
    OR (OLD.state='dispatched' AND NEW.state IN ('unknown','released','settled'))
    OR (OLD.state='unknown' AND NEW.state IN ('released','settled'))
  );
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_EXPIRED') WHERE NEW.state='dispatched'
    AND OLD.expires_at<=CAST(round(unixepoch('subsec')*1000) AS INTEGER);
  SELECT RAISE(ABORT,'DS_WALLET_NONCHARGEABLE') WHERE NEW.state IN ('dispatched','settled') AND EXISTS (
    SELECT 1 FROM ds_wallet_nonchargeable_events WHERE user_id=NEW.user_id AND activity=NEW.activity
      AND usage_event_id=NEW.usage_event_id);
  SELECT RAISE(ABORT,'DS_WALLET_SETTLEMENT_PROOF') WHERE NEW.state='settled' AND NOT EXISTS (
    SELECT 1 FROM ds_wallet_postings WHERE hold_id=NEW.id AND kind='usage' AND user_id=NEW.user_id
      AND evidence_digest=NEW.evidence_digest
  );
END;
CREATE TRIGGER ds_wallet_posting_source BEFORE INSERT ON ds_wallet_postings
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_POSTING_IMMUTABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_postings WHERE id=NEW.id OR funding_receipt_id=NEW.funding_receipt_id OR hold_id=NEW.hold_id
    OR operation_key=NEW.operation_key OR business_ref=NEW.business_ref
    OR (NEW.operation_key IS NOT NULL AND operation_key IS NOT NULL AND evidence_digest=NEW.evidence_digest)
  );
  SELECT RAISE(ABORT,'DS_WALLET_FUNDING_PROOF') WHERE NEW.kind='funding' AND NOT EXISTS (
    SELECT 1 FROM ds_wallet_funding_receipts WHERE id=NEW.funding_receipt_id AND user_id=NEW.user_id
      AND amount_micros=NEW.amount_micros AND verification_digest=NEW.evidence_digest
  );
  SELECT RAISE(ABORT,'DS_WALLET_USAGE_PROOF') WHERE NEW.kind='usage' AND NOT EXISTS (
    SELECT 1 FROM ds_wallet_holds WHERE id=NEW.hold_id AND user_id=NEW.user_id
      AND state IN ('dispatched','unknown') AND NEW.amount_micros<=maximum_micros
  );
END;
-- Partial usage refunds may not exceed the actual sale. A reversed refund restores the refundable amount.
CREATE TRIGGER ds_wallet_correction_source BEFORE INSERT ON ds_wallet_postings WHEN NEW.operation_key IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_REFUND_UNSUPPORTED') WHERE NEW.kind='refund' AND NOT EXISTS (
    SELECT 1 FROM ds_wallet_postings src WHERE src.id=NEW.source_posting_id AND src.user_id=NEW.user_id AND src.kind='usage'
      AND NOT EXISTS (SELECT 1 FROM ds_wallet_postings rev WHERE rev.source_posting_id=src.id AND rev.kind='reversal')
      AND src.amount_micros-NEW.amount_micros>=(
        SELECT coalesce(sum(r.amount_micros),0) FROM ds_wallet_postings r WHERE r.source_posting_id=src.id AND r.kind='refund'
          AND NOT EXISTS (SELECT 1 FROM ds_wallet_postings rev WHERE rev.source_posting_id=r.id AND rev.kind='reversal'))
  );
  SELECT RAISE(ABORT,'DS_WALLET_REVERSAL_UNSUPPORTED') WHERE NEW.kind='reversal' AND NOT EXISTS (
    SELECT 1 FROM ds_wallet_postings src WHERE src.id=NEW.source_posting_id AND src.user_id=NEW.user_id AND src.kind<>'reversal'
      AND NEW.amount_micros=src.amount_micros AND NEW.debit_account=src.credit_account AND NEW.credit_account=src.debit_account
      AND NOT EXISTS (SELECT 1 FROM ds_wallet_postings r WHERE r.source_posting_id=src.id AND
        (r.kind='reversal' OR (r.kind='refund' AND NOT EXISTS (
          SELECT 1 FROM ds_wallet_postings rev WHERE rev.source_posting_id=r.id AND rev.kind='reversal'))))
  );
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NEW.debit_account='prepaid_liability' AND NEW.amount_micros>
    coalesce((SELECT b.available_micros FROM ds_wallet_owners o JOIN ds_wallet_balances b ON b.owner_id=o.owner_id
      WHERE o.user_id=NEW.user_id),0);
END;
CREATE TRIGGER ds_wallet_funding_record AFTER INSERT ON ds_wallet_funding_receipts
BEGIN
  INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
    funding_receipt_id,evidence_digest,created_at)
  VALUES('funding:'||NEW.id,NEW.user_id,'funding','cash','prepaid_liability',NEW.amount_micros,
    NEW.id,NEW.verification_digest,NEW.verified_at);
END;

CREATE TRIGGER ds_wallet_usage_settle AFTER INSERT ON ds_wallet_postings WHEN NEW.kind='usage'
BEGIN
  UPDATE ds_wallet_holds SET state='settled',finished_at=NEW.created_at,evidence_digest=NEW.evidence_digest WHERE id=NEW.hold_id;
END;
CREATE TRIGGER ds_wallet_postings_no_update BEFORE UPDATE ON ds_wallet_postings
BEGIN SELECT RAISE(ABORT,'DS_WALLET_POSTING_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_postings_no_delete BEFORE DELETE ON ds_wallet_postings
BEGIN SELECT RAISE(ABORT,'DS_WALLET_POSTING_IMMUTABLE'); END;

-- The order is an instruction, not a credit. Each order can have one final review.
CREATE TABLE ds_wallet_orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL CHECK(provider IN ('wechat_pay','alipay')),
  amount_micros INTEGER NOT NULL CHECK(amount_micros BETWEEN 10000 AND 1000000000000000 AND amount_micros%10000=0),
  operation_key TEXT NOT NULL CHECK(length(operation_key) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL CHECK(created_at>0),
  UNIQUE(user_id,operation_key)
) STRICT;
CREATE INDEX ds_wallet_orders_owner ON ds_wallet_orders(user_id,created_at DESC,id);

CREATE TABLE ds_wallet_order_reviews (
  order_id TEXT PRIMARY KEY REFERENCES ds_wallet_orders(id),
  reviewer_user_id TEXT NOT NULL REFERENCES users(id),
  decision TEXT NOT NULL CHECK(decision IN ('confirmed','rejected')),
  reason TEXT,
  receiving_account_digest TEXT,
  transaction_digest TEXT,
  verification_digest TEXT,
  received_at INTEGER,
  reviewed_at INTEGER NOT NULL CHECK(reviewed_at>0),
  CHECK((decision='rejected' AND reason IS NOT NULL AND length(trim(reason)) BETWEEN 1 AND 500
      AND receiving_account_digest IS NULL AND transaction_digest IS NULL AND verification_digest IS NULL AND received_at IS NULL)
    OR (decision='confirmed' AND reason IS NULL
      AND receiving_account_digest IS NOT NULL AND length(receiving_account_digest)=64 AND receiving_account_digest NOT GLOB '*[^0-9a-f]*'
      AND transaction_digest IS NOT NULL AND length(transaction_digest)=64 AND transaction_digest NOT GLOB '*[^0-9a-f]*'
      AND verification_digest IS NOT NULL AND length(verification_digest)=64 AND verification_digest NOT GLOB '*[^0-9a-f]*'
      AND received_at IS NOT NULL AND received_at BETWEEN 1 AND reviewed_at))
) STRICT;

-- Surface pre-existing verified receipts as paid orders without inventing a reviewer or changing any posting.
CREATE VIEW ds_wallet_order_history AS
  SELECT o.id,o.user_id,o.provider,o.amount_micros,coalesce(v.decision,'pending_review') AS state,
    o.created_at,r.id AS receipt_id
  FROM ds_wallet_orders o LEFT JOIN ds_wallet_order_reviews v ON v.order_id=o.id
  LEFT JOIN ds_wallet_funding_receipts r ON r.order_id=o.id
  UNION ALL
  SELECT r.order_id,r.user_id,r.provider,r.amount_micros,'confirmed',
    CASE WHEN r.received_at<100000000000 THEN r.received_at*1000 ELSE r.received_at END,r.id
  FROM ds_wallet_funding_receipts r WHERE NOT EXISTS(SELECT 1 FROM ds_wallet_orders o WHERE o.id=r.order_id);

CREATE TRIGGER ds_wallet_order_insert BEFORE INSERT ON ds_wallet_orders BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_ORDER_EXISTS') WHERE EXISTS(
    SELECT 1 FROM ds_wallet_orders WHERE id=NEW.id OR (user_id=NEW.user_id AND operation_key=NEW.operation_key))
    OR EXISTS(SELECT 1 FROM ds_wallet_funding_receipts WHERE order_id=NEW.id);
END;
CREATE TRIGGER ds_wallet_order_no_update BEFORE UPDATE ON ds_wallet_orders
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ORDER_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_order_no_delete BEFORE DELETE ON ds_wallet_orders
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ORDER_IMMUTABLE'); END;

CREATE TRIGGER ds_wallet_order_review_once BEFORE INSERT ON ds_wallet_order_reviews BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_ORDER_REVIEWED') WHERE EXISTS(
    SELECT 1 FROM ds_wallet_order_reviews WHERE order_id=NEW.order_id);
  SELECT RAISE(ABORT,'DS_WALLET_REVIEWER_REQUIRED') WHERE NOT EXISTS(
    SELECT 1 FROM ds_access_roles r JOIN users u ON u.id=r.user_id
    WHERE r.user_id=NEW.reviewer_user_id AND r.role IN ('admin','super_admin') AND r.billing_reconcile=1
    AND u.status<>'suspended' AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks WHERE user_id=u.id)
    AND NOT EXISTS(SELECT 1 FROM ds_admin_deletions WHERE user_id=u.id AND restored_at IS NULL));
  SELECT RAISE(ABORT,'DS_WALLET_ORDER_UNAVAILABLE') WHERE NOT EXISTS(
    SELECT 1 FROM ds_wallet_orders o JOIN ds_wallet_owners m ON m.user_id=o.user_id JOIN users u ON u.id=m.owner_id
    WHERE o.id=NEW.order_id AND u.id<>NEW.reviewer_user_id AND u.status<>'suspended'
    AND NOT EXISTS(SELECT 1 FROM ds_access_roles WHERE user_id=u.id AND role IN ('admin','super_admin'))
    AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks WHERE user_id=u.id)
    AND NOT EXISTS(SELECT 1 FROM ds_admin_deletions WHERE user_id=u.id AND restored_at IS NULL)
    AND NEW.reviewed_at>=o.created_at AND (NEW.received_at IS NULL OR NEW.received_at/1000>=o.created_at/1000));
END;
CREATE TRIGGER ds_wallet_review_no_update BEFORE UPDATE ON ds_wallet_order_reviews
BEGIN SELECT RAISE(ABORT,'DS_WALLET_REVIEW_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_review_no_delete BEFORE DELETE ON ds_wallet_order_reviews
BEGIN SELECT RAISE(ABORT,'DS_WALLET_REVIEW_IMMUTABLE'); END;

-- Inserting the review, receipt and 0053 balanced posting is one SQLite statement.
CREATE TRIGGER ds_wallet_order_credit AFTER INSERT ON ds_wallet_order_reviews WHEN NEW.decision='confirmed' BEGIN
  INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,transaction_digest,
    verification_digest,amount_micros,received_at,verified_at)
  SELECT 'receipt:'||o.id,o.user_id,o.id,o.provider,NEW.receiving_account_digest,NEW.transaction_digest,
    NEW.verification_digest,o.amount_micros,NEW.received_at,NEW.reviewed_at FROM ds_wallet_orders o WHERE o.id=NEW.order_id;
END;
CREATE INDEX ds_wallet_receipt_evidence ON ds_wallet_funding_receipts(verification_digest);
CREATE TRIGGER ds_wallet_receipt_review BEFORE INSERT ON ds_wallet_funding_receipts BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_RECEIPT_REPLAY') WHERE EXISTS(SELECT 1 FROM ds_wallet_funding_receipts
    WHERE id=NEW.id OR order_id=NEW.order_id OR verification_digest=NEW.verification_digest OR
    (provider=NEW.provider AND receiving_account_digest=NEW.receiving_account_digest AND transaction_digest=NEW.transaction_digest));
  SELECT RAISE(ABORT,'DS_WALLET_RECEIPT_REVIEW_REQUIRED') WHERE NOT EXISTS(
    SELECT 1 FROM ds_wallet_orders o JOIN ds_wallet_order_reviews v ON v.order_id=o.id
    WHERE o.id=NEW.order_id AND o.user_id=NEW.user_id AND o.provider=NEW.provider AND o.amount_micros=NEW.amount_micros
    AND v.decision='confirmed' AND v.receiving_account_digest=NEW.receiving_account_digest
    AND v.transaction_digest=NEW.transaction_digest AND v.verification_digest=NEW.verification_digest
    AND v.received_at=NEW.received_at AND v.reviewed_at=NEW.verified_at AND NEW.id='receipt:'||o.id);
END;

-- Eligibility claims lock all members before the external merge. Recheck at
-- final commit, as independent payment evidence or consent may have changed.
CREATE TRIGGER ds_wallet_merge_consent BEFORE UPDATE OF state ON ds_account_merges
WHEN NEW.state IN ('AUTHORIZATION_VERIFIED','COMMITTED') AND OLD.state<>NEW.state
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_MERGE_CONSENT_REQUIRED') WHERE EXISTS (
    SELECT 1 FROM ds_account_merge_members m WHERE m.merge_id=NEW.id AND m.user_id<>NEW.keep_user_id
      AND coalesce(m.wallet_consent_until,0)<=unixepoch()
      AND (m.wallet_consent_until IS NOT NULL
        OR EXISTS (SELECT 1 FROM ds_wallet_postings p WHERE p.user_id=m.user_id)
        OR EXISTS (SELECT 1 FROM ds_wallet_holds h WHERE h.user_id=m.user_id)
        OR EXISTS (SELECT 1 FROM ds_wallet_orders o WHERE o.user_id=m.user_id)));
END;

-- At this point the ownership view already projects the post-split groups.
-- Reject the state change, atomically, before Aeris is asked to undo anything.
CREATE TRIGGER ds_wallet_merge_compensation AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state='COMMITTED' AND NEW.state='COMPENSATING'
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_MERGE_RECONCILIATION_REQUIRED') WHERE EXISTS (
    SELECT 1 FROM ds_account_merge_members m JOIN ds_wallet_balances b ON b.owner_id=m.user_id
    WHERE m.merge_id=NEW.id AND b.available_micros<0);
END;
