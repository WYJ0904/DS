-- Images retain the existing encrypted R2 chunks for the original staging
-- lifetime. This table contains identifiers only, never raw source bytes.
CREATE TABLE ds_unified_attachment_sources (
  file_id TEXT PRIMARY KEY REFERENCES chat_history_files(id) ON DELETE CASCADE,
  upload_id TEXT NOT NULL UNIQUE REFERENCES chat_file_uploads(id) ON DELETE CASCADE,
  CHECK(file_id=upload_id)
) STRICT;

CREATE TRIGGER ds_unified_attachment_source_authorize BEFORE INSERT ON ds_unified_attachment_sources
WHEN NOT EXISTS (
  SELECT 1 FROM chat_history_files f JOIN chat_file_uploads u ON u.id=NEW.upload_id
  JOIN conversations c ON c.id=f.conversation_id
  WHERE f.id=NEW.file_id AND f.user_id=c.user_id AND u.user_id=f.user_id AND u.conversation_id=c.id
    AND f.model_id='ds-platform-tools-v1' AND f.kind='image' AND f.state='processing'
    AND f.dispatched_at IS NOT NULL AND u.state='processing' AND u.lease_until>unixepoch()
    AND u.received_bytes=u.bytes AND u.reserved_bytes>0 AND u.expires_at>unixepoch()
    AND c.deleted_at IS NULL AND c.archived_at IS NULL
) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE');
END;

CREATE TABLE ds_unified_attachment_vision_results (
  file_id TEXT NOT NULL REFERENCES ds_unified_attachment_sources(file_id) ON DELETE CASCADE,
  question_hash TEXT NOT NULL CHECK(length(question_hash)=64 AND question_hash NOT GLOB '*[^0-9a-f]*'),
  parser_revision INTEGER NOT NULL CHECK(parser_revision=1),
  key_version INTEGER NOT NULL CHECK(key_version>0),
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  ciphertext BLOB NOT NULL CHECK(length(ciphertext) BETWEEN 17 AND 196624),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(file_id,question_hash,parser_revision)
) STRICT;

CREATE TRIGGER ds_unified_attachment_vision_authorize BEFORE INSERT ON ds_unified_attachment_vision_results
WHEN NOT EXISTS (
  SELECT 1 FROM ds_unified_attachment_sources s JOIN chat_history_files f ON f.id=s.file_id
  JOIN chat_file_uploads u ON u.id=s.upload_id JOIN conversations c ON c.id=f.conversation_id
  WHERE f.id=NEW.file_id AND f.state='ready' AND f.user_id=c.user_id AND u.user_id=f.user_id AND u.conversation_id=c.id
    AND u.state='complete' AND u.result_file_id=f.id AND u.reserved_bytes>0
    AND NEW.expires_at=f.expires_at AND f.expires_at=u.expires_at AND f.expires_at>unixepoch()
    AND c.deleted_at IS NULL AND c.archived_at IS NULL
) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE');
END;

CREATE TRIGGER ds_unified_attachment_source_clear AFTER UPDATE OF state ON chat_history_files
WHEN NEW.state NOT IN ('ready','processing') BEGIN
  DELETE FROM ds_unified_attachment_sources WHERE file_id=NEW.id;
END;

-- Existing renditions keep their original storage shape. New sizeable
-- renditions use independently authenticated pieces, bounded per file.
ALTER TABLE ds_unified_attachment_results ADD COLUMN part_count INTEGER NOT NULL DEFAULT 0 CHECK(part_count BETWEEN 0 AND 12);
CREATE TABLE ds_unified_attachment_result_parts (
  file_id TEXT NOT NULL REFERENCES ds_unified_attachment_results(file_id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK(part BETWEEN 1 AND 12),
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  ciphertext BLOB NOT NULL CHECK(length(ciphertext) BETWEEN 17 AND 16400),
  PRIMARY KEY(file_id,part)
) STRICT;

DROP TRIGGER chat_history_attempt_files_authorize;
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
