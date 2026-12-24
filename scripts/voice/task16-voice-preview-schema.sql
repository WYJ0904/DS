-- Install only in isolated Task 16 Preview and local fixtures.
CREATE TABLE IF NOT EXISTS ds_voice_preview_usage (
  day INTEGER NOT NULL CHECK(day>=0),
  actor_key TEXT NOT NULL CHECK(length(actor_key)=43),
  requests INTEGER NOT NULL CHECK(requests BETWEEN 1 AND 20),
  PRIMARY KEY (day, actor_key)
) STRICT;
