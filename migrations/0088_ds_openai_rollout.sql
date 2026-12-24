-- Keep existing model identities and event history. A credential rotation
-- requires release approval for the new credential before ordinary access.
CREATE TABLE ds_openai_rollout (
  model_id TEXT PRIMARY KEY REFERENCES ds_models(id),
  credential_revision INTEGER NOT NULL CHECK(credential_revision >= 1),
  mode TEXT NOT NULL CHECK(mode IN ('percentage','all')),
  percent INTEGER NOT NULL CHECK(percent BETWEEN 0 AND 100 AND (mode='percentage' OR percent=0))
) STRICT;
