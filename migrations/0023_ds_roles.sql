-- Private profiles, revisioned instructions, and user-scoped defaults.
CREATE TABLE ds_roles (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  user_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived','deleted')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version BETWEEN 1 AND 256 AND version<=revision),
  settings_json TEXT NOT NULL CHECK(json_valid(settings_json) AND json_type(settings_json)='object'),
  settings_digest TEXT NOT NULL CHECK(length(settings_digest)=43),
  search_text TEXT NOT NULL,
  request_id TEXT NOT NULL CHECK(length(request_id)=36),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=43),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(user_id,request_id)
) STRICT;
CREATE INDEX ds_roles_user_created ON ds_roles(user_id,created_at DESC,id DESC);
CREATE INDEX ds_roles_user_status_created ON ds_roles(user_id,status,created_at DESC,id DESC);
CREATE INDEX ds_roles_import_match ON ds_roles(user_id,settings_digest) WHERE status!='deleted';

CREATE TABLE ds_role_versions (
  role_id TEXT NOT NULL REFERENCES ds_roles(id),
  version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 256),
  settings_json TEXT NOT NULL CHECK(json_valid(settings_json) AND json_type(settings_json)='object'),
  created_at TEXT NOT NULL,
  PRIMARY KEY(role_id,version)
) STRICT;

CREATE TABLE ds_default_roles (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  role_ref TEXT NOT NULL
) STRICT;

-- The sequence can be consumed by a future role-specific memory index.
CREATE TABLE ds_role_invalidations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  role_id TEXT NOT NULL REFERENCES ds_roles(id),
  revision INTEGER NOT NULL CHECK(revision>=1),
  version INTEGER NOT NULL CHECK(version>=1),
  kind TEXT NOT NULL CHECK(kind IN ('edited','archived','restored','deleted')),
  created_at TEXT NOT NULL,
  UNIQUE(role_id,revision)
) STRICT;
CREATE INDEX ds_role_invalidations_owner ON ds_role_invalidations(user_id,id);

CREATE TRIGGER ds_roles_snapshot_create AFTER INSERT ON ds_roles BEGIN
  INSERT INTO ds_role_versions VALUES(NEW.id,NEW.version,NEW.settings_json,NEW.created_at);
END;

CREATE TRIGGER ds_roles_revision_guard BEFORE UPDATE ON ds_roles
WHEN NEW.user_id<>OLD.user_id OR NEW.id<>OLD.id OR NEW.created_at<>OLD.created_at
  OR NEW.request_id<>OLD.request_id OR NEW.request_digest<>OLD.request_digest
  OR OLD.status='deleted' OR NEW.revision<>OLD.revision+1
  OR NEW.version<>OLD.version+(NEW.settings_json<>OLD.settings_json)
  OR (NEW.status<>OLD.status AND NEW.version<>OLD.version)
BEGIN
  SELECT RAISE(ABORT,'DS_ROLE_REVISION_INVALID');
END;

CREATE TRIGGER ds_roles_snapshot_update AFTER UPDATE ON ds_roles
WHEN NEW.version<>OLD.version OR NEW.status<>OLD.status BEGIN
  INSERT INTO ds_role_versions
    SELECT NEW.id,NEW.version,NEW.settings_json,NEW.updated_at WHERE NEW.version<>OLD.version;
  INSERT INTO ds_role_invalidations(user_id,role_id,revision,version,kind,created_at)
    VALUES(NEW.user_id,NEW.id,NEW.revision,NEW.version,
      CASE WHEN NEW.status=OLD.status THEN 'edited'
        WHEN NEW.status='active' THEN 'restored' ELSE NEW.status END,NEW.updated_at);
  DELETE FROM ds_default_roles
    WHERE user_id=NEW.user_id AND role_ref=NEW.id AND NEW.status!='active';
END;

CREATE TRIGGER ds_role_versions_immutable BEFORE UPDATE ON ds_role_versions BEGIN
  SELECT RAISE(ABORT,'DS_ROLE_VERSION_IMMUTABLE');
END;

CREATE TRIGGER ds_role_versions_retain BEFORE DELETE ON ds_role_versions BEGIN
  SELECT RAISE(ABORT,'DS_ROLE_VERSION_RETAINED');
END;

CREATE TRIGGER ds_default_roles_insert_guard BEFORE INSERT ON ds_default_roles
WHEN NEW.role_ref NOT IN ('general','writing','coding') AND NOT EXISTS (
  SELECT 1 FROM ds_roles r WHERE r.user_id=NEW.user_id AND r.id=NEW.role_ref AND r.status='active'
) BEGIN
  SELECT RAISE(ABORT,'DS_ROLE_DEFAULT_INVALID');
END;

CREATE TRIGGER ds_default_roles_update_guard BEFORE UPDATE ON ds_default_roles
WHEN NEW.user_id<>OLD.user_id OR (NEW.role_ref NOT IN ('general','writing','coding') AND NOT EXISTS (
  SELECT 1 FROM ds_roles r WHERE r.user_id=NEW.user_id AND r.id=NEW.role_ref AND r.status='active'
)) BEGIN
  SELECT RAISE(ABORT,'DS_ROLE_DEFAULT_INVALID');
END;

CREATE INDEX conversations_role_owner ON conversations(user_id,role_ref,created_at DESC,id DESC)
  WHERE role_ref IS NOT NULL;

CREATE TRIGGER conversations_role_insert_guard BEFORE INSERT ON conversations
WHEN NEW.role_ref IS NOT NULL AND NEW.role_ref NOT IN ('general','writing','coding') AND NOT EXISTS (
  SELECT 1 FROM ds_roles r WHERE r.user_id=NEW.user_id AND r.id=NEW.role_ref AND r.status='active'
) BEGIN
  SELECT RAISE(ABORT,'DS_CONVERSATION_ROLE_INVALID');
END;

CREATE TRIGGER conversations_custom_role_immutable BEFORE UPDATE OF role_ref,user_id ON conversations
WHEN (NEW.role_ref IS NOT OLD.role_ref OR NEW.user_id<>OLD.user_id)
  AND EXISTS(SELECT 1 FROM ds_roles r WHERE r.id IN (OLD.role_ref,NEW.role_ref)) BEGIN
  SELECT RAISE(ABORT,'DS_CONVERSATION_ROLE_IMMUTABLE');
END;

-- SQLite permits a nullable FK on ADD COLUMN. The trigger enforces the
-- composite relationship without rebuilding the existing Attempts table.
ALTER TABLE chat_history_attempts ADD COLUMN role_ref TEXT REFERENCES ds_roles(id);
ALTER TABLE chat_history_attempts ADD COLUMN role_version INTEGER
  CHECK ((role_ref IS NULL AND role_version IS NULL) OR (role_ref IS NOT NULL AND role_version>=1));
CREATE INDEX chat_history_attempts_role_version ON chat_history_attempts(role_ref,role_version) WHERE role_ref IS NOT NULL;

CREATE TRIGGER chat_history_attempts_role_bind BEFORE INSERT ON chat_history_attempts
WHEN NEW.role_ref IS NOT NULL OR NEW.role_version IS NOT NULL OR EXISTS (
  SELECT 1 FROM conversations c JOIN ds_roles r ON r.id=c.role_ref WHERE c.id=NEW.conversation_id
) BEGIN
  SELECT RAISE(ABORT,'DS_ATTEMPT_ROLE_VERSION_INVALID') WHERE NOT EXISTS (
    SELECT 1 FROM conversations c JOIN ds_roles r ON r.id=c.role_ref AND r.user_id=c.user_id
    JOIN ds_role_versions v ON v.role_id=r.id AND v.version=r.version
    WHERE c.id=NEW.conversation_id AND r.status='active' AND v.role_id=NEW.role_ref AND v.version=NEW.role_version
  );
END;

CREATE TRIGGER chat_history_attempts_role_immutable BEFORE UPDATE OF role_ref,role_version ON chat_history_attempts
WHEN NEW.role_ref IS NOT OLD.role_ref OR NEW.role_version IS NOT OLD.role_version BEGIN
  SELECT RAISE(ABORT,'DS_ATTEMPT_ROLE_VERSION_IMMUTABLE');
END;

-- Preserve all previous archive rows. The new kinds keep definitions,
-- snapshots, and default metadata distinct from legacy role memory.
CREATE TABLE ds_account_merge_history_task14 (
  merge_id TEXT NOT NULL,
  source_user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('conversation','message','profile','role','conversation_memory',
    'branch','branch_message','attempt','branch_attempt','role_definition','role_version','role_default')),
  original_id TEXT NOT NULL,
  conversation_id TEXT,
  role_key TEXT,
  payload TEXT CHECK(payload IS NULL OR json_valid(payload)),
  PRIMARY KEY (merge_id,kind,original_id),
  FOREIGN KEY (merge_id,source_user_id) REFERENCES ds_account_merge_members(merge_id,user_id)
) STRICT;
INSERT INTO ds_account_merge_history_task14 SELECT * FROM ds_account_merge_history;
DROP TABLE ds_account_merge_history;
ALTER TABLE ds_account_merge_history_task14 RENAME TO ds_account_merge_history;
CREATE INDEX ds_account_merge_history_by_conversation ON ds_account_merge_history(merge_id,conversation_id,kind);
CREATE INDEX ds_account_merge_history_by_source_conversation ON ds_account_merge_history(source_user_id,conversation_id,merge_id)
  WHERE payload IS NOT NULL;
