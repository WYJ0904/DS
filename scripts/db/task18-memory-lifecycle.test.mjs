import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { withLocalDatabase } from "./local.mjs";
import { migratedState, temporaryDirectory } from "./test-database.mjs";

const owner = "task18-profile-owner";
const administrator = "task18-profile-admin";
const issuer = "https://aeris.example.invalid";
const subject = "task18-profile-identity";
const first = "A".repeat(43);
const second = "B".repeat(43);
const third = "C".repeat(43);
const expired = "E".repeat(43);

async function loadStore(path) {
  const input = fileURLToPath(new URL(path, import.meta.url));
  const bundle = await build({ entryPoints: [input], bundle: true, write: false, format: "esm", platform: "node" });
  return import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
}

function session(db, token, expiresAt) {
  return db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
    VALUES(?,?,?,?,?,unixepoch()-60,unixepoch()+?)`).bind(token, owner, issuer, subject, token, expiresAt);
}

function profile(db, userId, content) {
  const fingerprint = createHash("sha256").update(content).digest("hex");
  return db.prepare(`INSERT INTO ds_profile_memories(id,user_id,content,content_fingerprint,category,source_type,
    confidence,user_confirmed,authorized,sensitive,visibility,revision)
    VALUES(?,?,?,?,'health','manual','user_stated',1,1,1,'private',1)`)
    .bind(randomUUID(), userId, content, fingerprint);
}

function confirmation(db, token) {
  return db.prepare(`INSERT INTO ds_profile_memory_clear_tokens(token_digest,user_id,session_digest,profile_revision,expires_at,count)
    SELECT ?,user_id,?,revision,unixepoch()+120,1 FROM ds_profile_memory_settings WHERE user_id=?`)
    .bind(randomUUID(), token, owner);
}

test("Task 18 logout revokes only its confirmation and audited account closure erases profile data",
  { timeout: 150_000 }, async t => {
    const [statePath, { logout, readSession }, { createMemory, deleteMemory, listMemories }] = await Promise.all([
      temporaryDirectory(t).then(migratedState), loadStore("../../server/auth/store.ts"), loadStore("../../server/ds-memory/store.ts"),
    ]);
    await withLocalDatabase({ statePath }, async db => {
      await db.batch([
        db.prepare("INSERT INTO users(id) VALUES(?),(?)").bind(owner, administrator),
        db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, subject, owner),
        db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(administrator),
        db.prepare("INSERT INTO conversations(id,user_id,role_key,title) VALUES('source-chat',?,'general','Synthetic chat')").bind(owner),
        db.prepare(`INSERT INTO chat_messages(id,conversation_id,role,content)
          VALUES('source-message','source-chat','user','Synthetic chat must remain')`),
        session(db, first, 1200),
        session(db, second, 1200),
        session(db, expired, -1),
        profile(db, owner, "Synthetic private profile"),
        profile(db, administrator, "Separate administrator profile"),
        confirmation(db, second),
      ]);

      async function tokenOwner() {
        return db.prepare("SELECT session_digest FROM ds_profile_memory_clear_tokens WHERE user_id=?")
          .bind(owner).first("session_digest");
      }
      const ownRows = table => db.prepare("SELECT count(*) AS n FROM " + table + " WHERE user_id=?").bind(owner).first("n");
      await logout(db, first, null);
      assert.equal(await readSession(db, first), null);
      assert.equal((await readSession(db, second))?.userId, owner);
      assert.equal(await tokenOwner(), second);
      await logout(db, second, null);
      assert.equal(await readSession(db, second), null);
      assert.equal(await tokenOwner(), null);
      assert.equal(await ownRows("ds_profile_memories"), 1);

      await confirmation(db, expired).run();
      await db.prepare("DELETE FROM ds_sessions WHERE token_digest=? AND expires_at<=unixepoch()").bind(expired).run();
      assert.equal(await tokenOwner(), null);
      await session(db, third, 1200).run();
      const actor = { userId: owner, tokenDigest: third };
      const privateInput = { content: "Synthetic health memory awaiting removal", category: "health" };
      const source = { roleRef: "general", conversationId: "source-chat", messageId: "source-message" };
      const removed = await createMemory(db, actor, privateInput, { ...source, type: "explicit" });
      assert.deepEqual(await deleteMemory(db, actor, removed.id, removed.revision), { deleted: true });
      assert.ok(!(await listMemories(db, actor)).memories.some(memory => memory.id === removed.id));
      assert.deepEqual(await db.prepare(`SELECT content,content_fingerprint,source_conversation_id,source_message_id,role_ref,category,
        sensitive,authorized,visibility,deleted_at IS NOT NULL AS deleted FROM ds_profile_memories WHERE id=?`)
        .bind(removed.id).first(), {
        content: null, content_fingerprint: null, source_conversation_id: null, source_message_id: null, role_ref: null,
        category: "other", sensitive: 0, authorized: 0, visibility: "private", deleted: 1,
      });
      assert.equal(await db.prepare(`SELECT automation_blocked_until>unixepoch() AS blocked
        FROM ds_profile_memory_settings WHERE user_id=?`).bind(owner).first("blocked"), 1);
      const exclusion = await db.prepare(`SELECT length(content_fingerprint) AS fingerprint_length,
        expires_at-unixepoch() AS remaining FROM ds_profile_memory_exclusions WHERE user_id=?`).bind(owner).first();
      assert.equal(exclusion?.fingerprint_length, 64);
      assert.ok(exclusion.remaining > 2_591_900 && exclusion.remaining <= 2_592_000);
      await assert.rejects(() => createMemory(db, actor, privateInput, { ...source, type: "proposed" }),
        error => error.code === "MEMORY_RECREATION_BLOCKED");
      await confirmation(db, third).run();
      await assert.rejects(() => db.prepare(`INSERT INTO ds_admin_events(id,actor_user_id,actor_role,user_id,action)
        VALUES(?,?,'user',?,'delete')`).bind(randomUUID(), administrator, owner).run(), /ADMIN_REQUIRED/);
      assert.equal(await ownRows("ds_profile_memories"), 2);
      assert.equal((await readSession(db, third))?.userId, owner);

      const adminAction = action => db.prepare(`INSERT INTO ds_admin_events(id,actor_user_id,actor_role,user_id,action)
        VALUES(?,?,'admin',?,?)`).bind(randomUUID(), administrator, owner, action).run();
      await adminAction("delete");
      for (const table of ["ds_profile_memories", "ds_profile_memory_settings", "ds_profile_memory_clear_tokens",
        "ds_profile_memory_exclusions"]) {
        assert.equal(await ownRows(table), 0);
      }
      assert.equal(await readSession(db, third), null);
      assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_profile_memories WHERE user_id=?").bind(administrator).first("n"), 1);
      assert.equal(await db.prepare("SELECT content FROM chat_messages WHERE id='source-message'").first("content"),
        "Synthetic chat must remain");
      const accountStatus = () => db.prepare("SELECT status FROM users WHERE id=?").bind(owner).first("status");
      assert.equal(await accountStatus(), "suspended");
      await adminAction("restore");
      assert.equal(await accountStatus(), "pending");
      assert.equal(await ownRows("ds_profile_memories"), 0);
      assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
    });
  });
