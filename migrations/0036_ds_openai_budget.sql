-- A reviewed price version stays with every reservation and its settlement.
CREATE TABLE ds_openai_price_versions (
  model_external_id TEXT NOT NULL CHECK(length(model_external_id) BETWEEN 1 AND 128),
  version TEXT NOT NULL CHECK(length(version) BETWEEN 1 AND 128),
  input_micros_per_million INTEGER NOT NULL CHECK(input_micros_per_million BETWEEN 0 AND 9007199254740991),
  cached_input_micros_per_million INTEGER CHECK(cached_input_micros_per_million BETWEEN 0 AND input_micros_per_million),
  cache_write_micros_per_million INTEGER CHECK(cache_write_micros_per_million BETWEEN 0 AND 9007199254740991),
  output_micros_per_million INTEGER NOT NULL CHECK(output_micros_per_million BETWEEN 0 AND 9007199254740991),
  context_tokens INTEGER NOT NULL CHECK(context_tokens BETWEEN 1 AND 9007199254740991),
  max_output_tokens INTEGER NOT NULL CHECK(max_output_tokens BETWEEN 1 AND context_tokens),
  source_url TEXT NOT NULL CHECK(length(source_url) BETWEEN 9 AND 2048 AND source_url LIKE 'https://%'),
  verified_at INTEGER NOT NULL CHECK(verified_at>0),
  created_at INTEGER NOT NULL DEFAULT(unixepoch()) CHECK(created_at>0),
  PRIMARY KEY(model_external_id,version)
) STRICT;

CREATE INDEX ds_openai_prices_latest ON ds_openai_price_versions(model_external_id,verified_at DESC,created_at DESC,version DESC);

CREATE TRIGGER ds_openai_price_immutable BEFORE UPDATE ON ds_openai_price_versions BEGIN
  SELECT RAISE(ABORT,'DS_OPENAI_PRICE_IMMUTABLE');
END;

CREATE TRIGGER ds_openai_price_retain BEFORE DELETE ON ds_openai_price_versions BEGIN
  SELECT RAISE(ABORT,'DS_OPENAI_PRICE_RETAINED');
END;

-- Every credit period starts disabled. Admission must find an explicitly enabled,
-- unexpired period with an administrator-confirmed balance.
CREATE TABLE ds_openai_budget_periods (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  organization_id TEXT NOT NULL CHECK(length(trim(organization_id)) BETWEEN 1 AND 128),
  project_id TEXT NOT NULL CHECK(length(trim(project_id)) BETWEEN 1 AND 128),
  starts_at INTEGER NOT NULL CHECK(starts_at>0),
  ends_at INTEGER NOT NULL CHECK(ends_at>starts_at),
  granted_micros INTEGER NOT NULL CHECK(granted_micros BETWEEN 0 AND 9007199254740991),
  confirmed_upstream_usage_micros INTEGER NOT NULL DEFAULT 0
    CHECK(confirmed_upstream_usage_micros BETWEEN 0 AND 9007199254740991),
  balance_verified_at INTEGER CHECK(balance_verified_at>0),
  monthly_budget_micros INTEGER NOT NULL CHECK(monthly_budget_micros BETWEEN 0 AND granted_micros),
  daily_budget_micros INTEGER NOT NULL CHECK(daily_budget_micros BETWEEN 0 AND monthly_budget_micros),
  request_limit_micros INTEGER NOT NULL CHECK(request_limit_micros BETWEEN 0 AND daily_budget_micros),
  max_concurrent INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrent BETWEEN 1 AND 9007199254740991),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
  created_by TEXT,
  updated_by TEXT,
  CHECK(enabled=0 OR (balance_verified_at IS NOT NULL AND request_limit_micros>0))
) STRICT;

CREATE UNIQUE INDEX ds_openai_budget_one_enabled ON ds_openai_budget_periods(enabled) WHERE enabled=1;

CREATE TABLE ds_openai_usage_reservations (
  request_id TEXT PRIMARY KEY CHECK(length(request_id) BETWEEN 1 AND 128),
  period_id TEXT NOT NULL REFERENCES ds_openai_budget_periods(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  model_external_id TEXT NOT NULL,
  price_version TEXT NOT NULL,
  started_at INTEGER NOT NULL CHECK(started_at>0),
  day TEXT NOT NULL CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  expires_at INTEGER NOT NULL CHECK(expires_at>started_at),
  reserved_micros INTEGER NOT NULL CHECK(reserved_micros BETWEEN 0 AND 9007199254740991),
  purpose TEXT NOT NULL DEFAULT 'chat' CHECK(purpose IN ('chat','model_test')),
  state TEXT NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','dispatched','settled','unknown','released')),
  settled_micros INTEGER CHECK(settled_micros BETWEEN 0 AND 9007199254740991),
  upstream_request_id TEXT CHECK(length(upstream_request_id) BETWEEN 1 AND 256),
  input_tokens INTEGER CHECK(input_tokens BETWEEN 0 AND 9007199254740991),
  cached_input_tokens INTEGER CHECK(cached_input_tokens BETWEEN 0 AND input_tokens),
  cache_write_tokens INTEGER CHECK(cache_write_tokens BETWEEN 0 AND input_tokens),
  output_tokens INTEGER CHECK(output_tokens BETWEEN 0 AND 9007199254740991),
  reasoning_tokens INTEGER CHECK(reasoning_tokens BETWEEN 0 AND output_tokens),
  finished_at INTEGER CHECK(finished_at>=started_at),
  FOREIGN KEY(model_external_id,price_version) REFERENCES ds_openai_price_versions(model_external_id,version),
  CHECK(state='settled' OR settled_micros IS NULL OR (state='released' AND settled_micros=0)),
  CHECK(state<>'settled' OR settled_micros IS NOT NULL)
) STRICT;

CREATE INDEX ds_openai_usage_period_day ON ds_openai_usage_reservations(period_id,day);
CREATE INDEX ds_openai_usage_active ON ds_openai_usage_reservations(expires_at,period_id)
  WHERE state IN ('reserved','dispatched');

CREATE TRIGGER ds_openai_usage_preserve_quote
BEFORE UPDATE ON ds_openai_usage_reservations
WHEN NEW.request_id<>OLD.request_id OR NEW.period_id<>OLD.period_id OR NEW.user_id<>OLD.user_id
  OR NEW.model_external_id<>OLD.model_external_id OR NEW.price_version<>OLD.price_version
  OR NEW.started_at<>OLD.started_at OR NEW.day<>OLD.day OR NEW.expires_at<>OLD.expires_at
  OR NEW.reserved_micros<>OLD.reserved_micros OR NEW.purpose<>OLD.purpose
  OR OLD.state IN ('settled','released')
BEGIN
  SELECT RAISE(ABORT,'DS_OPENAI_USAGE_QUOTE_IMMUTABLE');
END;

CREATE TRIGGER ds_openai_usage_retain BEFORE DELETE ON ds_openai_usage_reservations BEGIN
  SELECT RAISE(ABORT,'DS_OPENAI_USAGE_RETAINED');
END;
