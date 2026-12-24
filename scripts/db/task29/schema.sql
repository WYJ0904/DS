-- Synthetic statements are provisioned by the fixture runner only. HTTP users and
-- administrators can submit references, never create or edit a receiving record.
CREATE TABLE ds_recharge_test_receiving_records (
  provider TEXT NOT NULL CHECK(provider IN ('wechat_pay','alipay')),
  transaction_reference TEXT NOT NULL CHECK(substr(transaction_reference,1,7)='DSTEST-'),
  matched_order_id TEXT NOT NULL REFERENCES ds_wallet_orders(id),
  minor_units INTEGER NOT NULL CHECK(minor_units BETWEEN 1 AND 100000000000),
  received_at INTEGER NOT NULL,
  payment_memo TEXT,
  receiving_account_digest TEXT NOT NULL,
  verification_digest TEXT NOT NULL,
  PRIMARY KEY(provider,transaction_reference)
) STRICT;
