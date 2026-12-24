import assert from "node:assert/strict";
import { createDecipheriv, randomUUID } from "node:crypto";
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

const origin = "http://127.0.0.1:9123";
const modelPath = "/api/admin/models";
const budgetPath = modelPath + "/openai/budget";
const importPath = "/api/history/imports";
const firstKey = "sk-proj-task11-fixture-original";
const rotatedKey = "sk-proj-task11-fixture-rotated";
const organizationId = "org-task11integration";
const projectId = "proj_task11integration";
const modelExternalId = "gpt-6-luna";
const modelAnswer = "合成模型标准答复";
const upstreamRequestId = "req_task11_mock";
const selectedAnswer = "导入的备用分支答案";
const activeAnswer = "导入的默认分支答案";
const partialPrompt = "中途断流测试";
const upstreamUsage = {
  input_tokens: 40,
  input_tokens_details: {
    cached_tokens: 15, cache_write_tokens: 8, cache_write_tokens_details: { ttl_30m_tokens: 8, ttl_12h_tokens: 0 },
  },
  output_tokens: 22,
  output_tokens_details: { reasoning_tokens: 17 },
};
const frame = event => "data: " + JSON.stringify(event) + "\n\n";

function providerFixture({ url, method, headers, json }, dispatched, discoveries) {
  const auth = headers.get("authorization");
  const keyRevision = auth === "Bearer " + firstKey ? 1 : auth === "Bearer " + rotatedKey ? 2 : null;
  assert.ok(keyRevision, "only the isolated fixture credential can reach the mock");
  if (url === "https://api.openai.com/v1/models") {
    assert.equal(method, "GET");
    discoveries.push(keyRevision);
    return Response.json({ object: "list", data: [modelExternalId, "text-embedding-3-small"]
      .map(id => ({ id, object: "model", owned_by: "openai" })) });
  }
  assert.equal(url, "https://api.openai.com/v1/responses");
  assert.equal(method, "POST");
  assert.equal(keyRevision, 2);
  assert.equal(headers.get("openai-organization"), organizationId);
  assert.equal(headers.get("openai-project"), projectId);
  return json().then(body => {
    const prompt = body.input.at(-1).content;
    dispatched.push({ prompt, input: body.input });
    assert.equal(body.model, modelExternalId);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(body.service_tier, "default");
    assert.equal(body.input[0].role, "developer");
    assert.equal(body.previous_response_id, undefined);
    assert.equal(body.tools, undefined);
    const partial = prompt === partialPrompt;
    const id = "resp_task11_mock";
    const events = [
      { type: "response.created", response: { id, status: "in_progress" } },
      { type: "response.output_text.delta", delta: partial ? "已接收合成片段" : modelAnswer },
      ...partial ? [] : [{
        type: "response.completed",
        response: { id, status: "completed", service_tier: "default", usage: upstreamUsage },
      }],
    ];
    return new Response(events.map(frame).join(""), {
      headers: { "Content-Type": "text/event-stream", "x-request-id": partial ? "req_task11_partial" : upstreamRequestId },
    });
  });
}

function encryptedKeyMatches(row, master, expected) {
  const data = Buffer.from(row.ciphertext, "base64url");
  const decoder = createDecipheriv("aes-256-gcm", Buffer.from(master, "base64url"), Buffer.from(row.nonce, "base64url"));
  decoder.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", "openai", row.key_version])));
  decoder.setAuthTag(data.subarray(-16));
  const decoded = Buffer.concat([decoder.update(data.subarray(0, -16)), decoder.final()]);
  return decoded.equals(Buffer.from(expected));
}

function archiveBytes() {
  const timestamp = "2025-12-01T12:34:56.123456Z";
  const message = (id, parent_id, role, content) => ({
    id, parent_id, role, status: "FINISHED", inserted_at: timestamp, thinking_enabled: false, search_enabled: false,
    accumulated_token_usage: 0, fragments: [{ type: role === "USER" ? "REQUEST" : "RESPONSE", content }],
  });
  return Buffer.from(JSON.stringify({
    id: "task11-openai-import-fixture", title: "从合成历史继续", inserted_at: timestamp, updated_at: timestamp,
    current_message_id: 2,
    messages: [message(1, null, "USER", "导入的用户问题"), message(2, 1, "ASSISTANT", activeAnswer),
      message(3, 1, "ASSISTANT", selectedAnswer)],
  }));
}

test("Workerd OpenAI credentials, budgeted Responses, imported history, and live staff revocation", { timeout: 80_000 }, async t => {
  const cleanup = [];
  t.after(async () => {
    for (const stop of cleanup.reverse()) await stop();
  });
  const identity = await startProvider(cleanup);
  identity.register(origin);
  const identityEnv = identity.bindings(origin);
  const identityEndpoint = identityEnv.AERIS_ISSUER + "/api/internal/ds-identity/v1";
  const master = randomToken();
  const dispatched = [];
  const discoveries = [];
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
      contents: `
        import { onRequest } from "./functions/api/[[path]].ts";
        export default { fetch(request, env, ctx) {
          return onRequest({ request, env, waitUntil: ctx.waitUntil.bind(ctx) });
        } };
      `,
    },
    bundle: true, write: false, platform: "neutral", format: "esm", mainFields: ["module", "main"],
  });
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
    bindings: {
      ...identityEnv, DS_ENV: "local", DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true",
      DS_OPENAI_GENERATION_ENABLED: "true", DS_HISTORY_IMPORT_ENABLED: "true", DS_HISTORY_IMPORT_KEY: randomToken(),
      DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }),
    },
    outboundService: async request => {
      if (request.url === identityEndpoint) {
        return fetch(identityEndpoint, { method: request.method, headers: new Headers(request.headers),
          body: await request.text(), redirect: "manual" });
      }
      if (request.url === "https://api.openai.com/v1/models" || request.url === "https://api.openai.com/v1/responses") {
        return providerFixture({ url: request.url, method: request.method, headers: request.headers,
          json: () => request.json() }, dispatched, discoveries);
      }
      throw new Error("Unexpected outbound host in isolated test");
    },
  }));
  cleanup.push(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  await db.prepare("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, "
    + "applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)").run();
  for (const name of await migrationNames(projectMigrations)) {
    const sql = unstable_splitSqlQuery(await readFile(join(projectMigrations, name), "utf8"));
    await db.batch([
      ...sql.map(statement => db.prepare(statement)),
      db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name),
    ]);
  }

  function call(path, account, { method = "GET", body, admin = false } = {}) {
    const binary = Buffer.isBuffer(body);
    return worker.dispatchFetch(origin + path, {
      method, redirect: "manual",
      headers: {
        "X-DS-CSRF": "1",
        ...(method === "GET" ? {} : { Origin: origin }),
        ...(body === undefined ? {} : { "Content-Type": binary ? "application/octet-stream" : "application/json" }),
        ...(account ? { Cookie: account.cookie.join("; ") } : {}),
        ...(admin ? { "X-DS-Admin-Context": account.adminContext ?? "ordinary-fixture-context" }
          : account?.accountContext ? { "X-DS-Account-Context": account.accountContext } : {}),
      },
      body: binary ? body : JSON.stringify(body),
    });
  }

  async function data(response, expected = 200) {
    const text = await response.text();
    assert.equal(response.status, expected, text);
    assert.ok(!text.includes(firstKey) && !text.includes(rotatedKey), "credential must never enter client JSON");
    return JSON.parse(text);
  }
  function post(path, account, body, admin = false) {
    return call(path, account, { method: "POST", body, admin });
  }
  async function signIn(username) {
    const response = await post("/api/auth/login", null, { username, secret: fixturePassword });
    assert.equal(response.status, 200, await response.text());
    const account = { cookie: cookies(response).filter(line => line.startsWith("__Host-ds-session=")) };
    assert.equal(account.cookie.length, 1);
    return { ...account, ...await data(await call("/api/auth/session", account)) };
  }

  async function login(username, role) {
    const account = await signIn(username);
    await db.batch([
      db.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
        .bind(username + "@example.test", new Date().toISOString(), account.userId),
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
        .bind(account.userId, eligibilityTerms.version),
      ...role ? [db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(account.userId, role)] : [],
    ]);
    const ready = await data(await call("/api/account/eligibility", account));
    assert.equal((await data(await post("/api/account/eligibility", account, { context: ready.context }))).status, "READY");
    if (role) {
      const admin = await data(await worker.dispatchFetch(origin + "/api/admin/session", {
        headers: { "X-DS-CSRF": "1", Cookie: account.cookie.join("; ") },
      }));
      assert.equal(admin.role, role);
      account.adminContext = admin.context;
    }
    return account;
  }

  const owner = await login("task11-openai-owner", "super_admin");
  const admin = await login("task11-openai-delegate", "admin");
  const ordinary = await login("task11-openai-ordinary", null);
  function openAI(response) {
    return response.connections.find(row => row.provider === "openai");
  }

  async function modelMutation(body) {
    const registry = await data(await post(modelPath, owner, body, true));
    assert.doesNotMatch(JSON.stringify(registry), /ciphertext|keyVersion|nonce/);
    return openAI(registry);
  }
  function readCredential() {
    return db.prepare("SELECT ciphertext,nonce,key_version,credential_revision FROM ds_model_connections WHERE provider='openai'").first();
  }
  assert.equal((await data(await post(modelPath + "/test", admin, { id: randomUUID() }, true), 403)).error, "MODEL_UNAVAILABLE");
  assert.deepEqual([dispatched.length, discoveries.length], [0, 0]);
  const imported = await modelMutation({ action: "import", provider: "openai", name: "合成项目",
    apiKey: firstKey, mode: "admins", percent: 0 });
  assert.equal(imported.enabled, false);
  assert.ok(imported.models.every(model => !model.enabled && model.mode === "admins"));
  const initialCredential = await readCredential();
  assert.ok(encryptedKeyMatches(initialCredential, master, firstKey));
  const rotated = await modelMutation({ action: "rotate", provider: "openai", revision: imported.revision, apiKey: rotatedKey });
  const nextCredential = await readCredential();
  assert.ok(encryptedKeyMatches(nextCredential, master, rotatedKey));
  assert.notEqual(nextCredential.ciphertext, initialCredential.ciphertext);
  assert.notEqual(nextCredential.nonce, initialCredential.nonce);
  assert.equal(nextCredential.credential_revision, initialCredential.credential_revision + 1);
  assert.deepEqual(discoveries, [1, 2]);

  const row = rotated.models.find(model => model.externalId === modelExternalId);
  assert.equal(row.id, imported.models.find(model => model.externalId === modelExternalId).id);
  assert.ok((await models(admin)).every(candidate => candidate.provider !== "openai"));
  const enableModel = { action: "update_model", id: row.id, revision: row.revision, enabled: true,
    name: row.name, mode: "admins", percent: 0 };
  assert.equal((await data(await post(modelPath, owner, enableModel, true), 409)).error, "MODEL_REGISTRY_CHANGED");
  const adminDetail = await data(await post("/api/history", admin, { id: randomUUID(), roleKey: "general" }));
  assert.equal((await data(await post("/api/chat", admin, prompt(target(adminDetail), "连接停用时禁止聊天")), 403)).error,
    "MODEL_DISABLED");
  const modelTest = () => post(modelPath + "/test", admin, { id: row.id }, true);
  assert.equal((await data(await modelTest(), 503)).error, "OPENAI_PRICE_UNVERIFIED");

  await data(await post(budgetPath, owner, {
    action: "publish_price", externalModelId: modelExternalId, version: "synthetic-standard-v1",
    inputMicrosPerMillion: 100_000, cachedInputMicrosPerMillion: 10_000, cacheWriteMicrosPerMillion: 125_000,
    outputMicrosPerMillion: 500_000, contextTokens: 1_050_000, maxOutputTokens: 128_000,
    sourceUrl: "https://developers.openai.com/api/docs/pricing", verifiedAt: now(),
  }, true));
  assert.equal((await data(await modelTest(), 503)).error, "OPENAI_BUDGET_UNVERIFIED");
  assert.equal(dispatched.length, 0);

  const time = now();
  await data(await post(budgetPath, owner, {
    action: "save_period", organizationId, projectId, startsAt: time - 3600, endsAt: time + 3600, grantedMicros: 100_000_000,
    confirmedUpstreamUsageMicros: 0, balanceVerifiedAt: time, monthlyBudgetMicros: 90_000_000, dailyBudgetMicros: 5_000_000,
    requestLimitMicros: 500_000, maxConcurrent: 2, enabled: true, manualConfirmation: true,
  }, true));
  const verification = await data(await modelTest());
  assert.equal(verification.verified, true);
  assert.equal(dispatched.length, 1);
  const usageRow = id => db.prepare("SELECT state,purpose,price_version,reserved_micros,settled_micros,upstream_request_id FROM "
    + "ds_openai_usage_reservations WHERE request_id=?").bind(id).first();
  await db.prepare("INSERT INTO ds_supplier_dispatch_policies(provider,enabled) VALUES('openai',0)").run();
  const paused = await data(await modelTest(), 503);
  assert.equal(paused.error, "SUPPLIER_PAUSED");
  assert.equal(dispatched.length, 1);
  const blocked = await db.prepare(`SELECT state FROM ds_openai_usage_reservations
    WHERE request_id<>? AND purpose='model_test'`).bind(verification.requestId).first();
  assert.deepEqual(blocked, { state: "released" });
  await db.prepare("UPDATE ds_supplier_dispatch_policies SET enabled=1 WHERE provider='openai'").run();

  const checked = await usageRow(verification.requestId);
  const modelCall = await db.prepare("SELECT * FROM ds_supplier_calls WHERE source_id=?").bind(verification.requestId).first();
  assert.equal(modelCall.reservation_id, verification.requestId);
  assert.equal(modelCall.settlement_id, verification.requestId);
  assert.equal(modelCall.price_version_id, "synthetic-standard-v1");
  assert.equal(modelCall.cost_amount, null);
  assert.equal(modelCall.evidence_state, "measured");
  assert.deepEqual(JSON.parse(modelCall.raw_usage_json), { ...upstreamUsage, response_evidence: { service_tier: "default", terminal_usage: true } });
  const normalized = JSON.parse(modelCall.meters_json);
  assert.equal(normalized.filter(row => !row.includedIn).reduce((n, row) => n + Number(row.units), 0), 62);
  assert.equal(normalized.find(row => row.meter === "reasoning").includedIn, "output");
  assert.deepEqual([checked.state, checked.purpose, checked.price_version, checked.settled_micros, checked.upstream_request_id],
    ["settled", "model_test", "synthetic-standard-v1", 14, upstreamRequestId]);
  const verified = openAI(await data(await call(modelPath, owner, { admin: true })));
  assert.equal(verified.enabled, false);
  const verifiedModel = verified.models.find(model => model.id === row.id);
  assert.equal(verifiedModel.enabled, false);
  assert.ok(verifiedModel.verifiedAt);
  assert.ok((await models(admin)).every(candidate => candidate.provider !== "openai"));
  await modelMutation({ action: "update_connection", provider: "openai", revision: verified.revision,
    name: verified.name, enabled: true });
  await modelMutation(enableModel);

  async function models(account) {
    return (await data(await call("/api/chat/models", account))).models;
  }
  assert.ok((await models(admin)).some(candidate => candidate.id === row.id));
  assert.ok((await models(ordinary)).every(candidate => candidate.provider !== "openai"));
  assert.equal((await data(await modelMutationDenied(), 403)).error, "ADMIN_REQUIRED");
  function modelMutationDenied() {
    return post(modelPath + "/test", ordinary, { id: row.id }, true);
  }

  const ordinaryConversation = randomUUID();
  const ordinaryDetail = await data(await post("/api/history", ordinary, { id: ordinaryConversation, roleKey: "general" }));
  function target(detail, branchId = detail.conversation.activeBranchId) {
    return { conversationId: detail.conversation.id, branchId, revision: detail.conversation.revision };
  }
  function prompt(history, content) {
    return { requestId: randomUUID(), modelId: row.id, persona: "general", history: { ...history, mode: "send", prompt: content } };
  }
  const denied = await data(await post("/api/chat", ordinary, prompt(target(ordinaryDetail), "普通用户不能直接调用")), 403);
  assert.equal(denied.error, "MODEL_UNAVAILABLE");
  assert.equal(dispatched.length, 1);

  const archive = archiveBytes();
  const { job } = await data(await post(importPath, admin, { name: "task11-synthetic.json", size: archive.length }), 201);
  const jobPath = importPath + "/" + job.id;
  await data(await call(jobPath + "/chunks/0", admin, { method: "PUT", body: archive }));
  assert.equal((await data(await post(jobPath + "/scan", admin))).job.phase, "ready");
  assert.equal((await data(await post(jobPath + "/confirm", admin, { sessionIds: null }))).job.phase, "importing");
  assert.equal((await data(await post(jobPath + "/step", admin))).job.importedCount, 1);
  const { items: [item] } = await data(await call(jobPath + "/items", admin));
  const detailPath = "/api/history/" + item.conversationId;
  assert.equal((await call(detailPath, ordinary)).status, 404);
  const detail = await data(await call(detailPath, admin));
  assert.equal(detail.branches.length, 2);
  const alternate = detail.branches.find(branch => branch.id !== detail.conversation.activeBranchId);
  assert.ok(alternate);
  async function stream(account, body) {
    const response = await post("/api/chat", account, body);
    const content = await response.text();
    assert.equal(response.status, 200, content);
    assert.match(response.headers.get("Content-Type"), /^text\/event-stream/);
    return content.trim().split("\n\n").map(part => JSON.parse(part.slice(6)));
  }

  const ends = await db.prepare("SELECT ends_at FROM ds_openai_budget_periods").first("ends_at");
  await db.prepare("UPDATE ds_openai_budget_periods SET ends_at=unixepoch()-1,balance_verified_at=unixepoch()-10").run();
  const expired = (await models(admin)).find(candidate => candidate.id === row.id);
  assert.equal(expired.availability, "ready");
  assert.equal(expired.budgetNotice, "OPENAI_BUDGET_PERIOD_UNAVAILABLE");
  const prior = await db.prepare("SELECT count(*) n FROM ds_openai_usage_reservations").first("n");
  const rejection = await data(await post("/api/chat",admin,prompt(target(detail,alternate.id),"expired")),503);
  assert.equal(rejection.error, expired.budgetNotice);
  assert.equal(dispatched.length,1);
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_openai_usage_reservations").first("n"),prior);
  await db.prepare("UPDATE ds_openai_budget_periods SET ends_at=?").bind(ends).run();
  assert.equal((await models(admin)).find(candidate => candidate.id === row.id).budgetNotice,undefined);

  const selected = prompt(target(detail, alternate.id), "明确续聊备用分支");
  const events = await stream(admin, selected);
  assert.equal(events[0].history.branchId, alternate.id);
  assert.deepEqual(events.at(-1), { type: "done", reason: "stop" });
  assert.deepEqual(dispatched[1].input.slice(1), [
    { role: "user", content: "导入的用户问题" }, { role: "assistant", content: selectedAnswer },
    { role: "user", content: selected.history.prompt },
  ]);
  assert.ok(!JSON.stringify(dispatched[1].input).includes(activeAnswer));

  const reopened = await data(await call(detailPath + "?branchId=" + alternate.id, admin));
  const interrupted = prompt(target(reopened, alternate.id), partialPrompt);
  const interruptedEvents = await stream(admin, interrupted);
  assert.deepEqual(interruptedEvents.at(-1), {
    type: "error", error: "PROVIDER_STREAM_INTERRUPTED", requestId: interrupted.requestId,
  });
  assert.equal(dispatched.filter(call => call.prompt === partialPrompt).length, 1);
  const unknown = await usageRow(interrupted.requestId);
  assert.deepEqual([unknown.state, unknown.settled_micros, unknown.upstream_request_id],
    ["unknown", null, "req_task11_partial"]);
  assert.ok(unknown.reserved_micros > 0);
  const partial = await db.prepare("SELECT id,evidence_state,raw_usage_json FROM ds_supplier_calls WHERE source_id=?")
    .bind(interrupted.requestId).all();
  assert.equal(partial.results.length, 1);
  assert.equal(partial.results[0].evidence_state, "reconciliation_required");
  assert.equal(partial.results[0].raw_usage_json, null);
  const attempt = await db.prepare("SELECT a.upstream_accepted_at,e.attempts FROM chat_history_attempts a "
    + "JOIN ds_generation_events e ON e.id=a.id WHERE a.id=?").bind(interrupted.requestId).first();
  assert.ok(attempt.upstream_accepted_at);
  assert.equal(attempt.attempts, 1);
  assert.equal((await data(await post("/api/chat", admin, interrupted))).duplicate, true);
  assert.equal(dispatched.filter(call => call.prompt === partialPrompt).length, 1);

  await data(await post("/api/admin/roles", owner, { action: "revoke_admin", userId: admin.userId }, true));
  assert.equal((await data(await call("/api/auth/session", admin), 401)).error, "SESSION_INVALID");
  assert.equal((await data(await post("/api/chat", admin, interrupted), 401)).error, "SESSION_INVALID");
  const demoted = await signIn("task11-openai-delegate");
  assert.equal(demoted.userId, admin.userId);
  assert.notDeepEqual(demoted.cookie, admin.cookie);
  assert.ok((await models(demoted)).every(candidate => candidate.provider !== "openai"));
  const afterDemotion = await data(await call(detailPath + "?branchId=" + alternate.id, demoted));
  const rejected = await data(await post("/api/chat", demoted, prompt(target(afterDemotion, alternate.id), "降权后禁止发送")), 403);
  assert.equal(rejected.error, "MODEL_UNAVAILABLE");
  assert.equal((await data(await post(modelPath + "/test", demoted, { id: row.id }, true), 403)).error, "ADMIN_REQUIRED");
  assert.equal(dispatched.length, 3);
});
