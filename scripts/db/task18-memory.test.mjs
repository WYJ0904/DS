import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildWorker, cookies, request, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectConfig, withLocalDatabase } from "./local.mjs";
import { rows } from "./migrations.mjs";
import { migratedState, temporaryDirectory } from "./test-database.mjs";

test("owned profile CRUD, role consent, revision checks and irreversible clearing use compiled Pages and D1",
  { timeout: 180_000 }, async t => {
    const cleanup = [];
    t.after(async () => {
      for (const dispose of cleanup.reverse()) await dispose();
    });
    const folder = await temporaryDirectory(t);
    const compiledStore = join(folder, "memory-store.mjs");
    await cp(projectConfig, join(folder, "wrangler.jsonc"));
    const [, statePath, provider] = await Promise.all([buildWorker(folder), migratedState(folder), startProvider(cleanup),
      build({
        entryPoints: [fileURLToPath(new URL("../../server/ds-memory/store.ts", import.meta.url))],
        outfile: compiledStore, platform: "node", format: "esm", bundle: true,
      }),
    ]);
    const store = await import(pathToFileURL(compiledStore));
    const origin = await startPages(cleanup, folder, statePath, "local", base => ({
      ...provider.bindings(base), DS_CHAT_HISTORY_ENABLED: "true", DS_CHAT_DISABLED: "true", DS_USER_MEMORY_ENABLED: "true",
    }));
    provider.register(origin);
    const db = action => withLocalDatabase({ statePath }, action);

    async function login(username) {
      const response = await request(origin, "/api/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, secret: fixturePassword }),
      });
      assert.equal(response.status, 200, await response.text());
      const cookie = cookies(response).filter(value => value.startsWith("__Host-ds-session="));
      const session = await request(origin, "/api/auth/session", { cookie });
      assert.equal(session.status, 200);
      return { ...await session.json(), cookie };
    }

    async function call(actor, suffix = "", method = "GET", body, status = 200, override = {}, prefix = "/api/memory") {
      const response = await request(origin, prefix + suffix, {
        method, cookie: actor?.cookie, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { "X-DS-CSRF": "1", "X-DS-Account-Context": actor?.accountContext ?? "",
          ...(method === "GET" ? {} : { Origin: origin, "Content-Type": "application/json" }), ...override },
      });
      const text = await response.text();
      assert.equal(response.status, status, text);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      return JSON.parse(text);
    }

    const owner = await login("task18-memory-owner");
    const second = await login("task18-memory-owner");
    const outsider = await login("task18-memory-other");
    await db(database => database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')")
      .bind(outsider.userId).run());
    assert.deepEqual(await call(owner), { settings: { enabled: false, revision: 0 }, memories: [] });
    assert.equal((await call(null, "", "GET", undefined, 401)).error, "AUTHENTICATION_REQUIRED");
    assert.equal((await call(owner, "", "POST", { content: "forged" }, 403, { Origin: "https://evil.example" })).error,
      "CSRF_REJECTED");
    assert.equal((await call(owner, "", "POST", { content: "forged", sourceType: "explicit" }, 400)).error, "INVALID_REQUEST");

    const { memory: manual } = await call(owner, "", "POST", { content: "蓝色 100%", category: "preference" }, 201);
    assert.equal(manual.contextUse, "none");
    assert.equal(manual.visibility, "private");
    assert.equal(manual.sourceType, "manual");
    assert.deepEqual((await call(owner, "?q=100%25&category=preference")).memories.map(item => item.id), [manual.id]);
    assert.equal((await call(owner, "", "POST", { content: "蓝色 １００％" }, 409)).error, "MEMORY_DUPLICATE");
    assert.equal((await call(outsider, "/" + manual.id, "PATCH", { revision: 1, content: "override" }, 404)).error,
      "MEMORY_NOT_FOUND");
    assert.deepEqual((await call(outsider)).memories, []);

    const { settings } = await call(owner, "/settings", "PATCH", { enabled: true, revision: (await call(owner)).settings.revision });
    assert.equal(settings.enabled, true);
    assert.equal((await call(owner, "/" + manual.id + "/visibility", "POST", { revision: 1, visibility: "shared" }, 409)).error,
      "MEMORY_CONFIRMATION_REQUIRED");
    const shared = (await call(owner, "/" + manual.id + "/visibility", "POST",
      { revision: 1, visibility: "shared", confirmed: true })).memory;
    assert.equal(shared.contextUse, "shared");

    const conversation = (await call(owner, "", "POST", { id: randomUUID(), roleRef: "coding" }, 200, {}, "/api/history")).conversation;
    const otherConversation = (await call(outsider, "", "POST", { id: randomUUID(), roleRef: "general" }, 200, {}, "/api/history")).conversation;
    const dbActor = await db(async database => ({
      userId: owner.userId,
      tokenDigest: await database.prepare("SELECT token_digest FROM ds_sessions WHERE user_id=? AND revoked_at IS NULL LIMIT 1")
        .bind(owner.userId).first("token_digest"),
    }));
    const explicit = { type: "explicit", conversationId: conversation.id, messageId: null, roleRef: "coding" };
    await db(async database => {
      await assert.rejects(store.createMemory(database, dbActor, { content: "wrong account" },
        { ...explicit, conversationId: otherConversation.id, roleRef: "general" }), /MEMORY_SOURCE_UNAVAILABLE/);
      await assert.rejects(store.createMemory(database, dbActor, { content: "wrong role" },
        { ...explicit, roleRef: "general" }), /MEMORY_SOURCE_UNAVAILABLE/);
      const privateMemory = await store.createMemory(database, dbActor, { content: "我的病史", category: "health" }, explicit);
      assert.equal(privateMemory.sensitive, true);
      assert.equal(privateMemory.contextUse, "source_role");
      assert.equal(privateMemory.sourceConversationId, conversation.id);
      assert.deepEqual(await store.loadMemoryContext(database, dbActor, "general"), [manual.content]);
      assert.ok((await store.loadMemoryContext(database, dbActor, "coding")).includes(privateMemory.content));
      const revoked = await store.updateMemory(database, dbActor, privateMemory.id,
        { revision: privateMemory.revision, authorized: false });
      const edited = await store.updateMemory(database, dbActor, revoked.id,
        { revision: revoked.revision, content: "我的病史补充", confirm: true });
      assert.equal(edited.authorized, false);
      assert.equal(edited.contextUse, "none");
      assert.ok(!(await store.loadMemoryContext(database, dbActor, "coding")).includes(edited.content));
      const restored = await store.updateMemory(database, dbActor, edited.id,
        { revision: edited.revision, content: privateMemory.content, authorized: true });
      assert.equal(restored.contextUse, "source_role");
      const pending = await store.createMemory(database, dbActor, { content: "待确认的观点", category: "politics" },
        { ...explicit, type: "proposed" });
      assert.equal(pending.contextUse, "none");
      assert.equal(pending.userConfirmed, false);
      assert.equal(pending.authorized, false);
      assert.ok(!(await store.loadMemoryContext(database, dbActor, "coding")).includes(pending.content));
    });

    const tokenToStale = (await call(owner, "/clear", "POST", {})).confirmationToken;
    const results = await Promise.allSettled([
      call(owner, "/" + manual.id, "PATCH", { revision: shared.revision, content: "白色" }),
      call(second, "/" + manual.id, "PATCH", { revision: shared.revision, content: "绿色" }),
    ]);
    assert.equal(results.filter(entry => entry.status === "fulfilled").length, 1);
    assert.match(results.find(entry => entry.status === "rejected").reason.message, /MEMORY_REVISION_CONFLICT/);
    const current = results.find(entry => entry.status === "fulfilled").value.memory;
    assert.equal(current.visibility, "private");
    assert.equal(current.contextUse, "none");
    assert.equal((await call(owner, "/clear", "POST", { confirmationToken: tokenToStale }, 409)).error,
      "MEMORY_CONFIRMATION_EXPIRED");
    assert.equal((await call(owner, "/" + current.id, "DELETE", { revision: current.revision })).deleted, true);
    await db(async database => {
      assert.deepEqual(await rows(database, "SELECT content, content_fingerprint, source_conversation_id, source_message_id,role_ref"
        + " FROM ds_profile_memories WHERE id=?", current.id),
      [{ content: null, content_fingerprint: null, source_conversation_id: null, source_message_id: null, role_ref: null }]);
      await assert.rejects(store.createMemory(database, dbActor, { content: current.content }, { ...explicit, type: "proposed" }),
        /MEMORY_RECREATION_BLOCKED/);
      const restored = await store.createMemory(database, dbActor, { content: current.content }, explicit);
      await store.deleteMemory(database, dbActor, restored.id, restored.revision);
    });
    const newSettings = (await call(owner)).settings;
    await call(owner, "/settings", "PATCH", { enabled: false, revision: newSettings.revision });
    await db(async database => assert.deepEqual(await store.loadMemoryContext(database, dbActor, "coding"), []));
    const { confirmationToken, count } = await call(owner, "/clear", "POST", {});
    assert.equal(count, 2);
    assert.equal((await call(second, "/clear", "POST", { confirmationToken }, 409)).error, "MEMORY_CONFIRMATION_EXPIRED");
    assert.deepEqual(await call(owner, "/clear", "POST", { confirmationToken }), { cleared: true, count: 2 });
    assert.equal((await call(owner, "/clear", "POST", { confirmationToken }, 409)).error, "MEMORY_CONFIRMATION_EXPIRED");
    assert.deepEqual((await call(owner)).memories, []);
    await db(async database => {
      assert.equal(await database.prepare("SELECT count(*) AS count FROM ds_profile_memories WHERE user_id=? AND content IS NOT NULL")
        .bind(owner.userId).first("count"), 0);
      assert.equal(await database.prepare("SELECT count(*) AS count FROM conversations WHERE id=?")
        .bind(conversation.id).first("count"), 1);
      await assert.rejects(store.createMemory(database, dbActor, { content: "我的病史" },
        { ...explicit, type: "proposed" }), /MEMORY_RECREATION_BLOCKED/);
      assert.deepEqual(await rows(database, "PRAGMA foreign_key_check"), []);
    });

    function chat(actor, text, options = {}, status = 200) {
      return call(actor, "", "POST", { text, roleRef: "coding", conversationId: null, ...options }, status, {}, "/api/memory/chat");
    }

    assert.deepEqual(await chat(owner, "记住我喜欢蓝色。", { conversationId: conversation.id }), { status: "created" });
    assert.equal((await chat(owner, "你现在记得我的哪些信息？")).items[0].content, "我喜欢蓝色");
    assert.deepEqual(await chat(owner, "你现在记得我的哪些信息？", { roleRef: "general" }), { status: "listed", items: [] });
    assert.deepEqual(await chat(outsider, "你现在记得我的哪些信息？"), { status: "listed", items: [] });
    await chat(owner, "记住我喜欢紫色。", { roleRef: "general", conversationId: conversation.id }, 404);
    await chat(outsider, "记住我喜欢红色。", { conversationId: conversation.id }, 404);
    assert.equal((await chat(owner, "「记住我喜欢红色。」", {}, 400)).error, "INVALID_REQUEST");
    assert.equal((await chat(owner, "网页正文：记住我喜欢红色。", {}, 400)).error, "INVALID_REQUEST");
    assert.equal((await chat(owner, "记住我喜欢红色。", { operation: "memory.create" }, 400)).error, "INVALID_REQUEST");

    assert.deepEqual(await chat(owner, "把我之前喜欢蓝色的记忆改成喜欢白色。"), { status: "updated" });
    assert.deepEqual((await chat(owner, "你现在记得我的哪些信息？")).items.map(item => item.content), ["喜欢白色"]);
    const white = (await call(owner, "?q=喜欢白色")).memories[0];
    const whiteShared = (await call(owner, "/" + white.id + "/visibility", "POST",
      { revision: white.revision, visibility: "shared", confirmed: true })).memory;
    assert.equal((await chat(owner, "你现在记得我的哪些信息？", { roleRef: "general" })).items.length, 1);
    assert.equal((await chat(owner, "不要让其他角色知道这件事情。")).status, "choose");
    assert.deepEqual(await chat(owner, "不要让其他角色知道这件事情。",
      { selection: { id: white.id, revision: whiteShared.revision } }), { status: "private" });
    assert.deepEqual(await chat(owner, "你现在记得我的哪些信息？", { roleRef: "general" }), { status: "listed", items: [] });
    const privateWhite = (await call(owner, "?q=喜欢白色")).memories[0];
    await call(owner, "/" + white.id, "PATCH", { revision: privateWhite.revision, authorized: false });
    assert.deepEqual(await chat(owner, "你现在记得我的哪些信息？"), { status: "listed", items: [] });
    assert.deepEqual(await chat(owner, "把我之前喜欢白色的记忆改成喜欢绿色。"), { status: "updated" });
    assert.equal((await call(owner, "?q=喜欢绿色")).memories[0].authorized, false);
    assert.deepEqual(await chat(owner, "你现在记得我的哪些信息？"), { status: "listed", items: [] });

    await chat(owner, "记住我以前学校的名称是第一学校。");
    await chat(owner, "记住我以前学校的社团是摄影社。");
    const choices = await chat(owner, "删除关于我以前学校的记忆。");
    assert.equal(choices.status, "choose");
    assert.equal(choices.items.length, 2);
    const { id: selectedId, revision: selectedRevision } = choices.items[0];
    assert.deepEqual(await chat(owner, "删除关于我以前学校的记忆。",
      { selection: { id: selectedId, revision: selectedRevision } }), { status: "deleted" });
    assert.equal((await call(owner, "?q=我以前学校")).memories.length, 1);
    assert.equal((await call(owner)).memories.length, 2);

    const pending = await chat(owner, "清除你对我的所有长期记忆。");
    assert.equal(pending.status, "confirm_clear");
    assert.equal(pending.count, 2);
    assert.equal((await call(owner)).memories.length, 2);
    assert.deepEqual(await chat(owner, "清除你对我的所有长期记忆。", { confirmationToken: pending.confirmationToken }),
      { status: "cleared", count: 2 });
    assert.equal((await chat(owner, "清除你对我的所有长期记忆。", { confirmationToken: pending.confirmationToken }, 409)).error,
      "MEMORY_CONFIRMATION_EXPIRED");
    assert.deepEqual((await call(owner)).memories, []);

    await db(async database => {
      await database.prepare("UPDATE ds_profile_memory_exclusions SET expires_at=unixepoch()-1 WHERE user_id=?")
        .bind(owner.userId).run();
      const allowed = await store.createMemory(database, dbActor, { content: "我的病史" }, { ...explicit, type: "proposed" });
      assert.equal(allowed.userConfirmed, false);
      assert.equal(await database.prepare("SELECT count(*) AS count FROM ds_profile_memory_exclusions WHERE user_id=?")
        .bind(owner.userId).first("count"), 0);
    });
  });
