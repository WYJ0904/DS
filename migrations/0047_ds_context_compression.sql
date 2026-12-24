CREATE TABLE ds_context_compression_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>=1),
  enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),
  authorized INTEGER NOT NULL CHECK(authorized IN(0,1)),
  model_mode TEXT NOT NULL CHECK(model_mode IN('current','specific')),
  model_id TEXT CHECK(model_id IS NULL OR length(model_id) BETWEEN 1 AND 256),
  allow_cross_provider INTEGER NOT NULL CHECK(allow_cross_provider IN(0,1)),
  single_budget_micros INTEGER NOT NULL CHECK(single_budget_micros BETWEEN 0 AND 1000000000),
  daily_budget_micros INTEGER NOT NULL CHECK(daily_budget_micros BETWEEN single_budget_micros AND 1000000000),
  period_budget_micros INTEGER NOT NULL CHECK(period_budget_micros BETWEEN daily_budget_micros AND 1000000000),
  updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK((model_mode='current')=(model_id IS NULL)),
  CHECK(enabled=0 OR (authorized=1 AND single_budget_micros>0))
) STRICT;

CREATE TABLE ds_context_summaries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  role_ref TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  history_revision INTEGER NOT NULL CHECK(history_revision>0),
  settings_revision INTEGER NOT NULL CHECK(settings_revision>0),
  previous_id TEXT REFERENCES ds_context_summaries(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK(provider IN('deepseek','google','openai')),
  model TEXT NOT NULL,
  usage_event_id TEXT NOT NULL UNIQUE REFERENCES ds_intelligent_memory_tasks(usage_event_id) ON DELETE CASCADE,
  from_position INTEGER NOT NULL CHECK(from_position>=1),
  through_position INTEGER NOT NULL CHECK(through_position>=from_position),
  oldest_source_at TEXT NOT NULL,
  newest_source_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  invalidated INTEGER NOT NULL DEFAULT 0 CHECK(invalidated IN(0,1)),
  entries_json TEXT NOT NULL CHECK(json_valid(entries_json) AND json_type(entries_json)='array'),
  raw_refs_json TEXT NOT NULL CHECK(json_valid(raw_refs_json) AND json_type(raw_refs_json)='array'),
  memory_refs_json TEXT NOT NULL CHECK(json_valid(memory_refs_json) AND json_type(memory_refs_json)='array'),
  UNIQUE(conversation_id,branch_id,revision),
  FOREIGN KEY(conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX ds_context_summaries_branch_coverage ON ds_context_summaries(branch_id,through_position DESC,revision DESC)
  WHERE invalidated=0;
CREATE INDEX ds_context_summaries_user ON ds_context_summaries(user_id,conversation_id);

-- A branch can inherit an ancestor summary only before the first diverging source association.
CREATE TABLE ds_context_branch_boundaries (
  branch_id TEXT PRIMARY KEY REFERENCES chat_history_branches(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position>=1)
) STRICT;

CREATE TRIGGER ds_context_summary_branch_attempt_insert AFTER INSERT ON chat_history_branch_attempts BEGIN
  UPDATE ds_context_summaries SET invalidated=1,entries_json='[]',memory_refs_json='[]'
  WHERE invalidated=0 AND branch_id=NEW.branch_id AND EXISTS(
    SELECT 1 FROM chat_history_branch_messages bm WHERE bm.branch_id=NEW.branch_id AND bm.message_id=NEW.message_id
      AND bm.position BETWEEN from_position AND through_position)
  AND NEW.position=(SELECT max(position) FROM chat_history_branch_attempts WHERE branch_id=NEW.branch_id AND message_id=NEW.message_id);

  INSERT INTO ds_context_branch_boundaries(branch_id,position)
  SELECT bm.branch_id,bm.position FROM chat_history_branch_messages bm JOIN chat_history_branches b ON b.id=bm.branch_id
  WHERE bm.branch_id=NEW.branch_id AND bm.message_id=NEW.message_id AND b.parent_branch_id IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM chat_history_branch_attempts p WHERE p.branch_id=b.parent_branch_id
      AND p.message_id=NEW.message_id AND p.attempt_id=NEW.attempt_id AND p.position=NEW.position)
  ON CONFLICT(branch_id) DO UPDATE SET position=min(position,excluded.position);
END;

CREATE TRIGGER ds_context_summary_branch_attempt_delete BEFORE DELETE ON chat_history_branch_attempts BEGIN
  UPDATE ds_context_summaries SET invalidated=1,entries_json='[]',memory_refs_json='[]'
  WHERE invalidated=0 AND branch_id=OLD.branch_id AND EXISTS(
    SELECT 1 FROM chat_history_branch_messages bm WHERE bm.branch_id=OLD.branch_id AND bm.message_id=OLD.message_id
      AND bm.position BETWEEN from_position AND through_position);

  INSERT INTO ds_context_branch_boundaries(branch_id,position)
  SELECT bm.branch_id,bm.position FROM chat_history_branch_messages bm JOIN chat_history_branches b ON b.id=bm.branch_id
  WHERE bm.branch_id=OLD.branch_id AND bm.message_id=OLD.message_id AND b.parent_branch_id IS NOT NULL
  ON CONFLICT(branch_id) DO UPDATE SET position=min(position,excluded.position);
END;

CREATE TRIGGER ds_context_summary_branch_message_delete BEFORE DELETE ON chat_history_branch_messages BEGIN
  UPDATE ds_context_summaries SET invalidated=1,entries_json='[]',memory_refs_json='[]'
  WHERE invalidated=0 AND branch_id=OLD.branch_id AND OLD.position BETWEEN from_position AND through_position;

  INSERT INTO ds_context_branch_boundaries(branch_id,position)
  SELECT id,OLD.position FROM chat_history_branches WHERE id=OLD.branch_id AND parent_branch_id IS NOT NULL
  ON CONFLICT(branch_id) DO UPDATE SET position=min(position,excluded.position);
END;

CREATE TRIGGER ds_context_summary_raw_message_change AFTER UPDATE OF content,created_at ON chat_messages
WHEN NEW.content IS NOT OLD.content OR NEW.created_at IS NOT OLD.created_at BEGIN
  UPDATE ds_context_summaries SET invalidated=1,entries_json='[]',memory_refs_json='[]'
  WHERE invalidated=0 AND conversation_id=NEW.conversation_id AND EXISTS(
    SELECT 1 FROM chat_history_branch_messages bm WHERE bm.branch_id=ds_context_summaries.branch_id
      AND bm.message_id=NEW.id AND bm.position BETWEEN from_position AND through_position);
END;

CREATE TRIGGER ds_context_summary_raw_attempt_change AFTER UPDATE OF answer,state,updated_at ON chat_history_attempts
WHEN NEW.answer IS NOT OLD.answer OR NEW.state IS NOT OLD.state OR NEW.updated_at IS NOT OLD.updated_at BEGIN
  UPDATE ds_context_summaries SET invalidated=1,entries_json='[]',memory_refs_json='[]'
  WHERE invalidated=0 AND conversation_id=NEW.conversation_id AND EXISTS (
    SELECT 1 FROM chat_history_branch_messages bm
    WHERE bm.branch_id=ds_context_summaries.branch_id AND bm.message_id=NEW.message_id
      AND bm.position BETWEEN from_position AND through_position
      AND NEW.id=(SELECT attempt_id FROM chat_history_branch_attempts
        WHERE branch_id=bm.branch_id AND message_id=bm.message_id ORDER BY position DESC LIMIT 1));
END;

CREATE TRIGGER ds_context_summary_import_permission AFTER UPDATE OF context_eligible,native_message_id,native_attempt_id
ON ds_deepseek_source_messages
WHEN NEW.context_eligible<>OLD.context_eligible OR NEW.native_message_id IS NOT OLD.native_message_id
  OR NEW.native_attempt_id IS NOT OLD.native_attempt_id BEGIN
  UPDATE ds_context_summaries SET invalidated=1,entries_json='[]',memory_refs_json='[]'
  WHERE invalidated=0 AND conversation_id IN(
    SELECT conversation_id FROM chat_messages WHERE id IN(OLD.native_message_id,NEW.native_message_id)
    UNION SELECT conversation_id FROM chat_history_attempts WHERE id IN(OLD.native_attempt_id,NEW.native_attempt_id)
  );
END;

CREATE TRIGGER ds_context_summary_owner_change AFTER UPDATE OF user_id,deleted_at,role_ref,role_key ON conversations
WHEN NEW.user_id<>OLD.user_id OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  OR coalesce(NEW.role_ref,NEW.role_key) IS NOT coalesce(OLD.role_ref,OLD.role_key) BEGIN
  UPDATE ds_context_summaries SET invalidated=1,entries_json='[]',memory_refs_json='[]'
  WHERE conversation_id=NEW.id AND invalidated=0;
END;

CREATE TRIGGER ds_context_summary_revoke AFTER UPDATE OF authorized ON ds_context_compression_settings
WHEN OLD.authorized=1 AND NEW.authorized=0 BEGIN
  UPDATE ds_context_summaries SET invalidated=1,entries_json='[]',memory_refs_json='[]'
  WHERE user_id=NEW.user_id AND invalidated=0;
END;

CREATE TRIGGER ds_context_summary_closed AFTER INSERT ON ds_admin_events WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_context_summaries WHERE user_id=NEW.user_id;
  DELETE FROM ds_context_compression_settings WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER ds_context_summary_merge AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  DELETE FROM ds_context_summaries WHERE user_id IN(SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id);
  DELETE FROM ds_context_compression_settings WHERE user_id IN(SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id);
END;
