-- Snapshots are immutable after publication. An incomplete read never replaces posted evidence.
CREATE TABLE ds_billing_syncs (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('deepseek','openai','gemini')),
  source TEXT NOT NULL,
  scope TEXT,
  trigger TEXT NOT NULL CHECK(trigger IN ('scheduled','manual')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  period_start INTEGER,
  period_end INTEGER,
  through_at INTEGER,
  status TEXT NOT NULL CHECK(status IN ('running','posted','awaiting_posting','failed','unconfigured')),
  error_code TEXT,
  comparison_json TEXT CHECK(comparison_json IS NULL OR json_valid(comparison_json))
) STRICT;
CREATE INDEX ds_billing_sync_recent ON ds_billing_syncs(provider,started_at DESC);
CREATE UNIQUE INDEX ds_billing_one_refresh ON ds_billing_syncs(provider) WHERE status='running';

CREATE TABLE ds_billing_lines (
  sync_id TEXT NOT NULL REFERENCES ds_billing_syncs(id),
  line_no INTEGER NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  category TEXT NOT NULL,
  metric TEXT NOT NULL,
  quantity TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT,
  label TEXT NOT NULL,
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
  PRIMARY KEY(sync_id,line_no)
) STRICT;
