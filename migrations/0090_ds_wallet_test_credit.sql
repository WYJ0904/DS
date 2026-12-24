CREATE TABLE ds_wallet_test_credits (
  owner_id TEXT PRIMARY KEY REFERENCES users(id),
  operation_id TEXT NOT NULL UNIQUE,
  operator_id TEXT NOT NULL REFERENCES users(id),
  paid_micros INTEGER NOT NULL CHECK(paid_micros>0),
  gift_micros INTEGER NOT NULL CHECK(gift_micros>=0),
  created_at INTEGER NOT NULL,
  CHECK(owner_id<>operator_id)
) STRICT;

CREATE TRIGGER ds_wallet_test_credit_preserve
BEFORE UPDATE ON ds_wallet_test_credits
BEGIN SELECT RAISE(ABORT,'DS_WALLET_TEST_CREDIT_IMMUTABLE'); END;

CREATE TRIGGER ds_wallet_test_credit_no_delete
BEFORE DELETE ON ds_wallet_test_credits
BEGIN SELECT RAISE(ABORT,'DS_WALLET_TEST_CREDIT_IMMUTABLE'); END;

CREATE TRIGGER ds_wallet_test_credit_no_real_funding
BEFORE INSERT ON ds_wallet_funding_receipts
WHEN EXISTS (SELECT 1 FROM ds_wallet_test_credits WHERE owner_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_TEST_ACCOUNT'); END;

CREATE TRIGGER ds_wallet_test_credit_no_wallet_merge
BEFORE UPDATE OF state ON ds_account_merges
WHEN NEW.state='COMMITTED' AND OLD.state<>'COMMITTED' AND EXISTS (
  SELECT 1 FROM ds_account_merge_members m
  LEFT JOIN ds_wallet_test_credits test ON test.owner_id=m.user_id
  WHERE m.merge_id=NEW.id AND m.user_id<>NEW.keep_user_id AND m.wallet_consent_until IS NOT NULL
    AND (test.owner_id IS NOT NULL OR EXISTS (SELECT 1 FROM ds_wallet_test_credits WHERE owner_id=NEW.keep_user_id))
)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_TEST_ACCOUNT'); END;
