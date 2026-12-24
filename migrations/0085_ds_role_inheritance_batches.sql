-- SQLite requires rebuilding both tables when changing this CHECK.
-- Copy the live rows before retiring the old foreign keys and recreate the privacy triggers.
PRAGMA defer_foreign_keys=ON;
DROP TRIGGER ds_role_inheritance_source_removed;
DROP TRIGGER ds_role_inheritance_conversation_hidden;
DROP TRIGGER ds_role_inheritance_import_changed;
DROP TRIGGER ds_role_inheritance_role_inactive;
DROP TRIGGER ds_role_inheritance_session_revoked;
DROP TRIGGER ds_role_inheritance_session_removed;
DROP TRIGGER ds_role_inheritance_accounts_merged;
DROP TRIGGER ds_role_inheritance_account_removed;
DROP TRIGGER ds_role_inheritance_privacy_boundary_insert;
DROP TRIGGER ds_role_inheritance_privacy_boundary_update;
ALTER TABLE ds_role_inheritance_sources RENAME TO ds_role_inheritance_sources_old;
ALTER TABLE ds_role_inheritance_runs RENAME TO ds_role_inheritance_runs_old;
-- Authorizations and review copies for explicitly selected imported chats.
-- Source metadata is separate from the original DeepSeek export and from canonical memories.
CREATE TABLE ds_role_inheritance_runs (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_digest TEXT NOT NULL,
  selection_digest TEXT NOT NULL CHECK(length(selection_digest)=43),
  source_count INTEGER NOT NULL CHECK(source_count>=1),
  target_role_id TEXT,
  target_revision INTEGER,
  target_version INTEGER,
  result_role_id TEXT,
  result_revision INTEGER,
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK(status IN ('ready','queued','running','paused','review','failed','cancelled','confirmed','revoked','undone')),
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

CREATE TABLE ds_role_inheritance_sources (
  run_id TEXT NOT NULL REFERENCES ds_role_inheritance_runs(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES ds_deepseek_source_sessions(conversation_id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL,
  import_revision INTEGER NOT NULL CHECK(import_revision>=0),
  PRIMARY KEY(run_id,conversation_id),
  FOREIGN KEY(conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE
) STRICT;


INSERT INTO ds_role_inheritance_runs SELECT * FROM ds_role_inheritance_runs_old;
INSERT INTO ds_role_inheritance_sources SELECT * FROM ds_role_inheritance_sources_old;
DROP TABLE ds_role_inheritance_sources_old;
DROP TABLE ds_role_inheritance_runs_old;

ALTER TABLE ds_role_inheritance_runs ADD COLUMN execution TEXT NOT NULL DEFAULT 'legacy' CHECK(execution IN ('legacy','batched'));
ALTER TABLE ds_role_inheritance_runs ADD COLUMN batch_count INTEGER NOT NULL DEFAULT 0 CHECK(batch_count>=0);
ALTER TABLE ds_role_inheritance_runs ADD COLUMN next_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ds_role_inheritance_runs ADD COLUMN selection_scope TEXT;
CREATE TABLE ds_role_inheritance_branch_work (
  run_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  cursor_position INTEGER NOT NULL DEFAULT 0,
  cursor_kind INTEGER NOT NULL DEFAULT 0 CHECK(cursor_kind IN (0,1)),
  cursor_offset INTEGER NOT NULL DEFAULT 0,
  processed INTEGER NOT NULL DEFAULT 0 CHECK(processed IN (0,1)),
  through_position INTEGER NOT NULL CHECK(through_position>=0),
  PRIMARY KEY(run_id,conversation_id,branch_id),
  FOREIGN KEY(run_id,conversation_id) REFERENCES ds_role_inheritance_sources(run_id,conversation_id) ON DELETE CASCADE,
  FOREIGN KEY(conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE
) STRICT;

CREATE INDEX ds_role_inheritance_work ON ds_role_inheritance_runs(next_at,updated_at,id)
  WHERE execution='batched' AND status IN ('queued','running','paused');
CREATE INDEX ds_role_inheritance_remaining ON ds_role_inheritance_branch_work(run_id,conversation_id) WHERE processed=0;

CREATE TABLE ds_role_inheritance_batches (
  run_id TEXT NOT NULL REFERENCES ds_role_inheritance_runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK(ordinal>0),
  supplier_call_id TEXT NOT NULL UNIQUE REFERENCES ds_supplier_calls(id),
  charged_micros INTEGER NOT NULL CHECK(charged_micros>=0),
  PRIMARY KEY(run_id,ordinal)
) STRICT;

CREATE TABLE ds_role_inheritance_entries (
  run_id TEXT NOT NULL REFERENCES ds_role_inheritance_runs(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  deduplication_key TEXT NOT NULL,
  position INTEGER NOT NULL,
  source_time TEXT NOT NULL,
  suggestion_json TEXT NOT NULL CHECK(json_type(suggestion_json)='object'),
  PRIMARY KEY(run_id,id),
  UNIQUE(run_id,deduplication_key)
) STRICT;
CREATE INDEX ds_role_inheritance_entries_page ON ds_role_inheritance_entries(run_id,position,id);

CREATE TRIGGER ds_role_inheritance_discard_entries AFTER UPDATE OF status ON ds_role_inheritance_runs
WHEN NEW.status IN ('cancelled','confirmed','revoked','undone') AND NEW.status<>OLD.status BEGIN
  DELETE FROM ds_role_inheritance_entries WHERE run_id=NEW.id;
END;
CREATE INDEX ds_role_inheritance_owner_recent ON ds_role_inheritance_runs(user_id,updated_at DESC,id);
CREATE INDEX ds_role_inheritance_dispatches ON ds_role_inheritance_runs(user_id,dispatched_at) WHERE dispatched_at IS NOT NULL;
CREATE INDEX ds_role_inheritance_expiry ON ds_role_inheritance_runs(expires_at)
  WHERE status IN ('ready','queued','running','paused','review','failed');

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
  WHERE status IN ('ready','queued','running','paused','review','failed')
    AND (execution='legacy' OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.archived_at IS NOT OLD.archived_at
      OR NEW.user_id<>OLD.user_id) AND id IN (
    SELECT run_id FROM ds_role_inheritance_sources WHERE conversation_id=OLD.id
  );
END;

CREATE TRIGGER ds_role_inheritance_import_changed AFTER UPDATE OF revision ON ds_deepseek_source_sessions
WHEN NEW.revision<>OLD.revision BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,updated_at=unixepoch()
  WHERE status IN ('ready','queued','running','paused','review','failed') AND id IN (
    SELECT run_id FROM ds_role_inheritance_sources WHERE conversation_id=OLD.conversation_id
      AND import_revision<>NEW.revision
  );
END;

CREATE TRIGGER ds_role_inheritance_role_inactive AFTER UPDATE OF status ON ds_roles
WHEN NEW.status<>OLD.status AND NEW.status<>'active' BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,updated_at=unixepoch()
  WHERE user_id=OLD.user_id AND target_role_id=OLD.id AND status IN ('ready','queued','running','paused','review','failed');
END;

CREATE TRIGGER ds_role_inheritance_session_revoked AFTER UPDATE OF revoked_at ON ds_sessions
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,updated_at=unixepoch()
  WHERE user_id=OLD.user_id AND session_digest=OLD.token_digest AND status IN ('ready','queued','running','paused','review','failed');
END;

CREATE TRIGGER ds_role_inheritance_session_removed AFTER DELETE ON ds_sessions BEGIN
  UPDATE ds_role_inheritance_runs SET status='revoked',suggestions_json=NULL,lease=NULL,lease_until=NULL,updated_at=unixepoch()
  WHERE user_id=OLD.user_id AND session_digest=OLD.token_digest AND status IN ('ready','queued','running','paused','review','failed');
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
  WHERE user_id=NEW.user_id AND status IN ('ready','queued','running','paused','review','failed') AND (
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
  WHERE user_id=NEW.user_id AND status IN ('ready','queued','running','paused','review','failed') AND (
    NEW.scope='profile' OR (NEW.scope='role' AND target_role_id=NEW.scope_key)
    OR id IN (SELECT s.run_id FROM ds_role_inheritance_sources s JOIN conversations c ON c.id=s.conversation_id
      WHERE c.user_id=NEW.user_id AND ((NEW.scope='conversation' AND c.id=NEW.scope_key)
        OR (NEW.scope='role' AND coalesce(c.role_ref,c.role_key,'general')=NEW.scope_key)))
  );
END;

