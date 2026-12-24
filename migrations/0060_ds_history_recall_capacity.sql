CREATE TABLE ds_history_retrieval_runs_copy AS SELECT * FROM ds_history_retrieval_runs;
CREATE TABLE ds_history_retrieval_references_copy AS SELECT * FROM ds_history_retrieval_references;
DROP TABLE ds_history_retrieval_references;
DROP TABLE ds_history_retrieval_runs;

CREATE TABLE ds_history_retrieval_runs (
  attempt_id TEXT PRIMARY KEY REFERENCES chat_history_attempts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('conversation','role')),
  outcome TEXT NOT NULL CHECK(outcome IN ('matched','no_match')),
  context_bytes INTEGER NOT NULL CHECK(context_bytes BETWEEN 1 AND 1980000)
) STRICT;

CREATE TABLE ds_history_retrieval_references (
  attempt_id TEXT NOT NULL REFERENCES ds_history_retrieval_runs(attempt_id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK(number>=1),
  source_conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  source_json TEXT NOT NULL CHECK(json_valid(source_json)),
  reason TEXT NOT NULL CHECK(reason IN ('phrase','terms')),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 1980000),
  PRIMARY KEY(attempt_id,number)
) STRICT;

INSERT INTO ds_history_retrieval_runs SELECT * FROM ds_history_retrieval_runs_copy;
INSERT INTO ds_history_retrieval_references SELECT * FROM ds_history_retrieval_references_copy;
DROP TABLE ds_history_retrieval_references_copy;
DROP TABLE ds_history_retrieval_runs_copy;
CREATE INDEX ds_history_retrieval_reference_conversation ON ds_history_retrieval_references(source_conversation_id);
