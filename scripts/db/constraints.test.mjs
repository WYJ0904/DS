import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { conversation, fixture, identity, memory, message, seedDatabase, user } from "./fixtures.mjs";
import { baseTables, rows } from "./migrations.mjs";
import { applyFixtureMigrations } from "./task27/schema.mjs";

const foreignKeyError = /FOREIGN KEY constraint failed/i;
const checkError = /CHECK constraint failed/i;
const roleKeyError = /Role memory requires a nonblank role_key/;

async function withConstraintDatabase(t, check) {
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response(null, { status: 404 }); } };",
    compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
  }));
  t.after(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  await applyFixtureMigrations(db);
  await check(db);
}

test("business tables are STRICT and primary, candidate and lookup indexes match the schema", (t) =>
  withConstraintDatabase(t, async (db) => {
    const tables = await rows(db, "PRAGMA table_list");
    assert.deepEqual(tables.filter(({ name, type, strict }) =>
      baseTables.includes(name) && type === "table" && strict === 1,
    ).map(({ name }) => name).sort(), [...baseTables].sort());

    for (const table of baseTables) {
      const columns = await rows(db, `PRAGMA table_info('${table}')`);
      const primaryKey = columns.filter(({ pk }) => pk > 0).sort((a, b) => a.pk - b.pk);
      assert.deepEqual(primaryKey.map(({ name }) => name), table === "aeris_identities" ? ["issuer", "subject"] : ["id"]);
    }

    const conversationIndexes = await rows(db, "PRAGMA index_list('conversations')");
    const ownerKey = conversationIndexes.find(({ unique, origin }) => unique === 1 && origin === "u");
    assert.ok(ownerKey, "The owner and conversation candidate key must be unique");
    const ownerColumns = await rows(db, `PRAGMA index_info('${ownerKey.name}')`);
    assert.deepEqual(ownerColumns.map(({ name }) => name), ["user_id", "id"]);

    const indexes = {
      aeris_identities_user: [["user_id", 0]],
      conversations_user_recent: [["user_id", 0], ["updated_at", 1], ["id", 1]],
      chat_messages_conversation_time: [["conversation_id", 0], ["created_at", 0], ["id", 0]],
      memory_entries_user_scope: [["user_id", 0], ["scope", 0], ["role_key", 0], ["conversation_id", 0]],
    };
    for (const [index, expected] of Object.entries(indexes)) {
      const columns = await rows(db, `PRAGMA index_xinfo('${index}')`);
      assert.deepEqual(columns.filter(({ key }) => key === 1).map(({ name, desc }) => [name, desc]), expected, index);
    }
  }),
);

test("D1 enforces foreign keys and both columns of the conversation ownership relationship", (t) =>
  withConstraintDatabase(t, async (db) => {
    assert.deepEqual(await rows(db, "PRAGMA foreign_keys"), [{ foreign_keys: 1 }]);
    const expected = {
      aeris_identities: [["users", "user_id", "id"]],
      conversations: [["users", "user_id", "id"]],
      chat_messages: [["conversations", "conversation_id", "id"]],
      memory_entries: [
        ["conversations", "user_id", "user_id"],
        ["conversations", "conversation_id", "id"],
        ["users", "user_id", "id"],
      ],
    };
    for (const [table, references] of Object.entries(expected)) {
      const keys = await rows(db, `PRAGMA foreign_key_list('${table}')`);
      assert.deepEqual(keys.map((key) => [key.table, key.from, key.to]).sort(), references.sort(), table);
      assert.ok(keys.every(({ on_update, on_delete }) => on_update === "NO ACTION" && on_delete === "NO ACTION"));
      if (table === "memory_entries") {
        const ownerKey = keys.filter((key) => key.table === "conversations");
        assert.equal(ownerKey[0].id, ownerKey[1].id);
        assert.deepEqual(ownerKey.map(({ seq, from }) => [seq, from]), [[0, "user_id"], [1, "conversation_id"]]);
      }
    }
    await seedDatabase(db);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  }),
);

test("user statuses, nullable email pairs and Aeris issuer/subject uniqueness", (t) =>
  withConstraintDatabase(t, async (db) => {
    await seedDatabase(db);
    await assert.rejects(() => user(db).run(), /UNIQUE constraint failed: users\.id/i);
    await assert.rejects(() => user(db, { id: "bad-status", status: "unknown" }).run(), checkError);
    await assert.rejects(() => user(db, { id: "email-only", email: fixture.email }).run(), checkError);
    await assert.rejects(() => user(db, { id: "date-only", verifiedAt: fixture.time }).run(), checkError);
    await assert.rejects(() => db.prepare("UPDATE users SET email_verified_at = NULL WHERE id = ?")
      .bind(fixture.bob).run(), checkError);
    await user(db, { id: "ds-test-email-absent" }).run();
    await user(db, { id: "ds-test-email-shared", email: fixture.email, verifiedAt: fixture.time }).run();
    assert.equal((await rows(db, "SELECT id FROM users WHERE verified_email IS NULL")).length, 2);
    assert.equal((await rows(db, "SELECT id FROM users WHERE verified_email = ?", fixture.email)).length, 2);

    await assert.rejects(() => identity(db, { userId: fixture.bob }).run(), /UNIQUE constraint failed: aeris_identities\.issuer, aeris_identities\.subject/i);
    await assert.rejects(() => identity(db, { subject: "orphan", userId: "missing" }).run(), foreignKeyError);
    await identity(db, { issuer: "https://another.example.invalid" }).run();
    assert.deepEqual(await rows(db, "SELECT user_id FROM aeris_identities WHERE issuer = ? AND subject = ?",
      fixture.issuer, fixture.aliceSubject), [{ user_id: fixture.alice }]);
  }),
);

test("conversations and messages enforce ownership references, IDs, role and strict types", (t) =>
  withConstraintDatabase(t, async (db) => {
    await seedDatabase(db);
    await assert.rejects(() => conversation(db, { id: "orphan", userId: "missing" }).run(), foreignKeyError);
    await assert.rejects(() => conversation(db, { userId: fixture.bob }).run(), /UNIQUE constraint failed: conversations\.id/i);
    await assert.rejects(() => message(db, { id: "orphan", conversationId: "missing" }).run(), foreignKeyError);
    await assert.rejects(() => message(db, { id: "illegal-role", role: "system" }).run(), checkError);
    await assert.rejects(() => message(db, { id: "illegal-type", content: new Uint8Array([1, 2]).buffer }).run(), /cannot store BLOB value in TEXT column/i);
    // Reusing a message ID in another conversation must still fail the global ID constraint.
    await assert.rejects(() => message(db, { conversationId: fixture.bobConversation }).run(),
      /UNIQUE constraint failed: chat_messages\.id/i);
    await message(db, { id: "ds-test-assistant", role: "assistant", conversationId: fixture.bobConversation }).run();

    assert.deepEqual(await rows(db, "SELECT user_id FROM conversations WHERE id = ?", fixture.aliceConversation), [{ user_id: fixture.alice }]);
    assert.deepEqual(await rows(db, "SELECT role, created_at FROM chat_messages WHERE conversation_id = ?",
      fixture.bobConversation), [{ role: "assistant", created_at: fixture.time }]);
    await assert.rejects(() => db.prepare("DELETE FROM conversations WHERE id = ?").bind(fixture.aliceConversation).run(), foreignKeyError);
    await assert.rejects(() => db.prepare("DELETE FROM users WHERE id = ?").bind(fixture.alice).run(), foreignKeyError);
  }),
);

test("timestamp defaults produce millisecond UTC text", (t) =>
  withConstraintDatabase(t, async (db) => {
    await db.batch([
      db.prepare("INSERT INTO users (id) VALUES ('timestamp-user')"),
      db.prepare("INSERT INTO conversations (id, user_id, role_key, title) VALUES ('timestamp-conversation', 'timestamp-user', 'test', 'Test')"),
      db.prepare("INSERT INTO chat_messages (id, conversation_id, role, content) VALUES ('timestamp-message', 'timestamp-conversation', 'user', 'Test')"),
      db.prepare("INSERT INTO memory_entries (id, user_id, scope, content) VALUES ('timestamp-memory', 'timestamp-user', 'profile', 'Test')"),
    ]);
    const timestamps = await rows(db, `
      SELECT created_at AS time FROM users
      UNION ALL SELECT created_at FROM conversations
      UNION ALL SELECT updated_at FROM conversations
      UNION ALL SELECT created_at FROM chat_messages
      UNION ALL SELECT updated_at FROM memory_entries
    `);
    assert.equal(timestamps.length, 5);
    for (const { time } of timestamps) {
      assert.match(time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.equal(new Date(time).toISOString(), time);
    }
  }),
);

test("all three memory scopes accept their valid fields and reject illegal combinations", (t) =>
  withConstraintDatabase(t, async (db) => {
    await seedDatabase(db);
    const invalid = [
      { scope: "unknown" },
      { scope: "profile", roleKey: fixture.roleKey },
      { scope: "profile", conversationId: fixture.aliceConversation },
      { scope: "role" },
      { scope: "role", roleKey: fixture.roleKey, conversationId: fixture.aliceConversation },
      { scope: "conversation" },
      { scope: "conversation", roleKey: fixture.roleKey, conversationId: fixture.aliceConversation },
    ];
    for (const variant of invalid) {
      await assert.rejects(() => memory(db, { id: "bad-scope", ...variant }).run(), checkError, JSON.stringify(variant));
    }
    for (const roleKey of ["", " \t\r\n"]) {
      await assert.rejects(() => memory(db, { id: "blank-role", scope: "role", roleKey }).run(), roleKeyError);
      await assert.rejects(() => db.prepare("UPDATE memory_entries SET role_key = ? WHERE id = ?")
        .bind(roleKey, fixture.roleMemory).run(), roleKeyError);
    }
    assert.deepEqual(await rows(db, "SELECT scope, role_key, conversation_id FROM memory_entries ORDER BY scope"), [
      { scope: "conversation", role_key: null, conversation_id: fixture.aliceConversation },
      { scope: "profile", role_key: null, conversation_id: null },
      { scope: "role", role_key: fixture.roleKey, conversation_id: null },
    ]);
  }),
);

test("memory cannot be inserted, retargeted or reparented across tenants", (t) =>
  withConstraintDatabase(t, async (db) => {
    await seedDatabase(db);
    await assert.rejects(() => memory(db, { id: "missing-user", userId: "missing" }).run(), foreignKeyError);
    await assert.rejects(() => memory(db, { id: "missing-conversation", scope: "conversation", conversationId: "missing" }).run(), foreignKeyError);
    await assert.rejects(() => memory(db, {
      id: "cross-tenant", userId: fixture.bob, scope: "conversation", conversationId: fixture.aliceConversation,
    }).run(), foreignKeyError);
    await assert.rejects(() => db.prepare("UPDATE memory_entries SET conversation_id = ? WHERE id = ?")
      .bind(fixture.bobConversation, fixture.conversationMemory).run(), foreignKeyError);
    await assert.rejects(() => db.prepare("UPDATE conversations SET user_id = ? WHERE id = ?")
      .bind(fixture.bob, fixture.aliceConversation).run(), foreignKeyError);
    await memory(db, {
      id: "ds-test-memory-bob", userId: fixture.bob, scope: "conversation", conversationId: fixture.bobConversation,
    }).run();
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  }),
);

test("audited DS-only restrictions revoke sessions and preserve the original account state", (t) =>
  withConstraintDatabase(t, async (db) => {
    await seedDatabase(db);
    await db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
      VALUES (?,?,?,?,?,unixepoch(),unixepoch()+3600)`)
      .bind("a".repeat(43), fixture.alice, fixture.issuer, fixture.aliceSubject, "b".repeat(43)).run();
    const record = (id, action, target = fixture.alice, previous = "pending") => db.prepare(`
      INSERT INTO ds_account_restrictions(operation_id,user_id,action,previous_status,operator_ref,case_ref)
      VALUES (?,?,?,?,?,?)`).bind(id, target, action, previous, "operator-test", "case-test").run();
    const state = () => db.prepare("SELECT status FROM users WHERE id=?").bind(fixture.alice).first("status");

    await record("operation-disable", "disable");
    assert.equal(await state(), "suspended");
    assert.ok(await db.prepare("SELECT revoked_at FROM ds_sessions WHERE user_id=?").bind(fixture.alice).first("revoked_at"));
    await assert.rejects(() => record("operation-disable", "disable"), /DS_RESTRICTION_OPERATION_EXISTS/);
    await assert.rejects(() => record("wrong-release", "unban"), /DS_RESTRICTION_STATE_CHANGED/);
    await assert.rejects(() => db.prepare("UPDATE users SET status='active' WHERE id=?").bind(fixture.alice).run(),
      /DS_RESTRICTION_RELEASE_REQUIRED/);

    await record("operation-enable", "enable");
    assert.equal(await state(), "pending");
    await record("operation-ban", "ban");
    await assert.rejects(() => record("wrong-release", "enable"), /DS_RESTRICTION_STATE_CHANGED/);
    await record("operation-unban", "unban");
    assert.equal(await state(), "pending");
    assert.ok(await db.prepare("SELECT revoked_at FROM ds_sessions WHERE user_id=?").bind(fixture.alice).first("revoked_at"));

    await db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')").bind(fixture.bob).run();
    await assert.rejects(() => record("block-super-admin", "ban", fixture.bob), /PRIVILEGED_REVIEW_REQUIRED/);
    await assert.rejects(() => db.prepare("DELETE FROM ds_account_restrictions").run(), /DS_RESTRICTION_AUDIT_IMMUTABLE/);
    await assert.rejects(() => db.prepare("UPDATE ds_account_restrictions SET case_ref='edited'").run(),
      /DS_RESTRICTION_AUDIT_IMMUTABLE/);
    await assert.rejects(() => db.prepare(`INSERT OR REPLACE INTO ds_account_restrictions
      (id,operation_id,user_id,action,previous_status,operator_ref,case_ref)
      VALUES(1,'overwrite-audit',?,'ban','pending','operator-test','case-test')`).bind(fixture.alice).run(),
      /DS_RESTRICTION_OPERATION_EXISTS/);
    assert.deepEqual(await rows(db, "SELECT action FROM ds_account_restrictions ORDER BY id"),
      ["disable", "enable", "ban", "unban"].map(action => ({ action })));
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  }),
);
