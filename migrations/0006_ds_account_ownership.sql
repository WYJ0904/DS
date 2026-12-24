CREATE TABLE ds_ownership_attempts (
  id TEXT PRIMARY KEY CHECK (length(id) = 43),
  user_id TEXT NOT NULL REFERENCES users(id),
  session_digest TEXT NOT NULL CHECK (length(session_digest) = 43),
  email_verified_at TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + 300),
  state TEXT NOT NULL CHECK (state IN (
    'checking_password', 'mfa', 'checking_mfa', 'verified', 'blocked', 'cancelled', 'expired'
  )),
  method TEXT CHECK (method IN ('totp', 'email')),
  CHECK (state NOT IN ('mfa', 'checking_mfa') OR method IS NOT NULL)
) STRICT;

CREATE INDEX ds_ownership_attempts_window ON ds_ownership_attempts(user_id, created_at DESC);
CREATE INDEX ds_ownership_attempts_session ON ds_ownership_attempts(session_digest, created_at DESC);
CREATE INDEX ds_ownership_attempts_age ON ds_ownership_attempts(created_at);
CREATE UNIQUE INDEX ds_ownership_attempts_open
  ON ds_ownership_attempts(session_digest) WHERE state IN ('checking_password', 'mfa', 'checking_mfa');

CREATE TABLE ds_ownership_proofs (
  id TEXT PRIMARY KEY CHECK (length(id) = 43),
  attempt_id TEXT NOT NULL UNIQUE REFERENCES ds_ownership_attempts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  session_digest TEXT NOT NULL CHECK (length(session_digest) = 43),
  actor_grant TEXT NOT NULL CHECK (length(actor_grant) = 43),
  issuer TEXT NOT NULL,
  actor_subject TEXT NOT NULL,
  target_subject TEXT NOT NULL CHECK (target_subject != actor_subject),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 40),
  purpose TEXT NOT NULL CHECK (purpose = 'ds_account_ownership_v1'),
  method TEXT NOT NULL CHECK (method IN ('none', 'totp', 'email')),
  target_session_version INTEGER NOT NULL CHECK (target_session_version >= 1),
  target_security_version INTEGER NOT NULL CHECK (target_security_version >= 1),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at AND expires_at <= issued_at + 600),
  revoked_at INTEGER,
  consumed_at INTEGER,
  CHECK (revoked_at IS NULL OR revoked_at >= issued_at),
  CHECK (consumed_at IS NULL OR (revoked_at IS NULL AND consumed_at >= issued_at AND consumed_at < expires_at)),
  FOREIGN KEY (issuer, actor_subject) REFERENCES aeris_identities(issuer, subject)
) STRICT;

CREATE INDEX ds_ownership_proofs_session ON ds_ownership_proofs(session_digest, issued_at DESC);
CREATE INDEX ds_ownership_proofs_user ON ds_ownership_proofs(user_id);
CREATE INDEX ds_ownership_proofs_target ON ds_ownership_proofs(issuer, target_subject);

CREATE TRIGGER ds_ownership_proof_recorded
AFTER INSERT ON ds_ownership_proofs
BEGIN
  UPDATE ds_ownership_attempts SET state = 'verified' WHERE id = NEW.attempt_id;
  UPDATE ds_ownership_proofs SET revoked_at = max(unixepoch(), issued_at)
  WHERE session_digest = NEW.session_digest AND issuer = NEW.issuer AND target_subject = NEW.target_subject
    AND id != NEW.id AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at > unixepoch();
END;

CREATE TRIGGER ds_ownership_session_revoked
AFTER UPDATE OF revoked_at ON ds_sessions
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE ds_ownership_attempts SET state = 'cancelled'
  WHERE session_digest = NEW.token_digest AND state IN ('checking_password', 'mfa', 'checking_mfa');
  UPDATE ds_ownership_proofs SET revoked_at = max(unixepoch(), issued_at)
  WHERE session_digest = NEW.token_digest AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at > unixepoch();
END;

CREATE TRIGGER ds_ownership_account_changed
AFTER UPDATE OF verified_email, email_verified_at, status ON users
WHEN NEW.verified_email IS NOT OLD.verified_email
  OR NEW.email_verified_at IS NOT OLD.email_verified_at
  OR (NEW.status = 'suspended' AND OLD.status != 'suspended')
BEGIN
  UPDATE ds_ownership_attempts SET state = 'cancelled'
  WHERE user_id = NEW.id AND state IN ('checking_password', 'mfa', 'checking_mfa');
  UPDATE ds_ownership_proofs SET revoked_at = max(unixepoch(), issued_at)
  WHERE revoked_at IS NULL AND consumed_at IS NULL AND expires_at > unixepoch()
    AND (user_id = NEW.id OR EXISTS (
      SELECT 1 FROM aeris_identities i WHERE i.user_id = NEW.id
        AND i.issuer = ds_ownership_proofs.issuer AND i.subject = ds_ownership_proofs.target_subject
    ));
END;
