-- A lifecycle pin extends the existing wallet fence until the signed deletion
-- event arrives. If origin commit fails, reconcile the intent before release.
CREATE TABLE ds_lifecycle_pins (
  intent TEXT PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL,
  pinned_at INTEGER NOT NULL, sealed_at INTEGER,
  UNIQUE(issuer,subject,intent)
) STRICT;
CREATE UNIQUE INDEX ds_lifecycle_open ON ds_lifecycle_pins(issuer,subject) WHERE sealed_at IS NULL;

CREATE VIEW ds_lifecycle_wallet AS
SELECT i.issuer,i.subject,i.user_id,b.owner_id,
 CAST(b.paid_micros AS TEXT) AS paid,CAST(b.gift_micros AS TEXT) AS gift,
 EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id=i.user_id AND r.role IN ('admin','super_admin')) AS protected,
 (b.reserved_micros<>0 OR b.paid_micros<0 OR b.gift_micros<0 OR
  EXISTS(SELECT 1 FROM ds_wallet_holds h WHERE h.user_id=i.user_id AND h.state IN ('held','dispatched','unknown')) OR
  EXISTS(SELECT 1 FROM ds_wallet_current w WHERE w.user_id=i.user_id AND w.state IN ('reserved','dispatched')) OR
  EXISTS(SELECT 1 FROM ds_wallet_orders o JOIN ds_recharge_order_flow f ON f.order_id=o.id
   LEFT JOIN ds_wallet_order_reviews r ON r.order_id=o.id WHERE o.user_id=i.user_id
   AND ((f.disputed_at IS NOT NULL AND (f.resolved_at IS NULL OR f.resolution='refund_required')) OR
    (r.order_id IS NULL AND (f.payment_submitted_at IS NOT NULL OR f.matching_reported_at IS NOT NULL
      OR f.payment_evidence_key IS NOT NULL)))) OR
  EXISTS(SELECT 1 FROM ds_account_merge_locks m WHERE m.user_id=i.user_id)) AS blocked
FROM aeris_identities i JOIN ds_wallet_owners o ON o.user_id=i.user_id AND o.owner_id=i.user_id
JOIN ds_wallet_split_balances b ON b.owner_id=o.owner_id
WHERE (SELECT count(*) FROM aeris_identities x WHERE x.user_id=i.user_id)=1
  AND (SELECT count(*) FROM ds_wallet_owners x WHERE x.owner_id=o.owner_id)=1
  AND NOT EXISTS(SELECT 1 FROM ds_account_erasures e WHERE e.issuer=i.issuer AND e.subject=i.subject);

CREATE TRIGGER ds_lifecycle_pin AFTER INSERT ON ds_lifecycle_pins BEGIN
  UPDATE ds_wallet_erasure_preparations SET expires_at=253402300799
   WHERE id=NEW.intent AND issuer=NEW.issuer AND subject=NEW.subject AND sealed_at IS NULL
     AND expires_at>unixepoch() AND owner_id IN (SELECT owner_id FROM ds_lifecycle_wallet
       WHERE issuer=NEW.issuer AND subject=NEW.subject AND blocked=0 AND protected=0);
  SELECT RAISE(ABORT,'LIFECYCLE_NOT_READY') WHERE changes()<>1;
END;
CREATE TRIGGER ds_lifecycle_seal AFTER INSERT ON ds_account_erasures BEGIN
 UPDATE ds_lifecycle_pins SET sealed_at=unixepoch()
 WHERE issuer=NEW.issuer AND subject=NEW.subject AND sealed_at IS NULL;
END;
CREATE TRIGGER ds_lifecycle_role_insert BEFORE INSERT ON ds_access_roles
WHEN NEW.role<>'user' AND EXISTS(SELECT 1 FROM ds_lifecycle_pins p JOIN aeris_identities i
 ON i.issuer=p.issuer AND i.subject=p.subject WHERE i.user_id=NEW.user_id AND p.sealed_at IS NULL)
BEGIN SELECT RAISE(ABORT,'LIFECYCLE_FROZEN'); END;
CREATE TRIGGER ds_lifecycle_role_update BEFORE UPDATE ON ds_access_roles
WHEN NEW.role<>'user' AND EXISTS(SELECT 1 FROM ds_lifecycle_pins p JOIN aeris_identities i
 ON i.issuer=p.issuer AND i.subject=p.subject WHERE i.user_id=NEW.user_id AND p.sealed_at IS NULL)
BEGIN SELECT RAISE(ABORT,'LIFECYCLE_FROZEN'); END;
