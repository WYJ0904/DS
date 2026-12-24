-- Existing sessions keep their original deadline until a live grant is upgraded.
ALTER TABLE ds_sessions ADD COLUMN last_activity_at INTEGER
  CHECK (last_activity_at IS NULL OR last_activity_at >= created_at);
ALTER TABLE ds_sessions ADD COLUMN grant_source_expires_at INTEGER
  CHECK (grant_source_expires_at IS NULL OR grant_source_expires_at >= expires_at);
ALTER TABLE ds_sessions ADD COLUMN grant_expires_at INTEGER CHECK (
  (grant_expires_at IS NULL AND grant_source_expires_at IS NULL) OR
  (grant_expires_at IS NOT NULL AND grant_source_expires_at IS NOT NULL
    AND expires_at <= grant_expires_at AND grant_expires_at <= grant_source_expires_at)
);
