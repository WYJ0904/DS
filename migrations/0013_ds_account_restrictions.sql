-- DS-only operator actions. The effective status is shared with existing login,
-- ownership, eligibility and merge checks. Aeris state is never changed here.
CREATE TABLE ds_account_restrictions (
  id INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE CHECK (length(trim(operation_id)) BETWEEN 1 AND 120),
  user_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('disable', 'ban', 'enable', 'unban')),
  previous_status TEXT NOT NULL CHECK (previous_status IN ('pending', 'active')),
  operator_ref TEXT NOT NULL CHECK (length(trim(operator_ref)) BETWEEN 1 AND 120),
  case_ref TEXT NOT NULL CHECK (length(trim(case_ref)) BETWEEN 1 AND 120),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

CREATE INDEX ds_account_restrictions_user_latest ON ds_account_restrictions(user_id, id DESC);

CREATE TRIGGER ds_account_restriction_transition
BEFORE INSERT ON ds_account_restrictions
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM ds_account_restrictions WHERE id = NEW.id OR operation_id = NEW.operation_id
  ) THEN RAISE(ABORT, 'DS_RESTRICTION_OPERATION_EXISTS') END;

  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM ds_access_roles WHERE user_id = NEW.user_id AND role = 'super_admin'
  ) THEN RAISE(ABORT, 'PRIVILEGED_REVIEW_REQUIRED') END;

  SELECT CASE WHEN NEW.action IN ('disable', 'ban') AND NOT EXISTS (
    SELECT 1 FROM users WHERE id = NEW.user_id AND status = NEW.previous_status
  ) THEN RAISE(ABORT, 'DS_RESTRICTION_STATE_CHANGED') END;

  SELECT CASE WHEN NEW.action IN ('enable', 'unban') AND NOT EXISTS (
    SELECT 1 FROM users u JOIN ds_account_restrictions previous
      ON previous.id = (SELECT max(id) FROM ds_account_restrictions WHERE user_id = u.id)
    WHERE u.id = NEW.user_id AND u.status = 'suspended' AND previous.previous_status = NEW.previous_status
      AND previous.action = CASE NEW.action WHEN 'enable' THEN 'disable' ELSE 'ban' END
  ) THEN RAISE(ABORT, 'DS_RESTRICTION_STATE_CHANGED') END;
END;

CREATE TRIGGER ds_account_restriction_apply
AFTER INSERT ON ds_account_restrictions
BEGIN
  SELECT CASE WHEN NEW.id <> (SELECT max(id) FROM ds_account_restrictions WHERE user_id = NEW.user_id)
    THEN RAISE(ABORT, 'DS_RESTRICTION_STATE_CHANGED') END;

  UPDATE users SET status = CASE WHEN NEW.action IN ('disable', 'ban') THEN 'suspended' ELSE NEW.previous_status END
    WHERE id = NEW.user_id;

  UPDATE ds_sessions SET revoked_at = max(unixepoch(), created_at)
    WHERE user_id = NEW.user_id AND revoked_at IS NULL AND NEW.action IN ('disable', 'ban');
END;

CREATE TRIGGER ds_account_restriction_requires_release
BEFORE UPDATE OF status ON users
WHEN OLD.status = 'suspended' AND NEW.status <> 'suspended'
  AND (SELECT action FROM ds_account_restrictions WHERE user_id = OLD.id ORDER BY id DESC LIMIT 1) IN ('disable', 'ban')
BEGIN
  SELECT RAISE(ABORT, 'DS_RESTRICTION_RELEASE_REQUIRED');
END;

CREATE TRIGGER ds_account_restriction_no_update
BEFORE UPDATE ON ds_account_restrictions
BEGIN
  SELECT RAISE(ABORT, 'DS_RESTRICTION_AUDIT_IMMUTABLE');
END;

CREATE TRIGGER ds_account_restriction_no_delete
BEFORE DELETE ON ds_account_restrictions
BEGIN
  SELECT RAISE(ABORT, 'DS_RESTRICTION_AUDIT_IMMUTABLE');
END;
