CREATE TABLE ds_library_files (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  bytes INTEGER NOT NULL CHECK(bytes>0),
  state TEXT NOT NULL CHECK(state IN ('uploading','ready','deleted')),
  created_at INTEGER NOT NULL,
  saved_at INTEGER,
  upload_until INTEGER NOT NULL,
  CHECK(state<>'ready' OR saved_at IS NOT NULL)
) STRICT;

CREATE INDEX ds_library_owner ON ds_library_files(user_id,state,saved_at DESC,id DESC);
CREATE INDEX ds_library_cleanup ON ds_library_files(state,upload_until);

CREATE TABLE ds_library_chunks (
  file_id TEXT NOT NULL REFERENCES ds_library_files(id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK(part>=0),
  hash TEXT NOT NULL CHECK(length(hash)=43),
  object_key TEXT NOT NULL UNIQUE,
  stored INTEGER NOT NULL DEFAULT 0 CHECK(stored IN (0,1)),
  PRIMARY KEY(file_id,part)
) STRICT;

CREATE TABLE ds_library_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  save_chat_files INTEGER NOT NULL CHECK(save_chat_files IN (0,1))
) STRICT;

CREATE TABLE ds_library_capacity_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  bytes INTEGER NOT NULL CHECK(bytes>0),
  starts_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>starts_at)
) STRICT;
CREATE INDEX ds_library_capacity_owner ON ds_library_capacity_grants(user_id,starts_at,expires_at);

CREATE TABLE ds_library_attachment_links (
  attachment_id TEXT PRIMARY KEY REFERENCES chat_history_files(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES ds_library_files(id)
) STRICT;
CREATE INDEX ds_library_attachment_by_file ON ds_library_attachment_links(file_id);

CREATE TRIGGER ds_library_attachment_owner BEFORE INSERT ON ds_library_attachment_links
WHEN NOT EXISTS (
  SELECT 1 FROM chat_history_files a JOIN ds_library_files f ON f.id=NEW.file_id AND f.user_id=a.user_id
  WHERE a.id=NEW.attachment_id AND f.state='ready'
) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE');
END;

CREATE TABLE ds_library_storage_cleanup (
  prefix TEXT PRIMARY KEY,
  cursor TEXT NOT NULL
) STRICT;

CREATE TABLE ds_library_renditions (
  file_id TEXT PRIMARY KEY REFERENCES ds_library_files(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  key_version INTEGER NOT NULL CHECK(key_version>0),
  bytes INTEGER NOT NULL CHECK(bytes>28)
) STRICT;

CREATE TRIGGER ds_library_capacity_eviction AFTER UPDATE OF state ON ds_library_files
WHEN NEW.state='deleted' BEGIN
  UPDATE chat_history_files SET state='expired',provider_id=NULL WHERE id IN (
    SELECT attachment_id FROM ds_library_attachment_links WHERE file_id=NEW.id
  ) AND model_id='ds-platform-tools-v1' AND state IN ('processing','ready','unknown');
END;


DROP TRIGGER ds_unified_attachment_vision_authorize;
CREATE TABLE ds_unified_attachment_vision_results_next AS SELECT * FROM ds_unified_attachment_vision_results;
DROP TABLE ds_unified_attachment_vision_results;
CREATE TABLE ds_unified_attachment_vision_results (
  file_id TEXT NOT NULL REFERENCES chat_history_files(id) ON DELETE CASCADE,
  question_hash TEXT NOT NULL CHECK(length(question_hash)=64 AND question_hash NOT GLOB '*[^0-9a-f]*'),
  parser_revision INTEGER NOT NULL CHECK(parser_revision=1),
  key_version INTEGER NOT NULL CHECK(key_version>0),
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  ciphertext BLOB NOT NULL CHECK(length(ciphertext) BETWEEN 17 AND 196624),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(file_id,question_hash,parser_revision)
) STRICT;
INSERT INTO ds_unified_attachment_vision_results SELECT * FROM ds_unified_attachment_vision_results_next;
DROP TABLE ds_unified_attachment_vision_results_next;
CREATE TRIGGER ds_unified_attachment_source_clear_vision AFTER DELETE ON ds_unified_attachment_sources BEGIN
  DELETE FROM ds_unified_attachment_vision_results WHERE file_id=OLD.file_id;
END;
CREATE TRIGGER ds_unified_attachment_state_clear_vision AFTER UPDATE OF state ON chat_history_files
WHEN NEW.state NOT IN ('ready','processing') BEGIN
  DELETE FROM ds_unified_attachment_vision_results WHERE file_id=NEW.id;
END;

CREATE TRIGGER ds_unified_attachment_vision_authorize BEFORE INSERT ON ds_unified_attachment_vision_results
WHEN NOT EXISTS (
  SELECT 1 FROM chat_history_files f
  JOIN conversations c ON c.id=f.conversation_id
  WHERE f.id=NEW.file_id AND f.state='ready' AND f.user_id=c.user_id
    AND ((EXISTS (SELECT 1 FROM ds_unified_attachment_sources s JOIN chat_file_uploads u ON u.id=s.upload_id
      WHERE s.file_id=f.id AND u.state='complete' AND u.result_file_id=f.id AND u.reserved_bytes>0
        AND u.user_id=f.user_id AND u.conversation_id=c.id AND u.expires_at=f.expires_at))
      OR EXISTS (SELECT 1 FROM ds_library_attachment_links l JOIN ds_library_files d ON d.id=l.file_id
        WHERE l.attachment_id=f.id AND d.user_id=f.user_id AND d.state='ready'))
    AND NEW.expires_at=f.expires_at AND f.expires_at>unixepoch()
    AND c.deleted_at IS NULL AND c.archived_at IS NULL
) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE');
END;

DROP TRIGGER chat_history_attempt_files_authorize;
CREATE TABLE chat_history_attempt_files_next AS SELECT * FROM chat_history_attempt_files;
DROP TABLE chat_history_attempt_files;
CREATE TABLE chat_history_attempt_files (
  attempt_id TEXT NOT NULL REFERENCES chat_history_attempts(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES chat_history_files(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position>0),
  PRIMARY KEY(attempt_id,position),
  UNIQUE(attempt_id,file_id)
) STRICT;
INSERT INTO chat_history_attempt_files SELECT * FROM chat_history_attempt_files_next;
DROP TABLE chat_history_attempt_files_next;
CREATE INDEX chat_history_attempt_files_reference ON chat_history_attempt_files(file_id,attempt_id);
CREATE TRIGGER ds_library_attempt_file_authorize BEFORE INSERT ON chat_history_attempt_files
WHEN EXISTS (
  SELECT 1 FROM ds_library_attachment_links l JOIN ds_library_files f ON f.id=l.file_id
  WHERE l.attachment_id=NEW.file_id AND f.state<>'ready'
) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE');
END;

CREATE TRIGGER chat_history_attempt_files_authorize BEFORE INSERT ON chat_history_attempt_files BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE') WHERE NOT EXISTS (
    SELECT 1 FROM chat_history_files f JOIN chat_history_attempts a ON a.id=NEW.attempt_id
    JOIN ds_generation_events e ON e.id=a.id
    JOIN conversations c ON c.id=a.conversation_id
    WHERE f.id=NEW.file_id AND f.conversation_id=c.id AND f.user_id=c.user_id AND f.user_id=e.user_id
      AND f.state='ready' AND f.expires_at>unixepoch()
      AND e.outcome='started' AND a.state='pending' AND c.deleted_at IS NULL AND c.archived_at IS NULL
      AND ((f.model_id='ds-platform-tools-v1' AND f.adapter='deepseek_pro_text' AND f.credential_revision=1
          AND ((f.kind='image' AND EXISTS (
            SELECT 1 FROM ds_unified_attachment_sources s JOIN chat_file_uploads u ON u.id=s.upload_id
            WHERE s.file_id=f.id AND u.state='complete' AND u.result_file_id=f.id AND u.reserved_bytes>0
              AND u.user_id=f.user_id AND u.conversation_id=f.conversation_id AND u.expires_at=f.expires_at))
          OR (f.kind='image' AND EXISTS (SELECT 1 FROM ds_library_attachment_links l JOIN ds_library_files d ON d.id=l.file_id
            WHERE l.attachment_id=f.id AND d.user_id=f.user_id AND d.state='ready'))
          OR EXISTS (SELECT 1 FROM ds_unified_attachment_results r
            WHERE r.file_id=f.id AND r.parser_revision=1 AND r.expires_at=f.expires_at
              AND ((f.kind='document' AND r.mode='ocr')
                OR (f.kind IN ('text','spreadsheet') AND r.mode IN ('local_text','spreadsheet'))))))
        OR (f.model_id<>'ds-platform-tools-v1' AND f.model_id=e.model_id AND f.credential_revision=e.credential_revision
          AND (
            (f.adapter='deepseek_flash' AND e.provider='deepseek' AND e.external_model_id='deepseek-flash')
            OR (f.adapter='gemini_files' AND e.provider='google'
              AND e.external_model_id IN ('gemini-3.1-flash-lite','models/gemini-3.1-flash-lite')
              AND f.format IN ('pdf','png','jpg','jpeg','webp'))
            OR (f.adapter='deepseek_pro_text' AND e.provider='deepseek' AND e.external_model_id='deepseek-v4-pro'
              AND EXISTS (SELECT 1 FROM chat_history_file_text t WHERE t.file_id=f.id AND t.expires_at>unixepoch()
                AND (f.format IN ('txt','md','csv') OR (t.parser_revision=2 AND f.format IN ('pdf','docx','xlsx','pptx')))))
          )))
  );
END;
