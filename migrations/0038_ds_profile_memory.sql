CREATE TABLE ds_profile_memory_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
  automation_blocked_until INTEGER NOT NULL DEFAULT 0 CHECK(automation_blocked_until>=0)
) STRICT;

CREATE TABLE ds_profile_memories (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT,
  content_fingerprint TEXT,
  category TEXT NOT NULL CHECK(category IN
    ('preference','background','routine','relationship','health','finance','politics','sexuality','other')),
  source_type TEXT NOT NULL CHECK(source_type IN ('manual','explicit','proposed','automatic')),
  source_conversation_id TEXT,
  source_message_id TEXT,
  role_ref TEXT,
  confidence TEXT NOT NULL CHECK(confidence IN ('user_stated','unverified')),
  user_confirmed INTEGER NOT NULL CHECK(user_confirmed IN (0,1)),
  authorized INTEGER NOT NULL CHECK(authorized IN (0,1)),
  sensitive INTEGER NOT NULL CHECK(sensitive IN (0,1)),
  visibility TEXT NOT NULL CHECK(visibility IN ('private','shared')),
  revision INTEGER NOT NULL CHECK(revision>=1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT,
  CHECK(authorized<=user_confirmed),
  CHECK((user_confirmed=1)=(confidence='user_stated')),
  CHECK(visibility='private' OR (authorized=1 AND user_confirmed=1)),
  CHECK(source_message_id IS NULL OR source_conversation_id IS NOT NULL),
  CHECK((deleted_at IS NULL AND content IS NOT NULL AND length(CAST(content AS BLOB)) BETWEEN 1 AND 512
      AND content_fingerprint IS NOT NULL AND length(content_fingerprint)=64)
    OR (deleted_at IS NOT NULL AND content IS NULL AND content_fingerprint IS NULL AND authorized=0
      AND visibility='private' AND role_ref IS NULL AND source_conversation_id IS NULL AND source_message_id IS NULL))
) STRICT;

CREATE UNIQUE INDEX ds_profile_memory_active_content ON ds_profile_memories(user_id,content_fingerprint)
  WHERE deleted_at IS NULL;
CREATE INDEX ds_profile_memory_active_owner ON ds_profile_memories(user_id,updated_at DESC,id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE ds_profile_memory_exclusions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content_fingerprint TEXT NOT NULL CHECK(length(content_fingerprint)=64),
  expires_at INTEGER NOT NULL CHECK(expires_at>0),
  PRIMARY KEY(user_id,content_fingerprint)
) STRICT;

CREATE INDEX ds_profile_memory_exclusions_expiry ON ds_profile_memory_exclusions(expires_at);

CREATE TABLE ds_profile_memory_clear_tokens (
  token_digest TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  session_digest TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK(profile_revision>=0),
  expires_at INTEGER NOT NULL,
  count INTEGER NOT NULL CHECK(count BETWEEN 0 AND 100),
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1))
) STRICT;

CREATE TRIGGER ds_profile_memory_revision_on_insert AFTER INSERT ON ds_profile_memories BEGIN
  DELETE FROM ds_profile_memory_exclusions WHERE expires_at<=unixepoch();
  INSERT INTO ds_profile_memory_settings(user_id,revision) VALUES(NEW.user_id,1)
    ON CONFLICT(user_id) DO UPDATE SET revision=revision+1;
END;

CREATE TRIGGER ds_profile_memory_revision_on_update AFTER UPDATE ON ds_profile_memories BEGIN
  DELETE FROM ds_profile_memory_exclusions WHERE expires_at<=unixepoch();
  INSERT INTO ds_profile_memory_exclusions(user_id,content_fingerprint,expires_at)
    SELECT OLD.user_id,OLD.content_fingerprint,unixepoch()+2592000
    WHERE NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
    ON CONFLICT(user_id,content_fingerprint) DO UPDATE SET expires_at=excluded.expires_at;
  DELETE FROM ds_profile_memory_exclusions WHERE user_id=OLD.user_id AND content_fingerprint IN (
    SELECT content_fingerprint FROM ds_profile_memory_exclusions WHERE user_id=OLD.user_id
    ORDER BY expires_at DESC,content_fingerprint LIMIT -1 OFFSET 256
  );
  INSERT INTO ds_profile_memory_settings(user_id,revision,automation_blocked_until)
    VALUES(NEW.user_id,1,CASE WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
      THEN unixepoch()+2592000 ELSE 0 END)
    ON CONFLICT(user_id) DO UPDATE SET revision=revision+1,
      automation_blocked_until=MAX(automation_blocked_until,excluded.automation_blocked_until);
  UPDATE ds_profile_memory_settings SET revision=revision+1 WHERE user_id=OLD.user_id AND OLD.user_id<>NEW.user_id;
END;

CREATE TRIGGER ds_profile_memory_clear_consumed AFTER UPDATE OF consumed ON ds_profile_memory_clear_tokens
WHEN OLD.consumed=0 AND NEW.consumed=1 BEGIN
  UPDATE ds_profile_memories SET content=NULL, content_fingerprint=NULL,
    source_conversation_id=NULL, source_message_id=NULL, role_ref=NULL,
    category='other', sensitive=0, authorized=0, visibility='private', revision=revision+1,
    deleted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE user_id=NEW.user_id AND deleted_at IS NULL;
  INSERT INTO ds_profile_memory_settings(user_id,revision,automation_blocked_until)
    VALUES(NEW.user_id,1,unixepoch()+2592000)
    ON CONFLICT(user_id) DO UPDATE SET revision=revision+1,
      automation_blocked_until=MAX(automation_blocked_until,excluded.automation_blocked_until);
END;

-- Legacy merge consent covers its read-only archive. Long-term profiles keep
-- their original owner and can be re-authorized only after source access resumes.
CREATE TRIGGER ds_profile_memory_merge_privacy AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  UPDATE ds_profile_memories SET authorized=0, visibility='private', revision=revision+1,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE deleted_at IS NULL AND (authorized=1 OR visibility='shared') AND user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
  );
  DELETE FROM ds_profile_memory_clear_tokens WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id
  );
END;

-- Ending one session invalidates only confirmations issued to that session.
CREATE TRIGGER ds_profile_memory_session_revoked AFTER UPDATE OF revoked_at ON ds_sessions
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  DELETE FROM ds_profile_memory_clear_tokens WHERE user_id=OLD.user_id AND session_digest=OLD.token_digest;
END;

CREATE TRIGGER ds_profile_memory_session_removed AFTER DELETE ON ds_sessions BEGIN
  DELETE FROM ds_profile_memory_clear_tokens WHERE user_id=OLD.user_id AND session_digest=OLD.token_digest;
END;

-- The existing audited DS deletion is the account closure authority for this
-- feature. Restoring that account does not restore the removed private profile.
CREATE TRIGGER ds_profile_memory_account_closed AFTER INSERT ON ds_admin_events
WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_profile_memory_clear_tokens WHERE user_id=NEW.user_id;
  DELETE FROM ds_profile_memories WHERE user_id=NEW.user_id;
  DELETE FROM ds_profile_memory_exclusions WHERE user_id=NEW.user_id;
  DELETE FROM ds_profile_memory_settings WHERE user_id=NEW.user_id;
END;
