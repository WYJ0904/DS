-- Usage recorded before the wallet launch is never posted to a customer wallet.
CREATE TABLE ds_unbilled_usage (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_key TEXT NOT NULL,
  activity TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('deepseek','openai','google')),
  model TEXT,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('dispatched','settled','released','reconciliation_required')),
  token_hold INTEGER NOT NULL CHECK(token_hold>=0),
  tokens INTEGER CHECK(tokens>=0),
  free_month TEXT,
  free_user_key TEXT,
  free_email_key TEXT,
  usage_json TEXT CHECK(usage_json IS NULL OR json_valid(usage_json)),
  supplier_request_id TEXT,
  UNIQUE(account_id,activity,operation_key)
) STRICT;

CREATE INDEX ds_unbilled_usage_owner_recent ON ds_unbilled_usage(account_id,created_at DESC,id DESC);
CREATE INDEX ds_unbilled_usage_free_user ON ds_unbilled_usage(free_user_key,free_month) WHERE free_user_key IS NOT NULL;
CREATE INDEX ds_unbilled_usage_free_email ON ds_unbilled_usage(free_email_key,free_month) WHERE free_email_key IS NOT NULL;

-- Keep the existing privacy triggers valid when later migrations reparse SQLite schema.
DROP TRIGGER ds_intelligent_memory_source_conversation_change;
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
  DELETE FROM ds_intelligent_memory_facts WHERE source_conversation_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals WHERE apply_token IS NULL AND conversation_id=OLD.id;
END;

DROP TRIGGER ds_intelligent_memory_source_conversation_remove;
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
  DELETE FROM ds_intelligent_memory_facts WHERE source_conversation_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals WHERE apply_token IS NULL AND conversation_id=OLD.id;
END;

DROP TRIGGER ds_intelligent_memory_source_message_change;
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
  DELETE FROM ds_intelligent_memory_facts WHERE source_message_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals WHERE apply_token IS NULL AND source_message_id=OLD.id;
END;

DROP TRIGGER ds_intelligent_memory_source_branch_message_remove;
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
  DELETE FROM ds_intelligent_memory_facts WHERE source_branch_id=OLD.branch_id AND source_message_id=OLD.message_id;
  DELETE FROM ds_intelligent_memory_proposals WHERE apply_token IS NULL AND branch_id=OLD.branch_id AND source_message_id=OLD.message_id;
END;

DROP TRIGGER ds_intelligent_memory_source_import;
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
  DELETE FROM ds_intelligent_memory_facts WHERE source_message_id=NEW.native_message_id;
  DELETE FROM ds_intelligent_memory_proposals WHERE apply_token IS NULL AND source_message_id=NEW.native_message_id;
END;
