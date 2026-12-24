-- Legacy Workers may continue role-free merges during a Pages rollback.
-- Require the role-aware archive before they can advance a merge containing
-- a source's private role definitions or defaults.
CREATE TRIGGER ds_account_merge_role_archive_guard
BEFORE UPDATE OF state ON ds_account_merges
WHEN OLD.state<>NEW.state AND NEW.state IN ('APPLYING','COMMITTED')
  AND coalesce(json_extract(NEW.archive_summary,'$.roleArchiveVersion'),0)<>1
  AND EXISTS (
    SELECT 1 FROM ds_account_merge_members m
    WHERE m.merge_id=NEW.id AND m.user_id<>NEW.keep_user_id AND (
      EXISTS (SELECT 1 FROM ds_roles r WHERE r.user_id=m.user_id)
      OR EXISTS (SELECT 1 FROM ds_default_roles d WHERE d.user_id=m.user_id)
    )
  )
BEGIN
  SELECT RAISE(ABORT,'DS_ROLE_ARCHIVE_VERSION_REQUIRED');
END;
