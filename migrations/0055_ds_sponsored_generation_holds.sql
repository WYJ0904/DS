-- Platform trial liability stays separate from customer wallet postings.
CREATE TABLE ds_sponsored_generation_holds (
  request_id TEXT PRIMARY KEY REFERENCES ds_generation_events(id),
  account_id TEXT NOT NULL REFERENCES users(id),
  currency TEXT NOT NULL CHECK(currency IN ('CNY','USD')),
  reserved_micros INTEGER NOT NULL CHECK(reserved_micros>0),
  quote_json TEXT NOT NULL CHECK(json_valid(quote_json) AND length(quote_json)<=65536),
  state TEXT NOT NULL CHECK(state IN ('reserved','dispatched','settled','reconciliation_required','released')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
  updated_at INTEGER NOT NULL CHECK(updated_at>=created_at),
  measured_json TEXT CHECK(json_valid(measured_json) AND length(measured_json)<=65536),
  CHECK((state='settled')=(measured_json IS NOT NULL))
) STRICT;

CREATE INDEX ds_sponsored_generation_budget ON ds_sponsored_generation_holds(state,updated_at);

CREATE TRIGGER ds_sponsored_generation_hold_insert BEFORE INSERT ON ds_sponsored_generation_holds
BEGIN
  SELECT RAISE(ABORT,'DS_SPONSORED_GENERATION_INVALID') WHERE NEW.state<>'reserved'
    OR EXISTS(SELECT 1 FROM ds_sponsored_generation_holds WHERE request_id=NEW.request_id)
    OR EXISTS(SELECT 1 FROM ds_wallet_holds WHERE activity='chat' AND usage_event_id=NEW.request_id)
    OR NOT EXISTS(SELECT 1 FROM ds_generation_events
      WHERE id=NEW.request_id AND user_id=NEW.account_id AND provider='deepseek'
        AND purpose='chat' AND outcome='started' AND attempts=0
        AND json_extract(thinking_config_json,'$.platformSponsoredTools')=1);
END;

CREATE TRIGGER ds_sponsored_generation_hold_transition BEFORE UPDATE ON ds_sponsored_generation_holds
BEGIN
  SELECT RAISE(ABORT,'DS_SPONSORED_GENERATION_IMMUTABLE') WHERE
    NEW.request_id IS NOT OLD.request_id OR NEW.account_id IS NOT OLD.account_id
    OR NEW.currency IS NOT OLD.currency OR NEW.reserved_micros IS NOT OLD.reserved_micros
    OR NEW.quote_json IS NOT OLD.quote_json OR NEW.created_at IS NOT OLD.created_at
    OR NEW.expires_at IS NOT OLD.expires_at OR NEW.updated_at<OLD.updated_at
    OR NOT ((OLD.state='reserved' AND NEW.state IN ('dispatched','released'))
      OR (OLD.state='dispatched' AND NEW.state IN ('settled','reconciliation_required'))
      OR (OLD.state='reconciliation_required' AND NEW.state='settled'));
END;

CREATE TRIGGER ds_sponsored_generation_hold_delete BEFORE DELETE ON ds_sponsored_generation_holds
BEGIN
  SELECT RAISE(ABORT,'DS_SPONSORED_GENERATION_IMMUTABLE');
END;

-- Signup of a future wallet must never reclassify past sponsored work.
CREATE TRIGGER ds_tool_charge_funding_immutable BEFORE UPDATE OF quote_json ON ds_tool_charge_events
WHEN json_extract(OLD.quote_json,'$.fundingMode') IS NOT json_extract(NEW.quote_json,'$.fundingMode')
BEGIN SELECT RAISE(ABORT,'DS_TOOL_FUNDING_IMMUTABLE'); END;

CREATE TRIGGER ds_sponsored_tool_no_paid_hold BEFORE INSERT ON ds_tool_charge_events
WHEN json_extract(NEW.quote_json,'$.fundingMode')='platform_sponsored'
  AND EXISTS (SELECT 1 FROM ds_wallet_holds WHERE activity='tool' AND usage_event_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'DS_SPONSORED_NO_WALLET'); END;

CREATE TRIGGER ds_sponsored_generation_no_paid_hold BEFORE INSERT ON ds_generation_events
WHEN json_extract(NEW.thinking_config_json,'$.platformSponsoredTools')=1
  AND EXISTS (SELECT 1 FROM ds_wallet_holds WHERE activity='chat' AND usage_event_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'DS_SPONSORED_NO_WALLET'); END;

CREATE TRIGGER ds_sponsored_generation_marker_immutable BEFORE UPDATE OF thinking_config_json ON ds_generation_events
WHEN json_extract(OLD.thinking_config_json,'$.platformSponsoredTools') IS NOT json_extract(NEW.thinking_config_json,'$.platformSponsoredTools')
BEGIN SELECT RAISE(ABORT,'DS_SPONSORED_FUNDING_IMMUTABLE'); END;

CREATE TRIGGER ds_sponsored_wallet_hold_forbidden BEFORE INSERT ON ds_wallet_holds
WHEN (NEW.activity='tool' AND EXISTS(SELECT 1 FROM ds_tool_charge_events t
      WHERE t.id=NEW.usage_event_id AND json_extract(t.quote_json,'$.fundingMode')='platform_sponsored'))
  OR (NEW.activity='chat' AND (EXISTS(SELECT 1 FROM ds_sponsored_generation_holds s WHERE s.request_id=NEW.usage_event_id)
    OR EXISTS(SELECT 1 FROM ds_generation_events g WHERE g.id=NEW.usage_event_id
      AND json_extract(g.thinking_config_json,'$.platformSponsoredTools')=1)))
BEGIN SELECT RAISE(ABORT,'DS_SPONSORED_NO_WALLET'); END;
