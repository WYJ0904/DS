-- Manual evidence for a cost which the supplier's report cannot attribute to a call.
CREATE TABLE ds_supplier_call_reviews (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES ds_supplier_calls(id),
  amount TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  source_reference TEXT NOT NULL CHECK(length(source_reference) BETWEEN 1 AND 160),
  verified_by TEXT NOT NULL REFERENCES users(id),
  verified_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(call_id, source_reference)
) STRICT;
