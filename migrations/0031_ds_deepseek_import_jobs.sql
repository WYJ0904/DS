CREATE TABLE ds_history_import_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 268435456),
  storage TEXT NOT NULL CHECK (storage IN ('d1','r2')),
  format TEXT NOT NULL CHECK (format IN ('zip','json')),
  phase TEXT NOT NULL CHECK (phase IN ('uploading','scanning','ready','importing','complete','cancelled','failed')),
  next_chunk INTEGER NOT NULL DEFAULT 0,
  uploaded_bytes INTEGER NOT NULL DEFAULT 0 CHECK (uploaded_bytes BETWEEN 0 AND size),
  version INTEGER CHECK (version=3),
  session_count INTEGER NOT NULL DEFAULT 0,
  scan_cursor INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL,
  retain_until INTEGER NOT NULL
) STRICT;

CREATE INDEX ds_history_import_jobs_owner ON ds_history_import_jobs(user_id, created_at DESC);
CREATE INDEX ds_history_import_jobs_expiry ON ds_history_import_jobs(expires_at);
CREATE INDEX ds_history_import_jobs_retention ON ds_history_import_jobs(retain_until);

CREATE TABLE ds_history_import_chunks (
  job_id TEXT NOT NULL REFERENCES ds_history_import_jobs(id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK (part BETWEEN 0 AND 255),
  hash TEXT NOT NULL CHECK (length(hash)=43),
  ciphertext TEXT,
  object_key TEXT,
  CHECK ((ciphertext IS NULL) <> (object_key IS NULL)),
  PRIMARY KEY (job_id, part)
) STRICT;

CREATE TABLE ds_history_import_items (
  job_id TEXT NOT NULL REFERENCES ds_history_import_jobs(id) ON DELETE CASCADE,
  source_session_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  title TEXT,
  message_count INTEGER NOT NULL,
  branch_count INTEGER NOT NULL,
  missing_attachments INTEGER NOT NULL,
  warnings TEXT NOT NULL CHECK (json_valid(warnings)),
  start_at INTEGER,
  end_at INTEGER,
  selected INTEGER NOT NULL DEFAULT 0 CHECK (selected IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('ready','duplicate','invalid','pending','imported','skipped','failed')),
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  error TEXT,
  PRIMARY KEY (job_id, source_session_id),
  UNIQUE (job_id, ordinal)
) STRICT;

CREATE INDEX ds_history_import_items_pending ON ds_history_import_items(job_id, status, ordinal);
CREATE INDEX ds_history_import_items_conversation ON ds_history_import_items(conversation_id);

-- In-progress imports from an account being merged are cancelled. Imported history
-- already committed remains subject to the native account-merge history rules.
CREATE TRIGGER ds_history_import_merge_lock AFTER INSERT ON ds_account_merge_locks
BEGIN
  UPDATE ds_history_import_jobs
  SET phase='cancelled', error='IMPORT_ACCOUNT_CHANGED', lease=NULL, lease_until=0, expires_at=unixepoch()
  WHERE user_id=NEW.user_id AND phase IN ('uploading','scanning','ready','importing');
END;


CREATE TABLE ds_history_import_attachments (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp','image/gif')),
  payload TEXT NOT NULL CHECK (length(payload) <= 1398104)
) STRICT;

CREATE INDEX ds_history_import_attachments_conversation ON ds_history_import_attachments(conversation_id);
