CREATE TABLE ds_consumer_quotes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  activity TEXT NOT NULL CHECK(activity IN ('chat','voice_asr','voice_tts')),
  model_id TEXT,
  expires_at INTEGER NOT NULL,
  claimed_at INTEGER,
  sale_json TEXT NOT NULL CHECK(json_valid(sale_json) AND json_type(sale_json)='object'),
  UNIQUE(account_id, activity, request_id)
) STRICT;

CREATE INDEX ds_consumer_quotes_expiry ON ds_consumer_quotes(account_id, expires_at);
