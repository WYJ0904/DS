-- Older positive limits retain their value and continue to count all committed spending.
-- The flag distinguishes no limit without changing the existing positive column or approval history.
ALTER TABLE ds_wallet_spending_consent ADD COLUMN unlimited_budget INTEGER NOT NULL DEFAULT 0 CHECK(unlimited_budget IN (0,1));

DROP TRIGGER ds_wallet_spending_reserve;
CREATE TRIGGER ds_wallet_spending_reserve BEFORE INSERT ON ds_wallet_holds
WHEN NEW.activity='supplier_call' AND json_type(NEW.quote_json,'$.supplierCall.consent')='object'
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED') WHERE NOT EXISTS (
    SELECT 1 FROM ds_wallet_spending_consent p WHERE p.user_id=NEW.user_id AND p.enabled=1
      AND p.revision=json_extract(NEW.quote_json,'$.supplierCall.consent.revision')
      AND (json_extract(NEW.quote_json,'$.supplierCall.consent.automatic')=0 OR p.automatic=1)
      AND NOT EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id=NEW.user_id AND r.role IN ('admin','super_admin')));
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_LIMIT') WHERE NEW.maximum_micros>
    (SELECT p.budget_micros-coalesce(u.micros,0) FROM ds_wallet_spending_consent p
      LEFT JOIN ds_wallet_spending_used u ON u.user_id=p.user_id WHERE p.user_id=NEW.user_id AND p.unlimited_budget=0);
END;
