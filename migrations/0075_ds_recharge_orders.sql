CREATE TABLE ds_recharge_channels (
  provider TEXT PRIMARY KEY CHECK(provider IN ('wechat_pay','alipay')),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  qr_variant TEXT NOT NULL CHECK(qr_variant IN ('a','b')),
  instructions TEXT NOT NULL,
  presets TEXT NOT NULL CHECK(json_valid(presets)),
  custom_min INTEGER,
  custom_max INTEGER,
  validity_minutes INTEGER NOT NULL CHECK(validity_minutes > 0)
) STRICT;

CREATE TABLE ds_recharge_order_flow (
  order_id TEXT PRIMARY KEY REFERENCES ds_wallet_orders(id),
  expires_at INTEGER NOT NULL,
  qr_variant TEXT NOT NULL CHECK(qr_variant IN ('a','b')),
  instructions TEXT NOT NULL,
  fixed_contract INTEGER NOT NULL DEFAULT 0 CHECK(fixed_contract IN (0,1)),
  gift_minor_units INTEGER NOT NULL DEFAULT 0 CHECK(gift_minor_units IN (0,12200)),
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

-- A correction changes only the active claim. Keep its previous reference and
-- retain the original private screenshot and reported time on the order.
CREATE TABLE ds_recharge_reference_history (
  id INTEGER PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES ds_recharge_order_flow(order_id),
  previous_reference TEXT NOT NULL,
  corrected_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ds_recharge_reference_history_order ON ds_recharge_reference_history(order_id,id);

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
    OR NEW.gift_bonus_micros<>CASE WHEN NEW.amount_micros=888000000 THEN 122000000 ELSE 0 END;
  INSERT INTO ds_recharge_order_flow(order_id,expires_at,qr_variant,instructions,fixed_contract,gift_minor_units,matching_code)
    VALUES (NEW.id,NEW.created_at+86400000,'a','',1,
      NEW.gift_bonus_micros/10000,
      CASE WHEN NEW.provider='wechat_pay' THEN printf('%06d',(random() & 2147483647)%1000000) END);
  SELECT RAISE(ABORT,'DS_RECHARGE_CODE_COLLISION') WHERE EXISTS (
    SELECT 1 FROM ds_recharge_order_flow fresh JOIN ds_recharge_order_flow earlier
      ON earlier.matching_code=fresh.matching_code AND earlier.order_id<>fresh.order_id
    WHERE fresh.order_id=NEW.id AND earlier.expires_at>NEW.created_at);
END;

-- The review primitive performs an asynchronous receiving-record lookup. Fence
-- concurrent cancellation/dispute resolution at the same commit as the wallet review.
CREATE TRIGGER ds_recharge_review_requires_request BEFORE INSERT ON ds_wallet_order_reviews
WHEN EXISTS (SELECT 1 FROM ds_recharge_order_flow WHERE order_id=NEW.order_id) BEGIN
  SELECT RAISE(ABORT,'DS_RECHARGE_REVIEW_CONFLICT') WHERE NOT EXISTS (
    SELECT 1 FROM ds_recharge_order_flow
    WHERE order_id=NEW.order_id AND resolved_at IS NULL
      AND (disputed_at IS NOT NULL OR ((payment_submitted_at IS NOT NULL OR matching_reported_at IS NOT NULL) AND cancelled_at IS NULL))
  );
END;

-- Transactional notification entry. Consumers can only see the review event
-- through the order's existing finance authorization.
CREATE TABLE ds_recharge_review_events (
  order_id TEXT PRIMARY KEY REFERENCES ds_recharge_order_flow(order_id),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TRIGGER ds_recharge_queue_review AFTER UPDATE ON ds_recharge_order_flow
WHEN NEW.fixed_contract=1 AND (NEW.payment_submitted_at IS NOT NULL OR NEW.matching_reported_at IS NOT NULL)
BEGIN
  INSERT INTO ds_recharge_review_events(order_id,created_at)
    VALUES (NEW.order_id,coalesce(NEW.payment_submitted_at,NEW.matching_reported_at))
    ON CONFLICT(order_id) DO NOTHING;
END;

CREATE TABLE ds_recharge_review_deliveries (
  order_id TEXT NOT NULL REFERENCES ds_recharge_review_events(order_id),
  operator_id TEXT NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL CHECK(channel IN ('email','aeris')),
  state TEXT NOT NULL CHECK(state IN ('sending','retry','accepted','unknown')),
  attempted_at INTEGER NOT NULL,
  retry_at INTEGER,
  PRIMARY KEY(order_id,operator_id,channel)
) STRICT;

CREATE INDEX ds_recharge_review_delivery_status
ON ds_recharge_review_deliveries(state,attempted_at);
