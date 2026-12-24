import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { eligibilityTerms, formalEligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { cookies, now, randomToken, sessionCookie, sha256 } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectMigrations } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";
import { syntheticWalletFunding } from "../db/task27/funding-fixture.mjs";
import { development, heldOut } from "./task22-memory-evaluation.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const localOrigin = "http://127.0.0.1:9422";
const formalOrigin = "https://ds.thewyj.uk";
const formalIssuer = "https://thewyj.uk";
const formalClient = "ds-production-v1";
const path = "/api/memory/intelligent";
const model = "deepseek-flash";
const modelId = "954ee3a1-0634-4479-a2f1-50370eee5479";

async function fixture(t, { production = false, wallet = false } = {}) {
  const cleanup = [];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); });
  const origin = production ? formalOrigin : localOrigin;
  const identity = production ? null : await startProvider(cleanup);
  identity?.register(origin);
  const identityEnv = identity?.bindings(origin) ?? {
    DS_AERIS_SSO_ENABLED: "true", DS_AUTH_ORIGIN: formalOrigin, AERIS_ISSUER: formalIssuer,
    AERIS_CLIENT_ID: formalClient, AERIS_CLIENT_SECRET: "dsprod_v1_" + randomToken(),
    DS_TERMS_VERSION: formalEligibilityTerms.version,
  };
  const formalGrants = new Map();
  const issuer = identityEnv.AERIS_ISSUER + "/api/internal/ds-identity/v1";
  const master = randomToken();
  const { outputFiles } = await build({
    stdin: { contents: [
      'import { onRequest } from "./functions/api/[[path]].ts";',
      'import { syntheticTask22Runtime } from "./scripts/chat/task22-memory-mock.mjs";',
      'export default { async fetch(request, env, ctx) {',
      ' const headers = new Headers(request.headers);',
      ' headers.set("Host", new URL(request.url).host);',
      ' const off = headers.get("X-Task22-Test-Management-Off") === "1";',
      ' headers.delete("X-Task22-Test-Management-Off");',
      ' const overrides = off ? {DS_INTELLIGENT_MEMORY_ENABLED: "false"} : {};',
      ' let pending = 0;',
      ' const response = await onRequest({request: new Request(request, {headers}),',
      ' env: {...env, ...overrides, DS_INTELLIGENT_MEMORY_RUNTIME: syntheticTask22Runtime(env.DB)},',
      ' waitUntil(work) { pending++; ctx.waitUntil(work); }});',
      ' const result = new Response(response.body, response);',
      ' result.headers.set("X-Task22-Test-Wait-Until", String(pending));',
      ' return result; } };',
    ].join("\n"), resolveDir: root, loader: "ts" },
    platform: "neutral", format: "esm", mainFields: ["module", "main"], bundle: true, write: false,
  });
  let rawCalls = 0;
  let hiddenCalls = 0;
  let balanceCalls = 0;
  let balanceHook;
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
    bindings: { ...identityEnv, DS_ENV: production ? "production" : "local",
      ...(production ? { DS_CHAT_LEGACY_TRIAL_ENABLED: "true" } : {}),
      ...(wallet ? { DS_PLATFORM_USAGE_ONLY: "true", DS_CHAT_FREE_MODEL_ID: modelId, DS_WALLET_CHARGING_ENABLED: "true",
        DS_WALLET_AUTOMATIC_CHARGING_ENABLED: "true" } : {}),
      DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true",
      DS_INTELLIGENT_MEMORY_ENABLED: "true", DS_HISTORY_RETRIEVAL_ENABLED: "true", DS_USER_MEMORY_ENABLED: "true",
      DS_ROLE_MEMORY_ENABLED: "true", DS_CONVERSATION_MEMORY_ENABLED: "true",
      DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }) },
    outboundService: async request => {
      if (request.url === issuer) {
        if (!production) return fetch(issuer, { method: request.method, headers: new Headers(request.headers),
          body: await request.text(), redirect: "manual" });
        assert.equal(request.headers.get("X-DS-Client"), formalClient);
        const { op, grant } = await request.json();
        assert.equal(op, "introspect");
        const proof = formalGrants.get(grant);
        return Response.json(proof ? { active: true, iss: formalIssuer, aud: formalClient, sub: proof.subject,
          grant_id: grant, iat: proof.issuedAt, exp: proof.expiresAt } : { active: false });
      }
      if (wallet && request.url === "https://api.deepseek.com/user/balance") {
        assert.equal(request.method, "GET");
        balanceCalls++;
        const hook = balanceHook;
        balanceHook = undefined;
        await hook?.();
        return Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "100.00",
          granted_balance: "0.00", topped_up_balance: "100.00" }] });
      }
      assert.equal(request.url, "https://api.deepseek.com/chat/completions");
      const body = await request.json();
      if (wallet && body.stream === false) {
        assert.equal(body.model, model);
        assert.equal(body.thinking.type, "disabled");
        hiddenCalls++;
        return Response.json({ id: "task28-memory-wallet-" + hiddenCalls, model,
          choices: [{ finish_reason: "stop", message: { content: '{"type":"no_action"}' } }],
          usage: { prompt_tokens: 20, prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 13, completion_tokens: 3, total_tokens: 23 } });
      }
      assert.equal(body.stream, true, "independent simulation must use injected transport only");
      rawCalls++;
      const event = { id: "task22-chat-" + rawCalls, choices: [{ delta: { content: "Task 22 synthetic reply" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 10 } };
      return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    },
  }));
  cleanup.push(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  await db.prepare("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, "
    + "applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)").run();
  for (const name of await migrationNames(projectMigrations)) {
    const sql = unstable_splitSqlQuery(await readFile(join(projectMigrations, name), "utf8"));
    await db.batch([...sql.map(statement => db.prepare(statement)),
      db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name)]);
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", "deepseek", 1])));
  const encrypted = Buffer.concat([cipher.update("task22-synthetic-key", "utf8"), cipher.final(), cipher.getAuthTag()]);
  await db.batch([
    db.prepare("INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)"
      + " VALUES('deepseek','Task22 Synthetic','enabled',?,?,1,1,1,?,unixepoch())")
      .bind(encrypted.toString("base64url"), nonce.toString("base64url"), randomUUID()),
    db.prepare("INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,"
      + "input_token_limit,output_token_limit,context_window,chat_compatibility) VALUES(?,'deepseek',?,?,'all',0,?,?,16000,2048,20000,'text_chat')")
      .bind(modelId, model, model, randomToken(), randomUUID()),
  ]);
  function call(account, route, body, { managementOff = false, requestOrigin = origin } = {}) {
    return worker.dispatchFetch(requestOrigin + route, {
      method: body === undefined ? "GET" : "POST", redirect: "manual", body: JSON.stringify(body),
      headers: { Origin: requestOrigin, "X-DS-CSRF": "1",
        ...(managementOff ? { "X-Task22-Test-Management-Off": "1" } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(account?.cookie ? { Cookie: account.cookie.join("; ") } : {}),
        ...(account?.accountContext ? { "X-DS-Account-Context": account.accountContext } : {}) },
    });
  }
  async function data(result, expected = 200) {
    const response = await result;
    const body = await response.text();
    assert.equal(response.status, expected, body);
    return JSON.parse(body);
  }
  async function login(username, admin = false) {
    if (production) {
      const userId = randomUUID();
      const token = randomToken();
      const digest = sha256(token);
      const grant = randomToken();
      const email = username + "@example.test";
      const issuedAt = now() - 1;
      const expiresAt = issuedAt + 600;
      formalGrants.set(grant, { subject: username, issuedAt, expiresAt });
      await db.batch([
        db.prepare("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,'active',?,?)")
          .bind(userId, email, new Date().toISOString()),
        db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(formalIssuer, username, userId),
        db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
          .bind(digest, userId, formalIssuer, username, grant, issuedAt, expiresAt),
        db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
          .bind(userId, formalEligibilityTerms.version),
        db.prepare("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)")
          .bind(email, randomToken(), userId, userId),
      ]);
      return { userId, tokenDigest: digest, cookie: [sessionCookie + "=" + token], accountContext: sha256("ds-aeris-account-v1:" + digest) };
    }
    const response = await call(null, "/api/auth/login", { username, secret: fixturePassword });
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = cookies(response).filter(item => item.startsWith("__Host-ds-session="));
    const account = { ...await data(call({ cookie }, "/api/auth/session")), cookie };
    await db.batch([
      db.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
        .bind(username + "@example.test", new Date().toISOString(), account.userId),
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
        .bind(account.userId, eligibilityTerms.version),
      ...(admin ? [db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')").bind(account.userId)] : []),
    ]);
    const { context } = await data(call(account, "/api/account/eligibility"));
    assert.equal((await data(call(account, "/api/account/eligibility", { context }))).status, "READY");
    return account;
  }
  async function send(account, prompt, existingConversationId) {
    const { conversation } = existingConversationId
      ? await data(call(account, "/api/history/" + existingConversationId))
      : await data(call(account, "/api/history", { id: randomUUID(), roleRef: "general" }));
    await db.prepare("UPDATE ds_generation_events SET started_at=min(started_at,unixepoch()-61) WHERE user_id=?")
      .bind(account.userId).run();
    const id = randomUUID();
    const catalog = wallet ? await data(call(account, "/api/chat/models")) : null;
    const thinking = catalog ? { choice: catalog.usage.thinking, version: catalog.models.find(item => item.id === modelId).thinkingCapability.version } : undefined;
    const body = { requestId: id, modelId, persona: "general", history: { conversationId: conversation.id,
      branchId: conversation.activeBranchId, revision: conversation.revision, mode: "send", prompt }, ...(thinking ? { thinking } : {}) };
    const response = await call(account, "/api/chat", body);
    const stream = await response.text();
    assert.equal(response.status, 200, stream);
    const events = stream.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    assert.ok(events.some(event => event.type === "done"), stream);
    const { conversationId, branchId, messageId, revision: historyRevision } = events.find(event => event.type === "meta").history;
    return { source: { conversationId, branchId, messageId, historyRevision }, body,
      scheduled: Number(response.headers.get("X-Task22-Test-Wait-Until")) };
  }
  return { db, call, data, login, send, outbound: () => rawCalls, memoryCalls: () => hiddenCalls, balanceCalls: () => balanceCalls,
    onNextBalance(hook) { balanceHook = hook; } };
}

async function waitForTask(db, user, source) {
  let current;
  for (let attempt = 0; attempt < 80; attempt++) {
    current = await db.prepare("SELECT id,usage_event_id AS usageEventId,status,reason,settlement_id AS settlement "
      + "FROM ds_intelligent_memory_tasks WHERE account_id=? AND message_id=?").bind(user, source.messageId).first();
    if (current?.status === "completed") return current;
    await setTimeout(75);
  }
  assert.fail("Independent mock task did not complete: " + JSON.stringify(current));
}

async function waitForPosition(db, user, source, position) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const current = await db.prepare("SELECT through_position AS position FROM ds_memory_automation_cursors "
      + "WHERE user_id=? AND conversation_id=? AND branch_id=?").bind(user, source.conversationId, source.branchId).first("position");
    if (current === position) return;
    await setTimeout(60);
  }
  assert.fail("Incremental cursor did not reach position " + position);
}

test("Task 22 compiles real Pages chat and incremental memory operations with an isolated supplier and wallet", { timeout: 120_000 }, async t => {
  const { db, call, data, login, send, outbound } = await fixture(t);
  const owner = await login("task22-automation-owner", true);
  const peer = await login("task22-automation-peer");
  assert.equal((await data(call(null, path), 401)).error, "AUTHENTICATION_REQUIRED");
  const baseline = await data(call(owner, path));
  assert.equal(baseline.settings.autoExtract, false);
  assert.equal(baseline.settings.confirmNew, true);
  assert.equal(baseline.independentAvailable, true);
  await send(owner, "无授权时不自动提取。");
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_intelligent_memory_tasks").first("n"), 0);
  const { settings } = await data(call(owner, path + "/settings", {
    ...baseline.settings, autoExtract: true, layers: { profile: true, role: true, conversation: true },
  }));
  assert.equal(settings.revision, 1);
  assert.equal(Object.hasOwn(settings, "dailyBudgetMicros"), false);
  assert.equal(Object.hasOwn(settings, "periodBudgetMicros"), false);
  await data(call(owner, path + "/settings", { ...settings, revision: 0 }), 409);

  const expectedProposal = [];
  let continuation;
  for (const [cohort, labels] of [["development", development], ["held_out", heldOut]]) {
    const counts = { labels: labels.length, tp: 0, fp: 0, fn: 0, negative: 0, scopeErrors: 0, mockTasks: 0 };
    for (const row of labels) {
      const { source, body } = await send(owner, row.text);
      if (row.dispatch !== false) {
        const task = await waitForTask(db, owner.userId, source);
        assert.ok(task.settlement && task.usageEventId);
        counts.mockTasks++;
      } else {
        await data(call(owner, path + "/extract", { conversationId: source.conversationId }));
        assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_intelligent_memory_tasks WHERE message_id=?")
          .bind(source.messageId).first("n"), 0);
      }
      const current = await data(call(owner, path));
      const result = current.proposals.find(item => item.source.messageId === source.messageId);
      if (result && row.expected) {
        counts.tp++;
        if (result.operation.layer !== row.expected) counts.scopeErrors++;
        expectedProposal.push(result);
      } else if (result) counts.fp++;
      else if (row.expected) counts.fn++;
      else counts.negative++;
      if (row.id === "job-change") {
        continuation = source;
        const jobsBefore = current.tasks.length;
        await data(call(owner, path + "/sources", { source }));
        assert.equal((await data(call(owner, path))).tasks.length, jobsBefore, "same standalone suggestion task replay");
        assert.equal((await data(call(owner, "/api/chat", body))).duplicate, true);
      }
    }
    t.diagnostic(JSON.stringify({ cohort, synthetic: true, ...counts,
      extractionPrecision: counts.tp / (counts.tp + counts.fp), extractionRecall: counts.tp / (counts.tp + counts.fn) }));
    assert.equal(counts.fp + counts.fn + counts.scopeErrors, 0, cohort);
  }
  assert.equal(outbound(), development.length + heldOut.length + 1, "chat replay or memory work made an extra upstream call");
  await waitForPosition(db, owner.userId, continuation, 1);
  const { source: skipped } = await send(owner, "你还记得我的记忆吗？", continuation.conversationId);
  await waitForPosition(db, owner.userId, skipped, 2);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_intelligent_memory_tasks WHERE message_id=?")
    .bind(skipped.messageId).first("n"), 0, "a recall question cannot create an extraction job");
  const { source: continued } = await send(owner, "我长期使用西班牙语练习写作。", continuation.conversationId);
  await waitForTask(db, owner.userId, continued);
  await waitForPosition(db, owner.userId, continued, 3);
  assert.deepEqual(await data(call(owner, path + "/extract", { conversationId: continuation.conversationId })),
    { processed: 0, state: "completed" });
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_intelligent_memory_tasks WHERE account_id=? AND conversation_id=?")
    .bind(owner.userId, continuation.conversationId).first("n"), 2);
  const untouched = await db.prepare("SELECT (SELECT count(*) FROM ds_profile_memories) AS profile,"
    + "(SELECT count(*) FROM ds_role_memories) AS role,(SELECT count(*) FROM ds_conversation_memories) AS conversation").first();
  assert.deepEqual(untouched, { profile: 0, role: 0, conversation: 0 });
  assert.deepEqual((await data(call(peer, path))).proposals, []);
  const first = expectedProposal.find(item => item.operation.layer === "profile");
  await data(call(peer, path + "/suggestions/" + first.id, { version: first.version, action: "accept" }), 404);
  const applied = await data(call(owner, path + "/suggestions/" + first.id, { version: first.version, action: "accept" }));
  assert.equal(applied.status, "applied");
  assert.equal(applied.change.independentCost, true);
  const undone = await data(call(owner, path + "/revisions/" + applied.change.id + "/undo", {}));
  assert.equal(undone.status, "undone");

  const peerOverview = await data(call(peer, path));
  assert.deepEqual(peerOverview.tasks, [], "a member cannot read another account's task receipts");
  await data(call(peer, path + "/settings", {
    ...peerOverview.settings, autoExtract: true, layers: { profile: true, role: false, conversation: false },
    dailyBudgetMicros: 0, periodBudgetMicros: 0,
  }));
  const { source: peerSource } = await send(peer, "我平时用蓝色做长期笔记。");
  const peerTask = await waitForTask(db, peer.userId, peerSource);
  const stored = await db.prepare("SELECT quote_json AS quote,measured_json AS measured FROM ds_intelligent_memory_tasks WHERE id=?")
    .bind(peerTask.id).first();
  assert.ok(JSON.parse(stored.quote).meters.some(({ quote }) => quote.officialMinorUnitsPerUnit));
  assert.ok(JSON.parse(stored.measured).supplierCost.supplierRequestId);
  const visible = await data(call(peer, path));
  assert.equal(visible.tasks.length, 1);
  const [visibleTask] = visible.tasks;
  assert.deepEqual(visibleTask, {
    id: peerTask.id, kind: "extract", modelId: model, status: "completed", createdAt: visibleTask.createdAt, errorCode: peerTask.reason,
  });
  assert.ok(Number.isFinite(Date.parse(visibleTask.createdAt)));
  assert.doesNotMatch(JSON.stringify(visible), /officialRateId|officialMinorUnitsPerUnit|supplierCost|supplierRequestId|task22-fixture-rate-/u);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM pragma_foreign_key_check").first("n"), 0);
});

test("formal memory management is opt-in while independent execution stays unavailable with an injected runtime", {
  timeout: 45_000,
}, async t => {
  const { db, call, data, login, send, outbound } = await fixture(t, { production: true });
  const owner = await login("task22-formal-memory");
  assert.deepEqual(await data(call(owner, path, undefined, { managementOff: true }), 404),
    { error: "INTELLIGENT_MEMORY_DISABLED" });
  assert.deepEqual(await data(call(owner, path, undefined, {
    requestOrigin: "https://preview-05.example.invalid",
  }), 404), { error: "NOT_FOUND" });
  assert.deepEqual(await data(call(null, path), 401), { error: "AUTHENTICATION_REQUIRED" });
  const managed = await data(call(owner, path));
  const catalog = await data(call(owner, "/api/chat/models"));
  assert.deepEqual(catalog.usage, { mode: "legacy" });
  assert.ok(catalog.models.some(item => item.id === modelId && item.externalId === model));
  assert.doesNotMatch(JSON.stringify({ catalog, managed }),
    /openAIPublishedPrice|officialRateId|officialMinorUnitsPerUnit|supplierCost|grossMargin|confirmedUpstreamUsageMicros/u);
  assert.equal(managed.independentAvailable, false);
  assert.equal(managed.settings.autoExtract, false);
  assert.equal(managed.settings.autoUpdate, false);
  assert.equal(Object.hasOwn(managed.settings, "dailyBudgetMicros"), false);
  assert.deepEqual(managed.tasks, []);
  const { settings } = await data(call(owner, path + "/settings", {
    ...managed.settings, autoExtract: true, autoUpdate: true, layers: { profile: true, role: true, conversation: true },
  }));
  assert.equal(settings.revision, 1);
  const paused = await data(call(owner, path));
  assert.equal(paused.settings.autoExtract, true);
  assert.equal(paused.independentAvailable, false, "Saved consent must not enable formal processing");
  const { source, scheduled } = await send(owner, "我长期使用西班牙语练习写作。");
  assert.equal(scheduled, 1, "Only the existing chat generation is scheduled");
  assert.deepEqual(await data(call(owner, path + "/sources", { source })), { state: "authorization_required" });
  assert.deepEqual(await data(call(owner, path + "/extract", { conversationId: source.conversationId })),
    { processed: 0, state: "authorization_required" });
  assert.equal(outbound(), 1, "The only upstream generation was the mocked chat");
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_intelligent_memory_tasks").first("n"), 0);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_intelligent_memory_proposals").first("n"), 0);

  const id = "a".repeat(64);
  await db.prepare("INSERT INTO ds_intelligent_memory_tasks(id,account_id,usage_event_id,task,provider,model,"
    + "conversation_id,branch_id,message_id,source_revision,created_at,updated_at)"
    + " VALUES(?,?,?,'extract','deepseek',?,?,?,?,?,unixepoch()*1000,unixepoch()*1000)")
    .bind(id, owner.userId, "memory:" + id, model, source.conversationId, source.branchId, source.messageId,
      source.historyRevision).run();
  assert.deepEqual(await data(call(owner, path + "/tasks/" + id + "/cancel", {}), 404),
    { error: "MEMORY_TASK_UNAVAILABLE" });
  assert.equal(await db.prepare("SELECT status FROM ds_intelligent_memory_tasks WHERE id=?").bind(id).first("status"), "pending");
});

test("formal memory routes charge verified usage once and fence revoked automatic spending", { timeout: 90_000 }, async t => {
  const { db, call, data, login, send, memoryCalls, balanceCalls, onNextBalance } = await fixture(t, { production: true, wallet: true });
  const owner = await login("task28-memory-owner");
  const peer = await login("task28-memory-peer");
  const baseline = await data(call(owner, path));
  const disabled = await data(call(owner, path + "/settings", { ...baseline.settings, autoExtract: false, autoUpdate: false }));
  const { source } = await send(owner, "我长期使用西班牙语练习写作。");
  const { source: later } = await send(owner, "我喜欢每周写一份练习笔记。");
  const { outputFiles } = await build({
    stdin: { resolveDir: root, loader: "ts", contents: [
      'export * from "./server/ds-wallet/orders";',
      'export * from "./server/ds-pricing/store";',
      'export { deepSeekChatPriceMeter } from "./server/ds-pricing/deepseek";',
    ].join("\n") },
    bundle: true, format: "esm", platform: "neutral", write: false,
  });
  const billing = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const fund = await syntheticWalletFunding(db, billing);
  assert.equal((await fund(owner, "task28-memory-funding", 100, "wechat_pay"))?.status, "confirmed");
  const checkedAt = Date.now();
  const dayStart = billing.beijingPricingDay(checkedAt);
  assert.deepEqual(await billing.publishPriceObservation(db, { checkedAt, dayStart, state: "verified", snapshotSha256: "a".repeat(64),
    tariffs: ["cached_input", "uncached_input", "output"].map(name => ({ meter: billing.deepSeekChatPriceMeter(model, name),
      rates: [{ id: "task28-memory-synthetic", basis: "list", priceForUnits: "1000000",
        priceMinorUnits: { numerator: "100", denominator: "1" } }],
    })) }), { recorded: true, changedScopes: 3 });
  const freeMonth = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit" }).format(new Date());
  await db.prepare(`INSERT INTO ds_unbilled_usage
    (id,account_id,operation_key,activity,provider,created_at,state,token_hold,tokens,free_month,free_user_key)
    VALUES(?,?,?,'memory','deepseek',?,'settled',1000000,1000000,?,?)`)
    .bind(randomUUID(), owner.userId, randomUUID(), checkedAt, freeMonth, "ds-user-v1:" + owner.userId).run();
  await data(call(owner, path + "/settings", { ...disabled.settings, autoExtract: true,
    layers: { profile: true, role: false, conversation: false } }));
  const spending = (revision, automatic) => data(call(owner, "/api/account/wallet/spending", {
    revision, enabled: true, automatic, budgetMicros: "100000",
  }));
  assert.equal((await spending(0, false)).automatic, false);
  assert.deepEqual(await data(call(owner, path + "/sources", { source })), { state: "authorization_required" });
  assert.deepEqual(await data(call(peer, path + "/sources", { source }), 409), { error: "MEMORY_SOURCE_UNAVAILABLE" });
  assert.equal(memoryCalls(), 0);
  assert.equal(balanceCalls(), 0);

  const originalTask = await db.prepare("SELECT id,source_revision,usage_event_id FROM ds_intelligent_memory_tasks WHERE message_id=?")
    .bind(source.messageId).first();
  const appendedId = randomUUID();
  await db.batch([
    db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user','这是接在原消息后的一条普通对话。')")
      .bind(appendedId, source.conversationId),
    db.prepare(`INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position)
      SELECT ?1,?2,?3,max(position)+1 FROM chat_history_branch_messages WHERE branch_id=?1`)
      .bind(source.branchId, source.conversationId, appendedId),
    db.prepare("UPDATE conversations SET revision=revision+1 WHERE id=?").bind(source.conversationId),
  ]);
  const historyRevision = await db.prepare("SELECT revision FROM conversations WHERE id=?").bind(source.conversationId).first("revision");
  const refreshed = { ...source, historyRevision };
  assert.ok(refreshed.historyRevision > originalTask.source_revision);
  assert.equal((await spending(1, true)).automatic, true);
  const paid = await data(call(owner, path + "/sources", { source: refreshed }));
  const paidEvidence = await db.prepare(`SELECT t.status,t.reason,c.status AS supplier_status,c.evidence_state,c.raw_usage_json,c.meters_json,
    h.state AS hold_state,s.state AS sale_state,s.reason AS sale_reason FROM ds_intelligent_memory_tasks t
    LEFT JOIN ds_supplier_calls c ON c.source_id=t.usage_event_id LEFT JOIN ds_wallet_holds h ON h.id=c.reservation_id
    LEFT JOIN ds_call_sales s ON s.call_id=c.id WHERE t.account_id=? AND t.message_id=?`).bind(owner.userId, source.messageId).first();
  assert.equal(paid.state, "completed", JSON.stringify({ paidEvidence, hiddenCalls: memoryCalls() }));
  assert.equal((await data(call(owner, path + "/sources", { source: refreshed }))).state, "completed");
  assert.deepEqual(await db.prepare("SELECT id,source_revision,usage_event_id FROM ds_intelligent_memory_tasks WHERE message_id=?")
    .bind(source.messageId).all().then(row => row.results), [{ ...originalTask, source_revision: refreshed.historyRevision }]);
  assert.equal(memoryCalls(), 1);
  assert.equal(balanceCalls(), 1);
  const billed = await db.prepare(`SELECT c.account_id,c.activity,c.funding,c.token_total,c.supplier_request_id,h.state,s.charged_micros
    FROM ds_intelligent_memory_tasks t JOIN ds_supplier_calls c ON c.source_id=t.usage_event_id
    JOIN ds_wallet_holds h ON h.id=c.reservation_id JOIN ds_wallet_call_settlements s ON s.hold_id=h.id
    WHERE t.account_id=? AND t.message_id=?`).bind(owner.userId, source.messageId).first();
  assert.deepEqual(billed, { account_id: owner.userId, activity: "interpret", funding: "account_funded", token_total: 23,
    supplier_request_id: "task28-memory-wallet-1", state: "settled", charged_micros: 46 });

  onNextBalance(() => db.prepare("UPDATE ds_wallet_spending_consent SET revision=3,automatic=0 WHERE user_id=?")
    .bind(owner.userId).run());
  assert.deepEqual(await data(call(owner, path + "/sources", { source: later })), { state: "authorization_required" });
  assert.deepEqual(await data(call(owner, path + "/sources", { source: later })), { state: "authorization_required" });
  assert.equal(memoryCalls(), 1);
  assert.equal(balanceCalls(), 2);
  assert.deepEqual(await db.prepare("SELECT count(*) AS calls FROM ds_wallet_holds WHERE user_id=? AND activity='supplier_call'")
    .bind(owner.userId).first(), { calls: 1 });
});
