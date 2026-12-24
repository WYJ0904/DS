-- Keep encrypted reusable source material within the D1 row envelope.
-- Retention remains subject to freshness and account/privacy deletion.
DROP TRIGGER ds_unified_web_results_conversation_trash;
DROP TRIGGER ds_unified_web_results_account_merge;

CREATE TABLE ds_unified_web_results_copy AS SELECT * FROM ds_unified_web_results;
DROP TABLE ds_unified_web_results;

CREATE TABLE ds_unified_web_results (
  user_id TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL REFERENCES chat_history_attempts(id) ON DELETE CASCADE,
  operation TEXT NOT NULL CHECK(operation IN ('search','read')),
  input_digest TEXT NOT NULL CHECK(length(input_digest)=64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  ciphertext BLOB NOT NULL CHECK(length(ciphertext) BETWEEN 17 AND 1980000),
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
  PRIMARY KEY(user_id,conversation_id,branch_id,message_id,operation,input_digest),
  FOREIGN KEY (conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id,message_id) REFERENCES chat_messages(conversation_id,id) ON DELETE CASCADE
) STRICT;
INSERT INTO ds_unified_web_results
SELECT * FROM ds_unified_web_results_copy;
DROP TABLE ds_unified_web_results_copy;

CREATE INDEX ds_unified_web_results_expiry ON ds_unified_web_results(expires_at);
CREATE INDEX ds_unified_web_results_attempt ON ds_unified_web_results(attempt_id);
CREATE INDEX ds_unified_web_results_conversation ON ds_unified_web_results(conversation_id,expires_at);
CREATE INDEX ds_unified_web_results_branch ON ds_unified_web_results(conversation_id,branch_id);
CREATE INDEX ds_unified_web_results_message ON ds_unified_web_results(conversation_id,message_id);

CREATE TRIGGER ds_unified_web_results_retention AFTER INSERT ON ds_unified_web_results BEGIN
  DELETE FROM ds_unified_web_results WHERE rowid IN (
    SELECT rowid FROM ds_unified_web_results WHERE expires_at<=unixepoch() ORDER BY expires_at,rowid LIMIT 32
  );
END;

CREATE TRIGGER ds_unified_web_results_conversation_trash AFTER UPDATE OF deleted_at ON conversations
WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL BEGIN
  DELETE FROM ds_unified_web_results WHERE conversation_id=NEW.id;
END;

CREATE TRIGGER ds_unified_web_results_account_merge AFTER UPDATE OF state ON ds_account_merges
WHEN NEW.state='COMMITTED' AND OLD.state<>'COMMITTED' BEGIN
  DELETE FROM ds_unified_web_results WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
  );
END;
