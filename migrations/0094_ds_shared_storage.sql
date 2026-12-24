CREATE TABLE ds_storage_control (
  id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  issuer TEXT NOT NULL, CHECK(enabled=0 OR length(issuer)>0)
) STRICT;
INSERT INTO ds_storage_control VALUES(1,0,'');

CREATE VIEW ds_storage_owners AS SELECT user_id,MIN(subject) AS subject
FROM aeris_identities WHERE issuer=(SELECT issuer FROM ds_storage_control WHERE id=1)
GROUP BY user_id HAVING count(*)=1;

CREATE TABLE ds_storage_operations (
  operation_id TEXT PRIMARY KEY NOT NULL DEFAULT(lower(hex(randomblob(16)))),
  user_id TEXT NOT NULL, subject TEXT NOT NULL, domain TEXT NOT NULL CHECK(domain IN ('library','original','legacy')),
  item_id TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>=0),
  state TEXT NOT NULL CHECK(state IN ('pending','held','stored','released')),
  synced INTEGER NOT NULL DEFAULT 0 CHECK(synced IN (0,1)), retry_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE UNIQUE INDEX ds_storage_active ON ds_storage_operations(domain,item_id) WHERE state<>'released';
CREATE INDEX ds_storage_queue ON ds_storage_operations(synced,retry_at);
CREATE INDEX ds_storage_owner ON ds_storage_operations(user_id,domain,item_id);

CREATE TRIGGER ds_storage_library_open AFTER INSERT ON ds_library_files
WHEN NEW.state!='deleted' AND (SELECT enabled FROM ds_storage_control WHERE id=1)=1 BEGIN
  INSERT INTO ds_storage_operations(user_id,subject,domain,item_id,bytes,state)
  VALUES(NEW.user_id,(SELECT subject FROM ds_storage_owners WHERE user_id=NEW.user_id),'library',NEW.id,NEW.bytes,'pending');
END;
CREATE TRIGGER ds_storage_library_ready AFTER UPDATE OF state ON ds_library_files
WHEN NEW.state='ready' AND OLD.state!='ready' AND (SELECT enabled FROM ds_storage_control WHERE id=1)=1 BEGIN
  UPDATE ds_storage_operations SET state='stored',synced=0,retry_at=0
  WHERE domain='library' AND item_id=NEW.id AND user_id=NEW.user_id AND bytes=NEW.bytes AND state='held';
  SELECT RAISE(ABORT,'storage reservation required') WHERE changes()!=1;
END;
CREATE TRIGGER ds_storage_library_cancel AFTER UPDATE OF state ON ds_library_files
WHEN NEW.state='deleted' AND OLD.state!='deleted' BEGIN
  UPDATE ds_storage_operations SET state='released',synced=0,retry_at=0
  WHERE domain='library' AND item_id=OLD.id AND user_id=OLD.user_id AND state!='released';
END;
CREATE TRIGGER ds_storage_library_delete AFTER DELETE ON ds_library_files BEGIN
  UPDATE ds_storage_operations SET state='released',synced=0,retry_at=0
  WHERE domain='library' AND item_id=OLD.id AND user_id=OLD.user_id AND state!='released';
END;

CREATE TRIGGER ds_storage_original_open AFTER INSERT ON ds_history_originals
WHEN NEW.state!='failed' AND (SELECT enabled FROM ds_storage_control WHERE id=1)=1 BEGIN
  INSERT INTO ds_storage_operations(user_id,subject,domain,item_id,bytes,state)
  VALUES(NEW.user_id,(SELECT subject FROM ds_storage_owners WHERE user_id=NEW.user_id),'original',NEW.id,NEW.bytes,'pending');
END;
CREATE TRIGGER ds_storage_original_ready AFTER UPDATE OF state ON ds_history_originals
WHEN NEW.state='ready' AND OLD.state!='ready' AND (SELECT enabled FROM ds_storage_control WHERE id=1)=1 BEGIN
  UPDATE ds_storage_operations SET state='stored',synced=0,retry_at=0
  WHERE domain='original' AND item_id=NEW.id AND user_id=NEW.user_id AND bytes=NEW.bytes AND state='held';
  SELECT RAISE(ABORT,'storage reservation required') WHERE changes()!=1;
END;
CREATE TRIGGER ds_storage_original_cancel AFTER UPDATE OF state ON ds_history_originals
WHEN NEW.state='failed' AND OLD.state!='failed' BEGIN
  UPDATE ds_storage_operations SET state='released',synced=0,retry_at=0
  WHERE domain='original' AND item_id=OLD.id AND user_id=OLD.user_id AND state!='released';
END;
CREATE TRIGGER ds_storage_original_retry AFTER UPDATE OF state ON ds_history_originals
WHEN NEW.state='reserved' AND OLD.state='failed' AND (SELECT enabled FROM ds_storage_control WHERE id=1)=1 BEGIN
  INSERT INTO ds_storage_operations(user_id,subject,domain,item_id,bytes,state)
  VALUES(NEW.user_id,(SELECT subject FROM ds_storage_owners WHERE user_id=NEW.user_id),'original',NEW.id,NEW.bytes,'pending');
END;
CREATE TRIGGER ds_storage_original_delete AFTER DELETE ON ds_history_originals BEGIN
  UPDATE ds_storage_operations SET state='released',synced=0,retry_at=0
  WHERE domain='original' AND item_id=OLD.id AND user_id=OLD.user_id AND state!='released';
END;
CREATE TRIGGER ds_storage_legacy_delete AFTER DELETE ON ds_history_original_legacy_sizes BEGIN
  UPDATE ds_storage_operations SET state='released',synced=0,retry_at=0
  WHERE domain='legacy' AND item_id=OLD.id AND user_id=OLD.user_id AND state!='released';
END;

CREATE TABLE ds_storage_staff (
  subject TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, active INTEGER NOT NULL, synced INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX ds_storage_staff_pending ON ds_storage_staff(synced);
CREATE TRIGGER ds_storage_staff_insert AFTER INSERT ON ds_access_roles
WHEN (SELECT enabled FROM ds_storage_control WHERE id=1)=1 BEGIN
  INSERT INTO ds_storage_staff(subject,revision,active)
  SELECT subject,1,NEW.role IN ('admin','super_admin') FROM ds_storage_owners WHERE user_id=NEW.user_id
  ON CONFLICT(subject) DO UPDATE SET revision=revision+1,active=excluded.active,synced=0;
END;
CREATE TRIGGER ds_storage_staff_update AFTER UPDATE ON ds_access_roles
WHEN (SELECT enabled FROM ds_storage_control WHERE id=1)=1 BEGIN
  INSERT INTO ds_storage_staff(subject,revision,active)
  SELECT subject,1,NEW.role IN ('admin','super_admin') FROM ds_storage_owners WHERE user_id=NEW.user_id
  ON CONFLICT(subject) DO UPDATE SET revision=revision+1,active=excluded.active,synced=0;
END;
CREATE TRIGGER ds_storage_staff_delete AFTER DELETE ON ds_access_roles
WHEN (SELECT enabled FROM ds_storage_control WHERE id=1)=1 BEGIN
  INSERT INTO ds_storage_staff(subject,revision,active)
  SELECT subject,1,0 FROM ds_storage_owners WHERE user_id=OLD.user_id
  ON CONFLICT(subject) DO UPDATE SET revision=revision+1,active=excluded.active,synced=0;
END;
