-- Existing testing events are deliberately not retroactive free allowances.
ALTER TABLE ds_generation_events ADD COLUMN access_class TEXT NOT NULL DEFAULT 'legacy'
  CHECK(access_class IN ('legacy','staff','free','isolated'));
ALTER TABLE ds_generation_events ADD COLUMN free_month TEXT;
ALTER TABLE ds_generation_events ADD COLUMN free_user_key TEXT;
ALTER TABLE ds_generation_events ADD COLUMN free_email_key TEXT;
ALTER TABLE ds_generation_events ADD COLUMN free_token_hold INTEGER CHECK(
  (access_class='free' AND purpose='chat' AND free_month IS NOT NULL AND length(free_month)=7
    AND free_user_key IS NOT NULL AND free_email_key IS NOT NULL
    AND free_token_hold IS NOT NULL AND free_token_hold>0)
  OR (access_class<>'free' AND free_month IS NULL AND free_user_key IS NULL
    AND free_email_key IS NULL AND free_token_hold IS NULL)
);
CREATE INDEX ds_generation_free_user ON ds_generation_events(free_user_key,free_month)
  WHERE access_class='free';
CREATE INDEX ds_generation_free_email ON ds_generation_events(free_email_key,free_month)
  WHERE access_class='free';
CREATE INDEX ds_generation_purpose_rate ON ds_generation_events(user_id,purpose,started_at);
