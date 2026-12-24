/* V7.0 Admin & Shared Wallet Backend Completion (sequential after 0098_ds_task74_admin_console.sql).
 * 1. Tracks Aeris-initialized shared wallet accounts without bypassing DS email/age onboarding gates.
 * 2. Enforces single reversal per adjustment posting at the database level.
 */

CREATE TABLE ds_shared_wallet_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  issuer TEXT NOT NULL CHECK(length(issuer) BETWEEN 1 AND 255),
  subject TEXT NOT NULL CHECK(length(subject) BETWEEN 1 AND 128),
  source TEXT NOT NULL CHECK(source IN ('wallet_access','wallet_business','admin_init')),
  initialized_by TEXT NOT NULL CHECK(length(initialized_by) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL CHECK(created_at > 0),
  UNIQUE(issuer, subject)
) STRICT;
CREATE INDEX ds_shared_wallet_accounts_subject ON ds_shared_wallet_accounts(issuer, subject);
CREATE TRIGGER ds_shared_wallet_accounts_no_delete BEFORE DELETE ON ds_shared_wallet_accounts
BEGIN SELECT RAISE(ABORT,'DS_SHARED_WALLET_IMMUTABLE'); END;
CREATE TRIGGER ds_shared_wallet_accounts_no_erased BEFORE INSERT ON ds_shared_wallet_accounts
WHEN EXISTS(SELECT 1 FROM ds_account_erasures WHERE issuer=NEW.issuer AND subject=NEW.subject)
BEGIN SELECT RAISE(ABORT,'DS_ACCOUNT_ERASED'); END;

CREATE UNIQUE INDEX ds_task74_adj_single_reversal
  ON ds_task74_wallet_adjustments(source_posting_id)
  WHERE direction='reversal' AND source_posting_id IS NOT NULL;
