-- Task 22 journals and temporal metadata reference the existing three mutable
-- memory stores. Neither proposals nor version history are read as recall.
CREATE TABLE ds_intelligent_memory_proposals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  layer TEXT NOT NULL CHECK(layer IN ('profile','role','conversation')),
  role_ref TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_revision INTEGER NOT NULL CHECK(source_revision>0),
  source_timestamp TEXT NOT NULL,
  source_position INTEGER NOT NULL CHECK(source_position>0),
  source_digest TEXT NOT NULL,
  target_id TEXT,
  linked_target_id TEXT,
  result_target_id TEXT,
  result_layer TEXT CHECK(result_layer IN ('profile','role','conversation')),
  operation_json TEXT CHECK(operation_json IS NULL OR (json_valid(operation_json) AND json_type(operation_json)='object')),
  request_digest TEXT NOT NULL,
  conflict TEXT NOT NULL CHECK(conflict IN ('new_fact','duplicate','correction','time_change','conflict')),
  reason TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('automatic','explicit')),
  provider TEXT,
  model TEXT,
  task_id TEXT,
  independent_cost INTEGER NOT NULL DEFAULT 0 CHECK(independent_cost IN (0,1)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','applied','rejected')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
  apply_token TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY(conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE,
  FOREIGN KEY(branch_id,source_message_id) REFERENCES chat_history_branch_messages(branch_id,message_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX ds_intelligent_memory_proposal_owner ON ds_intelligent_memory_proposals(user_id,state,created_at DESC,id);
CREATE INDEX ds_intelligent_memory_proposal_source ON ds_intelligent_memory_proposals(conversation_id,branch_id,source_message_id);
CREATE INDEX ds_intelligent_memory_proposal_target ON ds_intelligent_memory_proposals(user_id,layer,target_id);
CREATE INDEX ds_intelligent_memory_proposal_result ON ds_intelligent_memory_proposals(user_id,result_layer,result_target_id);

CREATE TABLE ds_intelligent_memory_facts (
  layer TEXT NOT NULL CHECK(layer IN ('profile','role','conversation')),
  memory_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  fact_key TEXT,
  valid_from TEXT,
  valid_until TEXT,
  status TEXT NOT NULL CHECK(status IN ('current','historical')),
  nature TEXT NOT NULL CHECK(nature IN ('fact','fiction')),
  source_conversation_id TEXT NOT NULL,
  source_branch_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  confirmed INTEGER NOT NULL CHECK(confirmed IN (0,1)),
  PRIMARY KEY(layer,memory_id),
  CHECK(valid_from IS NULL OR valid_until IS NULL OR valid_from<valid_until)
) STRICT;
CREATE INDEX ds_intelligent_memory_fact_topic ON ds_intelligent_memory_facts(user_id,layer,scope_key,fact_key);
CREATE TRIGGER ds_intelligent_memory_fact_insert_range BEFORE INSERT ON ds_intelligent_memory_facts
WHEN NEW.fact_key IS NOT NULL AND EXISTS (
  SELECT 1 FROM ds_intelligent_memory_facts f WHERE f.user_id=NEW.user_id AND f.layer=NEW.layer
    AND f.scope_key=NEW.scope_key AND f.fact_key=NEW.fact_key AND f.memory_id<>NEW.memory_id
    AND (f.valid_until IS NULL OR NEW.valid_from IS NULL OR f.valid_until>NEW.valid_from)
    AND (NEW.valid_until IS NULL OR f.valid_from IS NULL OR NEW.valid_until>f.valid_from)
) BEGIN
  SELECT RAISE(ABORT,'CHECK constraint failed: intelligent memory intervals overlap');
END;
CREATE TRIGGER ds_intelligent_memory_fact_update_range BEFORE UPDATE OF fact_key,valid_from,valid_until ON ds_intelligent_memory_facts
WHEN NEW.fact_key IS NOT NULL AND EXISTS (
  SELECT 1 FROM ds_intelligent_memory_facts f WHERE f.user_id=NEW.user_id AND f.layer=NEW.layer
    AND f.scope_key=NEW.scope_key AND f.fact_key=NEW.fact_key AND f.memory_id<>NEW.memory_id
    AND (f.valid_until IS NULL OR NEW.valid_from IS NULL OR f.valid_until>NEW.valid_from)
    AND (NEW.valid_until IS NULL OR f.valid_from IS NULL OR NEW.valid_until>f.valid_from)
) BEGIN
  SELECT RAISE(ABORT,'CHECK constraint failed: intelligent memory intervals overlap');
END;
CREATE INDEX ds_intelligent_memory_fact_source
  ON ds_intelligent_memory_facts(source_conversation_id,source_branch_id,source_message_id);

CREATE TABLE ds_intelligent_memory_changes (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES ds_intelligent_memory_proposals(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  layer TEXT NOT NULL CHECK(layer IN ('profile','role','conversation')),
  target_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  operation TEXT NOT NULL CHECK(operation IN ('create','update','delete','supersede','merge','confirm','revoke','change_scope','undo')),
  conflict TEXT NOT NULL CHECK(conflict IN ('new_fact','duplicate','correction','time_change','conflict')),
  reason TEXT NOT NULL,
  old_content TEXT,
  new_content TEXT,
  undo_snapshot TEXT CHECK(undo_snapshot IS NULL OR (json_valid(undo_snapshot) AND json_type(undo_snapshot)='object')),
  prior_from TEXT,
  prior_until TEXT,
  valid_from TEXT,
  valid_until TEXT,
  confirmed INTEGER NOT NULL CHECK(confirmed IN (0,1)),
  undone_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX ds_intelligent_memory_change_owner ON ds_intelligent_memory_changes(user_id,created_at DESC,id);
CREATE INDEX ds_intelligent_memory_change_proposal ON ds_intelligent_memory_changes(proposal_id);
CREATE INDEX ds_intelligent_memory_change_target ON ds_intelligent_memory_changes(user_id,layer,target_id,revision);

CREATE TRIGGER ds_intelligent_memory_profile_privacy AFTER UPDATE OF deleted_at,authorized ON ds_profile_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='profile' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='profile' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='profile' AND result_target_id=OLD.id)
  );
END;

CREATE TRIGGER ds_intelligent_memory_profile_purge AFTER DELETE ON ds_profile_memories BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='profile' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='profile' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='profile' AND result_target_id=OLD.id)
  );
END;

CREATE TRIGGER ds_intelligent_memory_role_privacy AFTER UPDATE OF deleted_at,authorized ON ds_role_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='role' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='role' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='role' AND result_target_id=OLD.id)
  );
END;

CREATE TRIGGER ds_intelligent_memory_role_purge AFTER DELETE ON ds_role_memories BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='role' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='role' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='role' AND result_target_id=OLD.id)
  );
END;

CREATE TRIGGER ds_intelligent_memory_conversation_privacy AFTER UPDATE OF deleted_at,authorized ON ds_conversation_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='conversation' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='conversation' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='conversation' AND result_target_id=OLD.id)
  );
END;

CREATE TRIGGER ds_intelligent_memory_conversation_purge AFTER DELETE ON ds_conversation_memories BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='conversation' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='conversation' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='conversation' AND result_target_id=OLD.id)
  );
END;

CREATE TRIGGER ds_intelligent_memory_boundary_insert AFTER INSERT ON ds_history_retrieval_boundaries BEGIN
  DELETE FROM ds_intelligent_memory_proposals WHERE user_id=NEW.user_id AND state='pending' AND apply_token IS NULL
  AND julianday(source_timestamp)<=julianday(NEW.through) AND (
    NEW.scope='profile' OR (NEW.scope='role' AND role_ref=NEW.scope_key) OR
    (NEW.scope='conversation' AND conversation_id=NEW.scope_key)
  );
END;

CREATE TRIGGER ds_intelligent_memory_boundary_advance AFTER UPDATE OF through ON ds_history_retrieval_boundaries BEGIN
  DELETE FROM ds_intelligent_memory_proposals WHERE user_id=NEW.user_id AND state='pending' AND apply_token IS NULL
  AND julianday(source_timestamp)<=julianday(NEW.through) AND (
    NEW.scope='profile' OR (NEW.scope='role' AND role_ref=NEW.scope_key) OR
    (NEW.scope='conversation' AND conversation_id=NEW.scope_key)
  );
END;

CREATE TRIGGER ds_intelligent_memory_source_conversation_change BEFORE UPDATE OF active_branch_id,archived_at,deleted_at,user_id,role_ref,role_key ON conversations
WHEN OLD.active_branch_id IS NOT NEW.active_branch_id OR (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
  OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) OR OLD.user_id<>NEW.user_id
  OR coalesce(OLD.role_ref,OLD.role_key) IS NOT coalesce(NEW.role_ref,NEW.role_key) BEGIN
  UPDATE ds_profile_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),visibility='private'
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='profile' AND f.source_conversation_id=OLD.id
  );
  UPDATE ds_role_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='role' AND f.source_conversation_id=OLD.id
  );
  UPDATE ds_conversation_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='conversation' AND f.source_conversation_id=OLD.id
  );
  DELETE FROM ds_intelligent_memory_facts AS f WHERE f.source_conversation_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals AS p WHERE p.apply_token IS NULL AND p.conversation_id=OLD.id;
END;

CREATE TRIGGER ds_intelligent_memory_source_conversation_remove BEFORE DELETE ON conversations BEGIN
  UPDATE ds_profile_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),visibility='private'
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='profile' AND f.source_conversation_id=OLD.id
  );
  UPDATE ds_role_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='role' AND f.source_conversation_id=OLD.id
  );
  UPDATE ds_conversation_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='conversation' AND f.source_conversation_id=OLD.id
  );
  DELETE FROM ds_intelligent_memory_facts AS f WHERE f.source_conversation_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals AS p WHERE p.apply_token IS NULL AND p.conversation_id=OLD.id;
END;

CREATE TRIGGER ds_intelligent_memory_source_message_change BEFORE UPDATE OF content,role ON chat_messages
WHEN OLD.content IS NOT NEW.content OR OLD.role<>NEW.role BEGIN
  UPDATE ds_profile_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),visibility='private'
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='profile' AND f.source_message_id=OLD.id
  );
  UPDATE ds_role_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='role' AND f.source_message_id=OLD.id
  );
  UPDATE ds_conversation_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='conversation' AND f.source_message_id=OLD.id
  );
  DELETE FROM ds_intelligent_memory_facts AS f WHERE f.source_message_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals AS p WHERE p.apply_token IS NULL AND p.source_message_id=OLD.id;
END;

CREATE TRIGGER ds_intelligent_memory_source_branch_message_remove BEFORE DELETE ON chat_history_branch_messages BEGIN
  UPDATE ds_profile_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),visibility='private'
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='profile' AND f.source_branch_id=OLD.branch_id AND f.source_message_id=OLD.message_id
  );
  UPDATE ds_role_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='role' AND f.source_branch_id=OLD.branch_id AND f.source_message_id=OLD.message_id
  );
  UPDATE ds_conversation_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='conversation' AND f.source_branch_id=OLD.branch_id AND f.source_message_id=OLD.message_id
  );
  DELETE FROM ds_intelligent_memory_facts AS f WHERE f.source_branch_id=OLD.branch_id AND f.source_message_id=OLD.message_id;
  DELETE FROM ds_intelligent_memory_proposals AS p WHERE p.apply_token IS NULL AND p.branch_id=OLD.branch_id AND p.source_message_id=OLD.message_id;
END;

CREATE TRIGGER ds_intelligent_memory_source_import BEFORE INSERT ON ds_deepseek_source_messages
WHEN NEW.native_attempt_id IS NULL AND NEW.native_message_id IS NOT NULL BEGIN
  UPDATE ds_profile_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),visibility='private'
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='profile' AND f.source_message_id=NEW.native_message_id
  );
  UPDATE ds_role_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='role' AND f.source_message_id=NEW.native_message_id
  );
  UPDATE ds_conversation_memories SET authorized=0,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE authorized=1 AND deleted_at IS NULL AND id IN (
    SELECT f.memory_id FROM ds_intelligent_memory_facts f WHERE f.layer='conversation' AND f.source_message_id=NEW.native_message_id
  );
  DELETE FROM ds_intelligent_memory_facts AS f WHERE f.source_message_id=NEW.native_message_id;
  DELETE FROM ds_intelligent_memory_proposals AS p WHERE p.apply_token IS NULL AND p.source_message_id=NEW.native_message_id;
END;

CREATE TRIGGER ds_intelligent_memory_account_removed AFTER INSERT ON ds_admin_events
WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_intelligent_memory_proposals WHERE user_id=NEW.user_id;
  DELETE FROM ds_intelligent_memory_facts WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER ds_intelligent_memory_accounts_merged AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  DELETE FROM ds_intelligent_memory_proposals WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id
  );
  DELETE FROM ds_intelligent_memory_facts WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id
  );
END;

CREATE TRIGGER ds_intelligent_memory_role_removed AFTER UPDATE OF status ON ds_roles
WHEN OLD.status<>NEW.status AND NEW.status='deleted' BEGIN
  DELETE FROM ds_intelligent_memory_proposals WHERE user_id=NEW.user_id AND role_ref=NEW.id;
  DELETE FROM ds_intelligent_memory_facts WHERE user_id=NEW.user_id
    AND (scope_key=NEW.id OR source_conversation_id IN (
      SELECT id FROM conversations WHERE user_id=NEW.user_id AND coalesce(role_ref,role_key)=NEW.id
    ));
END;
