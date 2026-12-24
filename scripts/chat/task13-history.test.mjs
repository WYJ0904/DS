import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { buildWorker, cookies, request, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { openLocalDatabase, projectConfig } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";

test("compiled Pages serves private revisioned history independently of generation eligibility", { timeout: 90_000 }, async (t) => {
  const cleanup = [];
  t.after(async () => {
    const errors = [];
    for (const dispose of cleanup.reverse()) {
      try { await dispose(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "History fixture cleanup failed");
  });
  const folder = await temporaryDirectory(t);
  await cp(projectConfig, join(folder, "wrangler.jsonc"));
  const [, statePath, provider] = await Promise.all([buildWorker(folder), migratedState(folder), startProvider(cleanup)]);
  const origin = await startPages(cleanup, folder, statePath, "local", (base) => ({
    ...provider.bindings(base), DS_CHAT_HISTORY_ENABLED: "true", DS_CHAT_DISABLED: "true",
  }));
  provider.register(origin);
  // Reuse the D1 proxy for this fixture instead of starting Workerd for each direct database action.
  const { database, dispose } = await openLocalDatabase({ statePath });
  cleanup.push(dispose);
  const db = (action) => action(database);
  async function login(username) {
    const response = await request(origin, "/api/auth/login", { method: "POST",
      body: JSON.stringify({ username, secret: fixturePassword }), headers: { "Content-Type": "application/json" } });
    assert.equal(response.status, 200, await response.text());
    const cookie = cookies(response).filter((value) => value.startsWith("__Host-ds-session="));
    const account = await request(origin, "/api/auth/session", { cookie });
    assert.equal(account.status, 200);
    return { ...await account.json(), cookie };
  }
  function call(actor, tail = "", method = "GET", payload, override = {}) {
    const headers = { "X-DS-CSRF": "1", "X-DS-Account-Context": actor?.accountContext ?? "",
      ...(method === "GET" ? {} : { Origin: origin, "Content-Type": "application/json" }), ...override };
    return request(origin, "/api/history" + tail, { method, body: payload ? JSON.stringify(payload) : undefined,
      cookie: actor?.cookie, headers });
  }
  async function data(response, status = 200) {
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text);
  }
  const alice = await login("task13-alice");
  const second = await login("task13-alice");
  const bob = await login("task13-bob");
  await db((database) => database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')").bind(bob.userId).run());
  assert.equal((await call(null)).status, 401);
  assert.equal((await call(alice, "", "GET", undefined, { Origin: "https://example.invalid" })).status, 403);
  assert.equal((await call(alice, "", "GET", undefined, { "X-DS-Account-Context": bob.accountContext })).status, 409);
  assert.deepEqual(await data(await call(alice)), { items: [], nextCursor: null, recoveryDays: 30 });

  const id = randomUUID();
  const stage = { id, roleKey: "general" };
  const { conversation } = await data(await call(alice, "", "POST", stage));
  const branch = conversation.activeBranchId;
  assert.deepEqual(await data(await call(second, "", "POST", stage)), { conversation });
  assert.equal((await call(bob, "/" + id)).status, 404);
  assert.equal((await call(bob, "/" + id + "/export")).status, 404);
  assert.equal((await call(bob, "", "POST", stage)).status, 404);

  function patch(actor, revision, action, fields = {}) {
    return call(actor, "/" + id, "PATCH", { revision, action, ...fields });
  }
  const races = await Promise.all([patch(alice, 1, "rename", { title: "跨设备中文会话" }), patch(second, 1, "pin")]);
  assert.deepEqual(races.map((result) => result.status).sort(), [200, 409]);
  const winning = await data(races.find((response) => response.status === 200));
  const { conversation: renamed } = await data(await patch(alice, winning.conversation.revision, "rename", { title: "跨设备中文会话" }));
  const pinned = (await data(await patch(second, renamed.revision, "pin"))).conversation;
  assert.equal(pinned.pinned, true);
  assert.equal((await data(await call(second))).items[0].title, "跨设备中文会话");

  const middle = randomUUID();
  const memory = randomUUID();
  const bodies = Array.from({ length: 37 }, (_, i) => ({
    message: i === 19 ? middle : randomUUID(), text: i === 19 ? "定位 中文％检索 100%" : "Original " + i,
    stamp: "2026-10-22T01:00:00.000Z",
  }));
  await db((database) => database.batch(bodies.flatMap(({ message, text, stamp }, i) => [
    database.prepare("INSERT INTO chat_messages(id,conversation_id,role,content,created_at) VALUES(?,?,'user',?,?)")
      .bind(message, id, text, stamp),
    database.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,?)")
      .bind(branch, id, message, i + 1),
  ]).concat(database.prepare("INSERT INTO memory_entries(id,user_id,scope,conversation_id,content) VALUES(?,?,'conversation',?,'fixture private memory')")
    .bind(memory, alice.userId, id))));

  const titleMatches = await data(await call(alice, "?q=" + encodeURIComponent("中文会话")));
  assert.equal(titleMatches.items[0].id, id);
  const found = await data(await call(alice, "?q=" + encodeURIComponent("中文％检索")));
  assert.equal(found.items[0].messageId, middle);
  assert.equal(found.items[0].branchId, branch);
  assert.equal((await data(await call(bob, "?q=" + encodeURIComponent("中文％检索")))).items.length, 0);
  const sessionDetail = "/" + id + "?branchId=" + branch;
  const around = await data(await call(second, sessionDetail + "&around=" + middle));
  assert.ok(around.messages.some((entry) => entry.id === middle));
  assert.ok(around.nextCursor && around.newerCursor);
  let page = await data(await call(second, sessionDetail));
  const seen = [];
  while (true) {
    seen.unshift(...page.messages.map((message) => message.id));
    if (!page.nextCursor) break;
    page = await data(await call(second, sessionDetail + "&cursor=" + page.nextCursor));
  }
  assert.deepEqual(seen, bodies.map(({ message }) => message));

  const downloaded = await data(await call(alice, "/" + id + "/export?format=json"));
  assert.equal(downloaded.schema_version, 1);
  assert.equal(downloaded.messages.length, 37);
  assert.equal(downloaded.branchMessages.length, 37);
  assert.deepEqual(downloaded.branches.map((item) => item.id), [branch]);
  assert.doesNotMatch(JSON.stringify(downloaded), /fixture private memory|request_hash|ciphertext|token_digest|grant_id/);
  const md = await call(alice, "/" + id + "/export?format=markdown");
  assert.equal(md.status, 200);
  assert.match(await md.text(), /中文％检索/);

  const archived = (await data(await patch(alice, pinned.revision, "archive"))).conversation;
  assert.ok(archived.archivedAt);
  assert.equal((await data(await call(alice))).items.length, 0);
  assert.equal((await data(await call(alice, "?view=archived"))).items[0].id, id);
  assert.equal((await call(second, "/" + id)).status, 200);
  const deleted = (await data(await patch(second, archived.revision, "delete"))).conversation;
  assert.ok(deleted.deletedAt);
  assert.equal((await call(alice, "/" + id + "/export")).status, 404);
  assert.equal((await call(alice, "/" + id)).status, 404);
  assert.equal((await data(await call(alice, "?view=deleted"))).items[0].id, id);
  const restored = (await data(await patch(alice, deleted.revision, "restore"))).conversation;
  assert.equal(restored.deletedAt, null);
  assert.equal(restored.archivedAt, archived.archivedAt);
  assert.equal((await data(await call(second, sessionDetail))).messages.length, 16);
  const trashed = (await data(await patch(second, restored.revision, "delete"))).conversation;
  await db((database) => database.prepare("UPDATE conversations SET deleted_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(id).run());
  assert.deepEqual(await data(await patch(alice, trashed.revision, "restore"), 409), { error: "HISTORY_RECOVERY_EXPIRED" });
  assert.equal((await patch(alice, trashed.revision, "purge")).status, 204);
  assert.equal((await call(alice, "", "POST", stage)).status, 404);
  await db(async (database) => {
    for (const table of ["conversations", "chat_messages", "chat_history_branches", "chat_history_attempts", "memory_entries"]) {
      assert.equal(await database.prepare("SELECT count(*) AS total FROM " + table).first("total"), 0, table);
    }
    assert.equal(await database.prepare("SELECT count(*) AS total FROM chat_history_invalidations WHERE kind='purge'").first("total"), 1);
    assert.deepEqual((await database.prepare("PRAGMA foreign_key_check").all()).results, []);
  });
  const protectedId = randomUUID();
  await data(await call(alice, "", "POST", { id: protectedId, roleKey: "general" }));
  const ordinary = await login("task13-ordinary");
  const ownId = randomUUID();
  await data(await call(ordinary, "", "POST", { id: ownId, roleKey: "general" }));
  const administer = (action) => db((database) => database.prepare(
    "INSERT INTO ds_admin_events(id,actor_user_id,actor_role,user_id,action) VALUES(?,?,'super_admin',?,?)",
  ).bind(randomUUID(), bob.userId, ordinary.userId, action).run());
  await administer("grant_admin");
  assert.equal((await call(ordinary, "/" + ownId)).status, 401);
  const admin = await login("task13-ordinary");
  assert.equal((await call(admin, "/" + ownId)).status, 200);
  assert.equal((await call(admin, "/" + protectedId)).status, 404);
  await administer("revoke_admin");
  assert.equal((await call(admin, "/" + ownId)).status, 401);
  const beforeDisable = await login("task13-ordinary");
  await administer("disable");
  assert.equal((await call(beforeDisable, "/" + ownId)).status, 401);
  await administer("enable");
  const beforeBan = await login("task13-ordinary");
  await administer("ban");
  assert.equal((await call(beforeBan, "/" + ownId)).status, 401);
  await administer("unban");
  const beforeAccountDeletion = await login("task13-ordinary");
  await administer("delete");
  assert.equal((await call(beforeAccountDeletion, "/" + ownId)).status, 401);
  assert.equal((await call(bob, "/" + ownId)).status, 404);
  assert.equal(await db((database) => database.prepare("SELECT count(*) AS total FROM conversations WHERE id=?")
    .bind(ownId).first("total")), 1);
  provider.revokeSubject("task13-alice");
  assert.equal((await call(second, "/" + protectedId)).status, 401);
});
