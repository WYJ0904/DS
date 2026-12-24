CREATE TABLE ds_history_retrieval_settings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_ref TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'off' CHECK(mode IN ('off','conversation','role')),
  revision INTEGER NOT NULL CHECK(revision>0),
  PRIMARY KEY(user_id,role_ref)
) STRICT;

-- Keep a privacy boundary without retaining erased memory text in another table.
CREATE TABLE ds_history_retrieval_boundaries (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN ('profile','role','conversation')),
  scope_key TEXT NOT NULL,
  through TEXT NOT NULL,
  PRIMARY KEY(user_id,scope,scope_key)
) STRICT;

CREATE TRIGGER ds_history_retrieval_profile_privacy AFTER UPDATE OF deleted_at,authorized ON ds_profile_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'profile','',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_profile_recall_off AFTER UPDATE OF enabled ON ds_profile_memory_settings
WHEN OLD.enabled=1 AND NEW.enabled=0 BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'profile','',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_role_privacy AFTER UPDATE OF deleted_at,authorized ON ds_role_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'role',OLD.role_ref,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_role_clear AFTER DELETE ON ds_role_memories
WHEN OLD.deleted_at IS NULL AND EXISTS (
  SELECT 1 FROM ds_role_memory_clear_tokens WHERE user_id=OLD.user_id AND role_ref=OLD.role_ref
    AND consumed=1 AND expires_at>=unixepoch()
) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'role',OLD.role_ref,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_role_recall_off AFTER UPDATE OF enabled ON ds_role_memory_settings
WHEN OLD.enabled=1 AND NEW.enabled=0 BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'role',OLD.role_ref,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_conversation_privacy AFTER UPDATE OF deleted_at,authorized ON ds_conversation_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'conversation',OLD.conversation_id,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_conversation_clear AFTER DELETE ON ds_conversation_memories
WHEN OLD.deleted_at IS NULL AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=OLD.conversation_id AND c.user_id=OLD.user_id)
  AND EXISTS(SELECT 1 FROM users WHERE id=OLD.user_id) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'conversation',OLD.conversation_id,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_conversation_recall_off AFTER UPDATE OF enabled ON ds_conversation_memory_settings
WHEN OLD.enabled=1 AND NEW.enabled=0 BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'conversation',OLD.conversation_id,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_conversation_boundary_purge AFTER DELETE ON conversations BEGIN
  DELETE FROM ds_history_retrieval_boundaries WHERE user_id=OLD.user_id AND scope='conversation' AND scope_key=OLD.id;
END;

CREATE TRIGGER ds_history_retrieval_role_removed AFTER UPDATE OF status ON ds_roles
WHEN NEW.status='deleted' BEGIN
  DELETE FROM ds_history_retrieval_settings WHERE user_id=NEW.user_id AND role_ref=NEW.id;
END;

CREATE TRIGGER ds_history_retrieval_role_purged AFTER DELETE ON ds_roles BEGIN
  DELETE FROM ds_history_retrieval_settings WHERE user_id=OLD.user_id AND role_ref=OLD.id;
END;

CREATE TRIGGER ds_history_retrieval_merge AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  DELETE FROM ds_history_retrieval_settings WHERE user_id IN
    (SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id);
END;

CREATE TRIGGER ds_history_retrieval_account_closed AFTER INSERT ON ds_admin_events
WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_history_retrieval_settings WHERE user_id=NEW.user_id;
  DELETE FROM ds_history_retrieval_boundaries WHERE user_id=NEW.user_id;
END;

CREATE INDEX ds_history_retrieval_old_profile_deletions ON ds_profile_memories(user_id,deleted_at DESC)
  WHERE deleted_at IS NOT NULL;
CREATE INDEX ds_history_retrieval_old_role_deletions ON ds_role_memories(user_id,role_ref,deleted_at DESC)
  WHERE deleted_at IS NOT NULL;
CREATE INDEX ds_history_retrieval_old_conversation_deletions ON ds_conversation_memories(user_id,conversation_id,deleted_at DESC)
  WHERE deleted_at IS NOT NULL;

CREATE TABLE ds_history_retrieval_runs (
  attempt_id TEXT PRIMARY KEY REFERENCES chat_history_attempts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('conversation','role')),
  outcome TEXT NOT NULL CHECK(outcome IN ('matched','no_match')),
  context_bytes INTEGER NOT NULL CHECK(context_bytes BETWEEN 1 AND 1800)
) STRICT;

CREATE TABLE ds_history_retrieval_references (
  attempt_id TEXT NOT NULL REFERENCES ds_history_retrieval_runs(attempt_id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 4),
  source_conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  source_json TEXT NOT NULL CHECK(json_valid(source_json)),
  reason TEXT NOT NULL CHECK(reason IN ('phrase','terms')),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 1800),
  PRIMARY KEY(attempt_id,number)
) STRICT;
CREATE INDEX ds_history_retrieval_reference_conversation ON ds_history_retrieval_references(source_conversation_id);
