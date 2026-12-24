-- Browser-bound registration proof, independent from a signed-in DS user.
-- Address, IP, account name and verification code are never stored in plaintext.
CREATE TABLE ds_registration_email (
  id TEXT PRIMARY KEY CHECK(length(id)=43),
  browser_digest TEXT NOT NULL CHECK(length(browser_digest)=43),
  destination_digest TEXT NOT NULL CHECK(length(destination_digest)=43),
  address_group TEXT NOT NULL CHECK(length(address_group) IN (0,43)),
  code_mac TEXT NOT NULL CHECK(length(code_mac)=43),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
  delivery TEXT NOT NULL DEFAULT 'pending' CHECK(delivery IN ('pending','sent','failed')),
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK(failed_attempts BETWEEN 0 AND 5),
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1)),
  claim_id TEXT,
  claimed_at INTEGER,
  registered_name_digest TEXT CHECK(length(registered_name_digest)=43),
  completed_at INTEGER
) STRICT;

CREATE INDEX ds_registration_email_browser ON ds_registration_email(browser_digest,created_at DESC);
CREATE INDEX ds_registration_email_destination ON ds_registration_email(destination_digest,created_at DESC);
CREATE INDEX ds_registration_email_address_group ON ds_registration_email(address_group,created_at DESC);
CREATE INDEX ds_registration_email_created ON ds_registration_email(created_at);
