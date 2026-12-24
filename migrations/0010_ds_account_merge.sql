-- Task 08 remains the authority for plan selection. Task 09 stores execution,
-- independently verified authority, reversible archive copies and receipts.
CREATE TABLE ds_account_merge_sandbox (
  sandbox_id TEXT PRIMARY KEY CHECK(length(sandbox_id)=43)
) STRICT;
CREATE TABLE ds_account_merge_test_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  sandbox_id TEXT NOT NULL REFERENCES ds_account_merge_sandbox(sandbox_id)
) STRICT;
CREATE TABLE ds_account_merges (
  id TEXT PRIMARY KEY CHECK(length(id)=43),
  preview_id TEXT NOT NULL UNIQUE REFERENCES ds_merge_preview_plans(id),
  version TEXT NOT NULL CHECK(length(version)=43),
  sandbox_id TEXT NOT NULL REFERENCES ds_account_merge_sandbox(sandbox_id),
  client_key TEXT NOT NULL CHECK(length(client_key)=43),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  issuer TEXT NOT NULL,
  actor_subject TEXT NOT NULL,
  keep_user_id TEXT NOT NULL REFERENCES users(id),
  config_user_id TEXT NOT NULL REFERENCES users(id),
  current_authorization TEXT,
  state TEXT NOT NULL DEFAULT 'PREPARED' CHECK(state IN (
    'PREPARED','AUTHORIZATION_VERIFIED','APPLYING','VERIFYING','COMMITTED','FAILED_RECOVERABLE',
    'NEEDS_RECONCILIATION','COMPENSATING','COMPENSATED','CANCELLED'
  )),
  resume_state TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
  archive_summary TEXT CHECK(archive_summary IS NULL OR json_valid(archive_summary)),
  aeris_receipt TEXT CHECK(aeris_receipt IS NULL OR json_valid(aeris_receipt)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  changed_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(actor_user_id,client_key),
  FOREIGN KEY (issuer,actor_subject) REFERENCES aeris_identities(issuer,subject),
  CHECK ((state IN ('FAILED_RECOVERABLE','NEEDS_RECONCILIATION','COMPENSATING'))=(resume_state IS NOT NULL)),
  CHECK (resume_state IS NULL OR resume_state IN ('PREPARED','AUTHORIZATION_VERIFIED','APPLYING','VERIFYING','COMMITTED')),
  CHECK (state!='COMMITTED' OR (aeris_receipt IS NOT NULL AND archive_summary IS NOT NULL))
) STRICT;
CREATE INDEX ds_account_merge_by_target ON ds_account_merges(keep_user_id,state,changed_at);
CREATE INDEX ds_account_merge_by_actor ON ds_account_merges(actor_user_id,changed_at);

CREATE TABLE ds_account_merge_members (
  merge_id TEXT NOT NULL REFERENCES ds_account_merges(id),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  label TEXT NOT NULL,
  verified_email TEXT NOT NULL,
  email_verified_at TEXT NOT NULL,
  session_version INTEGER NOT NULL CHECK(session_version>=1),
  security_version INTEGER NOT NULL CHECK(security_version>=1),
  linked_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (merge_id,user_id),
  UNIQUE (merge_id,issuer,subject),
  FOREIGN KEY (issuer,subject) REFERENCES aeris_identities(issuer,subject)
) STRICT;
CREATE TABLE ds_account_merge_authorizations (
  id TEXT PRIMARY KEY CHECK(length(id)=43),
  merge_id TEXT NOT NULL REFERENCES ds_account_merges(id),
  preview_id TEXT NOT NULL REFERENCES ds_merge_preview_plans(id),
  preview_version TEXT NOT NULL CHECK(length(preview_version)=43),
  session_digest TEXT NOT NULL CHECK(length(session_digest)=43),
  grant_id TEXT NOT NULL CHECK(length(grant_id)=43),
  statement_version TEXT NOT NULL CHECK(statement_version='ds_account_merge_execute_v1'),
  proof_refs TEXT NOT NULL CHECK(json_valid(proof_refs) AND json_array_length(proof_refs) BETWEEN 1 AND 16),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at AND expires_at<=created_at+180),
  accepted_at INTEGER CHECK(accepted_at>=created_at AND accepted_at<expires_at)
) STRICT;
CREATE INDEX ds_account_merge_auth_by_job ON ds_account_merge_authorizations(merge_id,created_at);

CREATE TABLE ds_account_merge_locks (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  merge_id TEXT NOT NULL REFERENCES ds_account_merges(id)
) STRICT;
CREATE INDEX ds_account_merge_locks_by_job ON ds_account_merge_locks(merge_id);

CREATE TABLE ds_account_merge_history (
  merge_id TEXT NOT NULL,
  source_user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('conversation','message','profile','role','conversation_memory')),
  original_id TEXT NOT NULL,
  conversation_id TEXT,
  role_key TEXT,
  payload TEXT CHECK(payload IS NULL OR json_valid(payload)),
  PRIMARY KEY (merge_id,kind,original_id),
  FOREIGN KEY (merge_id,source_user_id) REFERENCES ds_account_merge_members(merge_id,user_id)
) STRICT;
CREATE INDEX ds_account_merge_history_by_conversation ON ds_account_merge_history(merge_id,conversation_id,kind);

CREATE TABLE ds_account_merge_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_id TEXT NOT NULL REFERENCES ds_account_merges(id),
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  authorization_id TEXT,
  reason TEXT,
  occurred_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
CREATE INDEX ds_account_merge_events_by_job ON ds_account_merge_events(merge_id,seq);

CREATE TRIGGER ds_account_merge_prepared AFTER INSERT ON ds_account_merges BEGIN
  INSERT INTO ds_account_merge_events(merge_id,state,revision) VALUES(NEW.id,NEW.state,NEW.revision);
END;
CREATE TRIGGER ds_account_merge_transition BEFORE UPDATE OF state ON ds_account_merges
WHEN OLD.state<>NEW.state AND NOT (
  (OLD.state='PREPARED' AND NEW.state IN ('AUTHORIZATION_VERIFIED','COMPENSATING'))
  OR (OLD.state='AUTHORIZATION_VERIFIED' AND NEW.state IN ('APPLYING','COMPENSATING','FAILED_RECOVERABLE'))
  OR (OLD.state='APPLYING' AND NEW.state IN ('VERIFYING','COMPENSATING','FAILED_RECOVERABLE','NEEDS_RECONCILIATION'))
  OR (OLD.state='VERIFYING' AND NEW.state IN ('COMMITTED','COMPENSATING','FAILED_RECOVERABLE','NEEDS_RECONCILIATION'))
  OR (OLD.state IN ('FAILED_RECOVERABLE','NEEDS_RECONCILIATION') AND NEW.state IN (OLD.resume_state,'COMPENSATING'))
  OR (OLD.state='COMMITTED' AND NEW.state='COMPENSATING')
  OR (OLD.state='COMPENSATING' AND NEW.state IN ('COMPENSATED','CANCELLED'))
) BEGIN
  SELECT RAISE(ABORT,'invalid DS merge transition');
END;
CREATE TRIGGER ds_account_merge_claim AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state='PREPARED' AND NEW.state='AUTHORIZATION_VERIFIED' BEGIN
  SELECT RAISE(ABORT,'source retains a committed archive') WHERE EXISTS (
    SELECT 1 FROM ds_account_merge_members m
    JOIN ds_account_merges j ON j.keep_user_id=m.user_id AND j.state='COMMITTED'
    WHERE m.merge_id=NEW.id AND m.user_id<>NEW.keep_user_id
  );
  INSERT INTO ds_account_merge_locks(user_id,merge_id)
  SELECT user_id,NEW.id FROM ds_account_merge_members WHERE merge_id=NEW.id;
END;
CREATE TRIGGER ds_account_merge_release AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>NEW.state AND NEW.state IN ('COMMITTED','COMPENSATED','CANCELLED') BEGIN
  DELETE FROM ds_account_merge_locks WHERE merge_id=NEW.id AND (NEW.state<>'COMMITTED' OR user_id=NEW.keep_user_id);
END;
CREATE TRIGGER ds_account_merge_audited AFTER UPDATE ON ds_account_merges
WHEN OLD.revision<>NEW.revision BEGIN
  INSERT INTO ds_account_merge_events(merge_id,state,revision,authorization_id,reason)
  VALUES(NEW.id,NEW.state,NEW.revision,NEW.current_authorization,NEW.error_code);
END;
