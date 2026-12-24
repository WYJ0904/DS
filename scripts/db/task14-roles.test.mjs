import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { buildWorker, cookies, request, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { fixture, seedDatabase } from "./fixtures.mjs";
import { migrateLocal, projectConfig, projectMigrations, withLocalDatabase } from "./local.mjs";
import { migrationNames, rolesMigration, rows } from "./migrations.mjs";
import { migratedFixtureState, migrationProject, temporaryDirectory } from "./test-database.mjs";

test("Workerd upgrades a populated 0022 D1 without changing pre-existing conversation bindings", { timeout: 90_000 }, async t => {
  const names = await migrationNames(projectMigrations);
  const prior = names.slice(0, names.indexOf(rolesMigration));
  assert.equal(prior.at(-1), "0022_ds_chat_files.sql");
  const directory = await temporaryDirectory(t);
  const project = await migrationProject(directory, prior);
  const first = await migrateLocal(project);
  const original = await withLocalDatabase(project, async db => {
    await seedDatabase(db);
    await db.prepare("UPDATE conversations SET role_ref=? WHERE id=?")
      .bind("preexisting:role-ref", fixture.aliceConversation).run();
    return rows(db, "SELECT * FROM conversations ORDER BY id");
  });
  await cp(join(projectMigrations, rolesMigration), join(project.migrations, rolesMigration));
  const upgraded = await migrateLocal(project);
  assert.deepEqual(upgraded.before, first.after);
  assert.equal(upgraded.after.at(-1).name, rolesMigration);
  assert.equal(upgraded.after.length, 23);
  await withLocalDatabase(project, async db => {
    assert.deepEqual(await rows(db, "SELECT * FROM conversations ORDER BY id"), original);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    assert.ok((await rows(db, "PRAGMA foreign_key_list(chat_history_attempts)"))
      .some(key => key.table === "ds_roles" && key.from === "role_ref"));
    assert.deepEqual(await rows(db, "SELECT * FROM ds_roles"), []);
  });
});

test("compiled Pages role APIs preserve ownership, defaults, snapshots, revisions and linked history",
  { timeout: 120_000 }, async t => {
  const cleanup = [];
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
  });
  const folder = await temporaryDirectory(t);
  await cp(projectConfig, join(folder, "wrangler.jsonc"));
  const [, statePath, provider] = await Promise.all([buildWorker(folder), migratedFixtureState(folder), startProvider(cleanup)]);
  const origin = await startPages(cleanup, folder, statePath, "local", base => ({
    ...provider.bindings(base), DS_CHAT_HISTORY_ENABLED: "true", DS_CHAT_DISABLED: "true",
  }));
  provider.register(origin);
  const db = action => withLocalDatabase({ statePath }, action);

  async function login(username) {
    const response = await request(origin, "/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, secret: fixturePassword }),
    });
    assert.equal(response.status, 200, await response.text());
    const cookie = cookies(response).filter(value => value.startsWith("__Host-ds-session="));
    const account = await request(origin, "/api/auth/session", { cookie });
    assert.equal(account.status, 200);
    return { ...await account.json(), cookie };
  }

  function call(actor, tail = "", method = "GET", payload, override = {}, path = "/api/roles") {
    return request(origin, path + tail, { method, cookie: actor?.cookie,
      headers: { "X-DS-CSRF": "1", "X-DS-Account-Context": actor?.accountContext ?? "",
        ...(method === "GET" ? {} : { Origin: origin, "Content-Type": "application/json" }), ...override },
      body: payload === undefined ? undefined : JSON.stringify(payload) });
  }

  async function data(response, status = 200) {
    const result = await response;
    const text = await result.text();
    assert.equal(result.status, status, text);
    assert.equal(result.headers.get("Cache-Control"), "no-store");
    return JSON.parse(text);
  }

  const owner = await login("task14-owner");
  const second = await login("task14-owner");
  const outsider = await login("task14-super-admin");
  await db(database => database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')")
    .bind(outsider.userId).run());
  assert.equal((await call(null)).status, 401);
  assert.equal((await call(owner, "", "GET", undefined, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await call(owner, "", "POST", { name: "forged" }, { Origin: "https://example.test" })).status, 403);
  assert.equal((await call(owner, "", "GET", undefined, { "X-DS-Account-Context": outsider.accountContext })).status, 409);
  assert.deepEqual(await data(call(owner)), { roles: [], defaultRoleRef: null, nextCursor: null });

  const creation = { requestId: randomUUID(), name: "Étoile 🧑‍🍳 中文 %_", description: "测试角色",
    personality: "性格冷静", languageStyle: "自然简洁", behavior: "用中文回答", greeting: "欢迎\n开始聊天" };
  const repeated = await Promise.all([data(call(owner, "", "POST", creation), 201), data(call(second, "", "POST", creation), 201)]);
  const one = repeated[0].role;
  const onePath = "/" + one.id;
  assert.deepEqual(repeated[0], repeated[1]);
  assert.equal(one.version, 1);
  assert.equal(one.revision, 1);
  assert.equal(one.greeting, creation.greeting);
  assert.equal((await data(call(second, "", "POST", { ...creation, name: "another" }), 409)).error, "ROLE_REQUEST_CONFLICT");
  const two = (await data(call(owner, onePath + "/copy", "POST", { requestId: randomUUID() }), 201)).role;
  assert.notEqual(two.id, one.id);
  assert.equal(two.name, one.name);
  assert.equal(two.personality, one.personality);
  assert.equal((await data(call(second, "?q=" + encodeURIComponent("éTOILE")))).roles.length, 2);
  assert.equal((await data(call(outsider))).roles.length, 0);
  assert.equal((await call(outsider, onePath)).status, 404);
  assert.equal((await call(outsider, onePath + "/versions/1")).status, 404);
  assert.equal((await call(outsider, onePath, "PATCH", { revision: 1, description: "private" })).status, 404);
  assert.equal((await call(outsider, "/default", "PATCH", { roleRef: one.id })).status, 404);

  assert.equal((await data(call(owner, "/default", "PATCH", { roleRef: one.id }))).defaultRoleRef, one.id);
  assert.equal((await data(call(second))).defaultRoleRef, one.id);
  const chat = (await data(call(second, "", "POST", { id: randomUUID() }, {}, "/api/history"))).conversation;
  const otherChat = (await data(call(owner, "", "POST", { id: randomUUID(), roleRef: two.id }, {}, "/api/history"))).conversation;
  assert.equal(chat.roleRef, one.id);
  assert.equal(otherChat.roleRef, two.id);
  assert.equal((await data(call(owner, onePath + "/conversations"))).conversations[0].id, chat.id);
  assert.equal((await call(outsider, onePath + "/conversations")).status, 404);
  assert.equal((await call(outsider, "", "POST", { id: randomUUID(), roleRef: one.id }, {}, "/api/history")).status, 409);

  const compare = await Promise.all([
    call(owner, onePath, "PATCH", { revision: 1, personality: "第一台设备", name: "保留原始版本" }),
    call(second, onePath, "PATCH", { revision: 1, personality: "第二台设备", name: "保留原始版本" }),
  ]);
  assert.deepEqual(compare.map(result => result.status).sort(), [200, 409]);
  const edited = (await data(compare.find(result => result.ok))).role;
  assert.equal((await data(compare.find(result => !result.ok), 409)).error, "ROLE_REVISION_CONFLICT");
  assert.equal(edited.version, 2);
  assert.equal((await data(call(owner, onePath + "/versions/1"))).fields.personality, one.personality);
  assert.equal((await data(call(owner, onePath + "/versions/2"))).fields.personality, edited.personality);
  const recentVersions = await data(call(owner, onePath + "/versions?limit=1"));
  assert.equal(recentVersions.versions[0].version, 2);
  assert.equal((await data(call(owner, onePath + "/versions?cursor=" + recentVersions.nextCursor))).versions[0].version, 1);

  const archived = (await data(call(owner, onePath + "/archive", "POST", { revision: edited.revision }))).role;
  assert.equal(archived.status, "archived");
  assert.equal(archived.version, 2);
  assert.equal((await data(call(second))).defaultRoleRef, null);
  assert.equal((await data(call(owner, "?status=archived"))).roles[0].id, one.id);
  const restored = (await data(call(owner, onePath + "/restore", "POST", { revision: archived.revision }))).role;
  assert.equal(restored.status, "active");
  await db(database => database.batch([
    database.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user','保留历史')")
      .bind("task14-role-history-message", chat.id),
    database.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)")
      .bind(chat.activeBranchId, chat.id, "task14-role-history-message"),
  ]));
  assert.equal((await call(owner, onePath, "DELETE", { revision: restored.revision, confirmed: false })).status, 400);
  const deleted = (await data(call(owner, onePath, "DELETE", { revision: restored.revision, confirmed: true }))).role;
  assert.equal(deleted.status, "deleted");
  assert.equal((await data(call(owner, onePath + "/versions/1"))).fields.name, one.name);
  const history = await data(call(owner, "/" + chat.id, "GET", undefined, {}, "/api/history"));
  assert.equal(history.conversation.role.status, "deleted");
  assert.equal(history.messages[0].content, "保留历史");
  assert.equal((await data(call(owner, onePath + "/conversations"))).conversations[0].id, chat.id);
  assert.equal((await data(call(owner, "/" + chat.id + "/export?format=json", "GET", undefined, {}, "/api/history")))
    .messages[0].content, "保留历史");

  const text = JSON.stringify({ name: "文本导入", personality: "中文".repeat(900), behavior: "只在对话中使用此设定" });
  const preview = await data(call(owner, "/import/preview", "POST", { text }));
  assert.equal(preview.fields.personality.length, 1800);
  assert.equal(preview.duplicateRoleId, null);
  assert.equal((await call(owner, "/import", "POST", { text, requestId: randomUUID() })).status, 400);
  assert.equal((await data(call(owner, "?q=文本导入"))).roles.length, 0);
  const firstImport = { text, requestId: randomUUID(), confirmed: true };
  const importRace = await Promise.all([call(owner, "/import", "POST", firstImport),
    call(second, "/import", "POST", { ...firstImport, requestId: randomUUID() })]);
  assert.deepEqual(importRace.map(result => result.status).sort(), [201, 409]);
  const imported = (await data(importRace.find(result => result.ok), 201)).role;
  assert.equal((await data(importRace.find(result => !result.ok), 409)).error, "ROLE_IMPORT_DUPLICATE");
  assert.equal((await data(call(owner, "/import/preview", "POST", { text }))).duplicateRoleId, imported.id);
  assert.equal((await call(owner, "/import/preview", "POST", { text: '{"name":"test","system":{"role":"admin"}}' })).status, 400);
  assert.equal((await call(owner, "", "POST", { requestId: randomUUID(), name: "bad\u202e" })).status, 400);
  assert.equal((await call(owner, "", "POST", { requestId: randomUUID(), name: "x".repeat(81) })).status, 400);
  const expanding = { name: "长角色设定", personality: "背景资料".repeat(5000), behavior: '"'.repeat(1500) };
  const longRole = (await data(call(owner, "", "POST", { ...expanding, requestId: randomUUID() }), 201)).role;
  assert.equal((await data(call(owner, "/" + longRole.id + "/versions/1"))).fields.personality, expanding.personality);
  assert.deepEqual((await data(call(owner, "/import/preview", "POST", { text: JSON.stringify(expanding) }))).duplicateRoleId, longRole.id);
  assert.equal((await data(call(owner, "", "POST", { requestId: randomUUID(), name: "bound",
    personality: "\\".repeat(1_000_000) }), 400)).error, "ROLE_INSTRUCTIONS_TOO_LONG");

  await db(async database => {
    const examples = Array.from({ length: 56 }, (_, n) => {
      const name = "Role%_ " + n;
      const settings = JSON.stringify({ name, description: "", personality: "", background: "", languageStyle: "", behavior: "", greeting: "" });
      return database.prepare("INSERT INTO ds_roles(id,user_id,settings_json,request_id,request_digest,settings_digest,search_text)" +
        " VALUES(?,?,?,?,?,?,?)").bind(randomUUID(), owner.userId, settings, randomUUID(), "T".repeat(43), "S".repeat(43), name.toLowerCase());
    });
    await database.batch(examples);
    assert.deepEqual((await database.prepare("PRAGMA foreign_key_check").all()).results, []);
    await assert.rejects(database.prepare("UPDATE ds_role_versions SET settings_json='{}' WHERE role_id=?").bind(one.id).run(),
      /DS_ROLE_VERSION_IMMUTABLE/);
    await assert.rejects(database.prepare("UPDATE conversations SET role_ref=? WHERE id=?").bind(two.id, chat.id).run(),
      /DS_CONVERSATION_ROLE_IMMUTABLE/);
    const invalidations = await rows(database, "SELECT kind,version FROM ds_role_invalidations WHERE role_id=? ORDER BY id", one.id);
    assert.deepEqual(invalidations, [{ kind: "edited", version: 2 }, { kind: "archived", version: 2 },
      { kind: "restored", version: 2 }, { kind: "deleted", version: 2 }]);
  });
  const keyset = "?q=" + encodeURIComponent("role%_") + "&limit=50";
  const page = await data(call(owner, keyset));
  assert.equal(page.roles.length, 50);
  const next = await data(call(second, keyset + "&cursor=" + page.nextCursor));
  assert.equal(next.roles.length, 6);
  assert.equal(new Set([...page.roles, ...next.roles].map(role => role.id)).size, 56);
  assert.equal(next.nextCursor, null);
  provider.revokeSubject("task14-owner");
  assert.equal((await call(owner, onePath + "/versions/1")).status, 401);
  assert.equal((await call(second, "/default", "PATCH", { roleRef: "general" })).status, 401);
});

test("Workerd blocks a legacy merge before dispatch or commit when the source has role settings", { timeout: 60_000 }, async t => {
  const statePath = await migratedFixtureState(await temporaryDirectory(t));
  const id = "J".repeat(43);
  const plan = "P".repeat(43);
  const sandbox = "Z".repeat(43);
  const grant = "G".repeat(43);
  const token = "S".repeat(43);
  const key = "A".repeat(43);
  const version = "V".repeat(43);
  await withLocalDatabase({ statePath }, async db => {
    await seedDatabase(db);
    await db.batch([
      db.prepare("INSERT INTO ds_account_merge_sandbox VALUES (?)").bind(sandbox),
      db.prepare("INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject," +
        "source_keys,proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,created_at,changed_at,expires_at)" +
        " VALUES(?,?,?,?,?,?,json_array(?),json_array(?),'current','current',?,'ds_merge_preview_v1',0,unixepoch(),unixepoch(),unixepoch()+600)")
        .bind(plan, fixture.alice, token, grant, fixture.issuer, fixture.aliceSubject, key, key, version),
      db.prepare("INSERT INTO ds_account_merges(id,preview_id,version,sandbox_id,client_key,actor_user_id,issuer,actor_subject," +
        "keep_user_id,config_user_id,state) VALUES(?,?,?,?,?,?,?,?,?,?,'AUTHORIZATION_VERIFIED')")
        .bind(id, plan, version, sandbox, key, fixture.alice, fixture.issuer, fixture.aliceSubject, fixture.bob, fixture.bob),
      db.prepare("INSERT INTO ds_account_merge_members(merge_id,issuer,subject,user_id,label,verified_email,email_verified_at," +
        "session_version,security_version) VALUES(?,?,?,?,'Source',?,?,1,1)")
        .bind(id, fixture.issuer, fixture.aliceSubject, fixture.alice, fixture.email, fixture.time),
      db.prepare("INSERT INTO ds_default_roles(user_id,role_ref) VALUES(?,'coding')").bind(fixture.alice),
    ]);
    const oldStage = "UPDATE ds_account_merges SET state='APPLYING',archive_summary='{}' WHERE id=?";
    await assert.rejects(db.prepare(oldStage).bind(id).run(), /DS_ROLE_ARCHIVE_VERSION_REQUIRED/);
    assert.deepEqual(await rows(db, "SELECT state,archive_summary FROM ds_account_merges WHERE id=?", id),
      [{ state: "AUTHORIZATION_VERIFIED", archive_summary: null }]);
    await db.prepare("UPDATE ds_account_merges SET state='APPLYING',archive_summary=json_object('roleArchiveVersion',1) WHERE id=?")
      .bind(id).run();
    await db.prepare("UPDATE ds_account_merges SET state='VERIFYING' WHERE id=?").bind(id).run();
    await assert.rejects(db.prepare("UPDATE ds_account_merges SET state='COMMITTED',archive_summary='{}',aeris_receipt='{}' WHERE id=?")
      .bind(id).run(), /DS_ROLE_ARCHIVE_VERSION_REQUIRED/);
    await db.prepare("UPDATE ds_account_merges SET state='COMMITTED',aeris_receipt='{}' WHERE id=?").bind(id).run();
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});
