CREATE TABLE chat_history_files (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  model_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK(credential_revision>=1),
  content_hash TEXT NOT NULL CHECK(length(content_hash)=43),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  kind TEXT NOT NULL CHECK(kind IN ('document','spreadsheet','text','image')),
  format TEXT NOT NULL CHECK(format IN ('pdf','doc','docx','ppt','pptx','xls','xlsx','txt','md','csv','png','jpg','jpeg','webp','gif')),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 4194304),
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
  CHECK(state<>'ready' OR (provider_id IS NOT NULL AND dispatched_at IS NOT NULL))
) STRICT;

CREATE INDEX chat_history_files_conversation ON chat_history_files(conversation_id,created_at DESC,id DESC);
CREATE INDEX chat_history_files_user_window ON chat_history_files(user_id,created_at);
CREATE UNIQUE INDEX chat_history_files_active_content ON chat_history_files(conversation_id,model_id,credential_revision,content_hash)
  WHERE state IN ('processing','ready','unknown','delete_pending');

CREATE TABLE chat_history_attempt_files (
  attempt_id TEXT NOT NULL REFERENCES chat_history_attempts(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES chat_history_files(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 3),
  PRIMARY KEY(attempt_id,position),
  UNIQUE(attempt_id,file_id)
) STRICT;
CREATE INDEX chat_history_attempt_files_reference ON chat_history_attempt_files(file_id,attempt_id);

CREATE TABLE chat_history_file_purge_intents (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>=1)
) STRICT;

CREATE TRIGGER chat_history_attempt_files_authorize BEFORE INSERT ON chat_history_attempt_files BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE') WHERE NOT EXISTS (
    SELECT 1 FROM chat_history_files f JOIN chat_history_attempts a ON a.id=NEW.attempt_id
    JOIN ds_generation_events e ON e.id=a.id
    JOIN conversations c ON c.id=a.conversation_id
    WHERE f.id=NEW.file_id AND f.conversation_id=c.id AND f.user_id=c.user_id AND f.user_id=e.user_id
      AND e.provider='deepseek' AND e.external_model_id='deepseek-flash' AND f.model_id=e.model_id
      AND f.credential_revision=e.credential_revision AND f.state='ready' AND f.expires_at>unixepoch()
      AND e.outcome='started' AND a.state='pending' AND c.deleted_at IS NULL AND c.archived_at IS NULL
  );
END;

-- Last line of defense if a new caller tries to purge a conversation with an
-- unresolved provider deletion. The normal purge route checks and reports it first.
CREATE TRIGGER chat_history_files_purge_guard BEFORE DELETE ON conversations BEGIN
  SELECT RAISE(ABORT,'DS_FILE_DELETE_PENDING') WHERE EXISTS (
    SELECT 1 FROM chat_history_files f WHERE f.conversation_id=OLD.id AND (f.expiry_unverified=1 OR f.expires_at>unixepoch())
      AND f.state IN ('processing','ready','unknown','delete_pending')
  );
END;

CREATE TRIGGER chat_history_files_restore_guard BEFORE UPDATE OF deleted_at ON conversations
WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL BEGIN
  SELECT RAISE(ABORT,'DS_FILE_DELETE_PENDING') WHERE EXISTS (
    SELECT 1 FROM chat_history_file_purge_intents intent WHERE intent.conversation_id=OLD.id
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
