-- Preserve earlier generation evidence. New records distinguish the selected
-- configuration from supplier-reported usage and from the dispatch count.
ALTER TABLE ds_generation_events ADD COLUMN retry_of TEXT REFERENCES ds_generation_events(id) ON DELETE SET NULL;
ALTER TABLE ds_generation_events ADD COLUMN external_model_id TEXT;
ALTER TABLE ds_generation_events ADD COLUMN thinking_protocol TEXT
  CHECK (thinking_protocol IN ('deepseek-chat-completions', 'gemini-stream-generate-content'));
ALTER TABLE ds_generation_events ADD COLUMN thinking_requested TEXT;
ALTER TABLE ds_generation_events ADD COLUMN thinking_config_json TEXT
  CHECK (thinking_config_json IS NULL OR json_valid(thinking_config_json));
ALTER TABLE ds_generation_events ADD COLUMN thinking_capability_version TEXT;
ALTER TABLE ds_generation_events ADD COLUMN output_token_cap INTEGER CHECK (output_token_cap > 0);
ALTER TABLE ds_generation_events ADD COLUMN finish_reason TEXT CHECK (finish_reason IN ('stop', 'length'));

CREATE INDEX ds_generation_retry_of ON ds_generation_events(retry_of) WHERE retry_of IS NOT NULL;
