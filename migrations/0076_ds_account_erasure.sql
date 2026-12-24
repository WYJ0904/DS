-- An authenticated, replayable erasure event is independent of DS sessions.
CREATE TABLE ds_account_erasures (
  id TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT REFERENCES users(id),
  occurred_at TEXT NOT NULL,
  received_at INTEGER NOT NULL DEFAULT(unixepoch()),
  completed_at INTEGER,
  UNIQUE(issuer,subject)
) STRICT;
CREATE INDEX ds_account_erasure_user ON ds_account_erasures(user_id) WHERE user_id IS NOT NULL;

-- A backchannel grant verified just before erasure must not create a new account.
CREATE TRIGGER ds_erased_subject_no_login BEFORE INSERT ON aeris_identities
WHEN EXISTS(SELECT 1 FROM ds_account_erasures WHERE issuer=NEW.issuer AND subject=NEW.subject)
BEGIN SELECT RAISE(ABORT,'DS_ACCOUNT_ERASED'); END;

-- The retained finance/audit account ID can never be restored to a live account.
CREATE TRIGGER ds_erased_account_no_restore BEFORE UPDATE OF status ON users
WHEN NEW.status<>'suspended' AND EXISTS(SELECT 1 FROM ds_account_erasures WHERE user_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'DS_ACCOUNT_ERASED'); END;

-- Role versions stay immutable for all accounts except confirmed erasure.
DROP TRIGGER ds_role_versions_retain;
CREATE TRIGGER ds_role_versions_retain BEFORE DELETE ON ds_role_versions
WHEN NOT EXISTS(SELECT 1 FROM ds_roles r JOIN ds_account_erasures e ON e.user_id=r.user_id WHERE r.id=OLD.role_id)
BEGIN SELECT RAISE(ABORT,'DS_ROLE_VERSION_RETAINED'); END;

CREATE TABLE ds_account_erasure_objects (
  account_id TEXT NOT NULL REFERENCES users(id),
  bucket TEXT NOT NULL CHECK(bucket IN ('files','import','originals')),
  object_key TEXT NOT NULL,
  is_prefix INTEGER NOT NULL DEFAULT 0 CHECK(is_prefix IN (0,1)),
  removed_at INTEGER,
  PRIMARY KEY(account_id,bucket,object_key)
) STRICT;

-- Redact personal display names while retaining the actor, target, event and timestamp.
DROP TRIGGER ds_admin_events_no_update;
CREATE TRIGGER ds_admin_events_no_update BEFORE UPDATE ON ds_admin_events
WHEN NOT (
  OLD.action='profile' AND NEW.action=OLD.action AND NEW.id=OLD.id
  AND NEW.actor_user_id=OLD.actor_user_id AND NEW.actor_role=OLD.actor_role
  AND NEW.user_id=OLD.user_id AND NEW.created_at=OLD.created_at
  AND NEW.previous_value IS NULL AND NEW.new_value IS NULL
  AND EXISTS(SELECT 1 FROM ds_account_erasures WHERE user_id=OLD.user_id AND completed_at IS NULL)
)
BEGIN SELECT RAISE(ABORT,'DS_ADMIN_AUDIT_IMMUTABLE'); END;
