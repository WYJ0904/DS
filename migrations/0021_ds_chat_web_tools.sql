-- Public tool evidence follows the exact Attempt across branch views.
CREATE TABLE chat_history_web_evidence (
  attempt_id TEXT PRIMARY KEY REFERENCES chat_history_attempts(id) ON DELETE CASCADE,
  requested_mode TEXT NOT NULL CHECK(requested_mode IN ('search','read','search_and_read')),
  context_omitted INTEGER NOT NULL CHECK(context_omitted IN (0,1)),
  public_json TEXT CHECK(json_valid(public_json) AND json_type(public_json)='object'
    AND octet_length(public_json)<=262144)
) STRICT;

CREATE TRIGGER chat_history_web_evidence_finalize BEFORE UPDATE OF state ON chat_history_attempts
WHEN NEW.state IN ('done','length') AND EXISTS (
  SELECT 1 FROM chat_history_web_evidence we WHERE we.attempt_id=NEW.id AND we.public_json IS NULL
) BEGIN
  SELECT RAISE(ABORT,'tool evidence must be saved before finalizing the attempt');
END;

-- Replay is selected only for an authorized branch, owner, model and credential.
CREATE TABLE chat_history_web_replay (
  attempt_id TEXT PRIMARY KEY REFERENCES chat_history_attempts(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  model_id TEXT NOT NULL,
  external_id TEXT NOT NULL CHECK(external_id='deepseek-flash'),
  credential_revision INTEGER NOT NULL CHECK(credential_revision>=1),
  ciphertext BLOB NOT NULL CHECK(length(ciphertext) BETWEEN 17 AND 131088),
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX chat_history_web_replay_expiry ON chat_history_web_replay(expires_at,attempt_id);
CREATE INDEX chat_history_web_replay_conversation ON chat_history_web_replay(conversation_id,expires_at DESC,attempt_id DESC);

CREATE TRIGGER chat_history_web_replay_retention AFTER INSERT ON chat_history_web_replay BEGIN
  DELETE FROM chat_history_web_replay WHERE attempt_id IN (
    SELECT attempt_id FROM chat_history_web_replay WHERE expires_at<=unixepoch()
    ORDER BY expires_at,attempt_id LIMIT 32
  );
  DELETE FROM chat_history_web_replay WHERE attempt_id IN (
    SELECT attempt_id FROM chat_history_web_replay WHERE conversation_id=NEW.conversation_id
    ORDER BY expires_at DESC,attempt_id DESC LIMIT -1 OFFSET 8
  );
END;

CREATE TRIGGER chat_history_web_replay_delete AFTER UPDATE OF deleted_at ON conversations
WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL BEGIN
  DELETE FROM chat_history_web_replay WHERE conversation_id=NEW.id;
END;

CREATE TRIGGER chat_history_web_replay_merge AFTER UPDATE OF state ON ds_account_merges
WHEN NEW.state='COMMITTED' AND OLD.state<>'COMMITTED' BEGIN
  DELETE FROM chat_history_web_replay WHERE conversation_id IN (
    SELECT c.id FROM conversations c JOIN ds_account_merge_members m ON m.user_id=c.user_id
    WHERE m.merge_id=NEW.id AND m.user_id<>NEW.keep_user_id
  );
END;
