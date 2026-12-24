-- Preserve all existing snapshots and both rowids. The original 0093 order and flow
-- checks only allow 112/122. Defer child FKs through the same atomic rebuild as 0093.
PRAGMA defer_foreign_keys=ON;
CREATE TABLE ds_v70_orders_copy AS SELECT rowid AS position,* FROM ds_wallet_orders;
CREATE TABLE ds_v70_flow_copy AS SELECT rowid AS position,* FROM ds_recharge_order_flow;
DROP TABLE ds_recharge_order_flow;
DROP TABLE ds_wallet_orders;
CREATE TABLE ds_wallet_orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL CHECK(provider IN ('wechat_pay','alipay')),
  amount_micros INTEGER NOT NULL CHECK(amount_micros BETWEEN 10000 AND 1000000000000000 AND amount_micros%10000=0),
  operation_key TEXT NOT NULL CHECK(length(operation_key) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL CHECK(created_at>0),
  gift_bonus_micros INTEGER NOT NULL DEFAULT 0 CHECK(gift_bonus_micros=0 OR (amount_micros=888000000 AND gift_bonus_micros BETWEEN 0 AND 1000000000000000 AND gift_bonus_micros%10000=0)),
  bonus_version INTEGER NOT NULL DEFAULT 0 CHECK(bonus_version>=0),
  bonus_paid_member INTEGER NOT NULL DEFAULT 0 CHECK(bonus_paid_member IN (0,1)),
  CHECK((bonus_version=0 AND bonus_paid_member=0) OR (bonus_version>0 AND amount_micros=888000000 AND substr(operation_key,1,11)='recharge-b:')),
  UNIQUE(user_id,operation_key)
) STRICT;
CREATE INDEX ds_wallet_orders_owner ON ds_wallet_orders(user_id,created_at DESC,id);
INSERT INTO ds_wallet_orders(rowid,id,user_id,provider,amount_micros,operation_key,created_at,gift_bonus_micros)
  SELECT * FROM ds_v70_orders_copy;
DROP TABLE ds_v70_orders_copy;
CREATE TABLE ds_recharge_order_flow (
  order_id TEXT PRIMARY KEY REFERENCES ds_wallet_orders(id),
  expires_at INTEGER NOT NULL,
  qr_variant TEXT NOT NULL CHECK(qr_variant IN ('a','b')),
  instructions TEXT NOT NULL,
  fixed_contract INTEGER NOT NULL DEFAULT 0 CHECK(fixed_contract IN (0,1)),
  gift_minor_units INTEGER NOT NULL DEFAULT 0 CHECK(gift_minor_units BETWEEN 0 AND 100000000000),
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
INSERT INTO ds_recharge_order_flow(rowid,order_id,expires_at,qr_variant,instructions,fixed_contract,gift_minor_units,
  matching_code,matching_reported_at,evidence_requested_at,payment_evidence_key,payment_evidence_sha256,
  payment_reference,paid_at,payment_submitted_at,cancelled_at,dispute_reason,dispute_note,disputed_at,
  resolution,resolution_note,resolved_at,resolution_reviewer_id) SELECT * FROM ds_v70_flow_copy;
DROP TABLE ds_v70_flow_copy;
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
    OR (NEW.amount_micros=888000000 AND NEW.bonus_version<>coalesce((
      SELECT version_number FROM ds_task74_config_versions WHERE status='active'
      AND effective_at<=NEW.created_at ORDER BY version_number DESC LIMIT 1),0))
    OR NEW.gift_bonus_micros<>CASE WHEN NEW.amount_micros=888000000 THEN coalesce((
      SELECT json_extract(config_json,CASE WHEN NEW.bonus_paid_member=1 THEN '$.recharge.memberBonus888Micros'
        ELSE '$.recharge.standardBonus888Micros' END)
      FROM ds_task74_config_versions WHERE version_number=NEW.bonus_version AND status='active'),112000000) ELSE 0 END;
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
CREATE TRIGGER ds_wallet_v1_no_legacy_bonus BEFORE INSERT ON ds_wallet_orders WHEN NEW.bonus_version=0 AND NEW.gift_bonus_micros NOT IN (0,112000000)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_LEGACY_BONUS'); END;
