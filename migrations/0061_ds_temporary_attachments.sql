CREATE TABLE ds_temporary_attachment_scopes (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX ds_temporary_attachment_expiry ON ds_temporary_attachment_scopes(expires_at);

CREATE TRIGGER ds_temporary_attachment_no_history_message BEFORE INSERT ON chat_messages
WHEN EXISTS (SELECT 1 FROM ds_temporary_attachment_scopes WHERE conversation_id=NEW.conversation_id) BEGIN
  SELECT RAISE(ABORT,'DS_TEMPORARY_SCOPE_NO_HISTORY');
END;

CREATE TRIGGER ds_temporary_attachment_no_history_attempt BEFORE INSERT ON chat_history_attempts
WHEN EXISTS (SELECT 1 FROM ds_temporary_attachment_scopes WHERE conversation_id=NEW.conversation_id) BEGIN
  SELECT RAISE(ABORT,'DS_TEMPORARY_SCOPE_NO_HISTORY');
END;

CREATE TRIGGER ds_temporary_attachment_no_library BEFORE INSERT ON ds_library_attachment_links
WHEN EXISTS (
  SELECT 1 FROM chat_history_files f JOIN ds_temporary_attachment_scopes s ON s.conversation_id=f.conversation_id
  WHERE f.id=NEW.attachment_id
) BEGIN
  SELECT RAISE(ABORT,'DS_TEMPORARY_SCOPE_NO_LIBRARY');
END;
