export const fixture = Object.freeze({
  alice: "ds-test-user-alice",
  bob: "ds-test-user-bob",
  issuer: "https://aeris.example.invalid",
  aliceSubject: "ds-test-subject-alice",
  bobSubject: "ds-test-subject-bob",
  email: "shared@example.invalid",
  time: "2026-01-02T03:04:05.678Z",
  roleKey: "ds-test-role",
  aliceConversation: "ds-test-conversation-alice",
  bobConversation: "ds-test-conversation-bob",
  message: "ds-test-message-alice",
  profileMemory: "ds-test-memory-profile",
  roleMemory: "ds-test-memory-role",
  conversationMemory: "ds-test-memory-conversation",
});

export function user(db, {
  id = fixture.alice, status = "pending", email = null, verifiedAt = null,
} = {}) {
  return db.prepare(
    "INSERT INTO users (id, status, verified_email, email_verified_at, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(id, status, email, verifiedAt, fixture.time);
}

export function identity(db, {
  issuer = fixture.issuer, subject = fixture.aliceSubject, userId = fixture.alice,
} = {}) {
  return db.prepare(
    "INSERT INTO aeris_identities (issuer, subject, user_id) VALUES (?, ?, ?)",
  ).bind(issuer, subject, userId);
}

export function conversation(db, {
  id = fixture.aliceConversation, userId = fixture.alice, roleKey = fixture.roleKey,
  title = "Synthetic conversation",
} = {}) {
  return db.prepare(
    "INSERT INTO conversations (id, user_id, role_key, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(id, userId, roleKey, title, fixture.time, fixture.time);
}

export function message(db, {
  id = fixture.message, conversationId = fixture.aliceConversation, role = "user",
  content = "Synthetic message",
} = {}) {
  return db.prepare(
    "INSERT INTO chat_messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(id, conversationId, role, content, fixture.time);
}

export function memory(db, {
  id = fixture.profileMemory, userId = fixture.alice, scope = "profile",
  roleKey = null, conversationId = null,
} = {}) {
  return db.prepare(
    "INSERT INTO memory_entries (id, user_id, scope, role_key, conversation_id, content, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(id, userId, scope, roleKey, conversationId, "Synthetic memory", fixture.time);
}

export async function seedDatabase(db) {
  await db.batch([
    user(db),
    user(db, { id: fixture.bob, email: fixture.email, verifiedAt: fixture.time }),
    identity(db),
    identity(db, { subject: fixture.bobSubject, userId: fixture.bob }),
    conversation(db),
    conversation(db, { id: fixture.bobConversation, userId: fixture.bob }),
    message(db),
    memory(db),
    memory(db, { id: fixture.roleMemory, scope: "role", roleKey: fixture.roleKey }),
    memory(db, { id: fixture.conversationMemory, scope: "conversation", conversationId: fixture.aliceConversation }),
  ]);
}
