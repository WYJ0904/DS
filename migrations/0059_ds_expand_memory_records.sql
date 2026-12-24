-- Preserve memory rows and privacy triggers while lifting the old sample-size limits.

CREATE TABLE ds_profile_memories_0059 AS SELECT rowid AS source_rowid,id,user_id,content,content_fingerprint,category,source_type,source_conversation_id,source_message_id,role_ref,confidence,user_confirmed,authorized,sensitive,visibility,revision,created_at,updated_at,deleted_at FROM ds_profile_memories;

DROP TABLE ds_profile_memories;

CREATE TABLE ds_profile_memories (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT,
  content_fingerprint TEXT,
  category TEXT NOT NULL CHECK(category IN
    ('preference','background','routine','relationship','health','finance','politics','sexuality','other')),
  source_type TEXT NOT NULL CHECK(source_type IN ('manual','explicit','proposed','automatic')),
  source_conversation_id TEXT,
  source_message_id TEXT,
  role_ref TEXT,
  confidence TEXT NOT NULL CHECK(confidence IN ('user_stated','unverified')),
  user_confirmed INTEGER NOT NULL CHECK(user_confirmed IN (0,1)),
  authorized INTEGER NOT NULL CHECK(authorized IN (0,1)),
  sensitive INTEGER NOT NULL CHECK(sensitive IN (0,1)),
  visibility TEXT NOT NULL CHECK(visibility IN ('private','shared')),
  revision INTEGER NOT NULL CHECK(revision>=1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT,
  CHECK(authorized<=user_confirmed),
  CHECK((user_confirmed=1)=(confidence='user_stated')),
  CHECK(visibility='private' OR (authorized=1 AND user_confirmed=1)),
  CHECK(source_message_id IS NULL OR source_conversation_id IS NOT NULL),
  CHECK((deleted_at IS NULL AND content IS NOT NULL AND length(CAST(content AS BLOB))>=1
      AND content_fingerprint IS NOT NULL AND length(content_fingerprint)=64)
    OR (deleted_at IS NOT NULL AND content IS NULL AND content_fingerprint IS NULL AND authorized=0
      AND visibility='private' AND role_ref IS NULL AND source_conversation_id IS NULL AND source_message_id IS NULL))
) STRICT;

INSERT INTO ds_profile_memories(rowid,id,user_id,content,content_fingerprint,category,source_type,source_conversation_id,source_message_id,role_ref,confidence,user_confirmed,authorized,sensitive,visibility,revision,created_at,updated_at,deleted_at) SELECT source_rowid,id,user_id,content,content_fingerprint,category,source_type,source_conversation_id,source_message_id,role_ref,confidence,user_confirmed,authorized,sensitive,visibility,revision,created_at,updated_at,deleted_at FROM ds_profile_memories_0059;

DROP TABLE ds_profile_memories_0059;

CREATE UNIQUE INDEX ds_profile_memory_active_content ON ds_profile_memories(user_id,content_fingerprint)
  WHERE deleted_at IS NULL;

CREATE INDEX ds_profile_memory_active_owner ON ds_profile_memories(user_id,updated_at DESC,id DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX ds_history_index_scan_profile ON ds_profile_memories(user_id,id);

CREATE INDEX ds_history_retrieval_old_profile_deletions ON ds_profile_memories(user_id,deleted_at DESC)
  WHERE deleted_at IS NOT NULL;

CREATE TRIGGER ds_profile_memory_revision_on_insert AFTER INSERT ON ds_profile_memories BEGIN
  DELETE FROM ds_profile_memory_exclusions WHERE expires_at<=unixepoch();
  INSERT INTO ds_profile_memory_settings(user_id,revision) VALUES(NEW.user_id,1)
    ON CONFLICT(user_id) DO UPDATE SET revision=revision+1;
END;

CREATE TRIGGER ds_profile_memory_revision_on_update AFTER UPDATE ON ds_profile_memories BEGIN
  DELETE FROM ds_profile_memory_exclusions WHERE expires_at<=unixepoch();
  INSERT INTO ds_profile_memory_exclusions(user_id,content_fingerprint,expires_at)
    SELECT OLD.user_id,OLD.content_fingerprint,unixepoch()+2592000
    WHERE NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
    ON CONFLICT(user_id,content_fingerprint) DO UPDATE SET expires_at=excluded.expires_at;
  DELETE FROM ds_profile_memory_exclusions WHERE user_id=OLD.user_id AND content_fingerprint IN (
    SELECT content_fingerprint FROM ds_profile_memory_exclusions WHERE user_id=OLD.user_id
    ORDER BY expires_at DESC,content_fingerprint LIMIT -1 OFFSET 256
  );
  INSERT INTO ds_profile_memory_settings(user_id,revision,automation_blocked_until)
    VALUES(NEW.user_id,1,CASE WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
      THEN unixepoch()+2592000 ELSE 0 END)
    ON CONFLICT(user_id) DO UPDATE SET revision=revision+1,
      automation_blocked_until=MAX(automation_blocked_until,excluded.automation_blocked_until);
  UPDATE ds_profile_memory_settings SET revision=revision+1 WHERE user_id=OLD.user_id AND OLD.user_id<>NEW.user_id;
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

CREATE TRIGGER ds_history_retrieval_profile_privacy AFTER UPDATE OF deleted_at,authorized ON ds_profile_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'profile','',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_intelligent_memory_profile_privacy AFTER UPDATE OF deleted_at,authorized ON ds_profile_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='profile' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='profile' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='profile' AND result_target_id=OLD.id)
  );
END;

CREATE TRIGGER ds_intelligent_memory_profile_purge AFTER DELETE ON ds_profile_memories BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='profile' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='profile' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='profile' AND result_target_id=OLD.id)
  );
END;



CREATE TABLE ds_role_memories_0059 AS SELECT rowid AS source_rowid,id,user_id,role_ref,role_version,category,content,content_fingerprint,event_at,source_type,source_conversation_id,source_branch_id,source_message_id,user_confirmed,confidence,authorized,revision,created_at,updated_at,deleted_at FROM ds_role_memories;

DROP TABLE ds_role_memories;

CREATE TABLE ds_role_memories (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_ref TEXT NOT NULL CHECK(role_ref IN ('general','writing','coding') OR length(role_ref)=36),
  custom_role_id TEXT GENERATED ALWAYS AS (
    CASE WHEN role_ref NOT IN ('general','writing','coding') THEN role_ref END
  ) VIRTUAL,
  role_version INTEGER CHECK((custom_role_id IS NULL AND role_version IS NULL)
    OR (custom_role_id IS NOT NULL AND role_version IS NOT NULL AND role_version BETWEEN 1 AND 256)),
  category TEXT NOT NULL CHECK(category IN ('event','relationship','agreement','fact','ongoing','background')),
  content TEXT,
  content_fingerprint TEXT,
  event_at TEXT CHECK(event_at IS NULL OR
    COALESCE(length(event_at)=24 AND strftime('%Y-%m-%dT%H:%M:%fZ',event_at)=event_at,0)),
  source_type TEXT NOT NULL CHECK(source_type IN ('manual','explicit')),
  source_conversation_id TEXT,
  source_branch_id TEXT,
  source_message_id TEXT,
  user_confirmed INTEGER NOT NULL DEFAULT 1 CHECK(user_confirmed=1),
  confidence TEXT NOT NULL DEFAULT 'user_stated' CHECK(confidence='user_stated'),
  authorized INTEGER NOT NULL DEFAULT 1 CHECK(authorized IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT,
  FOREIGN KEY(user_id,custom_role_id) REFERENCES ds_roles(user_id,id) ON DELETE CASCADE,
  FOREIGN KEY(custom_role_id,role_version) REFERENCES ds_role_versions(role_id,version),
  FOREIGN KEY(user_id,source_conversation_id) REFERENCES conversations(user_id,id) ON DELETE CASCADE,
  FOREIGN KEY(source_conversation_id,source_branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE,
  FOREIGN KEY(source_branch_id,source_message_id) REFERENCES chat_history_branch_messages(branch_id,message_id) ON DELETE CASCADE,
  CHECK((source_conversation_id IS NULL AND source_branch_id IS NULL AND source_message_id IS NULL)
    OR (source_conversation_id IS NOT NULL AND source_branch_id IS NOT NULL)),
  CHECK((deleted_at IS NULL AND content IS NOT NULL AND length(CAST(content AS BLOB))>=1
      AND content_fingerprint IS NOT NULL AND length(content_fingerprint)=64)
    OR (deleted_at IS NOT NULL AND content IS NULL AND content_fingerprint IS NULL AND event_at IS NULL
      AND source_conversation_id IS NULL AND authorized=0))
) STRICT;

INSERT INTO ds_role_memories(rowid,id,user_id,role_ref,role_version,category,content,content_fingerprint,event_at,source_type,source_conversation_id,source_branch_id,source_message_id,user_confirmed,confidence,authorized,revision,created_at,updated_at,deleted_at) SELECT source_rowid,id,user_id,role_ref,role_version,category,content,content_fingerprint,event_at,source_type,source_conversation_id,source_branch_id,source_message_id,user_confirmed,confidence,authorized,revision,created_at,updated_at,deleted_at FROM ds_role_memories_0059;

DROP TABLE ds_role_memories_0059;

CREATE INDEX ds_role_memories_owner ON ds_role_memories(user_id,role_ref,updated_at DESC,id DESC);

CREATE INDEX ds_role_memories_source ON ds_role_memories(source_conversation_id,source_message_id)
  WHERE source_conversation_id IS NOT NULL;

CREATE INDEX ds_role_memories_source_branch ON ds_role_memories(source_branch_id,source_message_id)
  WHERE source_branch_id IS NOT NULL;

CREATE UNIQUE INDEX ds_role_memories_content ON ds_role_memories(user_id,role_ref,content_fingerprint)
  WHERE deleted_at IS NULL;

CREATE INDEX ds_history_index_scan_role ON ds_role_memories(user_id,id);

CREATE INDEX ds_history_retrieval_old_role_deletions ON ds_role_memories(user_id,role_ref,deleted_at DESC)
  WHERE deleted_at IS NOT NULL;

CREATE TRIGGER ds_role_memory_revision_insert AFTER INSERT ON ds_role_memories BEGIN
  INSERT INTO ds_role_memory_settings(user_id,role_ref,revision) VALUES(NEW.user_id,NEW.role_ref,1)
    ON CONFLICT(user_id,role_ref) DO UPDATE SET revision=revision+1;
END;

CREATE TRIGGER ds_role_memory_revision_update AFTER UPDATE ON ds_role_memories BEGIN
  UPDATE ds_role_memory_settings SET revision=revision+1 WHERE user_id=NEW.user_id AND role_ref=NEW.role_ref;
END;

CREATE TRIGGER ds_role_memory_revision_delete AFTER DELETE ON ds_role_memories BEGIN
  UPDATE ds_role_memory_settings SET revision=revision+1 WHERE user_id=OLD.user_id AND role_ref=OLD.role_ref;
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

CREATE TRIGGER ds_history_retrieval_role_privacy AFTER UPDATE OF deleted_at,authorized ON ds_role_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'role',OLD.role_ref,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_role_clear AFTER DELETE ON ds_role_memories
WHEN OLD.deleted_at IS NULL AND EXISTS (
  SELECT 1 FROM ds_role_memory_clear_tokens WHERE user_id=OLD.user_id AND role_ref=OLD.role_ref
    AND consumed=1 AND expires_at>=unixepoch()
) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'role',OLD.role_ref,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_intelligent_memory_role_privacy AFTER UPDATE OF deleted_at,authorized ON ds_role_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='role' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='role' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='role' AND result_target_id=OLD.id)
  );
END;

CREATE TRIGGER ds_intelligent_memory_role_purge AFTER DELETE ON ds_role_memories BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='role' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='role' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='role' AND result_target_id=OLD.id)
  );
END;



CREATE TABLE ds_conversation_memories_0059 AS SELECT rowid AS source_rowid,id,user_id,conversation_id,branch_id,category,content,event_at,source_type,source_message_id,source_attempt_id,source_history_revision,user_confirmed,authorized,confidence,revision,created_at,updated_at,deleted_at FROM ds_conversation_memories;

DROP TABLE ds_conversation_memories;

CREATE TABLE ds_conversation_memories (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('story','event','person','relationship','project','agreement','task','fact')),
  content TEXT CHECK (content IS NULL OR length(CAST(content AS BLOB))>=1),
  event_at TEXT,
  source_type TEXT NOT NULL CHECK (source_type IN ('manual','explicit')),
  source_message_id TEXT,
  source_attempt_id TEXT,
  source_history_revision INTEGER NOT NULL CHECK (source_history_revision > 0),
  user_confirmed INTEGER NOT NULL DEFAULT 1 CHECK (user_confirmed IN (0,1)),
  authorized INTEGER NOT NULL DEFAULT 1 CHECK (authorized IN (0,1)),
  confidence TEXT NOT NULL DEFAULT 'user_confirmed' CHECK (confidence = 'user_confirmed'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT,
  FOREIGN KEY (conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE,
  CHECK (source_attempt_id IS NULL OR source_message_id IS NOT NULL),
  CHECK ((content IS NULL) = (deleted_at IS NOT NULL))
) STRICT;

INSERT INTO ds_conversation_memories(rowid,id,user_id,conversation_id,branch_id,category,content,event_at,source_type,source_message_id,source_attempt_id,source_history_revision,user_confirmed,authorized,confidence,revision,created_at,updated_at,deleted_at) SELECT source_rowid,id,user_id,conversation_id,branch_id,category,content,event_at,source_type,source_message_id,source_attempt_id,source_history_revision,user_confirmed,authorized,confidence,revision,created_at,updated_at,deleted_at FROM ds_conversation_memories_0059;

DROP TABLE ds_conversation_memories_0059;

CREATE INDEX ds_conversation_memories_scope ON ds_conversation_memories(conversation_id,branch_id,user_id,updated_at DESC,id)
  WHERE deleted_at IS NULL;

CREATE INDEX ds_conversation_memories_source ON ds_conversation_memories(conversation_id,source_message_id,source_attempt_id)
  WHERE deleted_at IS NULL AND source_message_id IS NOT NULL;

CREATE INDEX ds_history_index_scan_memory ON ds_conversation_memories(conversation_id,id);

CREATE INDEX ds_history_retrieval_old_conversation_deletions ON ds_conversation_memories(user_id,conversation_id,deleted_at DESC)
  WHERE deleted_at IS NOT NULL;

CREATE TRIGGER ds_conversation_memory_insert_revision AFTER INSERT ON ds_conversation_memories BEGIN
  INSERT INTO ds_conversation_memory_settings(conversation_id,user_id)
    VALUES(NEW.conversation_id,NEW.user_id) ON CONFLICT(conversation_id) DO UPDATE SET revision=revision+1;
END;

CREATE TRIGGER ds_conversation_memory_update_revision AFTER UPDATE ON ds_conversation_memories BEGIN
  UPDATE ds_conversation_memory_settings SET revision=revision+1
    WHERE conversation_id=NEW.conversation_id AND user_id=NEW.user_id;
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

CREATE TRIGGER ds_history_retrieval_conversation_privacy AFTER UPDATE OF deleted_at,authorized ON ds_conversation_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'conversation',OLD.conversation_id,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_history_retrieval_conversation_clear AFTER DELETE ON ds_conversation_memories
WHEN OLD.deleted_at IS NULL AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=OLD.conversation_id AND c.user_id=OLD.user_id)
  AND EXISTS(SELECT 1 FROM users WHERE id=OLD.user_id) BEGIN
  INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
  VALUES(OLD.user_id,'conversation',OLD.conversation_id,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through);
END;

CREATE TRIGGER ds_intelligent_memory_conversation_privacy AFTER UPDATE OF deleted_at,authorized ON ds_conversation_memories
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR (OLD.authorized=1 AND NEW.authorized=0)) BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='conversation' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='conversation' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='conversation' AND result_target_id=OLD.id)
  );
END;

CREATE TRIGGER ds_intelligent_memory_conversation_purge AFTER DELETE ON ds_conversation_memories BEGIN
  DELETE FROM ds_intelligent_memory_facts WHERE layer='conversation' AND memory_id=OLD.id;
  DELETE FROM ds_intelligent_memory_proposals
  WHERE user_id=OLD.user_id AND apply_token IS NULL AND (
    (layer='conversation' AND (target_id=OLD.id OR linked_target_id=OLD.id)) OR (result_layer='conversation' AND result_target_id=OLD.id)
  );
END;



CREATE TABLE ds_profile_memory_clear_tokens_0059 AS SELECT rowid AS source_rowid,token_digest,user_id,session_digest,profile_revision,expires_at,count,consumed FROM ds_profile_memory_clear_tokens;

DROP TABLE ds_profile_memory_clear_tokens;

CREATE TABLE ds_profile_memory_clear_tokens (
  token_digest TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  session_digest TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK(profile_revision>=0),
  expires_at INTEGER NOT NULL,
  count INTEGER NOT NULL CHECK(count>=0),
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1))
) STRICT;

INSERT INTO ds_profile_memory_clear_tokens(rowid,token_digest,user_id,session_digest,profile_revision,expires_at,count,consumed) SELECT source_rowid,token_digest,user_id,session_digest,profile_revision,expires_at,count,consumed FROM ds_profile_memory_clear_tokens_0059;

DROP TABLE ds_profile_memory_clear_tokens_0059;

CREATE TRIGGER ds_profile_memory_clear_consumed AFTER UPDATE OF consumed ON ds_profile_memory_clear_tokens
WHEN OLD.consumed=0 AND NEW.consumed=1 BEGIN
  UPDATE ds_profile_memories SET content=NULL, content_fingerprint=NULL,
    source_conversation_id=NULL, source_message_id=NULL, role_ref=NULL,
    category='other', sensitive=0, authorized=0, visibility='private', revision=revision+1,
    deleted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE user_id=NEW.user_id AND deleted_at IS NULL;
  INSERT INTO ds_profile_memory_settings(user_id,revision,automation_blocked_until)
    VALUES(NEW.user_id,1,unixepoch()+2592000)
    ON CONFLICT(user_id) DO UPDATE SET revision=revision+1,
      automation_blocked_until=MAX(automation_blocked_until,excluded.automation_blocked_until);
END;



CREATE TABLE ds_role_memory_clear_tokens_0059 AS SELECT rowid AS source_rowid,token_digest,user_id,role_ref,session_digest,settings_revision,expires_at,count,consumed FROM ds_role_memory_clear_tokens;

DROP TABLE ds_role_memory_clear_tokens;

CREATE TABLE ds_role_memory_clear_tokens (
  token_digest TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_ref TEXT NOT NULL CHECK(role_ref IN ('general','writing','coding') OR length(role_ref)=36),
  custom_role_id TEXT GENERATED ALWAYS AS (
    CASE WHEN role_ref NOT IN ('general','writing','coding') THEN role_ref END
  ) VIRTUAL,
  session_digest TEXT NOT NULL,
  settings_revision INTEGER NOT NULL CHECK(settings_revision>=0),
  expires_at INTEGER NOT NULL,
  count INTEGER NOT NULL CHECK(count>=0),
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1)),
  UNIQUE(user_id,role_ref),
  FOREIGN KEY(user_id,custom_role_id) REFERENCES ds_roles(user_id,id) ON DELETE CASCADE
) STRICT;

INSERT INTO ds_role_memory_clear_tokens(rowid,token_digest,user_id,role_ref,session_digest,settings_revision,expires_at,count,consumed) SELECT source_rowid,token_digest,user_id,role_ref,session_digest,settings_revision,expires_at,count,consumed FROM ds_role_memory_clear_tokens_0059;

DROP TABLE ds_role_memory_clear_tokens_0059;

CREATE TRIGGER ds_role_memory_clear_consumed AFTER UPDATE OF consumed ON ds_role_memory_clear_tokens
WHEN OLD.consumed=0 AND NEW.consumed=1 BEGIN
  DELETE FROM ds_role_memories WHERE user_id=NEW.user_id AND role_ref=NEW.role_ref;
END;
