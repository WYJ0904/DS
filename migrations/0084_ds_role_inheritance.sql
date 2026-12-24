-- Authorizations and review copies for explicitly selected imported chats.
-- Source metadata is separate from the original DeepSeek export and from canonical memories.
CREATE TABLE ds_role_inheritance_runs (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_digest TEXT NOT NULL,
  selection_digest TEXT NOT NULL CHECK(length(selection_digest)=43),
  source_count INTEGER NOT NULL CHECK(source_count BETWEEN 1 AND 3),
  target_role_id TEXT,
  target_revision INTEGER,
  target_version INTEGER,
  result_role_id TEXT,
  result_revision INTEGER,
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK(status IN ('ready','running','review','failed','cancelled','confirmed','revoked','undone')),
  suggestions_json TEXT CHECK(suggestions_json IS NULL OR json_type(suggestions_json)='array'),
  applied_json TEXT CHECK(applied_json IS NULL OR json_type(applied_json)='array'),
  confirmation_digest TEXT CHECK(confirmation_digest IS NULL OR length(confirmation_digest)=43),
  lease TEXT,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 4),
  dispatched_at INTEGER,
  usage_id TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE(user_id,selection_digest),
  CHECK((target_role_id IS NULL)=(target_revision IS NULL) AND (target_revision IS NULL)=(target_version IS NULL)),
  CHECK((status='running')=(lease IS NOT NULL AND lease_until IS NOT NULL))
) STRICT;

CREATE INDEX ds_role_inheritance_owner_recent ON ds_role_inheritance_runs(user_id,updated_at DESC,id);
CREATE INDEX ds_role_inheritance_dispatches ON ds_role_inheritance_runs(user_id,dispatched_at) WHERE dispatched_at IS NOT NULL;
CREATE INDEX ds_role_inheritance_expiry ON ds_role_inheritance_runs(expires_at)
  WHERE status IN ('ready','running','review','failed');

CREATE TABLE ds_role_inheritance_sources (
  run_id TEXT NOT NULL REFERENCES ds_role_inheritance_runs(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES ds_deepseek_source_sessions(conversation_id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL,
  import_revision INTEGER NOT NULL CHECK(import_revision>=0),
  PRIMARY KEY(run_id,conversation_id),
  FOREIGN KEY(conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE
) STRICT;

CREATE INDEX ds_role_inheritance_source_lookup ON ds_role_inheritance_sources(conversation_id);

-- Deleting or detaching a source invalidates unpublished suggestions. For a
-- confirmed run keep immutable role history and the independent undo receipt.
CREATE TRIGGER ds_role_inheritance_source_removed BEFORE DELETE ON ds_role_inheritance_sources BEGIN
  UPDATE ds_role_inheritance_runs SET
    status=CASE WHEN status IN ('confirmed','undone') THEN status ELSE 'revoked' END,
    suggestions_json=NULL,lease=NULL,lease_until=NULL,
    applied_json=CASE WHEN applied_json IS NULL THEN NULL ELSE (
      SELECT json_group_array(json_remove(value,'$.source'))
      FROM json_each(applied_json)
    ) END,
    updated_at=unixepoch()
  WHERE id=OLD.run_id;
END;

CREATE TRIGGER ds_role_inheritance_conversation_hidden AFTER UPDATE OF deleted_at,archived_at,user_id,active_branch_id ON conversations
WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL) OR
  (NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL) OR NEW.user_id<>OLD.user_id OR NEW.active_branch_id IS NOT OLD.active_branch_id
BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,updated_at=unixepoch()
  WHERE status IN ('ready','running','review','failed') AND id IN (
    SELECT run_id FROM ds_role_inheritance_sources WHERE conversation_id=OLD.id
  );
END;

CREATE TRIGGER ds_role_inheritance_import_changed AFTER UPDATE OF revision ON ds_deepseek_source_sessions
WHEN NEW.revision<>OLD.revision BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,updated_at=unixepoch()
  WHERE status IN ('ready','running','review','failed') AND id IN (
    SELECT run_id FROM ds_role_inheritance_sources WHERE conversation_id=OLD.conversation_id
      AND import_revision<>NEW.revision
  );
END;

CREATE TRIGGER ds_role_inheritance_role_inactive AFTER UPDATE OF status ON ds_roles
WHEN NEW.status<>OLD.status AND NEW.status<>'active' BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,updated_at=unixepoch()
  WHERE user_id=OLD.user_id AND target_role_id=OLD.id AND status IN ('ready','running','review','failed');
END;

CREATE TRIGGER ds_role_inheritance_session_revoked AFTER UPDATE OF revoked_at ON ds_sessions
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,updated_at=unixepoch()
  WHERE user_id=OLD.user_id AND session_digest=OLD.token_digest AND status IN ('ready','running','review','failed');
END;

CREATE TRIGGER ds_role_inheritance_session_removed AFTER DELETE ON ds_sessions BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,updated_at=unixepoch()
  WHERE user_id=OLD.user_id AND session_digest=OLD.token_digest AND status IN ('ready','running','review','failed');
END;

CREATE TRIGGER ds_role_inheritance_accounts_merged AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  DELETE FROM ds_role_inheritance_runs WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id
  );
END;

CREATE TRIGGER ds_role_inheritance_account_removed AFTER INSERT ON ds_admin_events
WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_role_inheritance_runs WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER ds_role_inheritance_privacy_boundary_insert AFTER INSERT ON ds_history_retrieval_boundaries BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,
    error_code='INHERITANCE_MEMORY_DISABLED',updated_at=unixepoch()
  WHERE user_id=NEW.user_id AND status IN ('ready','running','review','failed') AND (
    NEW.scope='profile' OR (NEW.scope='role' AND target_role_id=NEW.scope_key)
    OR id IN (SELECT s.run_id FROM ds_role_inheritance_sources s JOIN conversations c ON c.id=s.conversation_id
      WHERE c.user_id=NEW.user_id AND ((NEW.scope='conversation' AND c.id=NEW.scope_key)
        OR (NEW.scope='role' AND coalesce(c.role_ref,c.role_key,'general')=NEW.scope_key)))
  );
END;

CREATE TRIGGER ds_role_inheritance_privacy_boundary_update AFTER UPDATE OF through ON ds_history_retrieval_boundaries
WHEN NEW.through>OLD.through BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,
    error_code='INHERITANCE_MEMORY_DISABLED',updated_at=unixepoch()
  WHERE user_id=NEW.user_id AND status IN ('ready','running','review','failed') AND (
    NEW.scope='profile' OR (NEW.scope='role' AND target_role_id=NEW.scope_key)
    OR id IN (SELECT s.run_id FROM ds_role_inheritance_sources s JOIN conversations c ON c.id=s.conversation_id
      WHERE c.user_id=NEW.user_id AND ((NEW.scope='conversation' AND c.id=NEW.scope_key)
        OR (NEW.scope='role' AND coalesce(c.role_ref,c.role_key,'general')=NEW.scope_key)))
  );
END;
