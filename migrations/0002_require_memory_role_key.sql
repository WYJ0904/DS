-- Keep version 0001 rows intact. Require a nonblank role key on writes.
CREATE TRIGGER memory_entries_role_key_insert
BEFORE INSERT ON memory_entries
WHEN NEW.scope = 'role' AND length(trim(NEW.role_key, char(9, 10, 11, 12, 13, 32))) = 0
BEGIN
  SELECT RAISE(ABORT, 'Role memory requires a nonblank role_key');
END;

CREATE TRIGGER memory_entries_role_key_update
BEFORE UPDATE ON memory_entries
WHEN NEW.scope = 'role' AND length(trim(NEW.role_key, char(9, 10, 11, 12, 13, 32))) = 0
BEGIN
  SELECT RAISE(ABORT, 'Role memory requires a nonblank role_key');
END;
