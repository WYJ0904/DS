-- This is acceptance configuration and incremental source metadata. Wallet state lives in the accounting service.
CREATE TABLE ds_memory_automation_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>0),
  auto_extract INTEGER NOT NULL CHECK(auto_extract IN (0,1)),
  auto_update INTEGER NOT NULL CHECK(auto_update IN (0,1)),
  confirm_new INTEGER NOT NULL CHECK(confirm_new IN (0,1)),
  sensitive TEXT NOT NULL CHECK(sensitive IN ('require_confirmation','skip')),
  allow_profile INTEGER NOT NULL CHECK(allow_profile IN (0,1)),
  allow_role INTEGER NOT NULL CHECK(allow_role IN (0,1)),
  allow_conversation INTEGER NOT NULL CHECK(allow_conversation IN (0,1)),
  model_id TEXT NOT NULL CHECK(length(model_id) BETWEEN 1 AND 256),
  daily_budget_micros INTEGER NOT NULL CHECK(daily_budget_micros BETWEEN 0 AND 1000000000),
  period_budget_micros INTEGER NOT NULL CHECK(period_budget_micros BETWEEN daily_budget_micros AND 1000000000),
  allow_cross_provider INTEGER NOT NULL CHECK(allow_cross_provider IN (0,1)),
  enabled_since TEXT,
  updated_at TEXT NOT NULL,
  CHECK(auto_extract=0 OR (enabled_since IS NOT NULL AND daily_budget_micros>0
    AND (allow_profile+allow_role+allow_conversation)>0))
) STRICT;

CREATE TABLE ds_memory_automation_cursors (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES chat_history_branches(id) ON DELETE CASCADE,
  through_position INTEGER NOT NULL CHECK(through_position>=0),
  settings_revision INTEGER NOT NULL CHECK(settings_revision>0),
  PRIMARY KEY(user_id,conversation_id,branch_id)
) STRICT;

CREATE TRIGGER ds_memory_automation_account_closed AFTER INSERT ON ds_admin_events WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_memory_automation_settings WHERE user_id=NEW.user_id;
  DELETE FROM ds_memory_automation_cursors WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER ds_memory_automation_merge AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  DELETE FROM ds_memory_automation_settings
    WHERE user_id IN (SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id);
  DELETE FROM ds_memory_automation_cursors
    WHERE user_id IN (SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id);
END;

CREATE TRIGGER ds_memory_automation_owner_changed AFTER UPDATE OF user_id ON conversations WHEN NEW.user_id<>OLD.user_id BEGIN
  DELETE FROM ds_memory_automation_cursors WHERE conversation_id=NEW.id;
END;
