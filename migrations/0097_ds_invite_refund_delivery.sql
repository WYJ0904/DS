-- The source of truth is the immutable Task68 refund action. A missing receipt
-- is pending even if the process stopped immediately after committing that action.
CREATE TABLE ds_wallet_invite_deliveries (
  operation_id TEXT PRIMARY KEY REFERENCES ds_wallet_operations(id),
  outcome TEXT NOT NULL CHECK(outcome IN ('retry','revoked','already_reversed','review')),
  attempts INTEGER NOT NULL CHECK(attempts>0),
  retry_at INTEGER NOT NULL CHECK(retry_at>=0),
  updated_at INTEGER NOT NULL CHECK(updated_at>0),
  CHECK((outcome='retry')=(retry_at>0))
) STRICT;
CREATE INDEX ds_wallet_membership_refunds ON ds_wallet_actions(seq,operation_id) WHERE state='refunded';
CREATE TRIGGER ds_wallet_invite_source BEFORE INSERT ON ds_wallet_invite_deliveries
WHEN NOT EXISTS (
  SELECT 1 FROM ds_wallet_current WHERE id=NEW.operation_id AND business='membership'
    AND state='refunded' AND amount=maximum AND amount>0 AND gift=0
)
BEGIN SELECT RAISE(ABORT,'DS_INVITE_REFUND_REQUIRED'); END;
CREATE TRIGGER ds_wallet_invite_terminal BEFORE UPDATE ON ds_wallet_invite_deliveries
WHEN OLD.outcome!='retry' OR NEW.operation_id!=OLD.operation_id OR NEW.attempts!=OLD.attempts+1
BEGIN SELECT RAISE(ABORT,'DS_INVITE_RECEIPT_CONFLICT'); END;
CREATE TRIGGER ds_wallet_invite_keep BEFORE DELETE ON ds_wallet_invite_deliveries
BEGIN SELECT RAISE(ABORT,'DS_INVITE_RECEIPT_IMMUTABLE'); END;
