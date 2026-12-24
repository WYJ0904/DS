-- Preserve live checkpoints and dependent rows while widening the archive and part constraints.
DROP TRIGGER ds_history_import_merge_lock;
DROP TRIGGER ds_history_original_cancel_import;

CREATE TABLE ds_history_import_jobs_next (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 1073741824),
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

CREATE TABLE ds_history_import_chunks_next (
  job_id TEXT NOT NULL REFERENCES ds_history_import_jobs_next(id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK (part BETWEEN 0 AND 1023),
  hash TEXT NOT NULL CHECK (length(hash)=43),
  ciphertext TEXT,
  object_key TEXT,
  CHECK ((ciphertext IS NULL) <> (object_key IS NULL)),
  PRIMARY KEY (job_id, part)
) STRICT;

CREATE TABLE ds_history_import_items_next (
  job_id TEXT NOT NULL REFERENCES ds_history_import_jobs_next(id) ON DELETE CASCADE,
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
  recoverable_attachments INTEGER NOT NULL DEFAULT 0 CHECK (recoverable_attachments>=0),
  recovered_attachments INTEGER NOT NULL DEFAULT 0 CHECK (recovered_attachments>=0),
  unrecovered_attachments INTEGER NOT NULL DEFAULT 0 CHECK (unrecovered_attachments>=0),
  PRIMARY KEY (job_id, source_session_id),
  UNIQUE (job_id, ordinal)
) STRICT;

INSERT INTO ds_history_import_jobs_next
(rowid,id,user_id,name,size,storage,format,phase,next_chunk,uploaded_bytes,version,session_count,
 scan_cursor,lease,lease_until,error,created_at,expires_at,retain_until)
SELECT rowid,id,user_id,name,size,storage,format,phase,next_chunk,uploaded_bytes,version,session_count,
 scan_cursor,lease,lease_until,error,created_at,expires_at,retain_until
FROM ds_history_import_jobs;

INSERT INTO ds_history_import_chunks_next (rowid,job_id,part,hash,ciphertext,object_key)
SELECT rowid,job_id,part,hash,ciphertext,object_key FROM ds_history_import_chunks;

INSERT INTO ds_history_import_items_next
(rowid,job_id,source_session_id,ordinal,title,message_count,branch_count,missing_attachments,
 warnings,start_at,end_at,selected,status,conversation_id,error,recoverable_attachments,
 recovered_attachments,unrecovered_attachments)
SELECT rowid,job_id,source_session_id,ordinal,title,message_count,branch_count,missing_attachments,
 warnings,start_at,end_at,selected,status,conversation_id,error,recoverable_attachments,
 recovered_attachments,unrecovered_attachments
FROM ds_history_import_items;

DROP TABLE ds_history_import_chunks;
DROP TABLE ds_history_import_items;
DROP TABLE ds_history_import_jobs;
ALTER TABLE ds_history_import_jobs_next RENAME TO ds_history_import_jobs;
ALTER TABLE ds_history_import_chunks_next RENAME TO ds_history_import_chunks;
ALTER TABLE ds_history_import_items_next RENAME TO ds_history_import_items;

CREATE INDEX ds_history_import_jobs_owner ON ds_history_import_jobs(user_id, created_at DESC);
CREATE INDEX ds_history_import_jobs_expiry ON ds_history_import_jobs(expires_at);
CREATE INDEX ds_history_import_jobs_retention ON ds_history_import_jobs(retain_until);
CREATE INDEX ds_history_import_chunks_object_key ON ds_history_import_chunks(object_key)
WHERE object_key IS NOT NULL;
CREATE INDEX ds_history_import_items_pending ON ds_history_import_items(job_id, status, ordinal);
CREATE INDEX ds_history_import_items_conversation ON ds_history_import_items(conversation_id);

CREATE TRIGGER ds_history_import_merge_lock AFTER INSERT ON ds_account_merge_locks
BEGIN
  UPDATE ds_history_import_jobs
  SET phase='cancelled', error='IMPORT_ACCOUNT_CHANGED', lease=NULL, lease_until=0, expires_at=unixepoch()
  WHERE user_id=NEW.user_id AND phase IN ('uploading','scanning','ready','importing');
END;

CREATE TRIGGER ds_history_original_cancel_import AFTER UPDATE OF phase ON ds_history_import_jobs
WHEN NEW.phase='cancelled' AND OLD.phase<>'cancelled'
BEGIN
  UPDATE ds_history_originals
  SET state='failed',sha256=NULL,failure='import_cancelled',retryable=1,updated_at=unixepoch()
  WHERE job_id=NEW.id AND state IN ('reserved','staged');
END;
