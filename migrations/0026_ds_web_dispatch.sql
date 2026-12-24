-- One separately billable Search/Fetch dispatch per persisted generation
-- attempt. Keep reservations with the usage ledger, even if chats are purged.
CREATE TABLE ds_web_standalone_calls (
  request_id TEXT PRIMARY KEY REFERENCES ds_generation_events(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  endpoint TEXT NOT NULL CHECK(endpoint IN ('search','fetch')),
  reserved_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','charged','no_charge','unconfirmed')),
  http_status INTEGER CHECK(http_status BETWEEN 100 AND 599),
  finished_at INTEGER CHECK(finished_at>=reserved_at),
  CHECK ((state='reserved')=(finished_at IS NULL)),
  CHECK (state!='charged' OR http_status IS 200),
  CHECK (state!='reserved' OR http_status IS NULL)
) STRICT;

CREATE TRIGGER ds_web_standalone_call_immutable BEFORE UPDATE ON ds_web_standalone_calls
WHEN OLD.request_id<>NEW.request_id OR OLD.user_id<>NEW.user_id OR OLD.endpoint<>NEW.endpoint
  OR OLD.reserved_at<>NEW.reserved_at OR OLD.state<>'reserved' OR NEW.state='reserved' BEGIN
  SELECT RAISE(ABORT,'DS_WEB_DISPATCH_IMMUTABLE');
END;

CREATE TRIGGER ds_web_standalone_call_retain BEFORE DELETE ON ds_web_standalone_calls BEGIN
  SELECT RAISE(ABORT,'DS_WEB_DISPATCH_RETAINED');
END;
