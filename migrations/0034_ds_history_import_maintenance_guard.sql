CREATE TABLE ds_history_import_maintenance_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  environment TEXT NOT NULL CHECK (environment IN ('preview', 'production')),
  installation_id TEXT NOT NULL CHECK (length(installation_id) = 36),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
) STRICT;
