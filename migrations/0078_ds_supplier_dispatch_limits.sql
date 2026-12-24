-- Platform-only controls. No supplier is assigned an unverified balance or budget.
CREATE TABLE ds_supplier_dispatch_policies (
  provider TEXT PRIMARY KEY CHECK (provider IN ('deepseek','openai','google')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  max_per_minute INTEGER CHECK (max_per_minute BETWEEN 1 AND 1000000),
  max_concurrent INTEGER CHECK (max_concurrent BETWEEN 1 AND 1000000),
  daily_budget_micros INTEGER CHECK (daily_budget_micros BETWEEN 1 AND 9007199254740991),
  currency TEXT CHECK (currency=CASE WHEN provider='deepseek' THEN 'CNY' ELSE 'USD' END),
  billing_scope TEXT CHECK (length(billing_scope) BETWEEN 1 AND 256),
  max_billing_age_seconds INTEGER CHECK (max_billing_age_seconds BETWEEN 1 AND 2592000),
  CHECK ((daily_budget_micros IS NULL)=(currency IS NULL)),
  CHECK ((billing_scope IS NULL)=(max_billing_age_seconds IS NULL))
) STRICT;

-- Keep upper bounds independent of account records and of actual supplier cost.
CREATE TABLE ds_supplier_dispatch_cost_bounds (
  call_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('deepseek','openai','google')),
  currency TEXT NOT NULL CHECK (currency=CASE WHEN provider='deepseek' THEN 'CNY' ELSE 'USD' END),
  started_at INTEGER NOT NULL,
  price_valid_until INTEGER NOT NULL CHECK (price_valid_until>started_at),
  reserved_micros INTEGER NOT NULL CHECK (reserved_micros BETWEEN 1 AND 9007199254740991),
  pricing_json TEXT NOT NULL CHECK (json_valid(pricing_json) AND json_type(pricing_json)='array'),
  resolved_at INTEGER CHECK (resolved_at>=started_at)
) STRICT;
CREATE INDEX ds_supplier_bounds_window ON ds_supplier_dispatch_cost_bounds(provider,started_at);
CREATE INDEX ds_supplier_bounds_pending ON ds_supplier_dispatch_cost_bounds(provider,started_at) WHERE resolved_at IS NULL;
CREATE INDEX ds_supplier_calls_provider_window ON ds_supplier_calls(provider,started_at);
CREATE INDEX ds_supplier_calls_provider_active ON ds_supplier_calls(provider,started_at) WHERE status='dispatched';

CREATE TRIGGER ds_supplier_dispatch_admission BEFORE INSERT ON ds_supplier_calls
WHEN NEW.status='dispatched'
BEGIN
  SELECT RAISE(ABORT,'DS_SUPPLIER_PAUSED') WHERE EXISTS (
    SELECT 1 FROM ds_supplier_dispatch_policies WHERE provider=NEW.provider AND enabled=0
  );
  SELECT RAISE(ABORT,'DS_SUPPLIER_CAPACITY') WHERE EXISTS (
    SELECT 1 FROM ds_supplier_dispatch_policies p WHERE p.provider=NEW.provider
    AND ((p.max_per_minute IS NOT NULL AND (
        SELECT count(*) FROM ds_supplier_calls c WHERE c.provider=NEW.provider AND c.started_at>NEW.started_at-60000
      )>=p.max_per_minute) OR (p.max_concurrent IS NOT NULL AND (
        SELECT count(*) FROM ds_supplier_calls c WHERE c.provider=NEW.provider AND c.status='dispatched'
          AND (c.started_at>NEW.started_at-CASE WHEN c.activity='voice_tts' THEN 1920000 ELSE 720000 END
            OR EXISTS (
            SELECT 1 FROM ds_generation_events g WHERE g.id=c.source_id AND c.activity IN ('chat','model_test')
              AND c.id GLOB 'generation:*' AND g.outcome='started' AND g.lease_until>NEW.started_at/1000
          ))
      )>=p.max_concurrent))
  );
  SELECT RAISE(ABORT,'DS_SUPPLIER_BUDGET_UNAVAILABLE') WHERE EXISTS (
    SELECT 1 FROM ds_supplier_dispatch_policies p WHERE p.provider=NEW.provider
      AND ((p.max_billing_age_seconds IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM ds_billing_syncs s
        WHERE s.provider=CASE WHEN p.provider='google' THEN 'gemini' ELSE p.provider END
          AND s.scope=p.billing_scope AND s.status='posted' AND s.finished_at<=NEW.started_at/1000
          AND s.finished_at>NEW.started_at/1000-p.max_billing_age_seconds
      )) OR (p.daily_budget_micros IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM ds_supplier_dispatch_cost_bounds b WHERE b.call_id=NEW.id
          AND b.provider=p.provider AND b.currency=p.currency AND b.started_at=NEW.started_at
          AND b.price_valid_until>NEW.started_at
      )))
  );
  SELECT RAISE(ABORT,'DS_SUPPLIER_BUDGET_EXCEEDED') WHERE EXISTS (
    SELECT 1 FROM ds_supplier_dispatch_policies p WHERE p.provider=NEW.provider AND p.daily_budget_micros IS NOT NULL
      AND (
        SELECT coalesce(sum(reserved_micros),0) FROM ds_supplier_dispatch_cost_bounds b
        WHERE b.provider=p.provider AND (b.started_at>NEW.started_at-86400000 OR b.resolved_at IS NULL)
      )>p.daily_budget_micros
  );
END;

-- A completed call with reproducible meter pricing can age out of the daily
-- window. Incomplete and otherwise unknown exposure remains reserved.
CREATE TRIGGER ds_supplier_dispatch_resolve_bound AFTER UPDATE OF status ON ds_supplier_calls
WHEN OLD.status='dispatched' AND NEW.status='completed' AND EXISTS (
  SELECT 1 FROM ds_call_sales WHERE call_id=NEW.id AND state='calculated'
)
BEGIN
  UPDATE ds_supplier_dispatch_cost_bounds SET resolved_at=max(NEW.finished_at,started_at)
    WHERE call_id=NEW.id AND resolved_at IS NULL;
END;

-- A verified manual supplier receipt can close incomplete usage evidence.
CREATE TRIGGER ds_supplier_dispatch_review_bound AFTER INSERT ON ds_supplier_call_reviews
BEGIN
  UPDATE ds_supplier_dispatch_cost_bounds SET resolved_at=max(NEW.verified_at*1000,started_at)
    WHERE call_id=NEW.call_id AND currency=NEW.currency AND resolved_at IS NULL;
END;

-- A supplier event can be recorded before the corresponding wallet hold
-- transitions. A pause in that interval still prevents physical dispatch.
CREATE TRIGGER ds_wallet_supplier_pause_before_dispatch BEFORE UPDATE OF state ON ds_wallet_holds
WHEN OLD.state='held' AND NEW.state='dispatched' AND NEW.activity='supplier_call'
BEGIN
  SELECT RAISE(ABORT,'DS_SUPPLIER_PAUSED') WHERE EXISTS (
    SELECT 1 FROM ds_supplier_calls c JOIN ds_supplier_dispatch_policies p ON p.provider=c.provider
    WHERE c.id=NEW.usage_event_id AND c.account_id=NEW.user_id AND c.reservation_id=NEW.id AND p.enabled=0
  );
END;
