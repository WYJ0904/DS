-- Preserve all 0054 version IDs and receipt associations while widening the source constraint.
CREATE TABLE ds_price_sync_receipts_next (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL CHECK(length(source_id) BETWEEN 1 AND 128),
  source_url TEXT NOT NULL DEFAULT 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md',
  review_scope TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT,
  day_start_ms INTEGER NOT NULL CHECK(day_start_ms>=0 AND (day_start_ms+28800000)%86400000=0),
  checked_at_ms INTEGER NOT NULL CHECK(checked_at_ms>=day_start_ms AND checked_at_ms<day_start_ms+86400000),
  state TEXT NOT NULL CHECK(state IN ('verified','source_unavailable','format_changed')),
  snapshot_sha256 TEXT CHECK(length(snapshot_sha256)=64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),
  CHECK((review_scope='' AND reviewed_by IS NULL) OR (review_scope<>'' AND reviewed_by IS NOT NULL AND state='verified')),
  CHECK(state<>'verified' OR snapshot_sha256 IS NOT NULL)
) STRICT;
CREATE INDEX ds_price_daily_receipts ON ds_price_sync_receipts_next(day_start_ms,source_id,state);
CREATE UNIQUE INDEX ds_price_manual_once ON ds_price_sync_receipts_next(source_id,day_start_ms,review_scope) WHERE review_scope<>'';

CREATE TABLE ds_price_sync_scopes_next (
  receipt_id TEXT NOT NULL REFERENCES ds_price_sync_receipts_next(id),
  meter_key TEXT NOT NULL,
  price_version_id TEXT NOT NULL,
  PRIMARY KEY(receipt_id,meter_key),
  FOREIGN KEY(meter_key,price_version_id) REFERENCES ds_price_catalog_versions(meter_key,id)
) STRICT;

INSERT INTO ds_price_sync_receipts_next(id,source_id,day_start_ms,checked_at_ms,state,snapshot_sha256)
  SELECT id,source_id,day_start_ms,checked_at_ms,state,snapshot_sha256 FROM ds_price_sync_receipts;
INSERT INTO ds_price_sync_scopes_next SELECT * FROM ds_price_sync_scopes;
DROP TABLE ds_price_sync_scopes;
DROP TABLE ds_price_sync_receipts;
ALTER TABLE ds_price_sync_receipts_next RENAME TO ds_price_sync_receipts;
ALTER TABLE ds_price_sync_scopes_next RENAME TO ds_price_sync_scopes;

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

CREATE TABLE ds_price_fx_checks (
  id INTEGER PRIMARY KEY,
  day_start_ms INTEGER NOT NULL CHECK(day_start_ms>=0 AND (day_start_ms+28800000)%86400000=0),
  checked_at_ms INTEGER NOT NULL CHECK(checked_at_ms>=day_start_ms AND checked_at_ms<day_start_ms+86400000),
  state TEXT NOT NULL CHECK(state IN ('verified','source_unavailable','format_changed','stale')),
  source_url TEXT NOT NULL,
  snapshot_sha256 TEXT CHECK(length(snapshot_sha256)=64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),
  fx_json TEXT CHECK(json_valid(fx_json) AND json_type(fx_json)='object'),
  CHECK((state='verified' AND snapshot_sha256 IS NOT NULL AND fx_json IS NOT NULL)
     OR (state<>'verified' AND fx_json IS NULL))
) STRICT;
CREATE UNIQUE INDEX ds_price_one_daily_fx ON ds_price_fx_checks(day_start_ms) WHERE state='verified';
CREATE INDEX ds_price_fx_first_fixing ON ds_price_fx_checks(json_extract(fx_json,'$.id'),checked_at_ms) WHERE state='verified';
CREATE TRIGGER ds_price_fx_checks_immutable_update BEFORE UPDATE ON ds_price_fx_checks BEGIN
  SELECT RAISE(ABORT,'FX_CHECK_IMMUTABLE');
END;
CREATE TRIGGER ds_price_fx_checks_immutable_delete BEFORE DELETE ON ds_price_fx_checks BEGIN
  SELECT RAISE(ABORT,'FX_CHECK_IMMUTABLE');
END;
