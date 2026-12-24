CREATE TABLE ds_attachment_ocr_archives (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  file_id TEXT NOT NULL CHECK(length(file_id)=36),
  user_id TEXT NOT NULL REFERENCES users(id),
  scope TEXT NOT NULL CHECK(scope IN ('library','staged')),
  content_hash TEXT NOT NULL CHECK(length(content_hash)=43),
  key_version INTEGER NOT NULL CHECK(key_version>0),
  parts INTEGER NOT NULL DEFAULT 0 CHECK(parts>=0),
  partial INTEGER NOT NULL DEFAULT 0 CHECK(partial IN (0,1)),
  expires_at INTEGER,
  CHECK(expires_at IS NOT NULL OR (scope='library' AND parts>0)),
  UNIQUE(scope,file_id)
) STRICT;

CREATE INDEX ds_attachment_ocr_expiry ON ds_attachment_ocr_archives(expires_at);

DROP TRIGGER ds_unified_attachment_source_authorize;
CREATE TRIGGER ds_unified_attachment_source_authorize BEFORE INSERT ON ds_unified_attachment_sources
WHEN NOT EXISTS (
  SELECT 1 FROM chat_history_files f JOIN chat_file_uploads u ON u.id=NEW.upload_id
  JOIN conversations c ON c.id=f.conversation_id
  WHERE f.id=NEW.file_id AND f.user_id=c.user_id AND u.user_id=f.user_id AND u.conversation_id=c.id
    AND f.model_id='ds-platform-tools-v1' AND f.kind IN ('image','text') AND f.state='processing'
    AND f.dispatched_at IS NOT NULL AND u.state='processing' AND u.lease_until>unixepoch()
    AND u.received_bytes=u.bytes AND u.reserved_bytes>0 AND u.expires_at>unixepoch()
    AND c.deleted_at IS NULL AND c.archived_at IS NULL
) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE');
END;

DROP TRIGGER ds_unified_attachment_vision_authorize;
CREATE TRIGGER ds_unified_attachment_vision_authorize BEFORE INSERT ON ds_unified_attachment_vision_results
WHEN NOT EXISTS (
  SELECT 1 FROM chat_history_files f
  JOIN conversations c ON c.id=f.conversation_id
  WHERE f.id=NEW.file_id AND f.kind='image' AND f.state='ready' AND f.user_id=c.user_id
    AND ((EXISTS (SELECT 1 FROM ds_unified_attachment_sources s JOIN chat_file_uploads u ON u.id=s.upload_id
      WHERE s.file_id=f.id AND u.state='complete' AND u.result_file_id=f.id AND u.reserved_bytes>0
        AND u.user_id=f.user_id AND u.conversation_id=c.id AND u.expires_at=f.expires_at))
      OR EXISTS (SELECT 1 FROM ds_library_attachment_links l JOIN ds_library_files d ON d.id=l.file_id
        WHERE l.attachment_id=f.id AND d.user_id=f.user_id AND d.state='ready'))
    AND NEW.expires_at=f.expires_at AND f.expires_at>unixepoch()
    AND c.deleted_at IS NULL AND c.archived_at IS NULL
) BEGIN
  SELECT RAISE(ABORT,'DS_FILE_UNAVAILABLE');
END;
