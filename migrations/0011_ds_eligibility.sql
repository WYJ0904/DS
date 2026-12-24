-- A verified email is allowed on multiple DS login accounts. Its usage identity
-- and current owner are recorded separately and survive email/role changes.
CREATE INDEX ds_users_verified_email_normalized ON users(lower(trim(verified_email)))
  WHERE email_verified_at IS NOT NULL AND email_verified_at <> '';
CREATE INDEX ds_account_merge_members_user ON ds_account_merge_members(user_id, merge_id);

CREATE TABLE ds_access_roles (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('admin','super_admin','user')),
  changed_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

CREATE TABLE ds_eligibility_merge_sync (
  merge_id TEXT PRIMARY KEY REFERENCES ds_account_merges(id),
  merge_version TEXT NOT NULL CHECK(length(merge_version)=43),
  keep_user_id TEXT NOT NULL REFERENCES users(id),
  aeris_digest TEXT NOT NULL CHECK(length(aeris_digest)=64 AND aeris_digest NOT GLOB '*[^a-f0-9]*'),
  synced_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

CREATE TABLE ds_access_role_events (
  merge_id TEXT NOT NULL REFERENCES ds_eligibility_merge_sync(merge_id),
  user_id TEXT NOT NULL REFERENCES users(id),
  previous_role TEXT NOT NULL CHECK(previous_role='admin'),
  new_role TEXT NOT NULL CHECK(new_role='user'),
  occurred_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(merge_id,user_id)
) STRICT;

CREATE TABLE ds_eligibility_grant_revocations (
  grant_id TEXT PRIMARY KEY CHECK(length(grant_id)=43),
  merge_id TEXT NOT NULL REFERENCES ds_eligibility_merge_sync(merge_id),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX ds_eligibility_grant_merge ON ds_eligibility_grant_revocations(merge_id,revoked_at,expires_at);

CREATE TABLE ds_eligibility_emails (
  normalized_email TEXT PRIMARY KEY CHECK(length(normalized_email) BETWEEN 3 AND 254
    AND normalized_email=lower(trim(normalized_email))),
  email_key TEXT NOT NULL UNIQUE CHECK(length(email_key)=43),
  original_user_id TEXT NOT NULL REFERENCES users(id),
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  previous_owner_user_id TEXT REFERENCES users(id),
  transfer_merge_id TEXT REFERENCES ds_eligibility_merge_sync(merge_id),
  CHECK((previous_owner_user_id IS NULL)=(transfer_merge_id IS NULL))
) STRICT;
CREATE INDEX ds_eligibility_email_original ON ds_eligibility_emails(original_user_id);
CREATE INDEX ds_eligibility_email_owner ON ds_eligibility_emails(owner_user_id);
CREATE INDEX ds_eligibility_email_transfer ON ds_eligibility_emails(transfer_merge_id);

-- Task 10 implements only local DS administrator demotion. A source DS
-- super-administrator requires a separate, explicitly authorized succession.
CREATE TRIGGER ds_eligibility_protect_merge_privilege
BEFORE UPDATE OF state ON ds_account_merges
WHEN NEW.state IN ('AUTHORIZATION_VERIFIED','COMMITTED') AND OLD.state<>NEW.state
  AND EXISTS (
    SELECT 1 FROM ds_account_merge_members m JOIN ds_access_roles r ON r.user_id=m.user_id
    WHERE m.merge_id=NEW.id AND m.user_id<>NEW.keep_user_id AND r.role='super_admin'
  )
BEGIN
  SELECT RAISE(ABORT,'PRIVILEGED_REVIEW_REQUIRED');
END;

CREATE TRIGGER ds_eligibility_preserve_last_super_admin
BEFORE UPDATE ON ds_access_roles
WHEN OLD.role='super_admin' AND (NEW.role<>'super_admin' OR NEW.user_id<>OLD.user_id)
BEGIN
  SELECT RAISE(ABORT,'PRIVILEGED_REVIEW_REQUIRED');
END;

CREATE TRIGGER ds_eligibility_prevent_source_role_insert
BEFORE INSERT ON ds_access_roles
WHEN NEW.role<>'user' AND EXISTS (
  SELECT 1 FROM ds_account_merge_locks l JOIN ds_account_merges j ON j.id=l.merge_id
  WHERE l.user_id=NEW.user_id AND j.keep_user_id<>NEW.user_id AND j.state='COMMITTED'
)
BEGIN
  SELECT RAISE(ABORT,'PRIVILEGED_REVIEW_REQUIRED');
END;

CREATE TRIGGER ds_eligibility_prevent_source_role_update
BEFORE UPDATE ON ds_access_roles
WHEN (NEW.user_id<>OLD.user_id OR NEW.role<>OLD.role) AND NEW.role<>'user' AND EXISTS (
  SELECT 1 FROM ds_account_merge_locks l JOIN ds_account_merges j ON j.id=l.merge_id
  WHERE l.user_id=NEW.user_id AND j.keep_user_id<>NEW.user_id AND j.state='COMMITTED'
)
BEGIN
  SELECT RAISE(ABORT,'PRIVILEGED_REVIEW_REQUIRED');
END;

CREATE TRIGGER ds_eligibility_preserve_role_history
BEFORE DELETE ON ds_access_roles
BEGIN
  SELECT RAISE(ABORT,'DS access roles must be updated with audit');
END;

CREATE TRIGGER ds_eligibility_check_merge_sync
BEFORE INSERT ON ds_eligibility_merge_sync
BEGIN
  SELECT RAISE(ABORT,'invalid DS eligibility merge') WHERE NOT EXISTS (
    SELECT 1 FROM ds_account_merges j WHERE j.id=NEW.merge_id AND j.version=NEW.merge_version
      AND j.keep_user_id=NEW.keep_user_id AND j.state='COMMITTED'
      AND j.aeris_receipt->>'$.digest'=NEW.aeris_digest
  );
  SELECT RAISE(ABORT,'PRIVILEGED_REVIEW_REQUIRED') WHERE EXISTS (
    SELECT 1 FROM ds_account_merge_members m JOIN ds_access_roles r ON r.user_id=m.user_id
    WHERE m.merge_id=NEW.merge_id AND m.user_id<>NEW.keep_user_id AND r.role='super_admin'
  );
END;

CREATE TRIGGER ds_eligibility_apply_merge_sync
AFTER INSERT ON ds_eligibility_merge_sync
BEGIN
  INSERT INTO ds_access_role_events(merge_id,user_id,previous_role,new_role)
    SELECT NEW.merge_id,r.user_id,r.role,'user' FROM ds_access_roles r
    JOIN ds_account_merge_members m ON m.user_id=r.user_id
    WHERE m.merge_id=NEW.merge_id AND m.user_id<>NEW.keep_user_id AND r.role='admin';
  UPDATE ds_access_roles SET role='user', changed_at=unixepoch()
    WHERE user_id IN (SELECT user_id FROM ds_access_role_events WHERE merge_id=NEW.merge_id);
  INSERT INTO ds_eligibility_grant_revocations(grant_id,merge_id,issuer,subject,expires_at)
    SELECT grant_id,NEW.merge_id,issuer,subject,expires_at FROM ds_sessions
    WHERE revoked_at IS NULL AND expires_at>unixepoch() AND user_id IN (
      SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.merge_id AND user_id<>NEW.keep_user_id
    ) ON CONFLICT(grant_id) DO NOTHING;
  UPDATE ds_sessions SET revoked_at=unixepoch()
    WHERE revoked_at IS NULL AND user_id IN (
      SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.merge_id AND user_id<>NEW.keep_user_id
    );
END;

CREATE TRIGGER ds_eligibility_restore_email_after_compensation
AFTER UPDATE OF state ON ds_account_merges
WHEN NEW.state='COMPENSATED' AND OLD.state<>NEW.state
BEGIN
  UPDATE ds_eligibility_emails SET owner_user_id=previous_owner_user_id,
    previous_owner_user_id=NULL, transfer_merge_id=NULL WHERE transfer_merge_id=NEW.id;
END;
