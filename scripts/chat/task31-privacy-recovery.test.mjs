import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { cp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { cookies, now, randomToken } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectMigrations } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";
import { temporaryDirectory } from "../db/test-database.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const site = "http://127.0.0.1:9131";
const library = "/api/chat/files/library";
const history = "/api/history/";
const erasurePath = "/api/internal/aeris-account-erasure/v1";
const digest = value => createHash("sha256").update(value).digest("hex");

test("closed Workerd D1/R2 restore replays recent erasure, sharing withdrawal and permanent item deletion", { timeout: 90_000 }, async t => {
  const cleanup = [];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); });
  const working = await temporaryDirectory({ after: fn => cleanup.push(fn) });
  const identity = await startProvider(cleanup);
  identity.register(site);
  const bindings = identity.bindings(site);
  const provider = bindings.AERIS_ISSUER + "/api/internal/ds-identity/v1";
  const erasureSecret = randomToken();
  const databaseId = randomUUID();
  const { outputFiles } = await build({
    stdin: { resolveDir: root, loader: "ts", contents:
      'import { onRequest } from "./functions/api/[[path]].ts";'
      + "export default {fetch(request,env,ctx){return onRequest({request,env,waitUntil:ctx.waitUntil.bind(ctx)});}};" },
    bundle: true, write: false, platform: "neutral", format: "esm", mainFields: ["module", "main"],
  });

  async function open(directory) {
    const worker = new Miniflare(convertV4MiniflareOptions({
      modules: true, script: outputFiles[0].text, compatibilityDate: "2026-11-18",
      d1Databases: { DB: databaseId }, resourcePersistencePath: directory,
      r2Buckets: { DS_CHAT_FILE_STAGING: "files" },
      bindings: {
        ...bindings, DS_ENV: "local", DS_ACCOUNT_ERASURE_SECRET: erasureSecret,
        DS_CHAT_HISTORY_ENABLED: "true", DS_HISTORY_RETRIEVAL_ENABLED: "true", DS_USER_MEMORY_ENABLED: "true",
        DS_CHAT_FILE_STAGING_KEY: stagingKey,
      },
      async outboundService(request) {
        assert.equal(request.url, provider, "the exercise must use its isolated identity fixture");
        return fetch(provider, { method: "POST", headers: request.headers, body: await request.text(), redirect: "error" });
      },
    }));
    const dispose = () => worker.dispose();
    cleanup.push(dispose);
    const stop = async () => {
      await dispose();
      cleanup.splice(cleanup.indexOf(dispose), 1);
    };
    const db = await worker.getD1Database("DB");
    const bucket = await worker.getR2Bucket("DS_CHAT_FILE_STAGING");
    return { worker, db, bucket, stop };
  }

  async function call(runtime, actor, path, method = "GET", body, expected = 200) {
    const binary = Buffer.isBuffer(body);
    const response = await runtime.worker.dispatchFetch(site + path, {
      method, redirect: "manual", headers: {
        Origin: site, "X-DS-CSRF": "1",
        ...(actor ? { Cookie: actor.cookie, "X-DS-Account-Context": actor.accountContext } : {}),
        ...(body === undefined ? {} : { "Content-Type": binary ? "application/octet-stream" : "application/json" }),
      }, body: binary || body === undefined ? body : JSON.stringify(body),
    });
    assert.equal(response.status, expected, method + " " + path);
    return response;
  }

  async function login(runtime, subject) {
    const reply = await call(runtime, null, "/api/auth/login", "POST", { username: subject, secret: fixturePassword });
    const session = { cookie: cookies(reply).find(value => value.startsWith("__Host-ds-session=")) };
    assert.ok(session.cookie);
    return { ...session, subject, ...await (await call(runtime, session, "/api/auth/session")).json() };
  }

  const migrate = async (db, names) => {
    for (const name of names) {
      const sql = await readFile(join(projectMigrations, name), "utf8");
      await db.batch([...unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)),
        db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name)]);
    }
  };

  async function archiveFile(runtime, actor, label) {
    const id = randomUUID();
    const path = library + "/" + id;
    const content = Buffer.from(label);
    await call(runtime, actor, library, "POST", { id, name: label + ".txt", bytes: content.length }, 201);
    await call(runtime, actor, path + "/chunks/0", "PUT", content, 204);
    await call(runtime, actor, path + "/commit", "POST");
    const objectKey = await runtime.db.prepare("SELECT object_key FROM ds_library_chunks WHERE file_id=?").bind(id).first("object_key");
    assert.ok(await runtime.bucket.head(objectKey));
    return { path, id, objectKey, label };
  }

  const stagingKey = randomToken();
  const current = join(working, "current");
  const snapshot = join(working, "older-isolated-copy");
  let live = await open(current);
  const names = await migrationNames(projectMigrations);
  const baselineEnd = names.indexOf("0072_ds_wallet_supplier_calls.sql") + 1;
  assert.equal(baselineEnd, 72);
  const baseline = names.slice(0, baselineEnd);
  const pending = names.slice(baselineEnd);
  assert.ok(pending.includes("0076_ds_account_erasure.sql"));
  await live.db.prepare("CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)").run();
  await migrate(live.db, baseline.slice(0, 70));
  const [erased, kept] = await Promise.all([
    login(live, "task31-restore-erased"), login(live, "task31-restore-kept"),
  ]);
  await live.db.prepare("INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,transaction_digest,"
    + "verification_digest,amount_micros,received_at,verified_at) VALUES('restore-ledger',?,'restore-order','alipay',?,?,?,30000,10,11)")
    .bind(erased.userId, digest("receiver"), digest("transfer"), digest("verified")).run();
  await migrate(live.db, baseline.slice(70));
  const [privateFile, deletedFile, retainedFile] = await Promise.all([
    archiveFile(live, erased, "erased-account-file"),
    archiveFile(live, kept, "same-account-deleted-file"),
    archiveFile(live, kept, "current-file"),
  ]);
  const erasedConversation = randomUUID();
  const deletedConversation = randomUUID();
  for (const [account, id, body] of [
    [erased, erasedConversation, "private account chat"],
    [kept, deletedConversation, "explicitly deleted chat"],
  ]) {
    const { conversation } = await (await call(live, account, "/api/history", "POST", { id, roleKey: "general" })).json();
    const messageId = randomUUID();
    await live.db.batch([
      live.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user',?)")
        .bind(messageId, id, body),
      live.db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)")
        .bind(conversation.activeBranchId, id, messageId),
    ]);
  }
  const [shared, removed] = [randomUUID(), randomUUID()];
  const profile = (id, content) => live.db.prepare("INSERT INTO ds_profile_memories"
    + "(id,user_id,content,content_fingerprint,category,source_type,role_ref,confidence,user_confirmed,authorized,sensitive,visibility,revision)"
    + " VALUES(?,?,?,?,'other','manual','writing','user_stated',1,1,0,'shared',1)")
    .bind(id, kept.userId, content, digest(content));
  await live.db.batch([
    profile(shared, "QuinceSharedAnchor"), profile(removed, "QuinceDeletedAnchor"),
    live.db.prepare("INSERT INTO memory_entries(id,user_id,scope,content) VALUES(?,?,'profile','erased profile fixture')")
      .bind(randomUUID(), erased.userId),
  ]);
  const search = async (runtime, value) => (await (await call(runtime, kept, history + "retrieval?roleRef=general&q=" + value)).json()).items;
  assert.ok((await search(live, "QuinceSharedAnchor")).some(record => record.id === "profile:" + shared));

  await live.stop();
  await cp(current, snapshot, { recursive: true });
  live = await open(current);
  await migrate(live.db, pending);
  const event = { id: randomBytes(16).toString("hex"), issuer: bindings.AERIS_ISSUER, subject: erased.subject,
    deletedAt: new Date().toISOString() };
  async function reconcileErasure(runtime) {
    const body = JSON.stringify(event);
    const timestamp = String(now());
    const signature = createHmac("sha256", erasureSecret)
      .update(["ds-account-erasure-v1", event.issuer, site, bindings.AERIS_CLIENT_ID, timestamp, body].join("\n"))
      .digest("base64url");
    const response = await runtime.worker.dispatchFetch(site + erasurePath, {
      method: "POST", headers: { "Content-Type": "application/json", "X-DS-Client": bindings.AERIS_CLIENT_ID,
        "X-DS-Time": timestamp, "X-DS-Proof": signature }, body,
    });
    assert.equal(response.status, 200, await response.text());
  }

  async function reconcileItemActions(runtime) {
    await call(runtime, kept, deletedFile.path, "DELETE", undefined, 204);
    const { conversation: deleted } = await (await call(runtime, kept, history + deletedConversation,
      "PATCH", { revision: 1, action: "delete" })).json();
    await call(runtime, kept, history + deletedConversation, "PATCH", { revision: deleted.revision, action: "purge" }, 204);
    await call(runtime, kept, "/api/memory/" + shared + "/visibility", "POST", { revision: 1, visibility: "private" });
    await call(runtime, kept, "/api/memory/" + removed, "DELETE", { revision: 1 });
  }

  async function inspectReconciled(runtime) {
    await call(runtime, erased, history + erasedConversation, "GET", undefined, 401);
    await call(runtime, kept, privateFile.path + "/download", "GET", undefined, 404);
    await call(runtime, kept, deletedFile.path + "/download", "GET", undefined, 404);
    await call(runtime, kept, history + deletedConversation, "GET", undefined, 404);
    assert.equal(await runtime.bucket.head(privateFile.objectKey), null);
    assert.equal(await runtime.bucket.head(deletedFile.objectKey), null);
    assert.equal(await (await call(runtime, kept, retainedFile.path + "/download")).text(), retainedFile.label);
    assert.ok(!(await search(runtime, "QuinceSharedAnchor")).some(record => record.id === "profile:" + shared));
    assert.ok(!(await search(runtime, "QuinceDeletedAnchor")).some(record => record.id === "profile:" + removed));
    const first = (sql, id, column) => runtime.db.prepare(sql).bind(id).first(column);
    assert.equal(await first("SELECT count(*) AS n FROM chat_messages WHERE conversation_id=?", erasedConversation, "n"), 0);
    assert.equal(await first("SELECT count(*) AS n FROM chat_messages WHERE conversation_id=?", deletedConversation, "n"), 0);
    assert.equal(await first("SELECT count(*) AS n FROM memory_entries WHERE user_id=?", erased.userId, "n"), 0);
    assert.equal(await first("SELECT count(*) AS n FROM ds_sessions WHERE user_id=?", erased.userId, "n"), 0);
    assert.equal(await first("SELECT count(*) AS n FROM chat_history_invalidations WHERE conversation_id=? AND kind='purge'", deletedConversation, "n"), 1);
    assert.equal(await first("SELECT count(*) AS n FROM ds_history_index_documents WHERE source_id=?", removed, "n"), 0);
    assert.equal(await first("SELECT visibility FROM ds_profile_memories WHERE id=?", shared, "visibility"), "private");
    assert.ok(await first("SELECT completed_at FROM ds_account_erasures WHERE id=?", event.id, "completed_at"));
    assert.equal(await first("SELECT amount_micros FROM ds_wallet_postings WHERE user_id=?", erased.userId, "amount_micros"), 30000);
    assert.deepEqual((await runtime.db.prepare("PRAGMA foreign_key_check").all()).results, []);
  }

  await reconcileErasure(live);
  await reconcileItemActions(live);
  await inspectReconciled(live);

  const restored = await open(snapshot);
  await migrate(restored.db, pending);
  // The private fixture proves what would resurface if this copy were served before reconciliation.
  const oldChat = await (await call(restored, erased, history + erasedConversation)).json();
  assert.ok(oldChat.messages.some(message => message.content === "private account chat"));
  assert.equal(await (await call(restored, erased, privateFile.path + "/download")).text(), privateFile.label);
  assert.equal(await (await call(restored, kept, deletedFile.path + "/download")).text(), deletedFile.label);
  assert.ok((await search(restored, "QuinceSharedAnchor")).some(record => record.id === "profile:" + shared));
  await reconcileErasure(restored);
  await reconcileItemActions(restored);
  await reconcileErasure(restored);
  await inspectReconciled(restored);
});
