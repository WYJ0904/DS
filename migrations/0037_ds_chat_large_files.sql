-- Rebuild the attachment foreign-key graph before admitting larger byte counts.
-- Existing attachment IDs, history positions, and encrypted parser rows are copied unchanged.

CREATE TABLE chat_history_files_next (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  model_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK(credential_revision>=1),
  content_hash TEXT NOT NULL CHECK(length(content_hash)=43),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  kind TEXT NOT NULL CHECK(kind IN ('document','spreadsheet','text','image')),
  format TEXT NOT NULL CHECK(format IN ('pdf','doc','docx','ppt','pptx','xls','xlsx','txt','md','csv','png','jpg','jpeg','webp','gif')),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 104857600),
  purpose TEXT NOT NULL CHECK(purpose IN ('user_data','text_recognition')),
  state TEXT NOT NULL DEFAULT 'processing'
    CHECK(state IN ('processing','ready','unknown','failed','delete_pending','deleted','expired')),
  billing_status TEXT NOT NULL DEFAULT 'not_billable'
    CHECK(billing_status IN ('not_separately_billed','parse_usage_unconfirmed','possible_charge','not_billable')),
  provider_id TEXT UNIQUE CHECK(provider_id IS NULL OR length(provider_id) BETWEEN 10 AND 128),
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  expires_at INTEGER NOT NULL,
  expiry_unverified INTEGER NOT NULL DEFAULT 0 CHECK(expiry_unverified IN (0,1)),
  delete_lease_until INTEGER,
  adapter TEXT NOT NULL DEFAULT 'deepseek_flash' CHECK(adapter IN ('deepseek_flash','gemini_files','deepseek_pro_text')),
  status_checked_at INTEGER,
  CHECK(state<>'ready' OR (provider_id IS NOT NULL AND dispatched_at IS NOT NULL))
) STRICT;

CREATE TABLE chat_history_attempt_files_next (
  attempt_id TEXT NOT NULL REFERENCES chat_history_attempts(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES chat_history_files_next(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 3),
  PRIMARY KEY(attempt_id,position),
  UNIQUE(attempt_id,file_id)
) STRICT;

CREATE TABLE chat_history_file_text_next (
  file_id TEXT PRIMARY KEY REFERENCES chat_history_files_next(id) ON DELETE CASCADE,
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  ciphertext BLOB NOT NULL CHECK(length(ciphertext) BETWEEN 17 AND CASE parser_revision WHEN 1 THEN 8208 ELSE 65552 END),
  expires_at INTEGER NOT NULL,
  parser_revision INTEGER NOT NULL DEFAULT 1 CHECK(parser_revision IN (1,2))
) STRICT;

INSERT INTO chat_history_files_next(id,conversation_id,user_id,model_id,credential_revision,
  content_hash,name,kind,format,bytes,purpose,state,billing_status,provider_id,created_at,dispatched_at,
  expires_at,expiry_unverified,delete_lease_until,adapter,status_checked_at)
SELECT id,conversation_id,user_id,model_id,credential_revision,
  content_hash,name,kind,format,bytes,purpose,state,billing_status,provider_id,created_at,dispatched_at,
  expires_at,expiry_unverified,delete_lease_until,adapter,status_checked_at
FROM chat_history_files;

INSERT INTO chat_history_attempt_files_next(attempt_id,file_id,position)
  SELECT attempt_id,file_id,position FROM chat_history_attempt_files;
INSERT INTO chat_history_file_text_next(file_id,nonce,ciphertext,expires_at,parser_revision)
  SELECT file_id,nonce,ciphertext,expires_at,parser_revision FROM chat_history_file_text;

DROP TRIGGER chat_history_attempt_files_authorize;
DROP TRIGGER chat_history_files_purge_guard;
DROP TRIGGER chat_history_files_merge_guard;
DROP TRIGGER chat_history_file_text_authorize;
DROP TRIGGER chat_history_file_text_clear;

DROP TABLE chat_history_attempt_files;
DROP TABLE chat_history_file_text;
DROP TABLE chat_history_files;

ALTER TABLE chat_history_files_next RENAME TO chat_history_files;
ALTER TABLE chat_history_attempt_files_next RENAME TO chat_history_attempt_files;
ALTER TABLE chat_history_file_text_next RENAME TO chat_history_file_text;

CREATE INDEX chat_history_files_conversation ON chat_history_files(conversation_id,created_at DESC,id DESC);
CREATE INDEX chat_history_files_user_window ON chat_history_files(user_id,created_at);
CREATE UNIQUE INDEX chat_history_files_active_content ON chat_history_files(conversation_id,model_id,credential_revision,content_hash)
  WHERE state IN ('processing','ready','unknown','delete_pending');

CREATE INDEX chat_history_attempt_files_reference ON chat_history_attempt_files(file_id,attempt_id);

CREATE INDEX chat_history_file_text_expiry ON chat_history_file_text(expires_at,file_id);

CREATE TRIGGER chat_history_file_adapter_immutable BEFORE UPDATE OF adapter ON chat_history_files
WHEN NEW.adapter<>OLD.adapter BEGIN
  SELECT RAISE(ABORT,'DS_FILE_ADAPTER_IMMUTABLE');
END;

CREATE TRIGGER chat_history_files_purge_guard BEFORE DELETE ON conversations BEGIN
  SELECT RAISE(ABORT,'DS_FILE_DELETE_PENDING') WHERE EXISTS (
    SELECT 1 FROM chat_history_files f WHERE f.conversation_id=OLD.id AND (f.expiry_unverified=1 OR f.expires_at>unixepoch())
      AND f.state IN ('processing','ready','unknown','delete_pending')
  );
END;

CREATE TRIGGER chat_history_files_merge_guard BEFORE INSERT ON ds_account_merge_locks
WHEN EXISTS (SELECT 1 FROM ds_account_merges j WHERE j.id=NEW.merge_id AND j.keep_user_id<>NEW.user_id) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_DELETE_PENDING') WHERE EXISTS (
    SELECT 1 FROM chat_history_files f WHERE f.user_id=NEW.user_id AND (f.expiry_unverified=1 OR f.expires_at>unixepoch())
      AND f.state IN ('processing','ready','unknown','delete_pending')
  ) OR EXISTS (
    SELECT 1 FROM chat_history_file_purge_intents intent JOIN conversations c ON c.id=intent.conversation_id
    WHERE c.user_id=NEW.user_id
  );
END;

CREATE TRIGGER chat_history_file_text_authorize BEFORE INSERT ON chat_history_file_text
WHEN NOT EXISTS (
  SELECT 1 FROM chat_history_files f WHERE f.id=NEW.file_id AND f.adapter='deepseek_pro_text'
    AND f.state='processing' AND f.dispatched_at IS NOT NULL AND NEW.expires_at>unixepoch()
    AND f.expires_at=NEW.expires_at
    AND (f.format IN ('txt','md','csv') OR (NEW.parser_revision=2 AND f.format IN ('pdf','docx','xlsx','pptx')))
) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE');
END;

CREATE TRIGGER chat_history_file_text_clear AFTER UPDATE OF state ON chat_history_files
WHEN NEW.adapter='deepseek_pro_text' AND NEW.state IN ('failed','deleted','expired') BEGIN
  DELETE FROM chat_history_file_text WHERE file_id=NEW.id;
END;

CREATE TRIGGER chat_history_attempt_files_authorize BEFORE INSERT ON chat_history_attempt_files BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE') WHERE NOT EXISTS (
    SELECT 1 FROM chat_history_files f JOIN chat_history_attempts a ON a.id=NEW.attempt_id
    JOIN ds_generation_events e ON e.id=a.id
    JOIN conversations c ON c.id=a.conversation_id
    WHERE f.id=NEW.file_id AND f.conversation_id=c.id AND f.user_id=c.user_id AND f.user_id=e.user_id
      AND f.model_id=e.model_id AND f.credential_revision=e.credential_revision
      AND f.state='ready' AND f.expires_at>unixepoch()
      AND e.outcome='started' AND a.state='pending' AND c.deleted_at IS NULL AND c.archived_at IS NULL
      AND (
        (f.adapter='deepseek_flash' AND e.provider='deepseek' AND e.external_model_id='deepseek-flash')
        OR (f.adapter='gemini_files' AND e.provider='google'
          AND e.external_model_id IN ('gemini-3.1-flash-lite','models/gemini-3.1-flash-lite')
          AND f.format IN ('pdf','png','jpg','jpeg','webp'))
        OR (f.adapter='deepseek_pro_text' AND e.provider='deepseek' AND e.external_model_id='deepseek-v4-pro'
          AND EXISTS (SELECT 1 FROM chat_history_file_text t WHERE t.file_id=f.id AND t.expires_at>unixepoch()
            AND (f.format IN ('txt','md','csv') OR (t.parser_revision=2 AND f.format IN ('pdf','docx','xlsx','pptx')))))
      )
  );
END;

-- Uploads retain short-lived receipts after a conversation is purged so R2
-- cleanup never loses the objects it needs to remove.
CREATE TABLE chat_file_uploads (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  conversation_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  model_id TEXT NOT NULL CHECK(length(model_id) BETWEEN 1 AND 128),
  model_revision INTEGER NOT NULL CHECK(model_revision>0),
  credential_revision INTEGER NOT NULL CHECK(credential_revision>0),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 104857600),
  reserved_bytes INTEGER NOT NULL CHECK(reserved_bytes BETWEEN 0 AND bytes+2800),
  received_bytes INTEGER NOT NULL DEFAULT 0 CHECK(received_bytes BETWEEN 0 AND bytes),
  next_chunk INTEGER NOT NULL DEFAULT 0 CHECK(next_chunk BETWEEN 0 AND 100),
  state TEXT NOT NULL DEFAULT 'uploading'
    CHECK(state IN ('uploading','processing','complete','canceled','expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
  result_file_id TEXT CHECK(result_file_id IS NULL OR (state='complete' AND length(result_file_id)=36)),
  lease_token TEXT CHECK(lease_token IS NULL OR length(lease_token)=36),
  lease_until INTEGER NOT NULL DEFAULT 0,
  CHECK((lease_token IS NULL AND lease_until=0) OR (lease_token IS NOT NULL AND lease_until>0)),
  CHECK(state NOT IN ('processing','complete') OR received_bytes=bytes)
) STRICT;

CREATE INDEX chat_file_uploads_user_window ON chat_file_uploads(user_id,created_at);
CREATE INDEX chat_file_uploads_conversation ON chat_file_uploads(conversation_id,state);
CREATE INDEX chat_file_uploads_cleanup ON chat_file_uploads(expires_at,lease_until) WHERE reserved_bytes>0;
CREATE INDEX chat_file_uploads_reservations ON chat_file_uploads(reserved_bytes) WHERE reserved_bytes>0;

CREATE TABLE chat_file_upload_chunks (
  upload_id TEXT NOT NULL REFERENCES chat_file_uploads(id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK(part BETWEEN 0 AND 99),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 1048576),
  hash TEXT NOT NULL CHECK(length(hash)=43),
  object_key TEXT NOT NULL UNIQUE,
  committed INTEGER NOT NULL DEFAULT 0 CHECK(committed IN (0,1)),
  PRIMARY KEY(upload_id,part)
) STRICT;

CREATE TRIGGER chat_file_upload_owner BEFORE INSERT ON chat_file_uploads BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE') WHERE NOT EXISTS (
    SELECT 1 FROM conversations c WHERE c.id=NEW.conversation_id
      AND c.user_id=NEW.user_id AND c.archived_at IS NULL AND c.deleted_at IS NULL
  );
END;

CREATE TRIGGER chat_file_upload_cancel_on_purge BEFORE DELETE ON conversations BEGIN
  UPDATE chat_file_uploads SET state='canceled' WHERE conversation_id=OLD.id AND user_id=OLD.user_id
    AND state IN ('uploading','processing');
END;

CREATE TRIGGER chat_file_upload_merge_guard BEFORE INSERT ON ds_account_merge_locks
WHEN EXISTS (SELECT 1 FROM ds_account_merges j WHERE j.id=NEW.merge_id AND j.keep_user_id<>NEW.user_id) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_DELETE_PENDING') WHERE EXISTS (
    SELECT 1 FROM chat_file_uploads u WHERE u.user_id=NEW.user_id AND u.reserved_bytes>0
      AND (u.lease_until>unixepoch() OR (u.expires_at>unixepoch() AND u.state IN ('uploading','processing')))
  );
END;

CREATE TABLE chat_file_staging_maintenance_guard (
  id INTEGER PRIMARY KEY CHECK(id=1),
  environment TEXT NOT NULL CHECK(environment IN ('preview','production')),
  installation_id TEXT NOT NULL CHECK(length(installation_id)=36),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  orphan_cursor TEXT
) STRICT;

-- This ledger survives conversation deletion and retains uncertain fees.
CREATE TABLE chat_file_parse_holds (
  file_id TEXT PRIMARY KEY CHECK(length(file_id)=36),
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  reserved_micros INTEGER NOT NULL CHECK(reserved_micros BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL CHECK(state IN ('held','dispatched','unconfirmed','released'))
) STRICT;

CREATE INDEX chat_file_parse_holds_window ON chat_file_parse_holds(created_at,state);
