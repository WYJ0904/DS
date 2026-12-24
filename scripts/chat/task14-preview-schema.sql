-- This fixture schema is provisioned only on the independently named Task 14 Preview D1 database.
CREATE TABLE task14_preview_installation (
  id INTEGER PRIMARY KEY CHECK (id=1),
  origin TEXT NOT NULL,
  fixture_marker TEXT NOT NULL CHECK (length(fixture_marker)=43),
  browser_user_id TEXT NOT NULL REFERENCES users(id)
) STRICT;

CREATE TABLE task14_preview_login_audit (
  id TEXT PRIMARY KEY,
  bucket INTEGER NOT NULL,
  client_key TEXT NOT NULL CHECK (length(client_key)=43)
) STRICT;

CREATE INDEX task14_preview_login_audit_bucket ON task14_preview_login_audit(bucket,client_key);
