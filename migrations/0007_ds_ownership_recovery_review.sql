CREATE TABLE ds_ownership_review_cases (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 43),
  attempt_id TEXT NOT NULL UNIQUE REFERENCES ds_ownership_attempts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  session_digest TEXT NOT NULL CHECK (length(session_digest) = 43),
  scope_digest TEXT NOT NULL CHECK (length(scope_digest) = 43),
  actor_grant TEXT NOT NULL CHECK (length(actor_grant) = 43),
  issuer TEXT NOT NULL,
  target_subject TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > requested_at),
  revoked_at INTEGER
) STRICT;

CREATE INDEX ds_ownership_review_cases_session ON ds_ownership_review_cases(session_digest, requested_at DESC);
CREATE INDEX ds_ownership_review_cases_user ON ds_ownership_review_cases(user_id);
CREATE INDEX ds_ownership_review_cases_target ON ds_ownership_review_cases(issuer, target_subject);

ALTER TABLE ds_ownership_attempts ADD COLUMN flow TEXT NOT NULL DEFAULT 'ownership'
  CHECK (flow IN ('ownership', 'review', 'reauth'));
ALTER TABLE ds_ownership_attempts ADD COLUMN review_id TEXT REFERENCES ds_ownership_review_cases(id) ON DELETE CASCADE;
CREATE INDEX ds_ownership_attempts_review ON ds_ownership_attempts(review_id) WHERE review_id IS NOT NULL;

CREATE TRIGGER ds_ownership_review_case_recorded
AFTER INSERT ON ds_ownership_review_cases
BEGIN
  UPDATE ds_ownership_attempts SET state = 'verified' WHERE id = NEW.attempt_id AND flow = 'review';
END;

CREATE TRIGGER ds_ownership_review_session_revoked
AFTER UPDATE OF revoked_at ON ds_sessions
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE ds_ownership_review_cases SET revoked_at = max(unixepoch(), requested_at)
  WHERE session_digest = NEW.token_digest AND revoked_at IS NULL AND expires_at > unixepoch();
END;

CREATE TRIGGER ds_ownership_review_account_changed
AFTER UPDATE OF verified_email, email_verified_at, status ON users
WHEN NEW.verified_email IS NOT OLD.verified_email
  OR NEW.email_verified_at IS NOT OLD.email_verified_at
  OR (NEW.status = 'suspended' AND OLD.status != 'suspended')
BEGIN
  UPDATE ds_ownership_review_cases SET revoked_at = max(unixepoch(), requested_at)
  WHERE revoked_at IS NULL AND expires_at > unixepoch() AND (
    user_id = NEW.id OR EXISTS (
      SELECT 1 FROM aeris_identities i WHERE i.user_id = NEW.id
        AND i.issuer = ds_ownership_review_cases.issuer AND i.subject = ds_ownership_review_cases.target_subject
    )
  );
END;

CREATE TRIGGER ds_ownership_review_case_revoked
AFTER UPDATE OF revoked_at ON ds_ownership_review_cases
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE ds_ownership_attempts SET state = 'cancelled'
  WHERE review_id = NEW.id AND state IN ('checking_password', 'mfa', 'checking_mfa');
  UPDATE ds_ownership_proofs SET revoked_at = max(unixepoch(), issued_at)
  WHERE revoked_at IS NULL AND consumed_at IS NULL AND expires_at > unixepoch()
    AND attempt_id IN (SELECT id FROM ds_ownership_attempts WHERE review_id = NEW.id);
END;
