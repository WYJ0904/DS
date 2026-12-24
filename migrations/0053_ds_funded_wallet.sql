-- Empty on install. Only an independently verified receiving-account receipt
-- can create a CNY prepaid-liability credit. No authority is provisioned here.
CREATE TABLE ds_wallet_funding_receipts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  order_id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL CHECK(provider IN ('wechat_pay','alipay')),
  receiving_account_digest TEXT NOT NULL CHECK(length(receiving_account_digest)=64 AND receiving_account_digest NOT GLOB '*[^0-9a-f]*'),
  transaction_digest TEXT NOT NULL CHECK(length(transaction_digest)=64 AND transaction_digest NOT GLOB '*[^0-9a-f]*'),
  verification_digest TEXT NOT NULL CHECK(length(verification_digest)=64 AND verification_digest NOT GLOB '*[^0-9a-f]*'),
  amount_micros INTEGER NOT NULL CHECK(amount_micros BETWEEN 10000 AND 1000000000000000 AND amount_micros%10000=0),
  received_at INTEGER NOT NULL CHECK(received_at>0),
  verified_at INTEGER NOT NULL CHECK(verified_at>=received_at),
  UNIQUE(provider,receiving_account_digest,transaction_digest)
) STRICT;

CREATE TABLE ds_wallet_holds (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  activity TEXT NOT NULL CHECK(activity IN ('tool','chat')),
  usage_event_id TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  quote_digest TEXT NOT NULL CHECK(length(quote_digest)=64 AND quote_digest NOT GLOB '*[^0-9a-f]*'),
  quote_json TEXT NOT NULL CHECK(json_valid(quote_json)),
  maximum_micros INTEGER NOT NULL CHECK(maximum_micros BETWEEN 1 AND 1000000000000000),
  state TEXT NOT NULL DEFAULT 'held' CHECK(state IN ('held','dispatched','unknown','released','settled')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
  dispatched_at INTEGER CHECK(dispatched_at IS NULL OR dispatched_at>=created_at),
  finished_at INTEGER CHECK(finished_at IS NULL OR finished_at>=created_at),
  evidence_digest TEXT CHECK(evidence_digest IS NULL OR (length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*')),
  release_proof TEXT CHECK(release_proof IN ('not_dispatched','supplier_no_charge')),
  CHECK(state NOT IN ('dispatched','unknown','settled') OR dispatched_at IS NOT NULL),
  CHECK((state IN ('released','settled'))=(finished_at IS NOT NULL)),
  CHECK((state='released')=(release_proof IS NOT NULL)),
  CHECK(state<>'settled' OR evidence_digest IS NOT NULL),
  CHECK(release_proof IS NOT 'supplier_no_charge' OR (dispatched_at IS NOT NULL AND evidence_digest IS NOT NULL)),
  CHECK(release_proof IS NOT 'not_dispatched' OR dispatched_at IS NULL),
  UNIQUE(activity,usage_event_id),
  UNIQUE(user_id,operation_key)
) STRICT;
CREATE INDEX ds_wallet_active_holds ON ds_wallet_holds(user_id) WHERE state IN ('held','dispatched','unknown');

-- Each business event records equal debit and credit amounts in one immutable
-- row. Every customer credit matches exactly one verified funding receipt.
CREATE TABLE ds_wallet_postings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK(kind IN ('funding','usage')),
  debit_account TEXT NOT NULL,
  credit_account TEXT NOT NULL,
  amount_micros INTEGER NOT NULL CHECK(amount_micros BETWEEN 0 AND 1000000000000000),
  funding_receipt_id TEXT UNIQUE REFERENCES ds_wallet_funding_receipts(id),
  hold_id TEXT UNIQUE REFERENCES ds_wallet_holds(id),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL,
  CHECK((kind='funding' AND debit_account='cash' AND credit_account='prepaid_liability'
          AND amount_micros>0 AND funding_receipt_id IS NOT NULL AND hold_id IS NULL)
     OR (kind='usage' AND debit_account='prepaid_liability' AND credit_account='usage_revenue'
          AND hold_id IS NOT NULL AND funding_receipt_id IS NULL))
) STRICT;
CREATE INDEX ds_wallet_postings_owner ON ds_wallet_postings(user_id,kind,created_at DESC,id);

CREATE TRIGGER ds_wallet_hold_requires_balance BEFORE INSERT ON ds_wallet_holds
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_holds WHERE id=NEW.id OR (activity=NEW.activity AND usage_event_id=NEW.usage_event_id)
      OR (user_id=NEW.user_id AND operation_key=NEW.operation_key)
  );
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_INVALID') WHERE NEW.state<>'held'
    OR NEW.dispatched_at IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.evidence_digest IS NOT NULL;
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NEW.maximum_micros>
    (SELECT coalesce(sum(CASE kind WHEN 'funding' THEN amount_micros ELSE -amount_micros END),0)
       FROM ds_wallet_postings WHERE user_id=NEW.user_id)
    -(SELECT coalesce(sum(maximum_micros),0) FROM ds_wallet_holds
        WHERE user_id=NEW.user_id AND state IN ('held','dispatched','unknown'));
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
  SELECT RAISE(ABORT,'DS_WALLET_SETTLEMENT_PROOF') WHERE NEW.state='settled' AND NOT EXISTS (
    SELECT 1 FROM ds_wallet_postings WHERE hold_id=NEW.id AND kind='usage' AND user_id=NEW.user_id
      AND evidence_digest=NEW.evidence_digest
  );
END;

CREATE TRIGGER ds_wallet_posting_source BEFORE INSERT ON ds_wallet_postings
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_POSTING_IMMUTABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_postings WHERE id=NEW.id OR funding_receipt_id=NEW.funding_receipt_id OR hold_id=NEW.hold_id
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

CREATE TRIGGER ds_wallet_funding_no_update BEFORE UPDATE ON ds_wallet_funding_receipts
BEGIN SELECT RAISE(ABORT,'DS_WALLET_FUNDING_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_funding_no_delete BEFORE DELETE ON ds_wallet_funding_receipts
BEGIN SELECT RAISE(ABORT,'DS_WALLET_FUNDING_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_postings_no_update BEFORE UPDATE ON ds_wallet_postings
BEGIN SELECT RAISE(ABORT,'DS_WALLET_POSTING_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_postings_no_delete BEFORE DELETE ON ds_wallet_postings
BEGIN SELECT RAISE(ABORT,'DS_WALLET_POSTING_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_holds_no_delete BEFORE DELETE ON ds_wallet_holds
BEGIN SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE'); END;
