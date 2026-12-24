-- Price versions preserve one exact meter's supplier terms. Daily verification
-- lives separately so unchanged rates retain their original effective version.
CREATE TABLE ds_price_catalog_versions (
  id TEXT PRIMARY KEY,
  meter_key TEXT NOT NULL CHECK(json_valid(meter_key) AND json_type(meter_key)='array'),
  effective_from_ms INTEGER NOT NULL CHECK(effective_from_ms>=0),
  terms_sha256 TEXT NOT NULL CHECK(length(terms_sha256)=64 AND terms_sha256 NOT GLOB '*[^0-9a-f]*'),
  terms_json TEXT NOT NULL CHECK(json_valid(terms_json) AND json_type(terms_json)='object' AND length(terms_json)<=8192),
  UNIQUE(meter_key,id),
  UNIQUE(meter_key,effective_from_ms)
) STRICT;

CREATE TABLE ds_price_sync_receipts (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL CHECK(source_id='deepseek_cny'),
  day_start_ms INTEGER NOT NULL CHECK(day_start_ms>=0 AND (day_start_ms+28800000)%86400000=0),
  checked_at_ms INTEGER NOT NULL CHECK(checked_at_ms>=day_start_ms AND checked_at_ms<day_start_ms+86400000),
  state TEXT NOT NULL CHECK(state IN ('verified','source_unavailable','format_changed')),
  snapshot_sha256 TEXT CHECK(length(snapshot_sha256)=64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),
  CHECK(state<>'verified' OR snapshot_sha256 IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX ds_price_one_current_receipt ON ds_price_sync_receipts(source_id,day_start_ms) WHERE state='verified';

CREATE TABLE ds_price_sync_scopes (
  receipt_id TEXT NOT NULL REFERENCES ds_price_sync_receipts(id),
  meter_key TEXT NOT NULL,
  price_version_id TEXT NOT NULL,
  PRIMARY KEY(receipt_id,meter_key),
  FOREIGN KEY(meter_key,price_version_id) REFERENCES ds_price_catalog_versions(meter_key,id)
) STRICT;

CREATE TRIGGER ds_price_catalog_versions_immutable_update BEFORE UPDATE ON ds_price_catalog_versions BEGIN
  SELECT RAISE(ABORT,'PRICE_VERSION_IMMUTABLE');
END;
CREATE TRIGGER ds_price_catalog_versions_immutable_delete BEFORE DELETE ON ds_price_catalog_versions BEGIN
  SELECT RAISE(ABORT,'PRICE_VERSION_IMMUTABLE');
END;
CREATE TRIGGER ds_price_sync_receipts_immutable_update BEFORE UPDATE ON ds_price_sync_receipts BEGIN
  SELECT RAISE(ABORT,'PRICE_RECEIPT_IMMUTABLE');
END;
CREATE TRIGGER ds_price_sync_receipts_immutable_delete BEFORE DELETE ON ds_price_sync_receipts BEGIN
  SELECT RAISE(ABORT,'PRICE_RECEIPT_IMMUTABLE');
END;
CREATE TRIGGER ds_price_sync_scopes_immutable_update BEFORE UPDATE ON ds_price_sync_scopes BEGIN
  SELECT RAISE(ABORT,'PRICE_SCOPE_IMMUTABLE');
END;
CREATE TRIGGER ds_price_sync_scopes_immutable_delete BEFORE DELETE ON ds_price_sync_scopes BEGIN
  SELECT RAISE(ABORT,'PRICE_SCOPE_IMMUTABLE');
END;
