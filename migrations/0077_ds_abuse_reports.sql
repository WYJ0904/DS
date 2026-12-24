CREATE TABLE ds_abuse_reports (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id)=36),
  reporter_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  request_id TEXT NOT NULL CHECK(length(request_id)=36),
  description TEXT NOT NULL CHECK(length(description) BETWEEN 1 AND 1000),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  resolved_at INTEGER CHECK(resolved_at>=created_at),
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  CHECK(resolved_at IS NOT NULL OR resolved_by IS NULL),
  UNIQUE(reporter_user_id,request_id)
) STRICT;

CREATE INDEX ds_abuse_reports_reporter_time ON ds_abuse_reports(reporter_user_id,created_at);
CREATE INDEX ds_abuse_reports_queue ON ds_abuse_reports(resolved_at,created_at,id);
