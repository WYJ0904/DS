/* Task74: Dual-site unified admin console control plane, manual wallet adjustment metadata,
 * custom gift-lot expiry support, dynamic commercial config versioning, nonces, and append-only audit.
 */

CREATE TABLE ds_task74_request_nonces (
  nonce TEXT PRIMARY KEY CHECK(length(nonce) BETWEEN 22 AND 64),
  purpose TEXT NOT NULL CHECK(length(purpose) BETWEEN 1 AND 64),
  expires_at INTEGER NOT NULL CHECK(expires_at > 0),
  created_at INTEGER NOT NULL CHECK(created_at > 0)
) STRICT;
CREATE INDEX ds_task74_nonces_expiry ON ds_task74_request_nonces(expires_at);

CREATE TABLE ds_task74_gift_lot_terms (
  posting_id TEXT PRIMARY KEY CHECK(length(posting_id) BETWEEN 1 AND 256),
  expires_at INTEGER NOT NULL CHECK(expires_at > 0)
) STRICT;
CREATE TRIGGER ds_task74_gift_lot_terms_no_update BEFORE UPDATE ON ds_task74_gift_lot_terms
BEGIN SELECT RAISE(ABORT,'DS_TASK74_IMMUTABLE'); END;
CREATE TRIGGER ds_task74_gift_lot_terms_no_delete BEFORE DELETE ON ds_task74_gift_lot_terms
BEGIN SELECT RAISE(ABORT,'DS_TASK74_IMMUTABLE'); END;

/* Recreate ds_wallet_lot_post to honor optional per-posting custom gift expiry while preserving
 * the exact 90-day (7776000000 ms) default for all existing callers and migrations.
 */
DROP TRIGGER ds_wallet_lot_post;
CREATE TRIGGER ds_wallet_lot_post AFTER INSERT ON ds_wallet_postings WHEN NEW.gift_micros>0
BEGIN
  INSERT INTO ds_wallet_gift_lots SELECT 'grant:'||NEW.id,NEW.user_id,NEW.gift_micros,
    coalesce((SELECT t.expires_at FROM ds_task74_gift_lot_terms t WHERE t.posting_id=NEW.id),NEW.created_at+7776000000)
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

CREATE TABLE ds_task74_wallet_adjustments (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE CHECK(length(operation_id) BETWEEN 1 AND 128),
  posting_id TEXT NOT NULL UNIQUE REFERENCES ds_wallet_postings(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  target_subject TEXT NOT NULL CHECK(length(target_subject) BETWEEN 1 AND 128),
  product TEXT NOT NULL CHECK(product IN ('aeris','ds','shared')),
  fund_type TEXT NOT NULL CHECK(fund_type IN ('paid','gift')),
  direction TEXT NOT NULL CHECK(direction IN ('credit','debit','reversal')),
  amount_micros INTEGER NOT NULL CHECK(amount_micros > 0 AND amount_micros <= 1000000000000),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK(currency='CNY'),
  gift_expires_at INTEGER CHECK(gift_expires_at IS NULL OR gift_expires_at > 0),
  source_posting_id TEXT REFERENCES ds_wallet_postings(id),
  source_ref TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 5 AND 500),
  aeris_actor_subject TEXT NOT NULL CHECK(length(aeris_actor_subject) BETWEEN 1 AND 128),
  aeris_actor_username TEXT NOT NULL CHECK(length(aeris_actor_username) BETWEEN 1 AND 128),
  aeris_actor_role TEXT NOT NULL CHECK(aeris_actor_role IN ('admin','super_admin')),
  stepup_verified_at TEXT NOT NULL CHECK(length(stepup_verified_at) BETWEEN 10 AND 64),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
  request_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL CHECK(created_at > 0)
) STRICT;
CREATE INDEX ds_task74_adj_owner ON ds_task74_wallet_adjustments(owner_id,created_at DESC);
CREATE TRIGGER ds_task74_adj_no_update BEFORE UPDATE ON ds_task74_wallet_adjustments
BEGIN SELECT RAISE(ABORT,'DS_TASK74_IMMUTABLE'); END;
CREATE TRIGGER ds_task74_adj_no_delete BEFORE DELETE ON ds_task74_wallet_adjustments
BEGIN SELECT RAISE(ABORT,'DS_TASK74_IMMUTABLE'); END;

CREATE TABLE ds_task74_config_versions (
  version_number INTEGER PRIMARY KEY CHECK(version_number >= 1),
  config_id TEXT NOT NULL UNIQUE CHECK(length(config_id) BETWEEN 1 AND 128),
  status TEXT NOT NULL CHECK(status IN ('scheduled','active','superseded','rolled_back')),
  scope TEXT NOT NULL CHECK(scope IN ('ds','both')),
  config_json TEXT NOT NULL CHECK(json_valid(config_json)),
  config_sha256 TEXT NOT NULL CHECK(length(config_sha256)=64 AND config_sha256 NOT GLOB '*[^0-9a-f]*'),
  effective_at INTEGER NOT NULL CHECK(effective_at > 0),
  source_version INTEGER CHECK(source_version IS NULL OR source_version >= 1),
  published_by_subject TEXT NOT NULL CHECK(length(published_by_subject) BETWEEN 1 AND 128),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  applied_at INTEGER NOT NULL CHECK(applied_at > 0)
) STRICT;
CREATE TRIGGER ds_task74_config_monotonic BEFORE INSERT ON ds_task74_config_versions
WHEN NEW.version_number <= coalesce((SELECT max(version_number) FROM ds_task74_config_versions),0)
BEGIN SELECT RAISE(ABORT,'DS_TASK74_VERSION_DOWNGRADE'); END;
CREATE TRIGGER ds_task74_config_no_delete BEFORE DELETE ON ds_task74_config_versions
BEGIN SELECT RAISE(ABORT,'DS_TASK74_CONFIG_IMMUTABLE'); END;
CREATE TRIGGER ds_task74_config_immutable_fields BEFORE UPDATE ON ds_task74_config_versions
WHEN NEW.version_number IS NOT OLD.version_number
  OR NEW.config_id IS NOT OLD.config_id
  OR NEW.scope IS NOT OLD.scope
  OR NEW.config_json IS NOT OLD.config_json
  OR NEW.config_sha256 IS NOT OLD.config_sha256
  OR NEW.effective_at IS NOT OLD.effective_at
  OR NEW.published_by_subject IS NOT OLD.published_by_subject
  OR NEW.reason IS NOT OLD.reason
BEGIN SELECT RAISE(ABORT,'DS_TASK74_CONFIG_IMMUTABLE'); END;

CREATE TABLE ds_task74_admin_audit (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK(length(purpose) BETWEEN 1 AND 64),
  action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 80),
  aeris_actor_subject TEXT NOT NULL CHECK(length(aeris_actor_subject) BETWEEN 1 AND 128),
  target_type TEXT NOT NULL CHECK(length(target_type) BETWEEN 1 AND 64),
  target_id TEXT NOT NULL DEFAULT '',
  success INTEGER NOT NULL CHECK(success IN (0,1)),
  meta_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(meta_json)),
  request_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL CHECK(created_at > 0)
) STRICT;
CREATE INDEX ds_task74_audit_created ON ds_task74_admin_audit(created_at DESC);
CREATE TRIGGER ds_task74_audit_no_update BEFORE UPDATE ON ds_task74_admin_audit
BEGIN SELECT RAISE(ABORT,'DS_TASK74_IMMUTABLE'); END;
CREATE TRIGGER ds_task74_audit_no_delete BEFORE DELETE ON ds_task74_admin_audit
BEGIN SELECT RAISE(ABORT,'DS_TASK74_IMMUTABLE'); END;
