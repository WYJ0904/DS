-- Permanent originals and their deletion receipts have a separate lifecycle from staged ZIP chunks.
ALTER TABLE ds_history_import_items ADD COLUMN recoverable_attachments INTEGER NOT NULL DEFAULT 0 CHECK(recoverable_attachments>=0);
ALTER TABLE ds_history_import_items ADD COLUMN recovered_attachments INTEGER NOT NULL DEFAULT 0 CHECK(recovered_attachments>=0);
ALTER TABLE ds_history_import_items ADD COLUMN unrecovered_attachments INTEGER NOT NULL DEFAULT 0 CHECK(unrecovered_attachments>=0);
ALTER TABLE ds_history_import_maintenance ADD COLUMN originals_cursor TEXT;

CREATE TABLE ds_history_originals (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id)=36),
  user_id TEXT NOT NULL REFERENCES users(id),
  source_session_id TEXT NOT NULL CHECK(length(source_session_id) BETWEEN 1 AND 256),
  source_file_id TEXT NOT NULL CHECK(length(source_file_id) BETWEEN 1 AND 256),
  conversation_id TEXT,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  mime TEXT NOT NULL CHECK(mime IN ('image/png','image/jpeg','image/webp','image/gif')),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 104857600),
  sha256 TEXT CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  object_key TEXT NOT NULL UNIQUE CHECK(length(object_key)=59 AND substr(object_key,1,23)='ds-history-original/v1/'),
  state TEXT NOT NULL CHECK(state IN ('reserved','staged','ready','failed')),
  job_id TEXT NOT NULL,
  job_lease TEXT NOT NULL,
  failure TEXT,
  retryable INTEGER NOT NULL DEFAULT 0 CHECK(retryable IN (0,1)),
  attempts INTEGER NOT NULL DEFAULT 1 CHECK(attempts BETWEEN 1 AND 3),
  created_at INTEGER NOT NULL DEFAULT(unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT(unixepoch()),
  UNIQUE(user_id,source_session_id,source_file_id),
  FOREIGN KEY(user_id,conversation_id) REFERENCES conversations(user_id,id) ON DELETE CASCADE,
  CHECK((state='ready')=(conversation_id IS NOT NULL)),
  CHECK((state IN ('staged','ready'))=(sha256 IS NOT NULL)),
  CHECK((state='failed')=(failure IS NOT NULL)),
  CHECK(state='failed' OR retryable=0)
) STRICT;
CREATE INDEX ds_history_originals_conversation ON ds_history_originals(conversation_id);
CREATE INDEX ds_history_originals_usage ON ds_history_originals(user_id,state,bytes);
CREATE INDEX ds_history_originals_site_usage ON ds_history_originals(state,bytes);
CREATE INDEX ds_history_originals_job ON ds_history_originals(job_id,state);
CREATE INDEX ds_history_originals_cleanup ON ds_history_originals(state,updated_at);

-- This receipt survives logical deletion and keeps an unresolved object's bytes in site storage accounting.
CREATE TABLE ds_history_original_deletions (
  object_key TEXT PRIMARY KEY NOT NULL CHECK(length(object_key)=59 AND substr(object_key,1,23)='ds-history-original/v1/'),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 104861696),
  queued_at INTEGER NOT NULL DEFAULT(unixepoch()),
  next_attempt_at INTEGER NOT NULL DEFAULT(unixepoch()),
  attempts INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER
) STRICT;
CREATE INDEX ds_history_original_deletions_pending ON ds_history_original_deletions(next_attempt_at,bytes)
  WHERE deleted_at IS NULL;

CREATE TRIGGER ds_history_original_queue_replaced AFTER UPDATE OF object_key,state ON ds_history_originals
WHEN OLD.state IN ('reserved','staged','ready') AND (OLD.object_key<>NEW.object_key OR NEW.state='failed')
BEGIN
  INSERT INTO ds_history_original_deletions(object_key,bytes)
    VALUES(OLD.object_key,OLD.bytes+((OLD.bytes+1048575)/1048576)*28)
    ON CONFLICT(object_key) DO NOTHING;
END;

CREATE TRIGGER ds_history_original_queue_deleted AFTER DELETE ON ds_history_originals
WHEN OLD.state IN ('reserved','staged','ready')
BEGIN
  INSERT INTO ds_history_original_deletions(object_key,bytes)
    VALUES(OLD.object_key,OLD.bytes+((OLD.bytes+1048575)/1048576)*28)
    ON CONFLICT(object_key) DO NOTHING;
END;

CREATE TRIGGER ds_history_original_cancel_import AFTER UPDATE OF phase ON ds_history_import_jobs
WHEN NEW.phase='cancelled' AND OLD.phase<>'cancelled'
BEGIN
  UPDATE ds_history_originals
    SET state='failed',sha256=NULL,failure='import_cancelled',retryable=1,updated_at=unixepoch()
    WHERE job_id=NEW.id AND state IN ('reserved','staged');
END;

-- Keep old D1 Base64 originals downloadable and count decoded, not encoded, bytes toward the same quota.
CREATE TABLE ds_history_original_legacy_sizes (
  id TEXT PRIMARY KEY NOT NULL REFERENCES ds_history_import_attachments(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  bytes INTEGER NOT NULL CHECK(bytes>=0)
) STRICT;
CREATE INDEX ds_history_original_legacy_owner ON ds_history_original_legacy_sizes(user_id,bytes);
CREATE INDEX ds_history_original_legacy_conversation ON ds_history_original_legacy_sizes(conversation_id);

INSERT INTO ds_history_original_legacy_sizes(id,user_id,conversation_id,bytes)
SELECT a.id,c.user_id,a.conversation_id,max(0,octet_length(a.payload)*3/4-
  (substr(a.payload,-1)='=')-(substr(a.payload,-2,1)='='))
FROM ds_history_import_attachments a JOIN conversations c ON c.id=a.conversation_id;

CREATE TRIGGER ds_history_original_legacy_size_insert AFTER INSERT ON ds_history_import_attachments BEGIN
  INSERT INTO ds_history_original_legacy_sizes(id,user_id,conversation_id,bytes)
  SELECT NEW.id,c.user_id,NEW.conversation_id,max(0,octet_length(NEW.payload)*3/4-
    (substr(NEW.payload,-1)='=')-(substr(NEW.payload,-2,1)='='))
  FROM conversations c WHERE c.id=NEW.conversation_id;
END;

CREATE TRIGGER ds_history_original_legacy_size_update AFTER UPDATE OF payload,conversation_id ON ds_history_import_attachments BEGIN
  UPDATE ds_history_original_legacy_sizes
  SET user_id=(SELECT user_id FROM conversations WHERE id=NEW.conversation_id),conversation_id=NEW.conversation_id,
    bytes=max(0,octet_length(NEW.payload)*3/4-(substr(NEW.payload,-1)='=')-(substr(NEW.payload,-2,1)='='))
  WHERE id=NEW.id;
END;
