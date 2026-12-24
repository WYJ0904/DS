CREATE TABLE ds_video_evidence_batches (
  group_id TEXT NOT NULL REFERENCES chat_history_files(id) ON DELETE CASCADE,
  attachment_id TEXT NOT NULL UNIQUE REFERENCES chat_history_files(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal>=0),
  batch_count INTEGER NOT NULL CHECK (batch_count>1 AND ordinal<batch_count),
  start_ms INTEGER NOT NULL CHECK (start_ms>=0),
  end_ms INTEGER NOT NULL CHECK (end_ms>start_ms),
  duration_ms INTEGER NOT NULL CHECK (end_ms<=duration_ms),
  PRIMARY KEY (group_id,ordinal),
  CHECK ((ordinal=0)=(attachment_id=group_id) AND (ordinal=0)=(start_ms=0)),
  CHECK ((ordinal=batch_count-1)=(end_ms=duration_ms))
) STRICT;

CREATE TRIGGER ds_video_evidence_batch_scope BEFORE INSERT ON ds_video_evidence_batches BEGIN
  SELECT RAISE(ABORT, 'video_batch_scope') WHERE NOT EXISTS (
    SELECT 1 FROM chat_history_files part JOIN chat_history_files root ON root.id=NEW.group_id
    WHERE part.id=NEW.attachment_id AND part.state='processing' AND part.kind='image' AND root.kind='image'
      AND part.user_id=root.user_id AND part.conversation_id=root.conversation_id AND part.name=root.name
      AND (NEW.ordinal=0 OR root.state='ready' AND root.expires_at>unixepoch())
      AND ((SELECT file_id FROM ds_library_attachment_links WHERE attachment_id=part.id)
        IS (SELECT file_id FROM ds_library_attachment_links WHERE attachment_id=root.id))
  ) OR (NEW.ordinal>0 AND NOT EXISTS (
    SELECT 1 FROM ds_video_evidence_batches previous WHERE previous.group_id=NEW.group_id
      AND previous.ordinal=NEW.ordinal-1 AND previous.batch_count=NEW.batch_count
      AND previous.end_ms=NEW.start_ms AND previous.duration_ms=NEW.duration_ms
  ));
END;

CREATE TRIGGER ds_video_evidence_batch_retire AFTER UPDATE OF state ON chat_history_files
WHEN NEW.state IN ('deleted','expired') AND OLD.state<>NEW.state BEGIN
  UPDATE chat_history_files SET state=NEW.state,provider_id=NULL
  WHERE state NOT IN ('deleted','expired') AND id IN (
    SELECT attachment_id FROM ds_video_evidence_batches WHERE group_id=NEW.id AND ordinal>0
  );
END;
