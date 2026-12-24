-- Derived lexical documents. Original history and memory tables remain authoritative.
-- Backfill is owner-scoped and deliberately runs outside this migration.
CREATE TABLE ds_history_index_documents (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('title','message','attempt','profile','role','conversation','summary')),
  source_rowid INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  conversation_id TEXT,
  role_ref TEXT,
  branch_id TEXT,
  message_id TEXT,
  attempt_id TEXT,
  revision INTEGER,
  source_time TEXT NOT NULL,
  fragment_offset INTEGER NOT NULL CHECK(fragment_offset>=0),
  search_scope TEXT NOT NULL,
  normalized_fragment TEXT NOT NULL,
  short_terms TEXT NOT NULL,
  UNIQUE(kind,source_rowid,fragment_offset)
) STRICT;
CREATE INDEX ds_history_index_owner ON ds_history_index_documents(user_id,kind,source_id);
CREATE INDEX ds_history_index_conversation ON ds_history_index_documents(conversation_id,kind);
CREATE INDEX ds_history_index_role ON ds_history_index_documents(user_id,role_ref,kind);

CREATE VIRTUAL TABLE ds_history_index_fts USING fts5(
  search_scope, normalized_fragment,
  content='ds_history_index_documents', content_rowid='id', tokenize='trigram'
);
CREATE VIRTUAL TABLE ds_history_index_short_fts USING fts5(
  search_scope, short_terms,
  content='ds_history_index_documents', content_rowid='id', tokenize='unicode61'
);
-- Drop FTS postings from current SQLite segments when the content row is deleted.
INSERT INTO ds_history_index_fts(ds_history_index_fts,rank) VALUES('secure-delete',1);
INSERT INTO ds_history_index_short_fts(ds_history_index_short_fts,rank) VALUES('secure-delete',1);
CREATE TRIGGER ds_history_index_document_insert AFTER INSERT ON ds_history_index_documents BEGIN
  INSERT INTO ds_history_index_fts(rowid,search_scope,normalized_fragment) VALUES(NEW.id,NEW.search_scope,NEW.normalized_fragment);
  INSERT INTO ds_history_index_short_fts(rowid,search_scope,short_terms) VALUES(NEW.id,NEW.search_scope,NEW.short_terms);
END;
CREATE TRIGGER ds_history_index_document_delete AFTER DELETE ON ds_history_index_documents BEGIN
  INSERT INTO ds_history_index_fts(ds_history_index_fts,rowid,search_scope,normalized_fragment)
    VALUES('delete',OLD.id,OLD.search_scope,OLD.normalized_fragment);
  INSERT INTO ds_history_index_short_fts(ds_history_index_short_fts,rowid,search_scope,short_terms)
    VALUES('delete',OLD.id,OLD.search_scope,OLD.short_terms);
END;

CREATE TRIGGER ds_history_index_document_update
AFTER UPDATE OF search_scope,normalized_fragment,short_terms ON ds_history_index_documents
WHEN OLD.search_scope IS NOT NEW.search_scope OR OLD.normalized_fragment IS NOT NEW.normalized_fragment
  OR OLD.short_terms IS NOT NEW.short_terms BEGIN
  INSERT INTO ds_history_index_fts(ds_history_index_fts,rowid,search_scope,normalized_fragment)
    VALUES('delete',OLD.id,OLD.search_scope,OLD.normalized_fragment);
  INSERT INTO ds_history_index_short_fts(ds_history_index_short_fts,rowid,search_scope,short_terms)
    VALUES('delete',OLD.id,OLD.search_scope,OLD.short_terms);
  INSERT INTO ds_history_index_fts(rowid,search_scope,normalized_fragment) VALUES(NEW.id,NEW.search_scope,NEW.normalized_fragment);
  INSERT INTO ds_history_index_short_fts(rowid,search_scope,short_terms) VALUES(NEW.id,NEW.search_scope,NEW.short_terms);
END;

CREATE TABLE ds_history_index_dirty (
  kind TEXT NOT NULL CHECK(kind IN ('title','message','attempt','profile','role','conversation','summary')),
  source_rowid INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT,
  priority INTEGER NOT NULL DEFAULT 0 CHECK(priority IN (0,1)),
  nonce TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  fragment_offset INTEGER NOT NULL DEFAULT 0 CHECK(fragment_offset>=0),
  PRIMARY KEY(kind,source_rowid)
) STRICT;
CREATE INDEX ds_history_index_dirty_owner ON ds_history_index_dirty(user_id,priority,fragment_offset,kind,source_rowid);
CREATE INDEX ds_history_index_dirty_conversation ON ds_history_index_dirty(conversation_id);

CREATE TABLE ds_history_index_backfill (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stage INTEGER NOT NULL DEFAULT 0 CHECK(stage BETWEEN 0 AND 7),
  run_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  conversation_cursor TEXT NOT NULL DEFAULT '',
  source_cursor TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
  batches INTEGER NOT NULL DEFAULT 0 CHECK(batches>=0),
  queued INTEGER NOT NULL DEFAULT 0 CHECK(queued>=0)
) STRICT;

-- Keyset scans for existing owner history. These indexes preserve the old tables and rows.
CREATE INDEX ds_history_index_scan_attempt ON chat_history_attempts(conversation_id,id);
CREATE INDEX ds_history_index_scan_profile ON ds_profile_memories(user_id,id);
CREATE INDEX ds_history_index_scan_role ON ds_role_memories(user_id,id);
CREATE INDEX ds_history_index_scan_memory ON ds_conversation_memories(conversation_id,id);


CREATE TRIGGER ds_history_index_title_insert AFTER INSERT ON conversations BEGIN
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'title',NEW.rowid,NEW.user_id,NEW.id WHERE 1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_title_update AFTER UPDATE OF title ON conversations
WHEN OLD.title IS NOT NEW.title BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='title' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='title' AND source_rowid=OLD.rowid;
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'title',NEW.rowid,NEW.user_id,NEW.id WHERE 1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_title_delete AFTER DELETE ON conversations BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='title' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='title' AND source_rowid=OLD.rowid;
END;

CREATE TRIGGER ds_history_index_message_insert AFTER INSERT ON chat_messages BEGIN
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'message',NEW.rowid,c.user_id,NEW.conversation_id FROM conversations c WHERE c.id=NEW.conversation_id
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_message_update AFTER UPDATE OF content,role ON chat_messages
WHEN OLD.content IS NOT NEW.content OR OLD.role IS NOT NEW.role BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='message' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='message' AND source_rowid=OLD.rowid;
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'message',NEW.rowid,c.user_id,NEW.conversation_id FROM conversations c WHERE c.id=NEW.conversation_id
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_message_delete AFTER DELETE ON chat_messages BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='message' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='message' AND source_rowid=OLD.rowid;
END;

CREATE TRIGGER ds_history_index_attempt_insert AFTER INSERT ON chat_history_attempts WHEN NEW.state IN ('done','length') AND length(NEW.answer)>0 BEGIN
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'attempt',NEW.rowid,c.user_id,NEW.conversation_id FROM conversations c
    WHERE c.id=NEW.conversation_id AND NEW.state IN ('done','length') AND length(NEW.answer)>0
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_attempt_update AFTER UPDATE OF answer,state ON chat_history_attempts
WHEN (OLD.state IN ('done','length') OR NEW.state IN ('done','length')) AND (OLD.answer IS NOT NEW.answer OR OLD.state IS NOT NEW.state) BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='attempt' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='attempt' AND source_rowid=OLD.rowid;
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'attempt',NEW.rowid,c.user_id,NEW.conversation_id FROM conversations c
    WHERE c.id=NEW.conversation_id AND NEW.state IN ('done','length') AND length(NEW.answer)>0
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_attempt_delete AFTER DELETE ON chat_history_attempts BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='attempt' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='attempt' AND source_rowid=OLD.rowid;
END;

CREATE TRIGGER ds_history_index_profile_insert AFTER INSERT ON ds_profile_memories WHEN NEW.deleted_at IS NULL AND NEW.authorized=1 AND NEW.user_confirmed=1 BEGIN
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'profile',NEW.rowid,NEW.user_id,NULL WHERE NEW.deleted_at IS NULL AND NEW.authorized=1 AND NEW.user_confirmed=1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_profile_update AFTER UPDATE OF content,revision,authorized,user_confirmed,deleted_at ON ds_profile_memories
WHEN OLD.revision IS NOT NEW.revision OR OLD.content IS NOT NEW.content OR OLD.authorized IS NOT NEW.authorized OR OLD.user_confirmed IS NOT NEW.user_confirmed OR OLD.deleted_at IS NOT NEW.deleted_at BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='profile' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='profile' AND source_rowid=OLD.rowid;
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'profile',NEW.rowid,NEW.user_id,NULL WHERE NEW.deleted_at IS NULL AND NEW.authorized=1 AND NEW.user_confirmed=1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_profile_delete AFTER DELETE ON ds_profile_memories BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='profile' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='profile' AND source_rowid=OLD.rowid;
END;

CREATE TRIGGER ds_history_index_role_insert AFTER INSERT ON ds_role_memories WHEN NEW.deleted_at IS NULL AND NEW.authorized=1 AND NEW.user_confirmed=1 BEGIN
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'role',NEW.rowid,NEW.user_id,NULL WHERE NEW.deleted_at IS NULL AND NEW.authorized=1 AND NEW.user_confirmed=1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_role_update AFTER UPDATE OF content,revision,authorized,user_confirmed,deleted_at ON ds_role_memories
WHEN OLD.revision IS NOT NEW.revision OR OLD.content IS NOT NEW.content OR OLD.authorized IS NOT NEW.authorized OR OLD.user_confirmed IS NOT NEW.user_confirmed OR OLD.deleted_at IS NOT NEW.deleted_at BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='role' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='role' AND source_rowid=OLD.rowid;
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'role',NEW.rowid,NEW.user_id,NULL WHERE NEW.deleted_at IS NULL AND NEW.authorized=1 AND NEW.user_confirmed=1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_role_delete AFTER DELETE ON ds_role_memories BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='role' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='role' AND source_rowid=OLD.rowid;
END;

CREATE TRIGGER ds_history_index_conversation_insert AFTER INSERT ON ds_conversation_memories WHEN NEW.deleted_at IS NULL AND NEW.authorized=1 AND NEW.user_confirmed=1 BEGIN
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'conversation',NEW.rowid,NEW.user_id,NEW.conversation_id WHERE NEW.deleted_at IS NULL AND NEW.authorized=1 AND NEW.user_confirmed=1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_conversation_update AFTER UPDATE OF content,revision,authorized,user_confirmed,deleted_at ON ds_conversation_memories
WHEN OLD.revision IS NOT NEW.revision OR OLD.content IS NOT NEW.content OR OLD.authorized IS NOT NEW.authorized OR OLD.user_confirmed IS NOT NEW.user_confirmed OR OLD.deleted_at IS NOT NEW.deleted_at BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='conversation' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='conversation' AND source_rowid=OLD.rowid;
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'conversation',NEW.rowid,NEW.user_id,NEW.conversation_id WHERE NEW.deleted_at IS NULL AND NEW.authorized=1 AND NEW.user_confirmed=1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_conversation_delete AFTER DELETE ON ds_conversation_memories BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='conversation' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='conversation' AND source_rowid=OLD.rowid;
END;

CREATE TRIGGER ds_history_index_summary_insert AFTER INSERT ON ds_conversation_memory_summaries BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='summary' AND conversation_id=NEW.conversation_id
    AND branch_id=NEW.branch_id AND revision<NEW.revision;
  DELETE FROM ds_history_index_dirty WHERE kind='summary' AND conversation_id=NEW.conversation_id
    AND source_rowid IN (SELECT rowid FROM ds_conversation_memory_summaries
      WHERE conversation_id=NEW.conversation_id AND branch_id=NEW.branch_id AND revision<NEW.revision);
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'summary',NEW.rowid,NEW.user_id,NEW.conversation_id WHERE 1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_summary_update AFTER UPDATE OF content,history_revision,memory_revision ON ds_conversation_memory_summaries
WHEN OLD.content IS NOT NEW.content OR OLD.history_revision IS NOT NEW.history_revision OR OLD.memory_revision IS NOT NEW.memory_revision BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='summary' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='summary' AND source_rowid=OLD.rowid;
  INSERT INTO ds_history_index_dirty(kind,source_rowid,user_id,conversation_id)
    SELECT 'summary',NEW.rowid,NEW.user_id,NEW.conversation_id WHERE 1
    ON CONFLICT(kind,source_rowid) DO UPDATE SET user_id=excluded.user_id,conversation_id=excluded.conversation_id,
      nonce=excluded.nonce,priority=0,fragment_offset=0;
END;
CREATE TRIGGER ds_history_index_summary_delete AFTER DELETE ON ds_conversation_memory_summaries BEGIN
  DELETE FROM ds_history_index_documents WHERE kind='summary' AND source_rowid=OLD.rowid;
  DELETE FROM ds_history_index_dirty WHERE kind='summary' AND source_rowid=OLD.rowid;
END;

-- Archive remains searchable by explicit manual scope. Trash and ownership changes clear
-- derived content immediately. Restoration and authorized transfers resume through the owner cursor.
CREATE TRIGGER ds_history_index_conversation_state AFTER UPDATE OF user_id,deleted_at ON conversations
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.deleted_at IS NOT OLD.deleted_at BEGIN
  DELETE FROM ds_history_index_documents WHERE conversation_id=OLD.id;
  DELETE FROM ds_history_index_dirty WHERE conversation_id=OLD.id;
  DELETE FROM ds_history_index_backfill WHERE user_id=NEW.user_id AND NEW.deleted_at IS NULL;
END;

CREATE TRIGGER ds_history_index_conversation_purge AFTER DELETE ON conversations BEGIN
  DELETE FROM ds_history_index_documents WHERE conversation_id=OLD.id;
  DELETE FROM ds_history_index_dirty WHERE conversation_id=OLD.id;
END;

-- The import mapping may arrive after its raw message/attempt in an atomic import batch.
CREATE TRIGGER ds_history_index_import_insert AFTER INSERT ON ds_deepseek_source_messages
WHEN NEW.context_eligible=0 BEGIN
  DELETE FROM ds_history_index_documents
  WHERE (kind='message' AND NEW.native_attempt_id IS NULL AND source_rowid=(SELECT rowid FROM chat_messages WHERE id=NEW.native_message_id))
     OR (kind='attempt' AND source_rowid=(SELECT rowid FROM chat_history_attempts WHERE id=NEW.native_attempt_id));
  DELETE FROM ds_history_index_dirty
  WHERE (kind='message' AND NEW.native_attempt_id IS NULL AND source_rowid=(SELECT rowid FROM chat_messages WHERE id=NEW.native_message_id))
     OR (kind='attempt' AND source_rowid=(SELECT rowid FROM chat_history_attempts WHERE id=NEW.native_attempt_id));
END;

CREATE TRIGGER ds_history_index_import_update AFTER UPDATE OF context_eligible ON ds_deepseek_source_messages
WHEN OLD.context_eligible<>NEW.context_eligible BEGIN
  DELETE FROM ds_history_index_documents
  WHERE (kind='message' AND NEW.native_attempt_id IS NULL AND source_rowid=(SELECT rowid FROM chat_messages WHERE id=NEW.native_message_id))
     OR (kind='attempt' AND source_rowid=(SELECT rowid FROM chat_history_attempts WHERE id=NEW.native_attempt_id));
  DELETE FROM ds_history_index_dirty
  WHERE (kind='message' AND NEW.native_attempt_id IS NULL AND source_rowid=(SELECT rowid FROM chat_messages WHERE id=NEW.native_message_id))
     OR (kind='attempt' AND source_rowid=(SELECT rowid FROM chat_history_attempts WHERE id=NEW.native_attempt_id));
  DELETE FROM ds_history_index_backfill
  WHERE NEW.context_eligible=1 AND user_id=(SELECT user_id FROM conversations WHERE id=NEW.conversation_id);
END;

CREATE TRIGGER ds_history_index_role_status AFTER UPDATE OF status ON ds_roles
WHEN OLD.status<>NEW.status AND NEW.status='deleted' BEGIN
  DELETE FROM ds_history_index_documents WHERE user_id=NEW.user_id AND role_ref=NEW.id AND kind='role';
END;

CREATE TRIGGER ds_history_index_account_close AFTER INSERT ON ds_admin_events
WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_history_index_documents WHERE user_id=NEW.user_id;
  DELETE FROM ds_history_index_dirty WHERE user_id=NEW.user_id;
  DELETE FROM ds_history_index_backfill WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER ds_history_index_account_merge AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  DELETE FROM ds_history_index_documents WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
  );
  DELETE FROM ds_history_index_dirty WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
  );
  DELETE FROM ds_history_index_backfill WHERE user_id IN (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id AND user_id<>NEW.keep_user_id
  );
END;
