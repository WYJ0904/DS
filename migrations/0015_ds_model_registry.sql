-- Each official provider has one named DS connection and multiple model offerings.
CREATE TABLE ds_model_connections (
  provider TEXT PRIMARY KEY CHECK(provider IN ('deepseek','google')),
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK(state IN ('enabled','disabled','removed')),
  ciphertext TEXT,
  nonce TEXT,
  key_version INTEGER,
  credential_revision INTEGER NOT NULL CHECK(credential_revision >= 1),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  operation_id TEXT NOT NULL CHECK(length(operation_id) = 36),
  discovered_at INTEGER NOT NULL,
  CHECK((state = 'removed' AND ciphertext IS NULL AND nonce IS NULL AND key_version IS NULL) OR
    (state <> 'removed' AND ciphertext IS NOT NULL AND length(ciphertext) BETWEEN 23 AND 1500
      AND nonce IS NOT NULL AND length(nonce) = 16 AND key_version IS NOT NULL AND key_version >= 1))
) STRICT;

CREATE TABLE ds_models (
  id TEXT PRIMARY KEY CHECK(length(id) = 36),
  provider TEXT NOT NULL REFERENCES ds_model_connections(provider),
  external_id TEXT NOT NULL CHECK(length(external_id) BETWEEN 1 AND 128),
  discovered_name TEXT NOT NULL CHECK(length(trim(discovered_name)) BETWEEN 1 AND 128),
  custom_name TEXT CHECK(length(trim(custom_name)) BETWEEN 1 AND 128),
  input_token_limit INTEGER CHECK(input_token_limit > 0),
  output_token_limit INTEGER CHECK(output_token_limit > 0),
  context_window INTEGER CHECK(context_window > 0),
  thinking INTEGER CHECK(thinking IN (0,1)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  available INTEGER NOT NULL DEFAULT 1 CHECK(available IN (0,1)),
  removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1)),
  mode TEXT NOT NULL CHECK(mode IN ('admins','percentage','all')),
  percent INTEGER NOT NULL CHECK(percent BETWEEN 0 AND 100 AND (mode = 'percentage' OR percent = 0)),
  rollout_key TEXT NOT NULL UNIQUE CHECK(length(rollout_key) = 43),
  rollout_algorithm TEXT NOT NULL DEFAULT 'sha256-uint32-v1' CHECK(rollout_algorithm = 'sha256-uint32-v1'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  operation_id TEXT NOT NULL CHECK(length(operation_id) = 36),
  verified_at INTEGER,
  verified_credential_revision INTEGER,
  CHECK(removed = 0 OR (enabled = 0 AND mode = 'admins')),
  CHECK((verified_at IS NULL) = (verified_credential_revision IS NULL)),
  UNIQUE(provider,external_id)
) STRICT;

CREATE TRIGGER ds_model_preserve_rollout
BEFORE UPDATE OF id,provider,external_id,rollout_key,rollout_algorithm ON ds_models
WHEN NEW.id <> OLD.id OR NEW.provider <> OLD.provider OR NEW.external_id <> OLD.external_id
  OR NEW.rollout_key <> OLD.rollout_key OR NEW.rollout_algorithm <> OLD.rollout_algorithm
BEGIN
  SELECT RAISE(ABORT,'DS_MODEL_IDENTITY_IMMUTABLE');
END;

CREATE TABLE ds_model_events (
  operation_id TEXT PRIMARY KEY CHECK(length(operation_id) = 36),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL REFERENCES ds_model_connections(provider),
  model_id TEXT REFERENCES ds_models(id),
  action TEXT NOT NULL CHECK(action IN (
    'import','rediscover','rotate','update_connection','remove_connection','update_model','remove_model','restore_model'
  )),
  enabled INTEGER CHECK(enabled IN (0,1)),
  mode TEXT CHECK(mode IN ('admins','percentage','all')),
  percent INTEGER CHECK(percent BETWEEN 0 AND 100),
  created_at INTEGER NOT NULL DEFAULT(unixepoch())
) STRICT;

CREATE TRIGGER ds_model_events_no_update
BEFORE UPDATE ON ds_model_events
BEGIN
  SELECT RAISE(ABORT,'DS_MODEL_AUDIT_IMMUTABLE');
END;

CREATE TRIGGER ds_model_events_no_delete
BEFORE DELETE ON ds_model_events
BEGIN
  SELECT RAISE(ABORT,'DS_MODEL_AUDIT_IMMUTABLE');
END;
