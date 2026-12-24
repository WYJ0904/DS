CREATE TABLE users (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended')),
  verified_email TEXT,
  email_verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((verified_email IS NULL) = (email_verified_at IS NULL))
) STRICT;

CREATE TABLE aeris_identities (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY (issuer, subject)
) STRICT;

CREATE INDEX aeris_identities_user ON aeris_identities(user_id);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  role_key TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, id)
) STRICT;

CREATE INDEX conversations_user_recent ON conversations(user_id, updated_at DESC, id DESC);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE INDEX chat_messages_conversation_time
  ON chat_messages(conversation_id, created_at, id);

CREATE TABLE memory_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  scope TEXT NOT NULL CHECK (scope IN ('profile', 'role', 'conversation')),
  role_key TEXT,
  conversation_id TEXT,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (
    (scope = 'profile' AND role_key IS NULL AND conversation_id IS NULL)
    OR (scope = 'role' AND role_key IS NOT NULL AND conversation_id IS NULL)
    OR (scope = 'conversation' AND role_key IS NULL AND conversation_id IS NOT NULL)
  ),
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations(user_id, id)
) STRICT;

CREATE INDEX memory_entries_user_scope
  ON memory_entries(user_id, scope, role_key, conversation_id);
