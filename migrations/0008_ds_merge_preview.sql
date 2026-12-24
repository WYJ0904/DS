CREATE TABLE ds_merge_preview_plans (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 43),
  user_id TEXT NOT NULL REFERENCES users(id),
  session_digest TEXT NOT NULL CHECK (length(session_digest) = 43),
  actor_grant TEXT NOT NULL CHECK (length(actor_grant) = 43),
  issuer TEXT NOT NULL,
  actor_subject TEXT NOT NULL,
  source_keys TEXT NOT NULL CHECK (json_valid(source_keys) AND json_array_length(source_keys) BETWEEN 1 AND 16),
  proof_refs TEXT NOT NULL CHECK (json_valid(proof_refs) AND json_array_length(proof_refs) = json_array_length(source_keys)),
  keep_key TEXT NOT NULL CHECK (keep_key = 'current' OR length(keep_key) = 43),
  config_key TEXT NOT NULL CHECK (config_key = 'current' OR length(config_key) = 43),
  snapshot_version TEXT NOT NULL CHECK (length(snapshot_version) = 43),
  statement_version TEXT NOT NULL CHECK (statement_version = 'ds_merge_preview_v1'),
  privilege_block INTEGER NOT NULL CHECK (privilege_block IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT', 'ACKNOWLEDGED', 'CONFIRMED', 'CANCELLED', 'REVOKED', 'EXPIRED', 'NEEDS_REAUTHENTICATION')),
  created_at INTEGER NOT NULL,
  changed_at INTEGER NOT NULL CHECK (changed_at >= created_at),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + 600),
  FOREIGN KEY (issuer, actor_subject) REFERENCES aeris_identities(issuer, subject)
) STRICT;

CREATE UNIQUE INDEX ds_merge_preview_open_session ON ds_merge_preview_plans(session_digest)
WHERE state IN ('DRAFT', 'ACKNOWLEDGED', 'CONFIRMED');
CREATE INDEX ds_merge_preview_session_history ON ds_merge_preview_plans(session_digest, created_at DESC);
CREATE INDEX ds_merge_preview_actor_window ON ds_merge_preview_plans(user_id, created_at DESC);

CREATE TABLE ds_merge_preview_events (
  id INTEGER PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES ds_merge_preview_plans(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  state TEXT NOT NULL CHECK (state IN ('DRAFT', 'ACKNOWLEDGED', 'CONFIRMED', 'CANCELLED', 'REVOKED', 'EXPIRED', 'NEEDS_REAUTHENTICATION')),
  snapshot_version TEXT NOT NULL CHECK (length(snapshot_version) = 43),
  statement_version TEXT NOT NULL CHECK (statement_version = 'ds_merge_preview_v1'),
  occurred_at INTEGER NOT NULL,
  UNIQUE (plan_id, state)
) STRICT;

CREATE TRIGGER ds_merge_preview_plan_created AFTER INSERT ON ds_merge_preview_plans
BEGIN
  SELECT CASE WHEN NEW.state != 'DRAFT' THEN RAISE(ABORT, 'preview must start as draft') END;
  INSERT INTO ds_merge_preview_events(plan_id,user_id,state,snapshot_version,statement_version,occurred_at)
  VALUES(NEW.id,NEW.user_id,NEW.state,NEW.snapshot_version,NEW.statement_version,NEW.changed_at);
END;

CREATE TRIGGER ds_merge_preview_plan_transition BEFORE UPDATE ON ds_merge_preview_plans
WHEN NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.session_digest IS NOT OLD.session_digest OR NEW.actor_grant IS NOT OLD.actor_grant
  OR NEW.issuer IS NOT OLD.issuer OR NEW.actor_subject IS NOT OLD.actor_subject
  OR NEW.source_keys IS NOT OLD.source_keys OR NEW.proof_refs IS NOT OLD.proof_refs
  OR NEW.keep_key IS NOT OLD.keep_key OR NEW.config_key IS NOT OLD.config_key
  OR NEW.snapshot_version IS NOT OLD.snapshot_version OR NEW.statement_version IS NOT OLD.statement_version
  OR NEW.privilege_block IS NOT OLD.privilege_block OR NEW.created_at IS NOT OLD.created_at
  OR NEW.expires_at IS NOT OLD.expires_at OR NEW.changed_at < OLD.changed_at
  OR NOT (
    (OLD.state = 'DRAFT' AND NEW.state IN ('ACKNOWLEDGED','CANCELLED','EXPIRED'))
    OR (OLD.state = 'ACKNOWLEDGED' AND NEW.state IN ('CONFIRMED','CANCELLED','EXPIRED'))
    OR (OLD.state = 'CONFIRMED' AND NEW.state IN ('REVOKED','EXPIRED'))
    OR (OLD.state IN ('DRAFT','ACKNOWLEDGED','CONFIRMED') AND NEW.state = 'NEEDS_REAUTHENTICATION')
  )
  OR (NEW.state = 'CONFIRMED' AND OLD.privilege_block != 0)
BEGIN
  SELECT RAISE(ABORT, 'invalid merge preview transition');
END;

CREATE TRIGGER ds_merge_preview_plan_changed AFTER UPDATE ON ds_merge_preview_plans
BEGIN
  INSERT INTO ds_merge_preview_events(plan_id,user_id,state,snapshot_version,statement_version,occurred_at)
  VALUES(NEW.id,NEW.user_id,NEW.state,NEW.snapshot_version,NEW.statement_version,NEW.changed_at);
END;

CREATE TRIGGER ds_merge_preview_proof_closed
AFTER UPDATE OF revoked_at, consumed_at ON ds_ownership_proofs
WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  OR (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL)
BEGIN
  UPDATE ds_merge_preview_plans SET state='NEEDS_REAUTHENTICATION',changed_at=max(unixepoch(),changed_at)
  WHERE session_digest=NEW.session_digest AND state IN ('DRAFT','ACKNOWLEDGED','CONFIRMED') AND expires_at>unixepoch()
    AND EXISTS (SELECT 1 FROM json_each(proof_refs) WHERE value=NEW.id);
END;

CREATE TRIGGER ds_merge_preview_session_closed
AFTER UPDATE OF revoked_at ON ds_sessions
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE ds_merge_preview_plans SET state='NEEDS_REAUTHENTICATION',changed_at=max(unixepoch(),changed_at)
  WHERE session_digest=NEW.token_digest AND state IN ('DRAFT','ACKNOWLEDGED','CONFIRMED') AND expires_at>unixepoch();
END;
