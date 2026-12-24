-- Record immediate source-admin revocation against the committed Task 09 job.
-- The keeper's later live Task 10 validation remains separate.
DROP TRIGGER ds_eligibility_apply_merge_sync;

ALTER TABLE ds_access_role_events RENAME TO ds_access_role_events_prior;
CREATE TABLE ds_access_role_events (
  merge_id TEXT NOT NULL REFERENCES ds_account_merges(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  previous_role TEXT NOT NULL CHECK(previous_role='admin'),
  new_role TEXT NOT NULL CHECK(new_role='user'),
  occurred_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(merge_id,user_id)
) STRICT;
INSERT INTO ds_access_role_events SELECT * FROM ds_access_role_events_prior;
DROP TABLE ds_access_role_events_prior;

DROP INDEX ds_eligibility_grant_merge;
ALTER TABLE ds_eligibility_grant_revocations RENAME TO ds_eligibility_grant_revocations_prior;
CREATE TABLE ds_eligibility_grant_revocations (
  grant_id TEXT PRIMARY KEY CHECK(length(grant_id)=43),
  merge_id TEXT NOT NULL REFERENCES ds_account_merges(id),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
INSERT INTO ds_eligibility_grant_revocations SELECT * FROM ds_eligibility_grant_revocations_prior;
DROP TABLE ds_eligibility_grant_revocations_prior;
CREATE INDEX ds_eligibility_grant_merge ON ds_eligibility_grant_revocations(merge_id,revoked_at,expires_at);

CREATE TRIGGER ds_eligibility_revoke_admin_at_commit
AFTER UPDATE OF state ON ds_account_merges
WHEN NEW.state='COMMITTED' AND OLD.state<>'COMMITTED'
BEGIN
  INSERT INTO ds_access_role_events(merge_id,user_id,previous_role,new_role)
    SELECT NEW.id,r.user_id,'admin','user' FROM ds_access_roles r
    JOIN ds_account_merge_members m ON m.user_id=r.user_id
    WHERE m.merge_id=NEW.id AND m.user_id<>NEW.keep_user_id AND r.role='admin';
  INSERT INTO ds_eligibility_grant_revocations(grant_id,merge_id,issuer,subject,expires_at)
    SELECT s.grant_id,NEW.id,s.issuer,s.subject,s.expires_at FROM ds_sessions s
    JOIN ds_access_role_events a ON a.user_id=s.user_id
    WHERE a.merge_id=NEW.id AND s.revoked_at IS NULL AND s.expires_at>unixepoch()
    ON CONFLICT(grant_id) DO NOTHING;
  UPDATE ds_sessions SET revoked_at=unixepoch()
    WHERE revoked_at IS NULL AND user_id IN (SELECT user_id FROM ds_access_role_events WHERE merge_id=NEW.id);
  UPDATE ds_access_roles SET role='user',changed_at=unixepoch()
    WHERE user_id IN (SELECT user_id FROM ds_access_role_events WHERE merge_id=NEW.id);
END;

CREATE TRIGGER ds_eligibility_apply_merge_sync
AFTER INSERT ON ds_eligibility_merge_sync
BEGIN
  -- Accept Task 09 merges that were committed before the immediate guard.
  INSERT INTO ds_access_role_events(merge_id,user_id,previous_role,new_role)
    SELECT NEW.merge_id,r.user_id,r.role,'user' FROM ds_access_roles r
    JOIN ds_account_merge_members m ON m.user_id=r.user_id
    WHERE m.merge_id=NEW.merge_id AND m.user_id<>NEW.keep_user_id AND r.role='admin'
    ON CONFLICT(merge_id,user_id) DO NOTHING;
  UPDATE ds_access_roles SET role='user',changed_at=unixepoch()
    WHERE role='admin' AND user_id IN (SELECT user_id FROM ds_access_role_events WHERE merge_id=NEW.merge_id);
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
