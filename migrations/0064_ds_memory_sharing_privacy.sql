-- Sharing revocation retires old derived context through the existing cutoff.
DROP TRIGGER ds_history_retrieval_profile_privacy;
CREATE TRIGGER ds_history_retrieval_profile_privacy AFTER UPDATE OF deleted_at,authorized,visibility ON ds_profile_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND
  (NEW.authorized=0 OR (OLD.visibility='shared' AND NEW.visibility<>'shared')))) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'profile','',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;
