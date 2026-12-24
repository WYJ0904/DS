-- Isolate observations across catalog refreshes, even with a reused credential.
ALTER TABLE ds_model_connections ADD COLUMN discovery_generation INTEGER NOT NULL DEFAULT 1
  CHECK(discovery_generation >= 1);
ALTER TABLE ds_generation_events ADD COLUMN discovery_generation INTEGER
  CHECK(discovery_generation >= 1);
ALTER TABLE ds_generation_events ADD COLUMN upstream_status INTEGER
  CHECK(upstream_status BETWEEN 100 AND 599);

CREATE INDEX ds_generation_model_verification ON ds_generation_events(model_id,provider,credential_revision,started_at DESC)
  WHERE attempts > 0 AND (outcome='completed' OR (outcome='failed' AND error_code='PROVIDER_MODEL_UNAVAILABLE'
    AND (upstream_status=404 OR discovery_generation IS NULL)));
