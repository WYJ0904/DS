CREATE TABLE ds_voice_production_control (
  id INTEGER PRIMARY KEY CHECK(id=1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  actor_daily_requests INTEGER NOT NULL DEFAULT 0 CHECK(actor_daily_requests BETWEEN 0 AND 9007199254740991),
  site_daily_requests INTEGER NOT NULL DEFAULT 0 CHECK(site_daily_requests BETWEEN 0 AND 9007199254740991),
  actor_daily_usd_micros INTEGER NOT NULL DEFAULT 0 CHECK(actor_daily_usd_micros BETWEEN 0 AND 9007199254740991),
  site_daily_usd_micros INTEGER NOT NULL DEFAULT 0 CHECK(site_daily_usd_micros BETWEEN 0 AND 9007199254740991),
  actor_daily_cny_micros INTEGER NOT NULL DEFAULT 0 CHECK(actor_daily_cny_micros BETWEEN 0 AND 9007199254740991),
  site_daily_cny_micros INTEGER NOT NULL DEFAULT 0 CHECK(site_daily_cny_micros BETWEEN 0 AND 9007199254740991),
  min_actor_interval_seconds INTEGER NOT NULL DEFAULT 15 CHECK(min_actor_interval_seconds BETWEEN 1 AND 86400),
  max_concurrent_requests INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrent_requests BETWEEN 1 AND 32),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
  CHECK(enabled=0 OR (actor_daily_requests>0 AND site_daily_requests>0
    AND actor_daily_usd_micros>0 AND site_daily_usd_micros>0
    AND actor_daily_cny_micros>0 AND site_daily_cny_micros>0))
) STRICT;

INSERT INTO ds_voice_production_control(id) VALUES(1);

CREATE TRIGGER ds_voice_production_control_revise
AFTER UPDATE OF enabled,actor_daily_requests,site_daily_requests,actor_daily_usd_micros,site_daily_usd_micros,
  actor_daily_cny_micros,site_daily_cny_micros,min_actor_interval_seconds,max_concurrent_requests
ON ds_voice_production_control
WHEN NEW.enabled<>OLD.enabled OR NEW.actor_daily_requests<>OLD.actor_daily_requests OR NEW.site_daily_requests<>OLD.site_daily_requests
  OR NEW.actor_daily_usd_micros<>OLD.actor_daily_usd_micros OR NEW.site_daily_usd_micros<>OLD.site_daily_usd_micros
  OR NEW.actor_daily_cny_micros<>OLD.actor_daily_cny_micros OR NEW.site_daily_cny_micros<>OLD.site_daily_cny_micros
  OR NEW.min_actor_interval_seconds<>OLD.min_actor_interval_seconds OR NEW.max_concurrent_requests<>OLD.max_concurrent_requests
BEGIN
  UPDATE ds_voice_production_control SET revision=OLD.revision+1 WHERE id=NEW.id;
END;

CREATE TRIGGER ds_voice_production_control_preserve
BEFORE DELETE ON ds_voice_production_control
BEGIN
  SELECT RAISE(ABORT,'Disable production voice with its kill switch');
END;

CREATE TRIGGER ds_voice_production_control_monotonic
BEFORE UPDATE OF revision ON ds_voice_production_control
WHEN NEW.revision<>OLD.revision+1
BEGIN
  SELECT RAISE(ABORT,'Invalid production voice control revision');
END;

CREATE TABLE ds_voice_production_consents (
  user_id TEXT NOT NULL REFERENCES users(id),
  policy_version TEXT NOT NULL CHECK(length(policy_version) BETWEEN 1 AND 64),
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER CHECK(revoked_at IS NULL OR revoked_at>=granted_at),
  revision INTEGER NOT NULL CHECK(revision>0),
  PRIMARY KEY(user_id,policy_version,revision)
) STRICT;

CREATE UNIQUE INDEX ds_voice_production_consent_active
  ON ds_voice_production_consents(user_id,policy_version) WHERE revoked_at IS NULL;

CREATE TRIGGER ds_voice_production_consent_transition
BEFORE UPDATE ON ds_voice_production_consents
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.policy_version IS NOT OLD.policy_version
  OR NEW.revision IS NOT OLD.revision OR NEW.granted_at IS NOT OLD.granted_at
  OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
BEGIN
  SELECT RAISE(ABORT,'Invalid production voice consent transition');
END;

CREATE TRIGGER ds_voice_production_consent_preserve
BEFORE DELETE ON ds_voice_production_consents
BEGIN
  SELECT RAISE(ABORT,'Withdraw production voice consent with revocation');
END;

-- The request identifier is retained as an idempotency tombstone. This table
-- contains accounting metadata only. No text, audio, transcripts or credentials.
CREATE TABLE ds_voice_production_requests (
  request_id TEXT PRIMARY KEY CHECK(length(request_id)=36),
  actor_key TEXT NOT NULL CHECK(length(actor_key)=43),
  operation TEXT NOT NULL CHECK(operation IN ('asr','tts')),
  policy_version TEXT NOT NULL CHECK(length(policy_version) BETWEEN 1 AND 64),
  consent_revision INTEGER NOT NULL CHECK(consent_revision>0),
  control_revision INTEGER NOT NULL CHECK(control_revision>0),
  usd_micros INTEGER NOT NULL CHECK(usd_micros BETWEEN 1 AND 9007199254740991),
  cny_micros INTEGER NOT NULL CHECK(cny_micros BETWEEN 1 AND 9007199254740991),
  reserved_at INTEGER NOT NULL CHECK(reserved_at>=0),
  day INTEGER NOT NULL CHECK(day=reserved_at/86400),
  lease_id TEXT NOT NULL UNIQUE CHECK(length(lease_id)=36),
  lease_expires_at INTEGER NOT NULL CHECK(lease_expires_at>reserved_at AND lease_expires_at<=reserved_at+72),
  status TEXT NOT NULL CHECK(status IN ('reserved','dispatched','succeeded','failed','unknown')),
  dispatched_at INTEGER CHECK(dispatched_at IS NULL OR (dispatched_at>=reserved_at AND dispatched_at<lease_expires_at)),
  settled_at INTEGER CHECK(settled_at IS NULL OR (settled_at>=reserved_at AND settled_at>=coalesce(dispatched_at,reserved_at))),
  CHECK((status='reserved' AND dispatched_at IS NULL AND settled_at IS NULL)
    OR (status='dispatched' AND dispatched_at IS NOT NULL AND settled_at IS NULL)
    OR (status='succeeded' AND dispatched_at IS NOT NULL AND settled_at IS NOT NULL)
    OR (status IN ('failed','unknown') AND settled_at IS NOT NULL))
) STRICT;

CREATE INDEX ds_voice_production_requests_day ON ds_voice_production_requests(day,actor_key);
CREATE INDEX ds_voice_production_requests_actor_time ON ds_voice_production_requests(actor_key,reserved_at);
CREATE INDEX ds_voice_production_requests_leases ON ds_voice_production_requests(lease_expires_at,actor_key)
  WHERE status IN ('reserved','dispatched');

CREATE TRIGGER ds_voice_production_requests_transition
BEFORE UPDATE ON ds_voice_production_requests
WHEN NEW.request_id IS NOT OLD.request_id OR NEW.actor_key IS NOT OLD.actor_key OR NEW.operation IS NOT OLD.operation
  OR NEW.policy_version IS NOT OLD.policy_version OR NEW.consent_revision IS NOT OLD.consent_revision
  OR NEW.control_revision IS NOT OLD.control_revision OR NEW.usd_micros IS NOT OLD.usd_micros
  OR NEW.cny_micros IS NOT OLD.cny_micros OR NEW.reserved_at IS NOT OLD.reserved_at OR NEW.day IS NOT OLD.day
  OR NEW.lease_id IS NOT OLD.lease_id
  OR NOT (
    (OLD.status='reserved' AND NEW.status='dispatched' AND NEW.dispatched_at<OLD.lease_expires_at)
    OR (OLD.status IN ('reserved','dispatched')
      AND (NEW.status IN ('failed','unknown') OR (OLD.status='dispatched' AND NEW.status='succeeded'))
      AND NEW.lease_expires_at=OLD.lease_expires_at AND NEW.dispatched_at IS OLD.dispatched_at)
  )
BEGIN
  SELECT RAISE(ABORT,'Invalid production voice request transition');
END;

CREATE TRIGGER ds_voice_production_requests_preserve
BEFORE DELETE ON ds_voice_production_requests
BEGIN
  SELECT RAISE(ABORT,'Production voice request identifiers must be retained');
END;
