CREATE TABLE ds_conversation_memory_settings (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
) STRICT;

CREATE TABLE ds_conversation_memories (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('story','event','person','relationship','project','agreement','task','fact')),
  content TEXT CHECK (content IS NULL OR length(CAST(content AS BLOB)) BETWEEN 1 AND 512),
  event_at TEXT,
  source_type TEXT NOT NULL CHECK (source_type IN ('manual','explicit')),
  source_message_id TEXT,
  source_attempt_id TEXT,
  source_history_revision INTEGER NOT NULL CHECK (source_history_revision > 0),
  user_confirmed INTEGER NOT NULL DEFAULT 1 CHECK (user_confirmed IN (0,1)),
  authorized INTEGER NOT NULL DEFAULT 1 CHECK (authorized IN (0,1)),
  confidence TEXT NOT NULL DEFAULT 'user_confirmed' CHECK (confidence = 'user_confirmed'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT,
  FOREIGN KEY (conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE,
  CHECK (source_attempt_id IS NULL OR source_message_id IS NOT NULL),
  CHECK ((content IS NULL) = (deleted_at IS NOT NULL))
) STRICT;
CREATE INDEX ds_conversation_memories_scope ON ds_conversation_memories(conversation_id,branch_id,user_id,updated_at DESC,id)
  WHERE deleted_at IS NULL;
CREATE INDEX ds_conversation_memories_source ON ds_conversation_memories(conversation_id,source_message_id,source_attempt_id)
  WHERE deleted_at IS NULL AND source_message_id IS NOT NULL;

CREATE TABLE ds_conversation_memory_summaries (
  conversation_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  history_revision INTEGER NOT NULL CHECK (history_revision > 0),
  memory_revision INTEGER NOT NULL CHECK (memory_revision >= 0),
  coverage_json TEXT NOT NULL CHECK (json_valid(coverage_json)),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json)='array'),
  content TEXT NOT NULL CHECK (length(CAST(content AS BLOB)) <= 2048),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (conversation_id,branch_id,revision),
  FOREIGN KEY (conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE
) STRICT;

CREATE TABLE ds_conversation_memory_clear_tokens (
  token_digest TEXT PRIMARY KEY CHECK (length(token_digest) = 43),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL,
  session_digest TEXT NOT NULL REFERENCES ds_sessions(token_digest) ON DELETE CASCADE,
  history_revision INTEGER NOT NULL,
  memory_revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  claim TEXT
) STRICT;
CREATE INDEX ds_conversation_memory_clear_scope ON ds_conversation_memory_clear_tokens(conversation_id,session_digest);

CREATE TRIGGER ds_conversation_memory_insert_revision AFTER INSERT ON ds_conversation_memories BEGIN
  INSERT INTO ds_conversation_memory_settings(conversation_id,user_id)
    VALUES(NEW.conversation_id,NEW.user_id) ON CONFLICT(conversation_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER ds_conversation_memory_update_revision AFTER UPDATE ON ds_conversation_memories BEGIN
  UPDATE ds_conversation_memory_settings SET revision=revision+1
    WHERE conversation_id=NEW.conversation_id AND user_id=NEW.user_id;
END;

-- Private memory does not follow a conversation whose ownership was transferred.
CREATE TRIGGER ds_conversation_memory_owner_changed AFTER UPDATE OF user_id ON conversations
WHEN OLD.user_id <> NEW.user_id BEGIN
  DELETE FROM ds_conversation_memory_clear_tokens WHERE conversation_id=OLD.id;
  DELETE FROM ds_conversation_memory_summaries WHERE conversation_id=OLD.id;
  DELETE FROM ds_conversation_memories WHERE conversation_id=OLD.id;
  DELETE FROM ds_conversation_memory_settings WHERE conversation_id=OLD.id;
END;

-- Keep a bounded revision history for the owner until the conversation is cleared or purged.
CREATE TRIGGER ds_conversation_memory_summary_retention AFTER INSERT ON ds_conversation_memory_summaries BEGIN
  DELETE FROM ds_conversation_memory_summaries
    WHERE conversation_id=NEW.conversation_id AND branch_id=NEW.branch_id AND revision<=NEW.revision-3;
END;

CREATE TRIGGER ds_conversation_memory_merge_privacy AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  UPDATE ds_conversation_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE authorized=1 AND deleted_at IS NULL AND user_id IN (
      SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
    );
  UPDATE ds_conversation_memory_settings SET enabled=0,revision=revision+1 WHERE enabled=1 AND user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
  );
  DELETE FROM ds_conversation_memory_summaries WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
  );
  DELETE FROM ds_conversation_memory_clear_tokens WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id
  );
END;

CREATE TRIGGER ds_conversation_memory_account_closed AFTER INSERT ON ds_admin_events
WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_conversation_memory_clear_tokens WHERE user_id=NEW.user_id;
  DELETE FROM ds_conversation_memory_summaries WHERE user_id=NEW.user_id;
  DELETE FROM ds_conversation_memories WHERE user_id=NEW.user_id;
  DELETE FROM ds_conversation_memory_settings WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER ds_conversation_memory_session_revoked AFTER UPDATE OF revoked_at ON ds_sessions
WHEN NEW.revoked_at IS NOT NULL BEGIN
  DELETE FROM ds_conversation_memory_clear_tokens WHERE session_digest=NEW.token_digest;
END;
