-- Preserve existing encrypted attachments and their parser revision.
DROP TRIGGER chat_history_file_text_authorize;
DROP TRIGGER chat_history_file_text_clear;
DROP TRIGGER chat_history_attempt_files_authorize;

CREATE TABLE chat_history_file_text_next (
  file_id TEXT PRIMARY KEY REFERENCES chat_history_files(id) ON DELETE CASCADE,
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  ciphertext BLOB NOT NULL CHECK(length(ciphertext) BETWEEN 17 AND CASE parser_revision WHEN 1 THEN 8208 ELSE 65552 END),
  expires_at INTEGER NOT NULL,
  parser_revision INTEGER NOT NULL DEFAULT 1 CHECK(parser_revision IN (1,2))
) STRICT;
INSERT INTO chat_history_file_text_next(file_id,nonce,ciphertext,expires_at)
  SELECT file_id,nonce,ciphertext,expires_at FROM chat_history_file_text;
DROP TABLE chat_history_file_text;
ALTER TABLE chat_history_file_text_next RENAME TO chat_history_file_text;
CREATE INDEX chat_history_file_text_expiry ON chat_history_file_text(expires_at,file_id);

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
