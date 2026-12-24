import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildWorker, cookies, randomToken, request, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";

const archiveModule = await build({ stdin: {
  resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
  contents: 'export { buildArchive } from "./src/library-archive.ts";',
}, bundle: true, write: false, format: "esm", platform: "node" });
const { buildArchive } = await import("data:text/javascript;base64," + Buffer.from(archiveModule.outputFiles[0].text).toString("base64"));

const prefix = "/api/history/imports";
const originalSiteLimit = 100 * 1024 * 1024;
const ts = "2025-12-01T12:34:56.123456Z";
const sessionId = "ordinary-fixture-session";
const message = (id, parent_id, role, content, status = "FINISHED") => ({
  id, parent_id, role, status, inserted_at: ts, thinking_enabled: false, search_enabled: false, accumulated_token_usage: 0,
  fragments: [{ type: role === "USER" ? "REQUEST" : "RESPONSE", content }],
});
const baseMessages = [
  message(1, null, "USER", "历史词汇 核对中文"),
  message(2, 1, "ASSISTANT", "当前路径回复"),
  message(3, 1, "ASSISTANT", "另一个历史回复", "FAILED"),
];
const source = (messages, current_message_id, id = sessionId) => Buffer.from(JSON.stringify({
  id, title: "导入合成对话", pinned: true, inserted_at: ts, updated_at: ts, messages, current_message_id,
}));

test("compiled import routes protect staging, resume after a second login, checkpoint and deduplicate native history",
  { timeout: 150_000 }, async t => {
    const cleanup = [];
    t.after(async () => {
      for (const stop of cleanup.reverse()) await stop();
    });
    const directory = await temporaryDirectory(t);
    const config = await readFile(projectConfig, "utf8");
    await writeFile(join(directory, "wrangler.jsonc"), config.replace("{", `{
  "r2_buckets": [{ "binding": "DS_HISTORY_IMPORT_ORIGINAL_BUCKET", "bucket_name": "ds-task17-original-routes-test" }],`));
    const [, statePath, identity] = await Promise.all([
      buildWorker(directory), migratedState(directory), startProvider(cleanup),
    ]);
    const importKey = randomToken();
    let origin = await startPages(cleanup, directory, statePath, "local", base => ({
      ...identity.bindings(base), DS_CHAT_HISTORY_ENABLED: "true", DS_CHAT_DISABLED: "true",
      DS_HISTORY_IMPORT_ENABLED: "true", DS_HISTORY_IMPORT_KEY: importKey,
      DS_HISTORY_IMPORT_ORIGINAL_KEY: randomToken(), DS_HISTORY_IMPORT_ORIGINAL_DEPLOY_LIMIT_BYTES: String(originalSiteLimit),
    }));
    identity.register(origin);
    const db = action => withLocalDatabase({ statePath }, action);
    async function login(username) {
      const login = await request(origin, "/api/auth/login", { method: "POST",
        body: JSON.stringify({ username, secret: fixturePassword }), headers: { "Content-Type": "application/json" } });
      assert.equal(login.status, 200, await login.text());
      const cookie = cookies(login).filter(value => value.startsWith("__Host-ds-session="));
      const response = await request(origin, "/api/auth/session", { cookie });
      assert.equal(response.status, 200);
      return { ...await response.json(), cookie };
    }
    function call(actor, tail = "", method = "GET", payload, extra = {}, root = prefix) {
      const bytes = Buffer.isBuffer(payload);
      const headers = { "X-DS-CSRF": "1", "X-DS-Account-Context": actor?.accountContext ?? "",
        ...(method === "GET" ? {} : { Origin: origin }),
        ...(payload === undefined ? {} : { "Content-Type": bytes ? "application/octet-stream" : "application/json" }),
        ...extra };
      return request(origin, root + tail, { method, body: bytes ? payload : JSON.stringify(payload),
        cookie: actor?.cookie, headers });
    }
    async function data(response, status = 200) {
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      const text = await response.text();
      assert.equal(response.status, status, text);
      return JSON.parse(text);
    }
    const alice = await login("task17-ordinary-alice");
    const bob = await login("task17-ordinary-bob");
    const count = table => db(database => database.prepare("SELECT count(*) AS n FROM " + table).first("n"));
    const id = randomUUID();
    await data(await call(alice, "", "POST", { id, roleKey: "general" }, {}, "/api/history"));
    const nativeBefore = await data(await call(alice, "/" + id + "/export?format=json", "GET", undefined, {}, "/api/history"));

    assert.equal((await call(null)).status, 401);
    assert.equal((await call(alice, "", "GET", undefined, { "X-DS-CSRF": "0" })).status, 403);
    assert.equal((await call(alice, "", "GET", undefined, { "X-DS-Account-Context": bob.accountContext })).status, 409);
    const capacity = await data(await call(alice));
    assert.equal(capacity.maxBytes, 64 * 1024 * 1024);
    assert.equal(capacity.maxJsonBytes, 8 * 1024 * 1024);
    assert.equal(capacity.attachments.enabled, true);
    assert.equal(capacity.attachments.maxPerSession, null);
    assert.equal((await call(alice, "", "POST", { name: "too-large.zip", size: capacity.maxBytes + 1 })).status, 413);
    const { job: fallback } = await data(await call(alice, "", "POST", { name: "fallback.zip", size: capacity.maxBytes }), 201);
    const saved = await db(database => database.prepare("SELECT storage,size FROM ds_history_import_jobs WHERE id=?")
      .bind(fallback.id).first());
    assert.deepEqual(saved, { storage: "d1", size: capacity.maxBytes });
    await data(await call(alice, "/" + fallback.id + "/cancel", "POST"));
    assert.equal((await call(alice, "", "POST", { name: "unknown.zip", size: 3 }, { Origin: "https://example.invalid" })).status, 403);
    const payload = source(baseMessages, 2);
    async function start(actor, bytes, name = "official.json", scanCount = 1) {
      const { job } = await data(await call(actor, "", "POST", { name, size: bytes.length }), 201);
      assert.equal(job.uploadedBytes, 0);
      assert.equal(job.nextChunk, 0);
      for (let index = 0; index * job.chunkBytes < bytes.length; index++) {
        const uploaded = await data(await call(actor, "/" + job.id + "/chunks/" + index, "PUT",
          bytes.subarray(index * job.chunkBytes, (index + 1) * job.chunkBytes)));
        assert.equal(uploaded.job.nextChunk, index + 1);
      }
      let scanned = job;
      for (let index = 0; index < scanCount && scanned.phase !== "ready"; index++) {
        ({ job: scanned } = await data(await call(actor, "/" + job.id + "/scan", "POST")));
      }
      assert.equal(scanned.phase, "ready");
      return scanned;
    }
    const preview = await start(alice, payload);
    assert.equal(preview.version, 3);
    assert.equal(preview.sessionCount, 1);
    assert.equal(preview.scannedCount, 1);
    assert.equal(preview.messageCount, 3);
    assert.equal(preview.branchingCount, 1);
    assert.equal(await count("conversations"), 1);
    assert.equal(await count("ds_deepseek_source_messages"), 0);
    const encrypted = await db(database => database.prepare("SELECT ciphertext FROM ds_history_import_chunks WHERE job_id=?")
      .bind(preview.id).first("ciphertext"));
    assert.equal(typeof encrypted, "string");
    assert.equal(Buffer.from(encrypted, "base64").includes(Buffer.from("ordinary-fixture-session")), false);

    assert.equal((await call(bob, "/" + preview.id + "/items")).status, 404);
    assert.equal((await call(bob, "/" + preview.id + "/confirm", "POST", { sessionIds: null })).status, 404);
    assert.equal((await call(alice, "/" + preview.id + "/confirm", "POST", { sessionIds: ["forged-session"] })).status, 400);

    const tab = await login("task17-ordinary-alice");
    assert.equal(tab.userId, alice.userId);
    assert.notEqual(tab.accountContext, alice.accountContext);
    for (const result of await Promise.all([
      call(alice, "/" + preview.id + "/confirm", "POST", { sessionIds: null }),
      call(tab, "/" + preview.id + "/confirm", "POST", { sessionIds: [sessionId] }),
    ])) assert.equal((await data(result)).job.phase, "importing");
    assert.equal((await data(await call(tab, "/" + preview.id))).job.selectedCount, 1);
    const workers = await Promise.all([
      call(alice, "/" + preview.id + "/step", "POST"),
      call(tab, "/" + preview.id + "/step", "POST"),
    ]);
    assert.ok(workers.every(response => [200, 409].includes(response.status)));
    assert.ok(workers.some(response => response.status === 200));
    assert.equal((await data(await call(tab, "/" + preview.id + "/step", "POST"))).job.importedCount, 1);
    const { items: [imported] } = await data(await call(tab, "/" + preview.id + "/items"));
    assert.equal(imported.status, "imported");
    const native = "/" + imported.conversationId;
    assert.equal((await call(bob, native, "GET", undefined, {}, "/api/history")).status, 404);
    const detail = await data(await call(tab, native, "GET", undefined, {}, "/api/history"));
    assert.equal(detail.branches.length, 2);
    assert.equal(detail.conversation.pinned, true);
    const archive = await data(await call(tab, native + "/export?format=json", "GET", undefined, {}, "/api/history"));
    assert.equal(archive.messages.filter(row => row.role === "user").length, 1);
    assert.equal(archive.attempts.length, 2);
    assert.equal((await data(await call(tab, "?q=" + encodeURIComponent("历史词汇"), "GET", undefined, {}, "/api/history"))).items[0].id,
      imported.conversationId);
    const markdown = await call(tab, native + "/export?format=markdown", "GET", undefined, {}, "/api/history");
    assert.equal(markdown.status, 200);
    assert.match(await markdown.text(), /当前路径回复/u);
    assert.equal(await count("ds_generation_events"), 0);

    const duplicate = await start(tab, payload);
    assert.equal(duplicate.duplicates, 1);
    await data(await call(tab, "/" + duplicate.id + "/confirm", "POST", { sessionIds: null }));
    const skipped = await data(await call(tab, "/" + duplicate.id + "/step", "POST"));
    assert.equal(skipped.job.skippedCount, 1);
    assert.equal(await count("ds_deepseek_source_messages"), 3);
    const updated = await start(tab, source([...baseMessages, message(4, 2, "USER", "追加历史分支")], 4));
    await data(await call(tab, "/" + updated.id + "/confirm", "POST", { sessionIds: null }));
    assert.equal((await data(await call(tab, "/" + updated.id + "/step", "POST"))).job.importedCount, 1);
    assert.equal(await count("ds_deepseek_source_messages"), 4);
    assert.equal(await count("conversations"), 2);
    const current = await data(await call(tab, native, "GET", undefined, {}, "/api/history"));
    assert.equal(current.conversation.activeBranchId, detail.conversation.activeBranchId);

    const interrupted = Buffer.alloc(1024 * 1024 + 2, 0x5e);
    const { job: partial } = await data(await call(tab, "", "POST", { name: "broken.json", size: interrupted.length }), 201);
    await data(await call(tab, "/" + partial.id + "/chunks/0", "PUT", interrupted.subarray(0, partial.chunkBytes)));
    assert.equal((await data(await call(alice, "/" + partial.id))).job.nextChunk, 1);
    const changed = Buffer.alloc(partial.chunkBytes, 0x5f);
    assert.equal((await data(await call(alice, "/" + partial.id + "/chunks/0", "PUT", changed), 409)).error, "IMPORT_FILE_CHANGED");
    assert.equal((await data(await call(alice, "/" + partial.id + "/chunks/0", "PUT", interrupted.subarray(0, partial.chunkBytes))))
      .job.nextChunk, 1);
    await data(await call(alice, "/" + partial.id + "/chunks/1", "PUT", interrupted.subarray(partial.chunkBytes)));
    const rejected = await data(await call(alice, "/" + partial.id + "/scan", "POST"));
    assert.equal(rejected.job.phase, "failed");
    assert.equal(rejected.job.error, "INVALID_DEEPSEEK_ARCHIVE");
    assert.equal((await data(await call(alice, "/" + partial.id + "/cancel", "POST"))).job.phase, "cancelled");

    const longSourceId = "task38-import-long-session";
    const longMessages = Array.from({ length: 7 }, (_, index) =>
      message(index + 1, index || null, index % 2 ? "ASSISTANT" : "USER", "content" + "x".repeat(650_000) + ":tail-" + index));
    const largeJson = source(longMessages, longMessages.length, longSourceId);
    assert.ok(largeJson.length > 4 * 1024 * 1024);
    const longImport = await start(tab, largeJson);
    await data(await call(tab, "/" + longImport.id + "/confirm", "POST", { sessionIds: null }));
    assert.equal((await data(await call(tab, "/" + longImport.id + "/step", "POST"))).job.importedCount, 1);
    assert.equal(await db(database => database.prepare(`SELECT count(*) AS n
      FROM ds_deepseek_source_messages m JOIN ds_deepseek_source_sessions s ON s.conversation_id=m.conversation_id
      WHERE s.source_session_id=? AND length(m.original_json)>650000`).bind(longSourceId).first("n")), 7);

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwyljwHwAEhAJKBB9eGgAAAABJRU5ErkJggg==", "base64");
    const pictureCount = 49;
    async function photoArchive(sourceId) {
      const sessionPath = `chat_sessions/${sourceId}.json`;
      const files = Array.from({ length: pictureCount }, (_, index) => {
        const id = `fixture-${index + 1}`;
        return { id, file_name: `${id}.png`, file_size: png.length, is_image: true, inserted_at: ts,
          export_path: `chat_sessions/${sourceId}_files/${id}-original.png` };
      });
      const withPictures = message(1, null, "USER", "同一条消息的多张原件");
      withPictures.fragments.push({ type: "FILE", files });
      const time = new Date(ts);
      const zipEntry = (name, bytes) => ({ name, time, blob: new Blob([bytes]) });
      const index = [{ id: sourceId, export_path: sessionPath, title: "导入合成对话",
        pinned: true, inserted_at: ts, updated_at: ts, message_count: 1 }];
      const zipped = await buildArchive([
        zipEntry("manifest.json", JSON.stringify({ export_format_version: 3 })),
        zipEntry("chat_session_index.json", JSON.stringify(index)),
        zipEntry(sessionPath, source([withPictures], 1, sourceId)),
        ...files.map(file => zipEntry(file.export_path, png)),
      ], new AbortController().signal);
      return Buffer.from(await zipped.arrayBuffer());
    }
    const picturesId = "task38-import-many-originals";
    const pictures = await photoArchive(picturesId);
    const pictureScans = Math.ceil((pictureCount + 3) / 4);
    const originalStatus = state => db(database => database.prepare(`SELECT count(*) AS n FROM ds_history_originals
      WHERE user_id=? AND source_session_id=? AND state=?`).bind(alice.userId, picturesId, state).first("n"));
    const messageAttachments = async (sourceId, userId = alice.userId) => {
      const display = await db(database => database.prepare(`SELECT m.display_json AS display
        FROM ds_deepseek_source_messages m JOIN ds_deepseek_source_sessions s ON s.conversation_id=m.conversation_id
        WHERE s.user_id=? AND s.source_session_id=?`).bind(userId, sourceId).first("display"));
      return JSON.parse(display).attachments;
    };
    const photoImport = await start(tab, pictures, "photos.zip", pictureScans);
    assert.equal(photoImport.recoverableAttachments, pictureCount);
    assert.equal(photoImport.unrecoveredAttachments, 0);
    await data(await call(tab, "/" + photoImport.id + "/confirm", "POST", { sessionIds: null }));
    for (let index = 0; index < pictureCount; index++) {
      const { job } = await data(await call(tab, "/" + photoImport.id + "/step", "POST"));
      assert.equal(job.importedCount, 0);
      assert.equal(job.preparingAttachments, true);
      if (index === 16 || index === pictureCount - 1) assert.equal(await originalStatus("staged"), index + 1);
    }
    const { job: savedPictures } = await data(await call(tab, "/" + photoImport.id + "/step", "POST"));
    assert.equal(savedPictures.importedCount, 1);
    assert.equal(savedPictures.recoveredAttachments, pictureCount);
    assert.equal(await originalStatus("ready"), pictureCount);
    const savedFiles = await messageAttachments(picturesId);
    assert.equal(savedFiles.length, pictureCount);
    const download = "/attachments/" + savedFiles.at(-1).downloadId;
    assert.equal((await call(bob, download)).status, 404);
    const lastPicture = await call(tab, download);
    assert.equal(lastPicture.status, 200);
    assert.deepEqual(Buffer.from(await lastPicture.arrayBuffer()), png);

    await db(database => database.prepare("INSERT INTO ds_history_original_deletions(object_key,bytes) VALUES(?,?)")
      .bind("ds-history-original/v1/" + randomUUID(), originalSiteLimit - pictureCount * (png.length + 28)).run());
    const repeatedPictures = await start(tab, pictures, "photos.zip", pictureScans);
    assert.equal(repeatedPictures.recoverableAttachments, pictureCount);
    assert.equal(repeatedPictures.duplicates, 1);
    await data(await call(tab, "/" + repeatedPictures.id + "/confirm", "POST", { sessionIds: null }));
    assert.equal((await data(await call(tab, "/" + repeatedPictures.id + "/step", "POST"))).job.skippedCount, 1);
    assert.equal(await originalStatus("ready"), pictureCount);

    const exhaustedId = "task38-import-exhausted-originals";
    const exhausted = await start(bob, await photoArchive(exhaustedId), "exhausted.zip", pictureScans);
    assert.equal(exhausted.recoverableAttachments, 0);
    assert.equal(exhausted.unrecoveredAttachments, pictureCount);
    await data(await call(bob, "/" + exhausted.id + "/confirm", "POST", { sessionIds: null }));
    const { job: metadataOnly } = await data(await call(bob, "/" + exhausted.id + "/step", "POST"));
    assert.equal(metadataOnly.importedCount, 1);
    assert.equal(metadataOnly.recoveredAttachments, 0);
    assert.equal(metadataOnly.unrecoveredAttachments, pictureCount);
    const exhaustedFiles = await messageAttachments(exhaustedId, bob.userId);
    assert.equal(exhaustedFiles.length, pictureCount);
    assert.ok(exhaustedFiles.every(file => file.status === "unsupported" && file.reason === "storage_limit" && !file.downloadId));

    await db(async database => {
      await database.prepare("UPDATE ds_sessions SET revoked_at=unixepoch() WHERE user_id=?").bind(alice.userId).run();
      assert.deepEqual((await database.prepare("PRAGMA foreign_key_check").all()).results, []);
    });
    assert.equal((await call(tab)).status, 401);
    const fresh = await login("task17-ordinary-alice");
    assert.deepEqual(await data(await call(fresh, "/" + id + "/export?format=json", "GET", undefined, {}, "/api/history")), nativeBefore);

    const stopImportEnabled = cleanup.pop();
    await stopImportEnabled();
    origin = await startPages(cleanup, directory, statePath, "local", base => ({
      ...identity.bindings(base), DS_CHAT_HISTORY_ENABLED: "true", DS_CHAT_DISABLED: "true",
      DS_HISTORY_IMPORT_ENABLED: "false", DS_HISTORY_IMPORT_KEY: importKey,
    }));
    identity.register(origin);
    const paused = await login("task17-ordinary-alice");
    const held = await data(await call(paused, "", "POST", { name: "paused.json", size: 42 }), 501);
    assert.equal(held.error, "IMPORT_DISABLED");
    assert.deepEqual(await data(await call(paused, "/" + id + "/export?format=json", "GET", undefined, {}, "/api/history")), nativeBefore);
    assert.equal(await count("ds_deepseek_source_messages"), 13);
  });
