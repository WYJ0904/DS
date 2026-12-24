-- Keep the existing owner and message IDs authoritative. The association tables
-- give each branch an ordered view of original messages and visible attempts.
ALTER TABLE conversations ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1);
ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1));
ALTER TABLE conversations ADD COLUMN archived_at TEXT;
ALTER TABLE conversations ADD COLUMN deleted_at TEXT;
ALTER TABLE conversations ADD COLUMN active_branch_id TEXT;
ALTER TABLE conversations ADD COLUMN role_ref TEXT;
ALTER TABLE conversations ADD COLUMN title_custom INTEGER NOT NULL DEFAULT 0 CHECK(title_custom IN (0, 1));
ALTER TABLE conversations ADD COLUMN last_history_request_id TEXT;

CREATE INDEX conversations_history_recent ON conversations(user_id,pinned DESC,updated_at DESC,id DESC)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX conversations_history_archive ON conversations(user_id,pinned DESC,updated_at DESC,id DESC)
  WHERE deleted_at IS NULL AND archived_at IS NOT NULL;
CREATE INDEX conversations_history_trash ON conversations(user_id,deleted_at DESC,id DESC)
  WHERE deleted_at IS NOT NULL;
CREATE UNIQUE INDEX chat_messages_history_identity ON chat_messages(conversation_id,id);
CREATE INDEX chat_messages_history_user_search ON chat_messages(conversation_id,id) WHERE role='user';

CREATE TABLE chat_history_branches (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  parent_branch_id TEXT,
  fork_message_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(conversation_id,id),
  FOREIGN KEY (conversation_id,parent_branch_id) REFERENCES chat_history_branches(conversation_id,id),
  FOREIGN KEY (conversation_id,fork_message_id) REFERENCES chat_messages(conversation_id,id),
  CHECK ((parent_branch_id IS NULL) = (fork_message_id IS NULL)),
  CHECK (parent_branch_id IS NULL OR parent_branch_id <> id)
) STRICT;
CREATE INDEX chat_history_branches_conversation ON chat_history_branches(conversation_id,created_at,id);
CREATE INDEX chat_history_branches_parent ON chat_history_branches(conversation_id,parent_branch_id);
CREATE INDEX chat_history_branches_fork ON chat_history_branches(conversation_id,fork_message_id);

CREATE TABLE chat_history_branch_messages (
  branch_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position >= 1),
  PRIMARY KEY(branch_id,position),
  UNIQUE(branch_id,message_id),
  FOREIGN KEY (conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id,message_id) REFERENCES chat_messages(conversation_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX chat_history_branch_messages_message ON chat_history_branch_messages(conversation_id,message_id);

CREATE TABLE chat_history_attempts (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  retry_of TEXT,
  request_hash TEXT NOT NULL,
  model_json TEXT NOT NULL CHECK(json_valid(model_json) AND json_type(model_json)='object'),
  persona TEXT NOT NULL,
  thinking_json TEXT NOT NULL CHECK(json_valid(thinking_json) AND json_type(thinking_json)='object'),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK(state IN ('pending','streaming','done','length','stopped','interrupted','timeout','failed','uncertain')),
  answer TEXT NOT NULL DEFAULT '',
  thinking TEXT NOT NULL DEFAULT '',
  error_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  upstream_accepted_at TEXT,
  context_omitted INTEGER NOT NULL DEFAULT 0 CHECK(context_omitted >= 0),
  UNIQUE(message_id,id),
  FOREIGN KEY (conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id,message_id) REFERENCES chat_messages(conversation_id,id) ON DELETE CASCADE,
  FOREIGN KEY (message_id,retry_of) REFERENCES chat_history_attempts(message_id,id),
  CHECK (retry_of IS NULL OR retry_of <> id)
) STRICT;
CREATE INDEX chat_history_attempts_conversation ON chat_history_attempts(conversation_id,created_at,id);
CREATE INDEX chat_history_attempts_branch ON chat_history_attempts(conversation_id,branch_id);
CREATE INDEX chat_history_attempts_message ON chat_history_attempts(conversation_id,message_id);
CREATE INDEX chat_history_attempts_retry ON chat_history_attempts(message_id,retry_of);
CREATE INDEX chat_history_attempts_active ON chat_history_attempts(conversation_id,updated_at)
  WHERE state IN ('pending','streaming');

CREATE TABLE chat_history_branch_attempts (
  branch_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position >= 1),
  PRIMARY KEY(branch_id,message_id,position),
  UNIQUE(branch_id,attempt_id),
  FOREIGN KEY (branch_id,message_id) REFERENCES chat_history_branch_messages(branch_id,message_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id,attempt_id) REFERENCES chat_history_attempts(message_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX chat_history_branch_attempts_attempt ON chat_history_branch_attempts(message_id,attempt_id);

CREATE TABLE chat_history_invalidations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT NOT NULL,
  message_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('fork','delete','restore','purge')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX chat_history_invalidations_user ON chat_history_invalidations(user_id,id);
CREATE UNIQUE INDEX chat_history_invalidations_purge ON chat_history_invalidations(conversation_id) WHERE kind='purge';

INSERT INTO chat_history_branches(id,conversation_id,created_at)
SELECT 'legacy:' || id,id,created_at FROM conversations;

INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position)
SELECT 'legacy:' || conversation_id,conversation_id,id,
  row_number() OVER (PARTITION BY conversation_id ORDER BY created_at,id)
FROM chat_messages;

UPDATE conversations SET active_branch_id='legacy:' || id;

CREATE TRIGGER conversations_history_active_branch_insert BEFORE INSERT ON conversations
WHEN NEW.active_branch_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'history root must follow conversation creation');
END;
CREATE TRIGGER conversations_history_active_branch_update BEFORE UPDATE OF active_branch_id ON conversations
WHEN NEW.active_branch_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM chat_history_branches b WHERE b.conversation_id=NEW.id AND b.id=NEW.active_branch_id
) BEGIN
  SELECT RAISE(ABORT,'invalid active history branch');
END;

-- Expand the permitted archive record kinds without changing any source IDs or
-- earlier archive payloads. No tables reference this copy by foreign key.
CREATE TABLE ds_account_merge_history_task13 (
  merge_id TEXT NOT NULL,
  source_user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('conversation','message','profile','role','conversation_memory',
    'branch','branch_message','attempt','branch_attempt')),
  original_id TEXT NOT NULL,
  conversation_id TEXT,
  role_key TEXT,
  payload TEXT CHECK(payload IS NULL OR json_valid(payload)),
  PRIMARY KEY (merge_id,kind,original_id),
  FOREIGN KEY (merge_id,source_user_id) REFERENCES ds_account_merge_members(merge_id,user_id)
) STRICT;
INSERT INTO ds_account_merge_history_task13 SELECT * FROM ds_account_merge_history;
DROP TABLE ds_account_merge_history;
ALTER TABLE ds_account_merge_history_task13 RENAME TO ds_account_merge_history;
CREATE INDEX ds_account_merge_history_by_conversation ON ds_account_merge_history(merge_id,conversation_id,kind);
CREATE INDEX ds_account_merge_history_by_source_conversation ON ds_account_merge_history(source_user_id,conversation_id,merge_id)
  WHERE payload IS NOT NULL;

-- A merge snapshot cannot race a generation checkpoint. Let live requests
-- finish and freeze abandoned attempts before the lock is acquired.
CREATE TRIGGER chat_history_merge_claim BEFORE INSERT ON ds_account_merge_locks BEGIN
  SELECT RAISE(ABORT,'DS_HISTORY_GENERATION_IN_PROGRESS') WHERE EXISTS (
    SELECT 1 FROM conversations c JOIN chat_history_attempts a ON a.conversation_id=c.id
    WHERE c.user_id=NEW.user_id AND a.state IN ('pending','streaming')
      AND a.updated_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-120 seconds')
  );
  UPDATE chat_history_attempts SET state='uncertain',error_code='HISTORY_STATE_UNCERTAIN',
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE state IN ('pending','streaming') AND conversation_id IN (
    SELECT id FROM conversations WHERE user_id=NEW.user_id
  );
END;
