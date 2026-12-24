CREATE TABLE ds_history_import_maintenance (
  id INTEGER PRIMARY KEY CHECK (id=1),
  r2_cursor TEXT
) STRICT;

CREATE INDEX ds_history_import_chunks_object_key ON ds_history_import_chunks(object_key)
  WHERE object_key IS NOT NULL;
