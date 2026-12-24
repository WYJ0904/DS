-- A prospective sale calculation for one physical dispatch. Ownership and funding
-- come from ds_supplier_calls. Existing calls receive no retrospective sale record.
CREATE TABLE ds_call_sales (
  call_id TEXT PRIMARY KEY REFERENCES ds_supplier_calls(id) ON DELETE CASCADE,
  quoted_at INTEGER NOT NULL,
  valid_until INTEGER,
  lines_json TEXT NOT NULL CHECK(json_valid(lines_json) AND json_type(lines_json)='array'),
  estimated_json TEXT CHECK(estimated_json IS NULL OR (json_valid(estimated_json) AND json_type(estimated_json)='object')),
  maximum_json TEXT CHECK(maximum_json IS NULL OR (json_valid(maximum_json) AND json_type(maximum_json)='object')),
  state TEXT NOT NULL CHECK(state IN ('pending','calculated','reconciliation_required')),
  reason TEXT,
  calculated_json TEXT CHECK(calculated_json IS NULL OR (json_valid(calculated_json) AND json_type(calculated_json)='object')),
  measured_lines_json TEXT CHECK(measured_lines_json IS NULL OR (json_valid(measured_lines_json) AND json_type(measured_lines_json)='array')),
  CHECK(state<>'calculated' OR calculated_json IS NOT NULL),
  CHECK(state<>'pending' OR calculated_json IS NULL),
  CHECK((calculated_json IS NULL)=(measured_lines_json IS NULL))
) STRICT;

CREATE TRIGGER ds_call_sale_lock_immutable
BEFORE UPDATE OF call_id,quoted_at,valid_until,lines_json,estimated_json,maximum_json ON ds_call_sales
BEGIN
  SELECT RAISE(ABORT,'CALL_SALE_LOCK_IMMUTABLE');
END;

CREATE TRIGGER ds_call_sale_finished
BEFORE UPDATE ON ds_call_sales WHEN OLD.state<>'pending'
BEGIN
  SELECT RAISE(ABORT,'CALL_SALE_FINISHED');
END;
