-- Bounded testing usage, independent of user balances and billing.
CREATE TABLE ds_generation_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  model_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('deepseek', 'google')),
  model_revision INTEGER NOT NULL CHECK (model_revision >= 1),
  credential_revision INTEGER NOT NULL CHECK (credential_revision >= 1),
  purpose TEXT NOT NULL CHECK (purpose IN ('chat', 'model_test')),
  started_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL CHECK (lease_until > started_at),
  stop_requested_at INTEGER CHECK (stop_requested_at >= started_at),
  finished_at INTEGER CHECK (finished_at >= started_at),
  outcome TEXT NOT NULL DEFAULT 'started'
    CHECK (outcome IN ('started', 'completed', 'failed', 'canceled', 'timed_out', 'unknown')),
  error_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),
  upstream_id TEXT,
  input_tokens INTEGER CHECK (input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens >= 0),
  cached_input_tokens INTEGER CHECK (cached_input_tokens >= 0),
  thinking_tokens INTEGER CHECK (thinking_tokens >= 0),
  CHECK ((outcome = 'started') = (finished_at IS NULL))
) STRICT;

CREATE INDEX ds_generation_started_by_user ON ds_generation_events(user_id, started_at);
CREATE INDEX ds_generation_started ON ds_generation_events(started_at);
CREATE INDEX ds_generation_leases ON ds_generation_events(lease_until) WHERE outcome = 'started';
