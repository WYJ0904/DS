-- Rebuild the provider-constrained tables together with their referencing ledgers.
-- Copy into a separate foreign-key graph before dropping the existing child tables.
-- Wrangler applies this migration and its ledger entry in a single transaction.

CREATE TABLE ds_model_connections_next (
  provider TEXT PRIMARY KEY CHECK(provider IN ('deepseek','google','openai')),
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK(state IN ('enabled','disabled','removed')),
  ciphertext TEXT,
  nonce TEXT,
  key_version INTEGER,
  credential_revision INTEGER NOT NULL CHECK(credential_revision >= 1),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  operation_id TEXT NOT NULL CHECK(length(operation_id) = 36),
  discovered_at INTEGER NOT NULL, discovery_generation INTEGER NOT NULL DEFAULT 1
  CHECK(discovery_generation >= 1),
  CHECK((state = 'removed' AND ciphertext IS NULL AND nonce IS NULL AND key_version IS NULL) OR
    (state <> 'removed' AND ciphertext IS NOT NULL AND length(ciphertext) BETWEEN 23 AND 1500
      AND nonce IS NOT NULL AND length(nonce) = 16 AND key_version IS NOT NULL AND key_version >= 1))
) STRICT;

CREATE TABLE ds_models_next (
  id TEXT PRIMARY KEY CHECK(length(id) = 36),
  provider TEXT NOT NULL REFERENCES ds_model_connections_next(provider),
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
  catalog_category TEXT
  CHECK(catalog_category IN ('everyday','reasoning','specialized','other')),
  catalog_family TEXT
  CHECK(length(trim(catalog_family)) BETWEEN 1 AND 128),
  catalog_version TEXT
  CHECK(length(trim(catalog_version)) BETWEEN 1 AND 128),
  recommended INTEGER NOT NULL DEFAULT 0 CHECK(recommended IN (0,1)),
  sort_order INTEGER NOT NULL DEFAULT 100 CHECK(sort_order BETWEEN 0 AND 9999),
  chat_compatibility TEXT
  CHECK(chat_compatibility IN ('text_chat','interactions_agent','audio_transcription','unsupported_protocol')),
  effort_metadata TEXT CHECK(length(effort_metadata) <= 2000 AND json_valid(effort_metadata)),
  CHECK(removed = 0 OR (enabled = 0 AND mode = 'admins')),
  CHECK(provider <> 'openai' OR mode = 'admins'),
  CHECK((verified_at IS NULL) = (verified_credential_revision IS NULL)),
  UNIQUE(provider,external_id)
) STRICT;

CREATE TABLE ds_model_events_next (
  operation_id TEXT PRIMARY KEY CHECK(length(operation_id) = 36),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL REFERENCES ds_model_connections_next(provider),
  model_id TEXT REFERENCES ds_models_next(id),
  action TEXT NOT NULL CHECK(action IN (
    'import','rediscover','rotate','update_connection','remove_connection','update_model','remove_model','restore_model'
  )),
  enabled INTEGER CHECK(enabled IN (0,1)),
  mode TEXT CHECK(mode IN ('admins','percentage','all')),
  percent INTEGER CHECK(percent BETWEEN 0 AND 100),
  created_at INTEGER NOT NULL DEFAULT(unixepoch())
) STRICT;

CREATE TABLE ds_generation_events_next (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  model_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('deepseek', 'google', 'openai')),
  model_revision INTEGER NOT NULL CHECK (model_revision >= 1),
  credential_revision INTEGER NOT NULL CHECK (credential_revision >= 1),
  purpose TEXT NOT NULL CHECK (purpose IN ('chat', 'model_test')),
  started_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL CHECK (lease_until > started_at),
  stop_requested_at INTEGER CHECK (stop_requested_at >= started_at),
  finished_at INTEGER CHECK (finished_at >= started_at),
  outcome TEXT NOT NULL DEFAULT 'started'
    CHECK (outcome IN ('started', 'completed', 'failed', 'canceled', 'timed_out', 'unknown')),
  error_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),
  upstream_id TEXT,
  input_tokens INTEGER CHECK (input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens >= 0),
  cached_input_tokens INTEGER CHECK (cached_input_tokens >= 0),
  thinking_tokens INTEGER CHECK (thinking_tokens >= 0),
  retry_of TEXT REFERENCES ds_generation_events_next(id) ON DELETE SET NULL,
  external_model_id TEXT,
  thinking_protocol TEXT
  CHECK (thinking_protocol IN ('deepseek-chat-completions', 'gemini-stream-generate-content', 'openai-responses')),
  thinking_requested TEXT,
  thinking_config_json TEXT
  CHECK (thinking_config_json IS NULL OR json_valid(thinking_config_json)),
  thinking_capability_version TEXT,
  output_token_cap INTEGER CHECK (output_token_cap > 0),
  finish_reason TEXT CHECK (finish_reason IN ('stop', 'length')),
  discovery_generation INTEGER
  CHECK(discovery_generation >= 1),
  upstream_status INTEGER
  CHECK(upstream_status BETWEEN 100 AND 599),
  access_class TEXT NOT NULL DEFAULT 'legacy'
  CHECK(access_class IN ('legacy','staff','free','isolated')),
  free_month TEXT,
  free_user_key TEXT,
  free_email_key TEXT,
  free_token_hold INTEGER CHECK(
  (access_class='free' AND purpose='chat' AND free_month IS NOT NULL AND length(free_month)=7
    AND free_user_key IS NOT NULL AND free_email_key IS NOT NULL
    AND free_token_hold IS NOT NULL AND free_token_hold>0)
  OR (access_class<>'free' AND free_month IS NULL AND free_user_key IS NULL
    AND free_email_key IS NULL AND free_token_hold IS NULL)
),
  CHECK ((outcome = 'started') = (finished_at IS NULL))
) STRICT;

CREATE TABLE ds_web_standalone_calls_next (
  request_id TEXT PRIMARY KEY REFERENCES ds_generation_events_next(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  endpoint TEXT NOT NULL CHECK(endpoint IN ('search','fetch')),
  reserved_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','charged','no_charge','unconfirmed')),
  http_status INTEGER CHECK(http_status BETWEEN 100 AND 599),
  finished_at INTEGER CHECK(finished_at>=reserved_at),
  CHECK ((state='reserved')=(finished_at IS NULL)),
  CHECK (state!='charged' OR http_status IS 200),
  CHECK (state!='reserved' OR http_status IS NULL)
) STRICT;

INSERT INTO ds_model_connections_next(
  provider,name,state,ciphertext,nonce,
  key_version,credential_revision,revision,operation_id,discovered_at,
  discovery_generation
) SELECT
  provider,name,state,ciphertext,nonce,
  key_version,credential_revision,revision,operation_id,discovered_at,
  discovery_generation
FROM ds_model_connections;

INSERT INTO ds_models_next(
  id,provider,external_id,discovered_name,custom_name,
  input_token_limit,output_token_limit,context_window,thinking,enabled,
  available,removed,mode,percent,rollout_key,
  rollout_algorithm,revision,operation_id,verified_at,verified_credential_revision,
  catalog_category,catalog_family,catalog_version,recommended,sort_order,
  chat_compatibility,effort_metadata
) SELECT
  id,provider,external_id,discovered_name,custom_name,
  input_token_limit,output_token_limit,context_window,thinking,enabled,
  available,removed,mode,percent,rollout_key,
  rollout_algorithm,revision,operation_id,verified_at,verified_credential_revision,
  catalog_category,catalog_family,catalog_version,recommended,sort_order,
  chat_compatibility,effort_metadata
FROM ds_models;

INSERT INTO ds_model_events_next(
  operation_id,actor_user_id,provider,model_id,action,
  enabled,mode,percent,created_at
) SELECT
  operation_id,actor_user_id,provider,model_id,action,
  enabled,mode,percent,created_at
FROM ds_model_events;

INSERT INTO ds_generation_events_next(
  id,user_id,model_id,provider,model_revision,
  credential_revision,purpose,started_at,lease_until,stop_requested_at,
  finished_at,outcome,error_code,attempts,upstream_id,
  input_tokens,output_tokens,cached_input_tokens,thinking_tokens,retry_of,
  external_model_id,thinking_protocol,thinking_requested,thinking_config_json,thinking_capability_version,
  output_token_cap,finish_reason,discovery_generation,upstream_status,access_class,
  free_month,free_user_key,free_email_key,free_token_hold
) SELECT
  id,user_id,model_id,provider,model_revision,
  credential_revision,purpose,started_at,lease_until,stop_requested_at,
  finished_at,outcome,error_code,attempts,upstream_id,
  input_tokens,output_tokens,cached_input_tokens,thinking_tokens,retry_of,
  external_model_id,thinking_protocol,thinking_requested,thinking_config_json,thinking_capability_version,
  output_token_cap,finish_reason,discovery_generation,upstream_status,access_class,
  free_month,free_user_key,free_email_key,free_token_hold
FROM ds_generation_events;

INSERT INTO ds_web_standalone_calls_next(
  request_id,user_id,endpoint,reserved_at,state,
  http_status,finished_at
) SELECT
  request_id,user_id,endpoint,reserved_at,state,
  http_status,finished_at
FROM ds_web_standalone_calls;

DROP TRIGGER chat_history_attempt_files_authorize;
DROP TABLE ds_web_standalone_calls;
DROP TABLE ds_generation_events;
DROP TABLE ds_model_events;
DROP TABLE ds_models;
DROP TABLE ds_model_connections;

ALTER TABLE ds_model_connections_next RENAME TO ds_model_connections;
ALTER TABLE ds_models_next RENAME TO ds_models;
ALTER TABLE ds_model_events_next RENAME TO ds_model_events;
ALTER TABLE ds_generation_events_next RENAME TO ds_generation_events;
ALTER TABLE ds_web_standalone_calls_next RENAME TO ds_web_standalone_calls;

CREATE INDEX ds_generation_free_email ON ds_generation_events(free_email_key,free_month)
  WHERE access_class='free';

CREATE INDEX ds_generation_free_user ON ds_generation_events(free_user_key,free_month)
  WHERE access_class='free';

CREATE INDEX ds_generation_leases ON ds_generation_events(lease_until) WHERE outcome = 'started';

CREATE INDEX ds_generation_model_verification ON ds_generation_events(model_id,provider,credential_revision,started_at DESC)
  WHERE attempts > 0 AND (outcome='completed' OR (outcome='failed' AND error_code='PROVIDER_MODEL_UNAVAILABLE'
    AND (upstream_status=404 OR discovery_generation IS NULL)));

CREATE INDEX ds_generation_purpose_rate ON ds_generation_events(user_id,purpose,started_at);

CREATE INDEX ds_generation_retry_of ON ds_generation_events(retry_of) WHERE retry_of IS NOT NULL;

CREATE INDEX ds_generation_started ON ds_generation_events(started_at);

CREATE INDEX ds_generation_started_by_user ON ds_generation_events(user_id, started_at);

CREATE TRIGGER chat_history_attempt_files_authorize BEFORE INSERT ON chat_history_attempt_files BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE') WHERE NOT EXISTS (
    SELECT 1 FROM chat_history_files f JOIN chat_history_attempts a ON a.id=NEW.attempt_id
    JOIN ds_generation_events e ON e.id=a.id
    JOIN conversations c ON c.id=a.conversation_id
    WHERE f.id=NEW.file_id AND f.conversation_id=c.id AND f.user_id=c.user_id AND f.user_id=e.user_id
      AND f.model_id=e.model_id AND f.credential_revision=e.credential_revision
      AND f.state='ready' AND f.expires_at>unixepoch()
      AND e.outcome='started' AND a.state='pending' AND c.deleted_at IS NULL AND c.archived_at IS NULL
      AND (
        (f.adapter='deepseek_flash' AND e.provider='deepseek' AND e.external_model_id='deepseek-flash')
        OR (f.adapter='gemini_files' AND e.provider='google'
          AND e.external_model_id IN ('gemini-3.1-flash-lite','models/gemini-3.1-flash-lite')
          AND f.format IN ('pdf','png','jpg','jpeg','webp'))
        OR (f.adapter='deepseek_pro_text' AND e.provider='deepseek' AND e.external_model_id='deepseek-v4-pro'
          AND EXISTS (SELECT 1 FROM chat_history_file_text t WHERE t.file_id=f.id AND t.expires_at>unixepoch()
            AND (f.format IN ('txt','md','csv') OR (t.parser_revision=2 AND f.format IN ('pdf','docx','xlsx','pptx')))))
      )
  );
END;

CREATE TRIGGER ds_model_events_no_delete
BEFORE DELETE ON ds_model_events
BEGIN
  SELECT RAISE(ABORT,'DS_MODEL_AUDIT_IMMUTABLE');
END;

CREATE TRIGGER ds_model_events_no_update
BEFORE UPDATE ON ds_model_events
BEGIN
  SELECT RAISE(ABORT,'DS_MODEL_AUDIT_IMMUTABLE');
END;

CREATE TRIGGER ds_model_preserve_rollout
BEFORE UPDATE OF id,provider,external_id,rollout_key,rollout_algorithm ON ds_models
WHEN NEW.id <> OLD.id OR NEW.provider <> OLD.provider OR NEW.external_id <> OLD.external_id
  OR NEW.rollout_key <> OLD.rollout_key OR NEW.rollout_algorithm <> OLD.rollout_algorithm
BEGIN
  SELECT RAISE(ABORT,'DS_MODEL_IDENTITY_IMMUTABLE');
END;

CREATE TRIGGER ds_web_standalone_call_immutable BEFORE UPDATE ON ds_web_standalone_calls
WHEN OLD.request_id<>NEW.request_id OR OLD.user_id<>NEW.user_id OR OLD.endpoint<>NEW.endpoint
  OR OLD.reserved_at<>NEW.reserved_at OR OLD.state<>'reserved' OR NEW.state='reserved' BEGIN
  SELECT RAISE(ABORT,'DS_WEB_DISPATCH_IMMUTABLE');
END;

CREATE TRIGGER ds_web_standalone_call_retain BEFORE DELETE ON ds_web_standalone_calls BEGIN
  SELECT RAISE(ABORT,'DS_WEB_DISPATCH_RETAINED');
END;
