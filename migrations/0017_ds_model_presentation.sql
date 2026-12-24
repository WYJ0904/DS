-- Nullable presentation fields leave previously imported models on catalog defaults.
ALTER TABLE ds_models ADD COLUMN catalog_category TEXT
  CHECK(catalog_category IN ('everyday','reasoning','specialized','other'));
ALTER TABLE ds_models ADD COLUMN catalog_family TEXT
  CHECK(length(trim(catalog_family)) BETWEEN 1 AND 128);
ALTER TABLE ds_models ADD COLUMN catalog_version TEXT
  CHECK(length(trim(catalog_version)) BETWEEN 1 AND 128);
ALTER TABLE ds_models ADD COLUMN recommended INTEGER NOT NULL DEFAULT 0 CHECK(recommended IN (0,1));
ALTER TABLE ds_models ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 100 CHECK(sort_order BETWEEN 0 AND 9999);
ALTER TABLE ds_models ADD COLUMN chat_compatibility TEXT
  CHECK(chat_compatibility IN ('text_chat','interactions_agent','audio_transcription','unsupported_protocol'));
ALTER TABLE ds_models ADD COLUMN effort_metadata TEXT CHECK(length(effort_metadata) <= 2000 AND json_valid(effort_metadata));
