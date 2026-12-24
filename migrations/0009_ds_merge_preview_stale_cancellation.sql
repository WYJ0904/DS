DROP TRIGGER ds_merge_preview_plan_transition;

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
    OR (OLD.state = 'NEEDS_REAUTHENTICATION' AND NEW.state = 'CANCELLED')
  )
  OR (NEW.state = 'CONFIRMED' AND OLD.privilege_block != 0)
BEGIN
  SELECT RAISE(ABORT, 'invalid merge preview transition');
END;
