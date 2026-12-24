-- Source IDs remain account-scoped and separate from native history identities.
CREATE TABLE ds_deepseek_source_sessions (
  conversation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  source_session_id TEXT NOT NULL CHECK(length(source_session_id) BETWEEN 1 AND 256),
  original_json TEXT NOT NULL CHECK(json_valid(original_json) AND json_type(original_json)='object'),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
  write_token TEXT,
  UNIQUE(user_id,source_session_id),
  FOREIGN KEY(user_id,conversation_id) REFERENCES conversations(user_id,id) ON DELETE CASCADE
) STRICT;

CREATE TABLE ds_deepseek_source_messages (
  conversation_id TEXT NOT NULL REFERENCES ds_deepseek_source_sessions(conversation_id) ON DELETE CASCADE,
  source_message_id INTEGER NOT NULL CHECK(source_message_id>=0),
  parent_source_id INTEGER CHECK(parent_source_id>=0),
  source_order INTEGER NOT NULL CHECK(source_order>=0),
  native_message_id TEXT NOT NULL,
  native_attempt_id TEXT,
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=43),
  original_json TEXT NOT NULL CHECK(json_valid(original_json) AND json_type(original_json)='object'),
  display_json TEXT NOT NULL CHECK(json_valid(display_json) AND json_type(display_json)='object'),
  context_eligible INTEGER NOT NULL CHECK(context_eligible IN (0,1)),
  PRIMARY KEY(conversation_id,source_message_id),
  UNIQUE(native_attempt_id),
  FOREIGN KEY(conversation_id,native_message_id) REFERENCES chat_messages(conversation_id,id) ON DELETE CASCADE,
  FOREIGN KEY(native_message_id,native_attempt_id) REFERENCES chat_history_attempts(message_id,id) ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX ds_deepseek_source_user_message ON ds_deepseek_source_messages(native_message_id)
  WHERE native_attempt_id IS NULL;
CREATE INDEX ds_deepseek_source_message_fk ON ds_deepseek_source_messages(conversation_id,native_message_id);

CREATE TABLE ds_deepseek_source_branches (
  conversation_id TEXT NOT NULL REFERENCES ds_deepseek_source_sessions(conversation_id) ON DELETE CASCADE,
  source_tip_id INTEGER NOT NULL CHECK(source_tip_id>=-1),
  native_branch_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY(conversation_id,source_tip_id),
  FOREIGN KEY(conversation_id,native_branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE
) STRICT;
