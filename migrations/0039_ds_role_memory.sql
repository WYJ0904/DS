-- Role identity is stable across settings versions. Builtin references are
-- account-scoped, while custom references also carry a composite ownership FK.
CREATE UNIQUE INDEX ds_roles_memory_owner ON ds_roles(user_id,id);

CREATE TABLE ds_role_memory_settings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_ref TEXT NOT NULL CHECK(role_ref IN ('general','writing','coding') OR length(role_ref)=36),
  custom_role_id TEXT GENERATED ALWAYS AS (
    CASE WHEN role_ref NOT IN ('general','writing','coding') THEN role_ref END
  ) VIRTUAL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
  PRIMARY KEY(user_id,role_ref),
  FOREIGN KEY(user_id,custom_role_id) REFERENCES ds_roles(user_id,id) ON DELETE CASCADE
) STRICT;

CREATE TABLE ds_role_memories (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_ref TEXT NOT NULL CHECK(role_ref IN ('general','writing','coding') OR length(role_ref)=36),
  custom_role_id TEXT GENERATED ALWAYS AS (
    CASE WHEN role_ref NOT IN ('general','writing','coding') THEN role_ref END
  ) VIRTUAL,
  role_version INTEGER CHECK((custom_role_id IS NULL AND role_version IS NULL)
    OR (custom_role_id IS NOT NULL AND role_version IS NOT NULL AND role_version BETWEEN 1 AND 256)),
  category TEXT NOT NULL CHECK(category IN ('event','relationship','agreement','fact','ongoing','background')),
  content TEXT,
  content_fingerprint TEXT,
  event_at TEXT CHECK(event_at IS NULL OR
    COALESCE(length(event_at)=24 AND strftime('%Y-%m-%dT%H:%M:%fZ',event_at)=event_at,0)),
  source_type TEXT NOT NULL CHECK(source_type IN ('manual','explicit')),
  source_conversation_id TEXT,
  source_branch_id TEXT,
  source_message_id TEXT,
  user_confirmed INTEGER NOT NULL DEFAULT 1 CHECK(user_confirmed=1),
  confidence TEXT NOT NULL DEFAULT 'user_stated' CHECK(confidence='user_stated'),
  authorized INTEGER NOT NULL DEFAULT 1 CHECK(authorized IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT,
  FOREIGN KEY(user_id,custom_role_id) REFERENCES ds_roles(user_id,id) ON DELETE CASCADE,
  FOREIGN KEY(custom_role_id,role_version) REFERENCES ds_role_versions(role_id,version),
  FOREIGN KEY(user_id,source_conversation_id) REFERENCES conversations(user_id,id) ON DELETE CASCADE,
  FOREIGN KEY(source_conversation_id,source_branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE,
  FOREIGN KEY(source_branch_id,source_message_id) REFERENCES chat_history_branch_messages(branch_id,message_id) ON DELETE CASCADE,
  CHECK((source_conversation_id IS NULL AND source_branch_id IS NULL AND source_message_id IS NULL)
    OR (source_conversation_id IS NOT NULL AND source_branch_id IS NOT NULL)),
  CHECK((deleted_at IS NULL AND content IS NOT NULL AND length(CAST(content AS BLOB)) BETWEEN 1 AND 512
      AND content_fingerprint IS NOT NULL AND length(content_fingerprint)=64)
    OR (deleted_at IS NOT NULL AND content IS NULL AND content_fingerprint IS NULL AND event_at IS NULL
      AND source_conversation_id IS NULL AND authorized=0))
) STRICT;

CREATE INDEX ds_role_memories_owner ON ds_role_memories(user_id,role_ref,updated_at DESC,id DESC);
CREATE INDEX ds_role_memories_source ON ds_role_memories(source_conversation_id,source_message_id)
  WHERE source_conversation_id IS NOT NULL;
CREATE INDEX ds_role_memories_source_branch ON ds_role_memories(source_branch_id,source_message_id)
  WHERE source_branch_id IS NOT NULL;
CREATE UNIQUE INDEX ds_role_memories_content ON ds_role_memories(user_id,role_ref,content_fingerprint)
  WHERE deleted_at IS NULL;

CREATE TABLE ds_role_memory_clear_tokens (
  token_digest TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_ref TEXT NOT NULL CHECK(role_ref IN ('general','writing','coding') OR length(role_ref)=36),
  custom_role_id TEXT GENERATED ALWAYS AS (
    CASE WHEN role_ref NOT IN ('general','writing','coding') THEN role_ref END
  ) VIRTUAL,
  session_digest TEXT NOT NULL,
  settings_revision INTEGER NOT NULL CHECK(settings_revision>=0),
  expires_at INTEGER NOT NULL,
  count INTEGER NOT NULL CHECK(count BETWEEN 0 AND 100),
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1)),
  UNIQUE(user_id,role_ref),
  FOREIGN KEY(user_id,custom_role_id) REFERENCES ds_roles(user_id,id) ON DELETE CASCADE
) STRICT;

CREATE TRIGGER ds_role_memory_revision_insert AFTER INSERT ON ds_role_memories BEGIN
  INSERT INTO ds_role_memory_settings(user_id,role_ref,revision) VALUES(NEW.user_id,NEW.role_ref,1)
    ON CONFLICT(user_id,role_ref) DO UPDATE SET revision=revision+1;
END;

CREATE TRIGGER ds_role_memory_revision_update AFTER UPDATE ON ds_role_memories BEGIN
  UPDATE ds_role_memory_settings SET revision=revision+1 WHERE user_id=NEW.user_id AND role_ref=NEW.role_ref;
END;

CREATE TRIGGER ds_role_memory_revision_delete AFTER DELETE ON ds_role_memories BEGIN
  UPDATE ds_role_memory_settings SET revision=revision+1 WHERE user_id=OLD.user_id AND role_ref=OLD.role_ref;
END;

CREATE TRIGGER ds_role_memory_clear_consumed AFTER UPDATE OF consumed ON ds_role_memory_clear_tokens
WHEN OLD.consumed=0 AND NEW.consumed=1 BEGIN
  DELETE FROM ds_role_memories WHERE user_id=NEW.user_id AND role_ref=NEW.role_ref;
END;

CREATE TRIGGER ds_role_memory_role_status AFTER UPDATE OF status ON ds_roles
WHEN NEW.status<>OLD.status BEGIN
  DELETE FROM ds_role_memory_clear_tokens WHERE user_id=NEW.user_id AND role_ref=NEW.id;
  DELETE FROM ds_role_memories WHERE user_id=NEW.user_id AND role_ref=NEW.id AND NEW.status='deleted';
  DELETE FROM ds_role_memory_settings WHERE user_id=NEW.user_id AND role_ref=NEW.id AND NEW.status='deleted';
END;

-- The old branch remains readable in history. An edited source message
-- ceases to authorize its previous role memory.
CREATE TRIGGER ds_role_memory_source_invalidated AFTER INSERT ON chat_history_invalidations
WHEN NEW.kind IN ('fork','purge') BEGIN
  DELETE FROM ds_role_memories WHERE user_id=NEW.user_id AND source_conversation_id=NEW.conversation_id
    AND (NEW.kind='purge' OR source_message_id=NEW.message_id);
END;

-- Account merge consent covers the existing archive. Keep source-owned role
-- records in their original account and revoke their use after the merge.
CREATE TRIGGER ds_role_memory_merge_privacy AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  UPDATE ds_role_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE authorized=1 AND deleted_at IS NULL AND user_id IN (
      SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
    );
  UPDATE ds_role_memory_settings SET enabled=0,revision=revision+1 WHERE enabled=1 AND user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
  );
  DELETE FROM ds_role_memory_clear_tokens WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id
  );
END;

CREATE TRIGGER ds_role_memory_session_revoked AFTER UPDATE OF revoked_at ON ds_sessions
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  DELETE FROM ds_role_memory_clear_tokens WHERE user_id=OLD.user_id AND session_digest=OLD.token_digest;
END;

CREATE TRIGGER ds_role_memory_session_removed AFTER DELETE ON ds_sessions BEGIN
  DELETE FROM ds_role_memory_clear_tokens WHERE user_id=OLD.user_id AND session_digest=OLD.token_digest;
END;

CREATE TRIGGER ds_role_memory_account_closed AFTER INSERT ON ds_admin_events
WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_role_memory_clear_tokens WHERE user_id=NEW.user_id;
  DELETE FROM ds_role_memories WHERE user_id=NEW.user_id;
  DELETE FROM ds_role_memory_settings WHERE user_id=NEW.user_id;
END;
