-- DS Task 06: independent DS email proof, never Aeris security email trust.
-- code_mac and target_digest are domain-separated HMAC-SHA256 values under a DS-only key.
CREATE TABLE ds_email_challenges (
  challenge_id TEXT PRIMARY KEY NOT NULL CHECK (length(challenge_id) = 43),
  user_id TEXT NOT NULL REFERENCES users(id),
  target_email TEXT NOT NULL CHECK (
    length(target_email) BETWEEN 3 AND 254 AND target_email = trim(target_email)
  ),
  target_digest TEXT NOT NULL CHECK (length(target_digest) = 43),
  purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'replace')),
  code_mac TEXT NOT NULL CHECK (length(code_mac) = 43),
  prior_verified_email TEXT,
  prior_verified_at TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + 900),
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  consumed_at INTEGER CHECK (consumed_at IS NULL OR consumed_at BETWEEN created_at AND expires_at - 1),
  cancelled_at INTEGER CHECK (cancelled_at IS NULL OR cancelled_at >= created_at),
  CHECK (consumed_at IS NULL OR cancelled_at IS NULL)
) STRICT;

-- The service must cancel the former open challenge in the same D1 transaction
-- before issuing a replacement; an expired but unconsumed challenge is still open.
CREATE UNIQUE INDEX ds_email_challenges_open_user
  ON ds_email_challenges(user_id)
  WHERE consumed_at IS NULL AND cancelled_at IS NULL;

CREATE INDEX ds_email_challenges_expiry
  ON ds_email_challenges(expires_at);

-- Rate-limit evidence intentionally omits recipients and verification codes.
CREATE TABLE ds_email_send_events (
  event_id TEXT PRIMARY KEY NOT NULL CHECK (length(event_id) = 43),
  user_id TEXT NOT NULL REFERENCES users(id),
  destination_digest TEXT NOT NULL CHECK (length(destination_digest) = 43),
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'failed')),
  challenge_id TEXT UNIQUE REFERENCES ds_email_challenges(challenge_id)
) STRICT;

CREATE INDEX ds_email_send_events_user_window
  ON ds_email_send_events(user_id, created_at DESC);

CREATE INDEX ds_email_send_events_target_window
  ON ds_email_send_events(destination_digest, created_at DESC);

-- Commit the address and consume its proof in one statement. A proof for an
-- older verified-address version cannot commit even if bound to the same user.
CREATE TRIGGER ds_email_challenges_consume
AFTER UPDATE OF consumed_at ON ds_email_challenges
WHEN NEW.consumed_at IS NOT OLD.consumed_at
BEGIN
  SELECT CASE WHEN OLD.consumed_at IS NOT NULL
    OR NEW.consumed_at IS NULL OR OLD.cancelled_at IS NOT NULL
    OR OLD.failed_attempts >= 5 OR NEW.consumed_at >= OLD.expires_at
    OR NOT EXISTS (
      SELECT 1 FROM ds_email_send_events
      WHERE challenge_id = OLD.challenge_id AND user_id = OLD.user_id
        AND destination_digest = OLD.target_digest AND state = 'sent'
    )
  THEN RAISE(ABORT, 'invalid DS email challenge') END;

  UPDATE users
  SET verified_email = OLD.target_email,
      email_verified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = OLD.user_id AND status != 'suspended'
    AND verified_email IS OLD.prior_verified_email
    AND email_verified_at IS OLD.prior_verified_at;

  SELECT CASE WHEN changes() != 1
    THEN RAISE(ABORT, 'DS email verification version changed') END;
END;
