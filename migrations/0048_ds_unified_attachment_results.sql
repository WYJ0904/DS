CREATE TABLE ds_unified_attachment_results (
  file_id TEXT PRIMARY KEY REFERENCES chat_history_files(id) ON DELETE CASCADE,
  parser_revision INTEGER NOT NULL CHECK(parser_revision=1),
  mode TEXT NOT NULL CHECK(mode IN ('local_text','ocr','vision','spreadsheet')),
  key_version INTEGER NOT NULL CHECK(key_version>0),
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  ciphertext BLOB NOT NULL CHECK(length(ciphertext) BETWEEN 17 AND 196624),
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX ds_unified_attachment_results_expiry ON ds_unified_attachment_results(expires_at,file_id);

CREATE TRIGGER ds_unified_attachment_result_authorize BEFORE INSERT ON ds_unified_attachment_results
WHEN NOT EXISTS (
  SELECT 1 FROM chat_history_files f JOIN conversations c ON c.id=f.conversation_id
  WHERE f.id=NEW.file_id AND f.user_id=c.user_id AND f.model_id='ds-platform-tools-v1'
    AND f.credential_revision=1 AND f.adapter='deepseek_pro_text' AND f.state='processing'
    AND f.dispatched_at IS NOT NULL AND f.expires_at=NEW.expires_at AND f.expires_at>unixepoch()
    AND c.deleted_at IS NULL AND c.archived_at IS NULL
) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE');
END;

CREATE TRIGGER ds_unified_attachment_result_clear AFTER UPDATE OF state ON chat_history_files
WHEN NEW.model_id='ds-platform-tools-v1' AND NEW.state NOT IN ('ready','processing') BEGIN
  DELETE FROM ds_unified_attachment_results WHERE file_id=NEW.id;
END;

-- Preserve earlier provider/credential checks for opaque legacy attachments.
-- Unified rows must have a live platform rendition before a chat attempt can link to them.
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
        AND EXISTS (SELECT 1 FROM ds_unified_attachment_results r
          WHERE r.file_id=f.id AND r.parser_revision=1 AND r.expires_at=f.expires_at))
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
