-- Check the current agreement and budget revision in both monetary writes.
DROP TRIGGER ds_wallet_spending_reserve;
DROP TRIGGER ds_wallet_spending_dispatch;

CREATE TRIGGER ds_wallet_spending_reserve BEFORE INSERT ON ds_wallet_holds
WHEN NEW.activity='supplier_call' AND json_type(NEW.quote_json,'$.supplierCall.consent')='object'
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED') WHERE NOT EXISTS (
    SELECT 1 FROM ds_wallet_spending_consent p WHERE p.user_id=NEW.user_id
      AND p.revision=json_extract(NEW.quote_json,'$.supplierCall.consent.revision')
      AND CASE json_type(NEW.quote_json,'$.supplierCall.consent.termsVersion')
        WHEN 'text' THEN EXISTS (
          SELECT 1 FROM ds_age_attestation agreement WHERE agreement.user_id=NEW.user_id
            AND agreement.revoked_at IS NULL AND agreement.declared_18_or_older=1
            AND agreement.terms_version=json_extract(NEW.quote_json,'$.supplierCall.consent.termsVersion'))
        ELSE json_type(NEW.quote_json,'$.supplierCall.consent.termsVersion') IS NULL
          AND p.enabled=1 AND (json_extract(NEW.quote_json,'$.supplierCall.consent.automatic')=0 OR p.automatic=1)
      END
      AND NOT EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id=NEW.user_id AND r.role IN ('admin','super_admin')));
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_LIMIT') WHERE NEW.maximum_micros>
    (SELECT p.budget_micros-coalesce(u.micros,0) FROM ds_wallet_spending_consent p
      LEFT JOIN ds_wallet_spending_used u ON u.user_id=p.user_id WHERE p.user_id=NEW.user_id AND p.unlimited_budget=0);
END;

CREATE TRIGGER ds_wallet_spending_dispatch BEFORE UPDATE OF state ON ds_wallet_holds
WHEN NEW.activity='supplier_call' AND NEW.state='dispatched' AND json_type(NEW.quote_json,'$.supplierCall.consent')='object'
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED') WHERE NOT EXISTS (
    SELECT 1 FROM ds_wallet_spending_consent p WHERE p.user_id=NEW.user_id
      AND p.revision=json_extract(NEW.quote_json,'$.supplierCall.consent.revision')
      AND CASE json_type(NEW.quote_json,'$.supplierCall.consent.termsVersion')
        WHEN 'text' THEN EXISTS (
          SELECT 1 FROM ds_age_attestation agreement WHERE agreement.user_id=NEW.user_id
            AND agreement.revoked_at IS NULL AND agreement.declared_18_or_older=1
            AND agreement.terms_version=json_extract(NEW.quote_json,'$.supplierCall.consent.termsVersion'))
        ELSE json_type(NEW.quote_json,'$.supplierCall.consent.termsVersion') IS NULL
          AND p.enabled=1 AND (json_extract(NEW.quote_json,'$.supplierCall.consent.automatic')=0 OR p.automatic=1)
      END
      AND NOT EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id=NEW.user_id AND r.role IN ('admin','super_admin')));
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED')
  WHERE json_extract(NEW.quote_json,'$.supplierCall.activity')='chat' AND NOT EXISTS (
    SELECT 1 FROM ds_generation_events g WHERE g.id=json_extract(NEW.quote_json,'$.supplierCall.sourceId')
      AND g.user_id=NEW.user_id AND g.purpose='chat' AND g.outcome='started'
      AND g.attempts=1 AND g.stop_requested_at IS NULL AND g.lease_until>unixepoch()
      AND json_extract(g.thinking_config_json,'$.walletPaid')=1);
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED')
  WHERE NEW.usage_event_id='hidden:'||json_extract(NEW.quote_json,'$.supplierCall.requestId')
    AND NOT EXISTS (SELECT 1 FROM ds_intelligent_memory_tasks t WHERE t.account_id=NEW.user_id
      AND t.id=json_extract(NEW.quote_json,'$.supplierCall.requestId')
      AND t.usage_event_id=json_extract(NEW.quote_json,'$.supplierCall.sourceId')
      AND t.task=json_extract(NEW.quote_json,'$.supplierCall.activity') AND t.status='dispatched' AND t.cancel_requested=0);
END;
