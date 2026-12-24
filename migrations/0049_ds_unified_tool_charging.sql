-- Independent supplier calls. The event stores exact quote and usage evidence,
-- without storing the upload, search text, URL, file ID, or chat history.
CREATE TABLE ds_tool_charge_events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id),
  operation_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('search','read','ocr','vision','parse')),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK(state IN ('reserving','reserved','dispatched','release_pending','settlement_pending',
    'released','settled','denied','reconciliation_required')),
  reason TEXT,
  authorization_id TEXT NOT NULL,
  quote_json TEXT NOT NULL CHECK(json_valid(quote_json)),
  reservation_id TEXT,
  reservation_expires_at INTEGER,
  provider_request_id TEXT,
  measured_json TEXT CHECK(measured_json IS NULL OR json_valid(measured_json)),
  settlement_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((reservation_id IS NULL)=(reservation_expires_at IS NULL)),
  CHECK (state NOT IN ('reserved','dispatched','settlement_pending','settled') OR reservation_id IS NOT NULL),
  CHECK ((state='settled')=(settlement_id IS NOT NULL)),
  CHECK (state NOT IN ('settlement_pending','settled') OR measured_json IS NOT NULL),
  UNIQUE(account_id,operation_key)
) STRICT;
CREATE INDEX ds_tool_charge_account_recent ON ds_tool_charge_events(account_id,created_at DESC,id);
