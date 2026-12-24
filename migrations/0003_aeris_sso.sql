CREATE TABLE ds_login_transactions (
  state_digest TEXT PRIMARY KEY NOT NULL CHECK (length(state_digest) = 43),
  browser_digest TEXT NOT NULL UNIQUE CHECK (length(browser_digest) = 43),
  code_verifier TEXT NOT NULL CHECK (length(code_verifier) = 43),
  browser_session_digest TEXT,
  replace_session_digest TEXT,
  expires_at INTEGER NOT NULL,
  claimed_at INTEGER
) STRICT;

CREATE INDEX ds_login_transactions_expiry ON ds_login_transactions(expires_at);
CREATE INDEX ds_login_transactions_replacement ON ds_login_transactions(replace_session_digest);

CREATE TABLE ds_sessions (
  token_digest TEXT PRIMARY KEY NOT NULL CHECK (length(token_digest) = 43),
  user_id TEXT NOT NULL REFERENCES users(id),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  grant_id TEXT NOT NULL CHECK (length(grant_id) = 43),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  revoked_at INTEGER,
  FOREIGN KEY (issuer, subject) REFERENCES aeris_identities(issuer, subject)
) STRICT;

CREATE INDEX ds_sessions_expiry ON ds_sessions(expires_at);
CREATE INDEX ds_sessions_user ON ds_sessions(user_id);
CREATE INDEX ds_sessions_identity ON ds_sessions(issuer, subject);
