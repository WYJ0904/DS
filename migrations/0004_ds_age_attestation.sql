CREATE TABLE ds_age_attestation (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  declared_18_or_older INTEGER NOT NULL CHECK (declared_18_or_older IN (0, 1)),
  terms_version TEXT CHECK (length(terms_version) BETWEEN 1 AND 128 AND terms_version = trim(terms_version)),
  confirmed_at INTEGER NOT NULL DEFAULT (unixepoch()),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= confirmed_at),
  CHECK (declared_18_or_older = 1 OR terms_version IS NOT NULL)
) STRICT;

CREATE UNIQUE INDEX ds_age_attestation_current
  ON ds_age_attestation(user_id) WHERE revoked_at IS NULL;

CREATE INDEX ds_age_attestation_history ON ds_age_attestation(user_id, confirmed_at, id);

CREATE TRIGGER ds_age_attestation_preserve_evidence
  BEFORE UPDATE ON ds_age_attestation
  WHEN NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id
    OR NEW.declared_18_or_older IS NOT OLD.declared_18_or_older
    OR NEW.terms_version IS NOT OLD.terms_version OR NEW.confirmed_at IS NOT OLD.confirmed_at
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at)
BEGIN
  SELECT RAISE(ABORT, 'Attestation evidence is immutable');
END;
