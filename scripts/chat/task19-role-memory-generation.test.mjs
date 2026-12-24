import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { cookies, now, randomToken } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectMigrations } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";
import { verifyConversationMemory } from "./task20-conversation-memory-flow.mjs";
import { verifyHistoryRetrievalUsage } from "./task21-history-retrieval-model-flow.mjs";
import { task36FlashTransport, task36LocalReply, verifyTask36Model } from "./task36-model-flow.mjs";

import { verifyTask37Companion } from "./task37-companion-model-flow.mjs";

const origin = "http://127.0.0.1:9123";
const root = fileURLToPath(new URL("../../", import.meta.url));
const organization = "org-task19synthetic";
const project = "proj_task19synthetic";
const providers = {
  deepseek: { model: "deepseek-flash", key: "task19-synthetic-deepseek",
    endpoint: "https://api.deepseek.com/chat/completions" },
  google: { model: "gemini-3.1-flash-lite", key: "task19-synthetic-gemini",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:streamGenerateContent?alt=sse" },
  openai: { model: "gpt-6-luna", key: "task19-synthetic-openai",
    endpoint: "https://api.openai.com/v1/responses" },
};
const profileMarker = "DS 提供的用户画像数据（仅作背景）：\n";
const roleMarker = "DS 提供的角色专属记忆（仅作背景）：\n";
const inputTokens = 40;
const outputTokens = 12;
const fixtureAnswer = "Task 19 synthetic reply";
const frame = event => "data: " + (typeof event === "string" ? event : JSON.stringify(event)) + "\n\n";

async function bundle(contents, platform = "neutral", resolveDir = root) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir, loader: "ts" },
    bundle: true, write: false, platform, format: "esm", mainFields: ["module", "main"], nodePaths: [join(root, "node_modules")],
  });
  return outputFiles[0];
}

async function mockSupplier(request, dispatched, local = false, live) {
  const match = Object.entries(providers).find(([, fixture]) => fixture.endpoint === request.url);
  assert.ok(match, "unexpected outbound host in isolated Task 19 fixture");
  const [provider, fixture] = match;
  assert.equal(request.method, "POST");
  const body = await request.json();
  const id = "task19-" + provider + "-" + (dispatched.length + 1);
  const headers = { "Content-Type": "text/event-stream" };
  const credential = request.headers.get(provider === "google" ? "x-goog-api-key" : "authorization");
  assert.equal(credential, provider === "google" ? fixture.key : "Bearer " + fixture.key);

  let events;
  let turns;
  if (provider === "google") {
    assert.equal(body.contents.at(-1).role, "user");
    turns = [body.systemInstruction.parts[0].text, ...body.contents.flatMap(item => item.parts.map(part => part.text))];
    events = [{ responseId: id, candidates: [{ content: { parts: [{ text: fixtureAnswer }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: inputTokens, candidatesTokenCount: outputTokens } }];
  } else if (provider === "openai") {
    assert.equal(body.model, fixture.model);
    assert.equal(body.input[0].role, "developer");
    assert.equal(body.input.at(-1).role, "user");
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(body.previous_response_id, undefined);
    assert.equal(request.headers.get("openai-organization"), organization);
    assert.equal(request.headers.get("openai-project"), project);
    turns = body.input.map(item => item.content);
    headers["x-request-id"] = id;
    events = [
      { type: "response.output_text.delta", delta: fixtureAnswer },
      { type: "response.completed", response: { id: "resp_" + id, status: "completed", service_tier: "default",
        usage: { input_tokens: inputTokens, output_tokens: outputTokens,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0,
            cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 } } } } },
    ];
  } else {
    assert.equal(body.model, fixture.model);
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages.at(-1).role, "user");
    turns = body.messages.map(item => item.content);
    if (local && live) {
      const receipt = await live(body);
      dispatched.push({ provider, id, turns, actual: receipt.actual });
      return receipt.response;
    }
    const actual = local ? await task36LocalReply(body.messages) : null;
    const usage = { prompt_tokens: actual?.promptTokens ?? inputTokens, completion_tokens: actual?.answerTokens ?? outputTokens };
    events = [{ id, choices: [{ delta: { content: actual?.answer ?? fixtureAnswer }, finish_reason: "stop" }], usage }, "[DONE]"];
    dispatched.push({ provider, id, turns, roles: body.messages.map(item => item.role), tools: body.tools, actual });
    return new Response(events.map(frame).join(""), { headers });
  }
  dispatched.push({ provider, id, turns, tools: body.tools });
  return new Response(events.map(frame).join(""), { headers });
}

function seedModel(db, master, provider, fixture) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", provider, 1])));
  const ciphertext = Buffer.concat([cipher.update(fixture.key, "utf8"), cipher.final(), cipher.getAuthTag()]);
  const openAI = provider === "openai";
  return [
    db.prepare("INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,"
      + "credential_revision,revision,operation_id,discovered_at) VALUES(?,'Task 19 synthetic','enabled',?,?,1,1,1,?,unixepoch())")
      .bind(provider, ciphertext.toString("base64url"), nonce.toString("base64url"), randomUUID()),
    db.prepare("INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,"
      + "input_token_limit,output_token_limit,context_window,verified_at,verified_credential_revision,chat_compatibility)"
      + " VALUES(?,?,?,?,?,0,?,?,?,?,?,?,?,?)")
      .bind(fixture.id, provider, fixture.model, fixture.model, openAI ? "admins" : "all", randomToken(), randomUUID(),
        780_000, 32_768, 1_050_000, openAI ? now() : null, openAI ? 1 : null, "text_chat"),
  ];
}

test("Compiled Pages isolates role and conversation memory and attributes each mock dispatch once", {
  timeout: process.env.DS_TASK36_REAL_MODEL || process.env.DS_TASK36_LIVE_FLASH || process.env.DS_TASK37_LIVE_FLASH === "1" ? 660_000 : 150_000,
}, async t => {
  const cleanup = [];
  t.after(async () => {
    for (const stop of cleanup.reverse()) await stop();
  });
  const [identity, application, billing] = await Promise.all([
    startProvider(cleanup),
    bundle('import { onRequest } from "./functions/api/[[path]].ts";'
      + "export default { fetch(request, env, ctx) { return onRequest({ request, env, waitUntil: ctx.waitUntil.bind(ctx) }); } };",
    "neutral", process.env.DS_TASK36_BASELINE_SOURCE || root),
    bundle('export { authorizeMemoryModelWork } from "./server/ds-memory/model-cost";', "node"),
  ]);
  const { authorizeMemoryModelWork } = await import(
    "data:text/javascript;base64," + Buffer.from(billing.contents).toString("base64"));
  identity.register(origin);
  const identityEnv = identity.bindings(origin);
  const identityEndpoint = identityEnv.AERIS_ISSUER + "/api/internal/ds-identity/v1";
  const master = randomToken();
  const dispatched = [];
  let modelEvaluation = false;
  let live;
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: application.text, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
    bindings: { ...identityEnv, DS_ENV: "local", DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true",
      DS_ROLE_MEMORY_ENABLED: "true", DS_CONVERSATION_MEMORY_ENABLED: "true", DS_USER_MEMORY_ENABLED: "true", DS_OPENAI_GENERATION_ENABLED: "true",
      DS_HISTORY_RETRIEVAL_ENABLED: "true",
      DS_CHAT_WEB_TOOLS_ENABLED: "true", DS_CHAT_WEB_MODELS: "deepseek-flash",
      DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }) },
    outboundService: async request => request.url === identityEndpoint
      ? fetch(identityEndpoint, { method: request.method, headers: new Headers(request.headers),
        body: await request.text(), redirect: "manual" })
      : mockSupplier(request, dispatched, modelEvaluation, live),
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

  function call(account, path, method = "GET", body, admin = false) {
    return worker.dispatchFetch(origin + path, {
      method, redirect: "manual", body: JSON.stringify(body),
      headers: { Origin: origin, "X-DS-CSRF": "1",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(account?.cookie ? { Cookie: account.cookie.join("; ") } : {}),
        ...(account?.accountContext ? { "X-DS-Account-Context": account.accountContext } : {}),
        ...(admin ? { "X-DS-Admin-Context": account.adminContext } : {}) },
    });
  }
  async function data(result, expected = 200) {
    const response = await result;
    const text = await response.text();
    assert.equal(response.status, expected, text);
    return JSON.parse(text);
  }
  async function login(name, admin = false) {
    const response = await call(null, "/api/auth/login", "POST", { username: name, secret: fixturePassword });
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = cookies(response).filter(item => item.startsWith("__Host-ds-session="));
    assert.equal(cookie.length, 1);
    const account = { ...await data(call({ cookie }, "/api/auth/session")), cookie };
    await db.batch([
      db.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
        .bind(name + "@example.test", new Date().toISOString(), account.userId),
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
        .bind(account.userId, eligibilityTerms.version),
      ...admin ? [db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')").bind(account.userId)] : [],
    ]);
    const { context } = await data(call(account, "/api/account/eligibility"));
    assert.equal((await data(call(account, "/api/account/eligibility", "POST", { context }))).status, "READY");
    if (admin) {
      const session = await data(call({ cookie }, "/api/admin/session"));
      assert.equal(session.role, "super_admin");
      assert.equal(typeof session.context, "string");
      account.adminContext = session.context;
    }
    return account;
  }

  const owner = await login("task19-generation-owner", true);
  const peer = await login("task19-generation-peer");
  const models = Object.fromEntries(Object.entries(providers).map(([name, fixture]) => [name, { ...fixture, id: randomUUID() }]));
  await db.batch(Object.entries(models).flatMap(([provider, fixture]) => seedModel(db, master, provider, fixture)));
  if (process.env.DS_TASK37_COMPANION_EVAL === "1" || process.env.DS_TASK37_LIVE_FLASH === "1") {
    if (process.env.DS_TASK37_LIVE_FLASH === "1") live = await task36FlashTransport({ enabled: true });
    modelEvaluation = Boolean(live);
    await verifyTask37Companion(t, { db, login, call, data, dispatched, modelId: models.deepseek.id, live: Boolean(live) });
    return;
  }
  const budget = "/api/admin/models/openai/budget";
  const time = now();
  const priceVersion = "synthetic-role-memory-v1";
  await data(call(owner, budget, "POST", { action: "publish_price", externalModelId: models.openai.model, version: priceVersion,
    inputMicrosPerMillion: 100_000, cachedInputMicrosPerMillion: 10_000, cacheWriteMicrosPerMillion: 125_000,
    outputMicrosPerMillion: 500_000, contextTokens: 1_050_000, maxOutputTokens: 128_000,
    sourceUrl: "https://developers.openai.com/api/docs/pricing", verifiedAt: time }, true));
  await data(call(owner, budget, "POST", { action: "save_period", organizationId: organization, projectId: project,
    startsAt: time - 3600, endsAt: time + 3600, grantedMicros: 100_000_000, confirmedUpstreamUsageMicros: 0,
    balanceVerifiedAt: time, monthlyBudgetMicros: 90_000_000, dailyBudgetMicros: 5_000_000,
    requestLimitMicros: 500_000, maxConcurrent: 2, enabled: true, manualConfirmation: true }, true));

  const rolePath = role => "/api/roles/" + role.id + "/memory";
  const createRole = async (account, name) => (await data(call(account, "/api/roles", "POST",
    { requestId: randomUUID(), name, personality: "thoughtful" }), 201)).role;
  const conversation = async (account, roleRef) => (await data(call(account, "/api/history", "POST",
    { id: randomUUID(), roleRef }))).conversation;
  const role = await createRole(owner, "Same-name Role Fixture");
  const sameName = await createRole(owner, role.name);
  const differentName = await createRole(owner, "Other Role Fixture");
  const peerRole = await createRole(peer, role.name);
  assert.equal(new Set([role.id, sameName.id, differentName.id, peerRole.id]).size, 4);
  const original = await conversation(owner, role.id);
  const fresh = await conversation(owner, role.id);
  assert.notEqual(fresh.id, original.id);
  const initial = await data(call(owner, rolePath(role)));
  assert.equal(initial.settings.enabled, false);
  assert.deepEqual(initial.memories, []);
  const command = await data(call(owner, "/api/memory/chat", "POST", {
    text: "记住我们约定每周讨论一次这个项目。", roleRef: role.id, conversationId: original.id,
    branchId: original.activeBranchId,
  }));
  assert.equal(command.status, "created");
  assert.equal(command.scope, "role");
  const saved = await data(call(owner, rolePath(role)));
  assert.equal(saved.memories.length, 1);
  const [agreement] = saved.memories;
  assert.match(agreement.content, /每周讨论一次这个项目/u);
  assert.deepEqual(agreement.source, {
    conversationId: original.id, branchId: original.activeBranchId, messageId: null,
  });
  assert.equal(agreement.roleVersion, role.version);
  await data(call(owner, rolePath(role) + "/settings", "PATCH", { enabled: true, revision: saved.settings.revision }));
  await data(call(peer, rolePath(role)), 404);
  await data(call(peer, rolePath(role), "POST", { content: "Cross-account synthetic marker" }), 404);

  const duplicateFact = "Task19 synthetic shared preference";
  const roleDuplicateFact = "TASK19 synthetic  shared preference";
  const profileOnly = "Task18 authorized profile fixture";
  const sourceProfile = "我偏好使用 DS18_SOURCE_ONLY";
  for (const content of [duplicateFact, profileOnly]) {
    const record = (await data(call(owner, "/api/memory", "POST", { content }), 201)).memory;
    await data(call(owner, "/api/memory/" + record.id + "/visibility", "POST",
      { revision: record.revision, visibility: "shared", confirmed: true }));
  }
  assert.equal((await data(call(owner, "/api/memory/chat", "POST", {
    text: "记住" + sourceProfile + "。", roleRef: role.id, conversationId: original.id,
  }))).status, "created");
  const profile = await data(call(owner, "/api/memory"));
  assert.equal(profile.memories.find(memory => memory.content === sourceProfile)?.visibility, "private");
  assert.deepEqual((await data(call(owner, rolePath(role)))).memories.map(memory => memory.id), [agreement.id]);
  await data(call(owner, "/api/memory/settings", "PATCH", { enabled: true, revision: profile.settings.revision }));
  const duplicateEventAt = "2026-11-24T05:00:00.000Z";
  await data(call(owner, rolePath(role), "POST", { content: roleDuplicateFact, eventAt: duplicateEventAt }), 201);
  const timeline = (await data(call(owner, rolePath(role), "POST", {
    content: "Task19 synthetic first project meeting", category: "event", eventAt: "2026-11-25T09:30:00+08:00",
    source: { conversationId: original.id, branchId: original.activeBranchId, messageId: null },
  }), 201)).memory;
  assert.equal(timeline.eventAt, "2026-11-25T01:30:00.000Z");
  const dated = [timeline.content, timeline.eventAt];
  const excludedFact = "Task19 other role only";
  const peerFact = "Task19 peer-account role memory";
  const sameNameProbe = await data(call(owner, rolePath(sameName)));
  await data(call(owner, rolePath(sameName) + "/settings", "PATCH",
    { enabled: true, revision: sameNameProbe.settings.revision }));
  await data(call(owner, rolePath(sameName), "POST", { content: excludedFact }), 201);
  const differentNameProbe = await data(call(owner, rolePath(differentName)));
  await data(call(owner, rolePath(differentName) + "/settings", "PATCH",
    { enabled: true, revision: differentNameProbe.settings.revision }));
  const peerRoleProbe = await data(call(peer, rolePath(peerRole)));
  await data(call(peer, rolePath(peerRole) + "/settings", "PATCH",
    { enabled: true, revision: peerRoleProbe.settings.revision }));
  await data(call(peer, rolePath(peerRole), "POST", { content: peerFact }), 201);
  const plan = (await data(call(owner, rolePath(role), "POST", { content: "这个计划" }), 201)).memory;
  const forgetting = { text: "忘掉我们之前讨论的这个计划。", roleRef: role.id,
    conversationId: original.id, branchId: original.activeBranchId };
  assert.equal((await data(call(owner, "/api/memory/chat", "POST", { ...forgetting, scope: "profile" }), 400)).error,
    "INVALID_REQUEST");
  assert.ok((await data(call(owner, rolePath(role)))).memories.some(memory => memory.id === plan.id));
  assert.deepEqual(await data(call(owner, "/api/memory/chat", "POST", forgetting)), { status: "deleted", scope: "role" });
  assert.ok(!(await data(call(owner, rolePath(role)))).memories.some(memory => memory.id === plan.id));
  assert.equal(dispatched.length, 0, "database memory management must never dispatch a supplier");

  const billingDisabled = { independentTasksEnabled: false, walletOnline: false, authorizationId: null, quote: null,
    reservationId: null, maxUnits: "40", availableMinorUnits: "0", now: time };
  const independent = { mode: "independent", accountId: owner.userId, usageEventId: randomUUID(),
    task: "extract", provider: "deepseek", model: "deepseek-flash" };
  assert.deepEqual(authorizeMemoryModelWork(independent, billingDisabled),
    { status: "blocked", reason: "BILLING_NOT_READY" });
  assert.deepEqual(authorizeMemoryModelWork(independent, { ...billingDisabled, independentTasksEnabled: true, walletOnline: true }),
    { status: "blocked", reason: "AUTHORIZATION_REQUIRED" });

  const issued = [];
  async function send(account, target, provider, prompt, { present = [], absent = [], web = false, mode = "send",
    messageId, expectedPrompt = prompt } = {}) {
    const requestId = randomUUID();
    const body = { requestId, modelId: models[provider].id, persona: "general",
      history: { conversationId: target.id, branchId: target.activeBranchId, revision: target.revision, mode,
        ...(messageId ? { messageId } : {}), ...(prompt === undefined ? {} : { prompt }) },
      ...(web ? { webMode: "search" } : {}) };
    const before = dispatched.length;
    const response = await call(account, "/api/chat", "POST", body);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const events = text.trim().split("\n\n").map(part => JSON.parse(part.slice(6)));
    assert.deepEqual(events.at(-1), { type: "done", reason: "stop" }, text);
    assert.equal(events.filter(e => e.channel === "answer").map(e => e.text).join(""), fixtureAnswer);
    assert.equal(dispatched.length, before + 1, "a normal chat must use one provider dispatch");
    const probe = dispatched.at(-1);
    assert.equal(probe.provider, provider);
    assert.ok(probe.turns.at(-1).startsWith(expectedPrompt));
    const envelope = probe.turns.join("\n");
    for (const fact of present) assert.equal(envelope.split(fact).length - 1, 1, "expected fact once: " + fact);
    for (const fact of absent) assert.ok(!envelope.includes(fact), "excluded fact: " + fact);
    assert.ok(!envelope.includes(duplicateEventAt), "duplicate role date must not create a second fact");
    if (present.includes(timeline.eventAt)) {
      const facts = JSON.parse(probe.turns.at(-1).split(roleMarker).at(-1));
      assert.ok(facts.includes(agreement.content), "undated role memories remain plain text");
      assert.deepEqual(facts.find(fact => fact?.content === timeline.content),
        { content: timeline.content, eventAt: timeline.eventAt });
    }
    if (web) assert.ok(probe.tools.some(tool => tool.type === "deepseek_web_search"));
    else assert.equal(probe.tools, undefined);

    const detail = await data(call(account, "/api/history/" + target.id));
    const message = detail.messages.find(item => item.id === (mode === "retry" ? messageId : requestId));
    assert.equal(message?.content, expectedPrompt);
    assert.equal(message.attempts.find(attempt => attempt.id === requestId)?.answer, fixtureAnswer);
    for (const value of [profileMarker, roleMarker, agreement.content, duplicateFact, roleDuplicateFact,
      profileOnly, sourceProfile, excludedFact, peerFact, duplicateEventAt, ...dated]) {
      assert.ok(!JSON.stringify(message).includes(value), "memory must not be persisted in raw chat history");
    }
    const ledger = await db.prepare("SELECT user_id,provider,purpose,outcome,attempts,input_tokens,output_tokens,upstream_id"
      + " FROM ds_generation_events WHERE id=?").bind(requestId).first();
    assert.deepEqual(ledger, { user_id: account.userId, provider, purpose: "chat", outcome: "completed", attempts: 1,
      input_tokens: inputTokens, output_tokens: outputTokens, upstream_id: probe.id });
    assert.deepEqual(authorizeMemoryModelWork({ mode: "existing_generation", accountId: ledger.user_id,
      generationEventId: requestId }, billingDisabled), { status: "included_in_generation", accountId: account.userId,
      chargeEventId: requestId });
    issued.push(requestId);
    return { requestId, body };
  }

  const allowed = [agreement.content, duplicateFact, profileOnly, sourceProfile, profileMarker, roleMarker, ...dated];
  const shared = [duplicateFact, profileOnly, profileMarker];
  const first = await send(owner, fresh, "deepseek", "Task19 same role and another conversation",
    { present: allowed, absent: [roleDuplicateFact, excludedFact, peerFact] });
  const duplicate = await data(call(owner, "/api/chat", "POST", first.body));
  assert.equal(duplicate.duplicate, true);
  assert.equal(dispatched.length, 1, "idempotent replay must not reach a supplier");
  await send(owner, await conversation(owner, sameName.id), "google", "Task19 same name different role",
    { present: [...shared, excludedFact, roleMarker], absent: [agreement.content, sourceProfile, ...dated] });
  await send(owner, await conversation(owner, differentName.id), "deepseek", "Task19 different role",
    { present: shared, absent: [agreement.content, sourceProfile, excludedFact, roleMarker, ...dated] });
  await send(peer, await conversation(peer, peerRole.id), "deepseek", "Task19 different account",
    { present: [peerFact, roleMarker], absent: [agreement.content, duplicateFact, profileOnly, sourceProfile, excludedFact,
      profileMarker, ...dated] });

  const changed = (await data(call(owner, "/api/roles/" + role.id, "PATCH",
    { revision: role.revision, name: "Renamed Role Fixture" }))).role;
  assert.equal(changed.id, role.id);
  assert.equal(changed.version, role.version + 1);
  const openAI = await send(owner, await conversation(owner, changed.id), "openai", "Task19 renamed role with OpenAI",
    { present: allowed, absent: [roleDuplicateFact, excludedFact] });
  const reservation = await db.prepare("SELECT state,purpose,price_version,settled_micros,upstream_request_id "
    + "FROM ds_openai_usage_reservations WHERE request_id=?").bind(openAI.requestId).first();
  assert.deepEqual(reservation, { state: "settled", purpose: "chat", price_version: priceVersion,
    settled_micros: 10, upstream_request_id: dispatched.at(-1).id });
  await send(owner, await conversation(owner, role.id), "deepseek", "Task19 online search omits memory",
    { web: true, absent: [agreement.content, duplicateFact, roleDuplicateFact, profileOnly, sourceProfile,
      excludedFact, profileMarker, roleMarker, ...dated] });

  issued.push(...await verifyHistoryRetrievalUsage({ db, owner, peer, role, call, data, send, conversation, dispatched }));

  // Start a fresh synthetic quota window without sleeping between the authorization probes.
  await db.prepare("UPDATE ds_generation_events SET started_at=min(started_at,unixepoch()-61)"
    + " WHERE user_id=? AND purpose='chat' AND outcome='completed'").bind(owner.userId).run();
  const { memories } = await data(call(owner, rolePath(role)));
  const current = memories.find(memory => memory.id === agreement.id);
  await data(call(owner, rolePath(role) + "/" + current.id, "PATCH", { revision: current.revision, authorized: false }));
  await data(call(owner, rolePath(role) + "/" + timeline.id, "PATCH", { revision: timeline.revision, authorized: false }));
  await send(owner, await conversation(owner, role.id), "deepseek", "Task19 revoked agreement omitted",
    { present: [...shared, sourceProfile], absent: [agreement.content, excludedFact, ...dated] });
  const roleState = await data(call(owner, rolePath(role)));
  await data(call(owner, rolePath(role) + "/settings", "PATCH", { enabled: false, revision: roleState.settings.revision }));
  await send(owner, await conversation(owner, role.id), "google", "Task19 role switch off retains profile chat",
    { present: [...shared, sourceProfile], absent: [agreement.content, excludedFact, roleMarker, ...dated] });

  await verifyConversationMemory({ db, owner, peer, role, call, data, send, conversation, dispatched, models, login });
  const events = await db.prepare("SELECT id FROM ds_generation_events ORDER BY id").all();
  assert.deepEqual(events.results.map(row => row.id), [...issued].sort());
  assert.equal(dispatched.length, issued.length);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_openai_usage_reservations").first("n"), 3);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
  if (process.env.DS_TASK36_REAL_MODEL || process.env.DS_TASK36_LIVE_FLASH) {
    if (process.env.DS_TASK36_LIVE_FLASH) live = await task36FlashTransport();
    modelEvaluation = true;
    await verifyTask36Model(t, { db, login, call, data, conversation, dispatched, modelId: models.deepseek.id, live: Boolean(live) });
  }
});
