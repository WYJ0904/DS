-- DS-local administration. The existing account and role tables remain
-- authoritative. Every account mutation starts with an audited operation.
CREATE TABLE ds_admin_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  display_name TEXT NOT NULL CHECK(length(display_name) BETWEEN 1 AND 80)
) STRICT;

CREATE TABLE ds_admin_events (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  actor_role TEXT NOT NULL CHECK(actor_role IN ('user','admin','super_admin')),
  user_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK(action IN (
    'bind_owner','profile','disable','enable','ban','unban','delete','restore','grant_admin','revoke_admin'
  )),
  previous_value TEXT,
  new_value TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (
    (action='profile' AND (new_value IS NULL OR length(new_value) BETWEEN 1 AND 80))
    OR (action<>'profile' AND new_value IS NULL)
  )
) STRICT;
CREATE UNIQUE INDEX ds_admin_single_owner_binding ON ds_admin_events(action) WHERE action='bind_owner';

CREATE TABLE ds_admin_deletions (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  deletion_id TEXT NOT NULL REFERENCES ds_admin_events(id),
  suspension_id TEXT REFERENCES ds_account_restrictions(operation_id),
  restored_at INTEGER
) STRICT;

CREATE TABLE ds_admin_grant_revocations (
  grant_id TEXT PRIMARY KEY CHECK(length(grant_id)=43),
  operation_id TEXT NOT NULL REFERENCES ds_admin_events(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX ds_admin_revocations_pending ON ds_admin_grant_revocations(user_id,revoked_at,expires_at);

CREATE TRIGGER ds_admin_authorize_operation
BEFORE INSERT ON ds_admin_events
BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.actor_user_id AND status<>'suspended')
    THEN RAISE(ABORT,'ADMIN_REQUIRED') END;
  SELECT CASE WHEN NEW.action='bind_owner' AND (
    NEW.actor_user_id<>NEW.user_id OR NEW.actor_role<>'user'
    OR EXISTS (SELECT 1 FROM ds_access_roles WHERE role='super_admin'
      OR (user_id=NEW.user_id AND role<>'user'))
  ) THEN RAISE(ABORT,'PRIVILEGED_REVIEW_REQUIRED') END;
  SELECT CASE WHEN NEW.action<>'bind_owner' AND (
    NEW.actor_role NOT IN ('admin','super_admin') OR NEW.actor_user_id=NEW.user_id
    OR NOT EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=NEW.actor_user_id AND role=NEW.actor_role)
  ) THEN RAISE(ABORT,'ADMIN_REQUIRED') END;
  SELECT CASE WHEN NEW.action IN ('bind_owner','grant_admin') AND EXISTS (
    SELECT 1 FROM ds_account_merge_locks l JOIN ds_account_merges j ON j.id=l.merge_id
    WHERE l.user_id=NEW.user_id AND (j.state<>'COMMITTED' OR j.keep_user_id<>NEW.user_id)
  ) THEN RAISE(ABORT,'PRIVILEGED_REVIEW_REQUIRED') END;
  SELECT CASE WHEN EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=NEW.user_id AND role='super_admin')
    OR (NEW.action NOT IN ('grant_admin','revoke_admin') AND EXISTS
      (SELECT 1 FROM ds_access_roles WHERE user_id=NEW.user_id AND role='admin'))
    OR (NEW.action IN ('grant_admin','revoke_admin') AND NEW.actor_role<>'super_admin')
    THEN RAISE(ABORT,'PRIVILEGED_REVIEW_REQUIRED') END;
  SELECT CASE WHEN (
    (NEW.action='restore') <> EXISTS (
      SELECT 1 FROM ds_admin_deletions WHERE user_id=NEW.user_id AND restored_at IS NULL
    )
    AND NEW.action<>'revoke_admin'
  ) THEN RAISE(ABORT,'DS_ADMIN_STATE_CHANGED') END;
  SELECT CASE WHEN NEW.action='grant_admin' AND NOT EXISTS (
    SELECT 1 FROM users u WHERE u.id=NEW.user_id AND u.status<>'suspended'
      AND coalesce((SELECT role FROM ds_access_roles WHERE user_id=u.id),'user')='user'
  ) THEN RAISE(ABORT,'DS_ADMIN_STATE_CHANGED') END;
  SELECT CASE WHEN NEW.action='revoke_admin' AND NOT EXISTS (
    SELECT 1 FROM ds_access_roles WHERE user_id=NEW.user_id AND role='admin'
  ) THEN RAISE(ABORT,'DS_ADMIN_STATE_CHANGED') END;
  SELECT CASE WHEN NEW.action IN ('disable','ban') AND NOT EXISTS (
    SELECT 1 FROM users WHERE id=NEW.user_id AND status IN ('pending','active')
  ) THEN RAISE(ABORT,'DS_ADMIN_STATE_CHANGED') END;
  SELECT CASE WHEN NEW.action IN ('enable','unban') AND NOT EXISTS (
    SELECT 1 FROM users WHERE id=NEW.user_id AND status='suspended'
      AND (SELECT action FROM ds_account_restrictions WHERE user_id=NEW.user_id ORDER BY id DESC LIMIT 1)
        =CASE NEW.action WHEN 'enable' THEN 'disable' ELSE 'ban' END
  ) THEN RAISE(ABORT,'DS_ADMIN_STATE_CHANGED') END;
END;

CREATE TRIGGER ds_admin_apply_operation
AFTER INSERT ON ds_admin_events
BEGIN
  -- Save grant revocations before 0013 invalidates the corresponding sessions.
  INSERT INTO ds_admin_grant_revocations (grant_id,operation_id,user_id,issuer,subject,expires_at)
    SELECT grant_id,NEW.id,user_id,issuer,subject,expires_at FROM ds_sessions
    WHERE user_id=NEW.user_id AND expires_at>unixepoch()
      AND NEW.action IN ('disable','ban','delete','revoke_admin','grant_admin')
    ON CONFLICT(grant_id) DO NOTHING;

  INSERT INTO ds_account_restrictions (operation_id,user_id,action,previous_status,operator_ref,case_ref)
    SELECT NEW.id,NEW.user_id,CASE NEW.action WHEN 'delete' THEN 'disable' ELSE NEW.action END,
      CASE WHEN NEW.action IN ('enable','unban') THEN (
        SELECT previous_status FROM ds_account_restrictions WHERE user_id=NEW.user_id ORDER BY id DESC LIMIT 1
      ) ELSE u.status END,NEW.actor_user_id,'ds-admin'
    FROM users u WHERE u.id=NEW.user_id AND (
      NEW.action IN ('disable','enable','ban','unban') OR (NEW.action='delete' AND u.status<>'suspended')
    );
  INSERT INTO ds_admin_deletions(user_id,deletion_id,suspension_id)
    SELECT NEW.user_id,NEW.id,(SELECT operation_id FROM ds_account_restrictions WHERE operation_id=NEW.id)
    WHERE NEW.action='delete'
    ON CONFLICT(user_id) DO UPDATE SET deletion_id=excluded.deletion_id,suspension_id=excluded.suspension_id,restored_at=NULL;
  UPDATE ds_admin_deletions SET restored_at=NEW.created_at WHERE user_id=NEW.user_id AND NEW.action='restore';
  INSERT INTO ds_account_restrictions(operation_id,user_id,action,previous_status,operator_ref,case_ref)
    SELECT NEW.id,NEW.user_id,'enable',r.previous_status,NEW.actor_user_id,'ds-admin'
    FROM ds_admin_deletions d JOIN ds_account_restrictions r ON r.operation_id=d.suspension_id
    WHERE NEW.action='restore' AND d.user_id=NEW.user_id;

  INSERT INTO ds_access_roles(user_id,role)
    SELECT NEW.user_id,CASE NEW.action WHEN 'grant_admin' THEN 'admin' WHEN 'bind_owner' THEN 'super_admin' ELSE 'user' END
    WHERE NEW.action IN ('grant_admin','revoke_admin','bind_owner')
    ON CONFLICT(user_id) DO UPDATE SET role=excluded.role,changed_at=NEW.created_at;
  UPDATE ds_sessions SET revoked_at=max(unixepoch(),created_at)
    WHERE user_id=NEW.user_id AND revoked_at IS NULL
      AND NEW.action IN ('delete','grant_admin','revoke_admin');

  INSERT INTO ds_admin_profiles(user_id,display_name)
    SELECT NEW.user_id,NEW.new_value WHERE NEW.action='profile' AND NEW.new_value IS NOT NULL
    ON CONFLICT(user_id) DO UPDATE SET display_name=excluded.display_name;
  DELETE FROM ds_admin_profiles WHERE user_id=NEW.user_id AND NEW.action='profile' AND NEW.new_value IS NULL;
END;

-- An older application version still sees the suspended account and retains its
-- stable identity. Even an attempted status release must first restore it here.
CREATE TRIGGER ds_admin_preserve_deleted_status
BEFORE UPDATE OF status ON users
WHEN NEW.status<>'suspended' AND EXISTS (
  SELECT 1 FROM ds_admin_deletions WHERE user_id=OLD.id AND restored_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT,'DS_ADMIN_RESTORE_REQUIRED');
END;

CREATE TRIGGER ds_admin_preserve_deleted_identity_update
BEFORE UPDATE ON aeris_identities
WHEN EXISTS (SELECT 1 FROM ds_admin_deletions WHERE user_id=OLD.user_id AND restored_at IS NULL)
BEGIN
  SELECT RAISE(ABORT,'DS_ADMIN_RESTORE_REQUIRED');
END;

CREATE TRIGGER ds_admin_preserve_deleted_identity_delete
BEFORE DELETE ON aeris_identities
WHEN EXISTS (SELECT 1 FROM ds_admin_deletions WHERE user_id=OLD.user_id AND restored_at IS NULL)
BEGIN
  SELECT RAISE(ABORT,'DS_ADMIN_RESTORE_REQUIRED');
END;

CREATE TRIGGER ds_admin_events_no_update BEFORE UPDATE ON ds_admin_events
BEGIN SELECT RAISE(ABORT,'DS_ADMIN_AUDIT_IMMUTABLE'); END;

CREATE TRIGGER ds_admin_events_no_delete BEFORE DELETE ON ds_admin_events
BEGIN SELECT RAISE(ABORT,'DS_ADMIN_AUDIT_IMMUTABLE'); END;
