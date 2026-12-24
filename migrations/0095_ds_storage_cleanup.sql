-- Only a trusted maintenance process holding the joint freeze may insert a job.
CREATE TABLE ds_storage_evictions (
  operation_id TEXT PRIMARY KEY NOT NULL,
  generation TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL,
  domain TEXT NOT NULL CHECK(domain IN ('library','original','legacy')),
  file_id TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0),
  object_keys TEXT NOT NULL CHECK(json_valid(object_keys) AND json_type(object_keys)='array'),
  object_versions TEXT NOT NULL CHECK(json_valid(object_versions) AND json_type(object_versions)='array'
    AND json_array_length(object_versions)=json_array_length(object_keys)),
  created_at INTEGER NOT NULL DEFAULT(unixepoch()), completed_at INTEGER
) STRICT;
CREATE INDEX ds_storage_cleanup_pending ON ds_storage_evictions(created_at) WHERE completed_at IS NULL;

CREATE TRIGGER ds_storage_cleanup_claim AFTER INSERT ON ds_storage_evictions BEGIN
  SELECT RAISE(ABORT,'invalid cleanup owner') WHERE NEW.completed_at IS NOT NULL OR NOT EXISTS(
    SELECT 1 FROM ds_storage_operations o JOIN ds_storage_owners m ON m.user_id=o.user_id AND m.subject=o.subject
    WHERE o.operation_id=NEW.operation_id AND o.user_id=NEW.user_id AND o.subject=NEW.subject
      AND o.domain=NEW.domain AND o.item_id=NEW.file_id AND o.bytes=NEW.bytes AND o.state='stored' AND o.synced=1
      AND (SELECT enabled FROM ds_storage_control WHERE id=1)=1);
  SELECT RAISE(ABORT,'unresolved library attachment') WHERE NEW.domain='library' AND EXISTS(
    SELECT 1 FROM ds_library_attachment_links l JOIN chat_history_files f ON f.id=l.attachment_id
    WHERE l.file_id=NEW.file_id AND (f.user_id<>NEW.user_id OR f.model_id<>'ds-platform-tools-v1'
      OR f.state IN ('processing','unknown') OR EXISTS(
        SELECT 1 FROM ds_unified_attachment_sources s WHERE s.file_id=f.id)));
  UPDATE ds_library_files SET state='deleted' WHERE NEW.domain='library' AND id=NEW.file_id
    AND user_id=NEW.user_id AND state='ready' AND bytes=NEW.bytes;
  DELETE FROM ds_unified_attachment_results WHERE NEW.domain='library'
    AND file_id IN (SELECT attachment_id FROM ds_library_attachment_links WHERE file_id=NEW.file_id);
  DELETE FROM ds_unified_attachment_vision_results WHERE NEW.domain='library'
    AND file_id IN (SELECT attachment_id FROM ds_library_attachment_links WHERE file_id=NEW.file_id);
  DELETE FROM ds_history_originals WHERE NEW.domain='original' AND id=NEW.file_id AND user_id=NEW.user_id
    AND state='ready' AND bytes=NEW.bytes AND object_key=json_extract(NEW.object_keys,'$[0]');
  DELETE FROM ds_history_import_attachments WHERE NEW.domain='legacy' AND id=NEW.file_id
    AND EXISTS(SELECT 1 FROM ds_history_original_legacy_sizes WHERE id=NEW.file_id AND user_id=NEW.user_id AND bytes=NEW.bytes);
  -- Task71 triggers must queue exactly the same operation. Suppress signed release until R2 confirms.
  UPDATE ds_storage_operations SET retry_at=9007199254740991 WHERE operation_id=NEW.operation_id AND state='released' AND synced=0;
  SELECT RAISE(ABORT,'missing logical deletion') WHERE changes()<>1;
END;
CREATE TRIGGER ds_storage_cleanup_complete AFTER UPDATE OF completed_at ON ds_storage_evictions
WHEN OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL BEGIN
  UPDATE ds_storage_operations SET retry_at=0 WHERE operation_id=NEW.operation_id AND state='released' AND synced=0;
  SELECT RAISE(ABORT,'missing release') WHERE changes()<>1;
END;
