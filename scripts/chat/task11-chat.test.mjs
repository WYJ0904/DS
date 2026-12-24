import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { cp, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { buildWorker, cookies, randomToken, request, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { openLocalDatabase, projectConfig } from "../db/local.mjs";
import { migratedFixtureState, temporaryDirectory } from "../db/test-database.mjs";

const upstreamFixture = String.raw`
  import application from "./application.js";
  const externalFetch = globalThis.fetch.bind(globalThis);
  const key = "synthetic-task11-credential";
  const frame = value => "data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\r\n\r\n";
  const headers = { "Content-Type": "text/event-stream" };
  // Accelerate only the production chat deadline in this isolated Worker.
  const wallTimeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = delay => wallTimeout([120_000, 300_000, 610_000].includes(delay) ? 8_000 : delay);
  function openStream(content, signal) {
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(content));
        signal.addEventListener("abort", () => {
          try { controller.error(signal.reason); } catch {}
        }, { once: true });
      }
    }), { headers });
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    const deepseek = url.hostname === "api.deepseek.com";
    const google = url.hostname === "generativelanguage.googleapis.com";
    if (!deepseek && !google) return externalFetch(input, init);
    const method = init.method;
    const body = JSON.parse(init.body);
    const last = deepseek ? body.messages.at(-1).content : body.contents.at(-1).parts[0].text;
    const system = deepseek ? body.messages[0].content : body.systemInstruction?.parts[0]?.text;
    const time = JSON.parse(system.split("\n")[1]);
    if (!system.startsWith("DS 服务端当前时间") || !(Math.abs(Date.parse(time.utcIso) - Date.now()) <= 30_000)
      || (last === "hello" ? time.timeZone !== "Asia/Hong_Kong" : time.timeZone !== "UTC")) {
      throw Error("fixture private generation clock contract");
    }
    if (url.protocol !== "https:" || method !== "POST" || init.redirect !== "manual") throw Error("fixture request contract");
    const deepseekModel = new Map([["effort-high", "deepseek-flash"], ["effort-off", "deepseek-flash"]]).get(last)
      ?? "deepseek-fixture";
    const expectedEffort = last === "effort-high" ? "high" : undefined;
    const expectedThinkingToggle = last === "effort-off" ? { type: "disabled" } : undefined;
    const deepSeekOutput = deepseekModel === "deepseek-flash" ? 393_216 : 8192;
    if (deepseek && (url.pathname !== "/chat/completions" || init.headers.Authorization !== "Bearer " + key
      || body.model !== deepseekModel || body.reasoning_effort !== expectedEffort
      || JSON.stringify(body.thinking) !== JSON.stringify(expectedThinkingToggle)
      || body.messages[0].role !== "system" || body.max_tokens !== deepSeekOutput
      || body.stream !== true || body.stream_options?.include_usage !== true)) throw Error("fixture DeepSeek contract");
    const googleModel = new Map([
      ["level-low", "gemini-3.1-flash-lite"], ["length-with-only-thoughts", "gemini-3.8-flash"],
      ["budget-512", "gemini-2.5-flash-lite"], ["supplier-not-found", "gemini-2.5-flash-lite"],
    ]).get(last) ?? "gemini-fixture";
    const expectedThinking = new Map([
      ["level-low", { includeThoughts: true, thinkingLevel: "LOW" }],
      ["length-with-only-thoughts", { includeThoughts: true, thinkingLevel: "HIGH" }],
      ["budget-512", { includeThoughts: true, thinkingBudget: 512 }],
    ]).get(last) ?? { includeThoughts: true };
    const googleOutput = googleModel === "gemini-fixture" ? 8192 : 65_536;
    if (google && (url.pathname !== "/v1beta/models/" + googleModel + ":streamGenerateContent"
      || url.searchParams.get("alt") !== "sse" || init.headers["x-goog-api-key"] !== key
      || !body.systemInstruction?.parts[0].text || body.generationConfig?.maxOutputTokens !== googleOutput
      || JSON.stringify(body.generationConfig?.thinkingConfig) !== JSON.stringify(expectedThinking)
      || body.generation_config !== undefined)) throw Error("fixture Gemini contract");

    if (last === "time limit") return openStream(
      frame({ responseId: "google-delayed", candidates: [{ content: { parts: [{ thought: true, text: "仍在思考。" }] } }] }),
      init.signal,
    );
    if (last === "supplier-not-found") return Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 });
    if (last === "unsafe-redirect") return new Response(null, { status: 302, headers: { Location: "https://invalid.test/" } });
    if (last === "length-with-only-thoughts") return new Response(
      frame({ responseId: "google-length", candidates: [{
        content: { parts: [{ thought: true, text: "只有思考摘要。" }] }, finishReason: "MAX_TOKENS",
      }], usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 2048 } }), { headers },
    );
    if (last === "quota") return Response.json({ error: key }, { status: 429 });
    if (last === "temporarily unavailable") return Response.json({ error: key }, { status: 503 });
    const deepseekDelta = (delta, finish_reason = null) => frame({ id: "deepseek-request", choices: [{ delta, finish_reason }] });
    if (last === "stoppable" || last === "content interrupted") {
      const content = deepseekDelta({ content: "开始回复" });
      if (last === "content interrupted") return new Response(
        content + frame({ choices: [{ delta: {} }], usage: { prompt_tokens: 7, completion_tokens: 2 } })
          + deepseekDelta({}, "stop") + "data: [DONE]", { headers },
      );
      return openStream(content, init.signal);
    }
    if (last === "echo credential") return new Response(
      deepseekDelta({ content: key.slice(0, 10) }) + deepseekDelta({ content: key.slice(10) }) +
      deepseekDelta({}, "stop") + frame("[DONE]"), { headers }
    );
    if (deepseek) return new Response(
      ": heartbeat\r\n\r\n" + deepseekDelta({ reasoning_content: "模型提供的思考" }) +
      deepseekDelta({ content: "真实流式" }) + deepseekDelta({ content: "文本。" }, "stop") +
      frame({ id: "deepseek-request", choices: [], usage: { prompt_tokens: 16, completion_tokens: 9, prompt_cache_hit_tokens: 3 } }) +
      frame("[DONE]"), { headers }
    );
    return new Response(
      frame({ responseId: "google-request", candidates: [{ content: { parts: [{ thought: true, text: "模型摘要" }] } }] }) +
      frame({ responseId: "google-request", candidates: [{ content: { parts: [{ text: "Gemini 流式文本。" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 13, candidatesTokenCount: 6, thoughtsTokenCount: 5 } }), { headers }
    );
  };
  export default application;
`;

function encryptedCredential(master, provider, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", provider, 1])));
  const ciphertext = Buffer.concat([cipher.update(key, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  return { ciphertext, nonce: nonce.toString("base64url") };
}

function decodeEvents(body) {
  return body.trim().split("\n\n").map((frame) => JSON.parse(frame.slice(6)));
}

test("compiled Pages chat enforces DS admission, rollout, stream protocols, usage and cancellation", { timeout: 105_000 }, async t => {
  const cleanup = [];
  t.after(async () => {
    const errors = [];
    for (const stop of cleanup.reverse()) {
      try { await stop(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
  });
  const directory = await temporaryDirectory(t);
  await cp(projectConfig, join(directory, "wrangler.jsonc"));
  const [worker, statePath, identity] = await Promise.all([
    buildWorker(directory), migratedFixtureState(directory), startProvider(cleanup),
  ]);
  await rename(worker, join(worker, "..", "application.js"));
  await writeFile(worker, upstreamFixture);
  const master = randomToken();
  const origin = await startPages(cleanup, directory, statePath, "local", url => ({
    ...identity.bindings(url), DS_ELIGIBILITY_ENABLED: "true",
    DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }),
  }));
  identity.register(origin);
  const { database, dispose } = await openLocalDatabase({ statePath });
  cleanup.push(dispose);
  const db = async action => action(database);

  const contexts = new Map();
  function sessionHeaders(cookie) {
    return { "X-DS-CSRF": "1", "X-DS-Account-Context": contexts.get(cookie[0]) ?? "" };
  }

  async function post(path, payload, cookie = []) {
    return request(origin, path, {
      method: "POST", cookie, body: JSON.stringify(payload),
      headers: { ...sessionHeaders(cookie), "Content-Type": "application/json" },
    });
  }

  async function login(name) {
    const res = await post("/api/auth/login", { username: name, secret: fixturePassword });
    assert.equal(res.status, 200, await res.text());
    const cookie = cookies(res).filter(line => line.startsWith("__Host-ds-session="));
    const account = await request(origin, "/api/auth/session", { cookie });
    assert.equal(account.status, 200);
    const { accountContext, userId } = await account.json();
    contexts.set(cookie[0], accountContext);
    return { cookie, userId };
  }

  async function qualify(account, email) {
    await db(database => database.batch([
      database.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
        .bind(email, new Date().toISOString(), account.userId),
      database.prepare("INSERT INTO ds_age_attestation(user_id, declared_18_or_older, terms_version) VALUES(?,1,?)")
        .bind(account.userId, eligibilityTerms.version),
    ]));
    const view = await request(origin, "/api/account/eligibility", { cookie: account.cookie, headers: { "X-DS-CSRF": "1" } });
    assert.equal(view.status, 200);
    const status = await view.json();
    assert.deepEqual(status.reasons, ["CLAIM_REQUIRED"]);
    const blocked = await modelList(account);
    assert.equal(blocked.status, 403);
    assert.deepEqual(await blocked.json(), { error: "ELIGIBILITY_REQUIRED", reasons: ["CLAIM_REQUIRED"] });
    const confirmed = await post("/api/account/eligibility", { context: status.context }, account.cookie);
    assert.equal(confirmed.status, 200);
    assert.equal((await confirmed.json()).status, "READY");
  }

  async function install(provider, id, externalId, mode, inputTokenLimit = null, effort = null) {
    const { ciphertext, nonce } = encryptedCredential(master, provider, "synthetic-task11-credential");
    await db(database => database.batch([
      database.prepare(`INSERT INTO ds_model_connections
        (provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
        VALUES(?,?,'enabled',?,?,1,1,1,?,unixepoch()) ON CONFLICT(provider) DO NOTHING`)
        .bind(provider, provider, ciphertext, nonce, randomUUID()),
      database.prepare(`INSERT INTO ds_models
        (id,provider,external_id,discovered_name,thinking,mode,percent,rollout_key,operation_id,input_token_limit,effort_metadata)
        VALUES(?,?,?,?,?,?,0,?,?,?,?)`)
        .bind(id, provider, externalId, externalId, provider === "google" ? 1 : null, mode,
          randomToken(), randomUUID(), inputTokenLimit, effort),
    ]));
  }

  function modelList(account) {
    return request(origin, "/api/chat/models", { cookie: account?.cookie, headers: sessionHeaders(account?.cookie ?? []) });
  }

  function payload(modelId, content) {
    return { requestId: randomUUID(), modelId, persona: "general", turns: [{ role: "user", content }] };
  }

  async function supplierCalls(id) {
    return db(async database => (await database.prepare("SELECT id,status,evidence_state,meters_json,cost_amount,token_total "
      + "FROM ds_supplier_calls WHERE source_id=? ORDER BY id").bind(id).all()).results);
  }

  async function loggedOutcome(id) {
    return db(database => database.prepare(`SELECT provider,attempts,outcome,upstream_id,input_tokens,output_tokens,thinking_tokens
      FROM ds_generation_events WHERE id=?`).bind(id).first());
  }

  const ordinary = await login("task11-ordinary");
  const staff = await login("task11-owner");
  const googleOperator = await login("task15-gemini-operator");
  const deepseek = randomUUID();
  const google = randomUUID();
  const geminiInputLimit = 2400;
  await install("deepseek", deepseek, "deepseek-fixture", "admins");
  await install("google", google, "models/gemini-fixture", "admins", geminiInputLimit);
  assert.equal((await modelList()).status, 401);
  assert.equal((await modelList(ordinary)).status, 403);
  await qualify(ordinary, "task11-ordinary@example.test");
  await qualify(staff, "task11-owner@example.test");
  await qualify(googleOperator, "task15-gemini-operator@example.test");
  await db(database => database.batch([
    database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')").bind(staff.userId),
    database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(googleOperator.userId),
  ]));
  const ordinaryList = await (await modelList(ordinary)).json();
  assert.deepEqual(ordinaryList.models, []);
  assert.doesNotMatch(JSON.stringify(ordinaryList), /apiKey|credential|ciphertext|rollout/);
  assert.deepEqual(new Set((await (await modelList(staff)).json()).models.map(model => model.id)), new Set([google, deepseek]));
  assert.equal((await post("/api/chat", payload(deepseek, "restricted"), ordinary.cookie)).status, 403);
  const restrictedGoogle = payload(google, "model restricted to administrators");
  assert.equal((await post("/api/chat", restrictedGoogle, ordinary.cookie)).status, 403);
  assert.equal(await loggedOutcome(restrictedGoogle.requestId), null);
  const accountSwitched = await request(origin, "/api/chat/models", {
    cookie: staff.cookie, headers: sessionHeaders(ordinary.cookie),
  });
  assert.equal(accountSwitched.status, 409);

  const ds = { ...payload(deepseek, "hello"), timeZone: "Asia/Hong_Kong" };
  const streamed = await post("/api/chat", ds, staff.cookie);
  assert.equal(streamed.status, 200);
  assert.equal(streamed.headers.get("X-DS-Request-Id"), ds.requestId);
  assert.equal(streamed.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(decodeEvents(await streamed.text()), [
    { type: "delta", channel: "thinking", text: "模型提供的思考" },
    { type: "delta", channel: "answer", text: "真实流式" },
    { type: "delta", channel: "answer", text: "文本。" },
    { type: "done", reason: "stop" },
  ]);
  assert.deepEqual(await loggedOutcome(ds.requestId), {
    provider: "deepseek", attempts: 1, outcome: "completed", upstream_id: "deepseek-request",
    input_tokens: 16, output_tokens: 9, thinking_tokens: null,
  });
  const repeat = await post("/api/chat", ds, staff.cookie);
  assert.equal(repeat.status, 409);
  assert.equal((await repeat.json()).error, "DUPLICATE_REQUEST");

  const overByteLimit = payload(google, "字".repeat(4001));
  const tooLong = await post("/api/chat", overByteLimit, googleOperator.cookie);
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).error, "INPUT_LIMIT");
  assert.equal(await loggedOutcome(overByteLimit.requestId), null);

  // The text uses more wire bytes than the model contract allows in tokens,
  // even with room reserved for the trusted time layer.
  // The supplier's reported usage is still independent of the local estimate.
  const multibyte = "请简述这段文字的主要内容。".repeat(64);
  assert.ok(Buffer.byteLength(multibyte, "utf8") > geminiInputLimit);
  const gm = { ...payload(google, multibyte), timeZone: { utcIso: "2000-01-01T00:00:00Z" } };
  const googleReply = await post("/api/chat", gm, googleOperator.cookie);
  assert.equal(googleReply.status, 200);
  assert.deepEqual(decodeEvents(await googleReply.text()), [
    { type: "delta", channel: "thinking", text: "模型摘要" },
    { type: "delta", channel: "answer", text: "Gemini 流式文本。" },
    { type: "done", reason: "stop" },
  ]);
  assert.equal((await loggedOutcome(gm.requestId)).thinking_tokens, 5);
  assert.equal((await loggedOutcome(gm.requestId)).input_tokens, 13);

  const overModelLimit = payload(google, multibyte.repeat(2));
  const rejectedByModel = await post("/api/chat", overModelLimit, googleOperator.cookie);
  assert.equal(rejectedByModel.status, 400);
  assert.equal((await rejectedByModel.json()).error, "INPUT_LIMIT");
  assert.equal(await loggedOutcome(overModelLimit.requestId), null);

  for (const [name, code, attempts] of [
    ["quota", "PROVIDER_QUOTA", 1],
    ["temporarily unavailable", "PROVIDER_UNAVAILABLE", 2],
    ["content interrupted", "PROVIDER_STREAM_INTERRUPTED", 1],
    ["echo credential", "PROVIDER_INVALID_RESPONSE", 1],
  ]) {
    // The previous chat plus these four are the owner's five requests.
    const call = payload(deepseek, name);
    const failure = await post("/api/chat", call, staff.cookie);
    const data = await failure.text();
    assert.doesNotMatch(data, /synthetic-task11-credential|synthetic-/);
    assert.deepEqual(decodeEvents(data).at(-1), { type: "error", error: code, requestId: call.requestId });
    assert.equal((await loggedOutcome(call.requestId)).attempts, attempts);
    const calls = await supplierCalls(call.requestId);
    assert.equal(calls.length, attempts);
    if (name === "content interrupted") {
      assert.equal(calls[0].token_total, null);
      assert.ok(JSON.parse(calls[0].meters_json).length > 0);
    }
    assert.equal(new Set(calls.map(row => row.id)).size, attempts);
    assert.ok(calls.every(row => row.status === "failed" && row.evidence_state === "reconciliation_required" && row.cost_amount === null));
  }
  const limited = payload(deepseek, "over limit");
  const minuteLimit = await post("/api/chat", limited, staff.cookie);
  assert.equal(minuteLimit.status, 429);
  assert.deepEqual(await minuteLimit.json(), { error: "GENERATION_RATE_LIMIT", requestId: limited.requestId });
  assert.match(minuteLimit.headers.get("Retry-After") ?? "", /^[1-9][0-9]*$/);
  assert.equal(await loggedOutcome(limited.requestId), null);
  await db(database => database.prepare("UPDATE ds_models SET mode='all',revision=revision+1 WHERE id=?").bind(deepseek).run());

  const stopped = payload(deepseek, "stoppable");
  const controller = new AbortController();
  const stopping = await fetch(origin + "/api/chat", {
    method: "POST", signal: controller.signal, body: JSON.stringify(stopped),
    headers: { Origin: origin, Cookie: ordinary.cookie.join("; "), "Content-Type": "application/json", ...sessionHeaders(ordinary.cookie) },
  });
  const reader = stopping.body.getReader();
  const partial = await reader.read();
  assert.match(new TextDecoder().decode(partial.value), /开始回复/);
  const concurrent = payload(deepseek, "concurrent");
  const inProgress = await post("/api/chat", concurrent, ordinary.cookie);
  assert.equal(inProgress.status, 409);
  assert.deepEqual(await inProgress.json(), { error: "GENERATION_IN_PROGRESS", requestId: concurrent.requestId });
  assert.match(inProgress.headers.get("Retry-After") ?? "", /^[1-9][0-9]*$/);
  assert.equal(await loggedOutcome(concurrent.requestId), null);
  assert.equal((await post("/api/chat/cancel", { requestId: stopped.requestId }, staff.cookie)).status, 404);
  const cancelResponse = await post("/api/chat/cancel", { requestId: stopped.requestId }, ordinary.cookie);
  if (cancelResponse.status !== 204) {
    const row = await db(database => database.prepare("SELECT * FROM ds_generation_events WHERE id=?").bind(stopped.requestId).first());
    assert.fail(JSON.stringify({ response: await cancelResponse.json(), row }));
  }
  let remaining = "";
  for (;;) {
    const frame = await reader.read();
    if (frame.done) break;
    remaining += new TextDecoder().decode(frame.value);
  }
  controller.abort();
  assert.deepEqual(decodeEvents(remaining).at(-1), {
    type: "error", error: "GENERATION_CANCELED", requestId: stopped.requestId,
  });
  const observed = await loggedOutcome(stopped.requestId);
  assert.equal(observed.outcome, "canceled");
  assert.equal((await supplierCalls(stopped.requestId))[0].status, "canceled");
  assert.equal(observed.input_tokens, null);

  await db(database => database.prepare("UPDATE ds_models SET enabled=0,revision=revision+1 WHERE id=?").bind(deepseek).run());
  const disabled = await post("/api/chat", payload(deepseek, "disabled"), ordinary.cookie);
  assert.equal(disabled.status, 403);
  assert.equal((await disabled.json()).error, "MODEL_DISABLED");

  const thinker = await login("task12-thoughts");
  await qualify(thinker, "task12-thoughts@example.test");
  await db(database => database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(thinker.userId).run());
  const effortId = randomUUID();
  const levelId = randomUUID();
  const flashLiteId = randomUUID();
  const budgetId = randomUUID();
  await install("deepseek", effortId, "deepseek-flash", "all", null,
    JSON.stringify({ supported_levels: ["medium", "high", "max", "high", "xhigh"], default_level: "high" }));
  await install("google", levelId, "gemini-3.8-flash", "all");
  await install("google", flashLiteId, "gemini-3.1-flash-lite", "all");
  await install("google", budgetId, "gemini-2.5-flash-lite", "all");
  const thoughtModels = new Map((await (await modelList(thinker)).json()).models.map(model => [model.id, model]));
  assert.deepEqual(thoughtModels.get(effortId).thinkingCapability.levels, ["high", "max"]);
  assert.deepEqual(thoughtModels.get(levelId).thinkingCapability.levels, ["low", "medium", "high"]);
  assert.equal(thoughtModels.get(levelId).thinkingCapability.canDisable, false);
  assert.equal(thoughtModels.get(flashLiteId).thinkingCapability.defaultBehavior, "minimal");
  assert.deepEqual(thoughtModels.get(flashLiteId).thinkingCapability.levels, ["minimal", "low", "medium", "high"]);
  assert.deepEqual(thoughtModels.get(budgetId).thinkingCapability.budget, { min: 512, max: 24_576, dynamic: true });
  assert.equal(thoughtModels.get(budgetId).thinkingCapability.defaultBehavior, "off");

  function thoughtPayload(id, text, choice) {
    return { ...payload(id, text), thinking: { choice, version: thoughtModels.get(id).thinkingCapability.version } };
  }

  for (const [id, choice] of [[effortId, "medium"], [levelId, "off"], [levelId, "minimal"], [budgetId, 511], [budgetId, "512"], [budgetId, 24_577]]) {
    const candidate = thoughtPayload(id, "must not dispatch", choice);
    const rejected = await post("/api/chat", candidate, thinker.cookie);
    assert.equal(rejected.status, 400, await rejected.clone().text());
    assert.deepEqual(await rejected.json(), { error: "THINKING_UNSUPPORTED", requestId: candidate.requestId });
    assert.equal(await loggedOutcome(candidate.requestId), null);
  }
  const stale = thoughtPayload(levelId, "must not dispatch", "low");
  stale.thinking.version = thoughtModels.get(effortId).thinkingCapability.version;
  const staleResponse = await post("/api/chat", stale, thinker.cookie);
  assert.equal(staleResponse.status, 409);
  assert.deepEqual(await staleResponse.json(), { error: "THINKING_CAPABILITY_CHANGED", requestId: stale.requestId });
  assert.equal(await loggedOutcome(stale.requestId), null);

  const longContext = thoughtPayload(levelId, "must not dispatch", "low");
  longContext.turns = Array.from({ length: 27 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: "字".repeat(42_000) }));
  const limitedContext = await post("/api/chat", longContext, thinker.cookie);
  assert.equal(limitedContext.status, 400);
  assert.equal((await limitedContext.json()).error, "INPUT_LIMIT");

  const high = thoughtPayload(effortId, "effort-high", "high");
  const reattempt = { ...thoughtPayload(effortId, "effort-off", "off"), retryOf: high.requestId };
  const level = thoughtPayload(flashLiteId, "level-low", "low");
  const budget = thoughtPayload(budgetId, "budget-512", 512);
  const truncated = thoughtPayload(levelId, "length-with-only-thoughts", "high");
  const configurations = [
    [high, { reasoning_effort: "high" }, 393_216],
    [reattempt, { reasoning_effort: "none" }, 393_216],
    [level, { thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" } }, 65_536],
    [budget, { thinkingConfig: { includeThoughts: true, thinkingBudget: 512 } }, 65_536],
    [truncated, { thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } }, 65_536],
  ];

  for (const [attempt, configuration, outputCap] of configurations) {
    const response = await post("/api/chat", attempt, thinker.cookie);
    assert.equal(response.status, 200, await response.clone().text());
    const events = decodeEvents(await response.text());
    const model = thoughtModels.get(attempt.modelId);
    assert.deepEqual(events[0], {
      type: "meta", requestId: attempt.requestId, modelId: attempt.modelId, externalId: model.externalId, thinking: attempt.thinking,
    });
    const wasTruncated = attempt === truncated;
    assert.deepEqual(events.at(-1), { type: "done", reason: wasTruncated ? "length" : "stop" });
    if (wasTruncated) assert.ok(!events.some(event => event.channel === "answer"));
    const recorded = await db(database => database.prepare(`SELECT external_model_id,thinking_protocol,thinking_requested,
      thinking_config_json,thinking_capability_version,retry_of,output_token_cap,finish_reason,outcome,error_code,attempts
      FROM ds_generation_events WHERE id=?`).bind(attempt.requestId).first());
    assert.deepEqual(recorded, {
      external_model_id: model.externalId,
      thinking_protocol: model.thinkingCapability.protocol,
      thinking_requested: String(attempt.thinking.choice),
      thinking_config_json: JSON.stringify(configuration),
      thinking_capability_version: model.thinkingCapability.version,
      retry_of: attempt.retryOf ?? null,
      output_token_cap: outputCap,
      finish_reason: wasTruncated ? "length" : "stop",
      outcome: wasTruncated ? "failed" : "completed",
      error_code: wasTruncated ? "PROVIDER_TRUNCATED_NO_ANSWER" : null,
      attempts: 1,
    });
  }

  const foreignAttempt = { ...thoughtPayload(levelId, "must not dispatch", "low"), retryOf: level.requestId };
  const foreign = await post("/api/chat", foreignAttempt, googleOperator.cookie);
  assert.equal(foreign.status, 409);
  assert.deepEqual(await foreign.json(), { error: "RETRY_TARGET_UNAVAILABLE", requestId: foreignAttempt.requestId });
  assert.equal(await loggedOutcome(foreignAttempt.requestId), null);

  const redirected = payload(google, "unsafe-redirect");
  const redirectResponse = await post("/api/chat", redirected, googleOperator.cookie);
  assert.equal(redirectResponse.status, 200);
  assert.deepEqual(decodeEvents(await redirectResponse.text()), [
    { type: "error", error: "PROVIDER_REDIRECT", requestId: redirected.requestId },
  ]);
  assert.equal((await loggedOutcome(redirected.requestId)).attempts, 1);

  const missing = payload(budgetId, "supplier-not-found");
  const missingResponse = await post("/api/chat", missing, googleOperator.cookie);
  assert.equal(missingResponse.status, 200);
  assert.deepEqual(decodeEvents(await missingResponse.text()), [
    { type: "error", error: "PROVIDER_MODEL_UNAVAILABLE", requestId: missing.requestId },
  ]);
  const missingEvidence = await db(database => database.prepare("SELECT upstream_status FROM ds_generation_events WHERE id=?")
    .bind(missing.requestId).first());
  assert.deepEqual(missingEvidence, { upstream_status: 404 });
  const listed = (await (await modelList(googleOperator)).json()).models;
  assert.equal(listed.find(model => model.id === budgetId).availability, "provider_unavailable");
  assert.equal(listed.find(model => model.id === levelId).availability, "ready");
  const knownMissing = payload(budgetId, "must not dispatch");
  const blockedMissing = await post("/api/chat", knownMissing, googleOperator.cookie);
  assert.equal(blockedMissing.status, 424);
  assert.deepEqual(await blockedMissing.json(), { error: "PROVIDER_MODEL_UNAVAILABLE", requestId: knownMissing.requestId });
  assert.equal(await loggedOutcome(knownMissing.requestId), null);

  const timed = payload(google, "time limit");
  const timedResponse = await fetch(origin + "/api/chat", {
    method: "POST", signal: AbortSignal.timeout(20_000), body: JSON.stringify(timed),
    headers: { Origin: origin, Cookie: googleOperator.cookie.join("; "), "Content-Type": "application/json", ...sessionHeaders(googleOperator.cookie) },
  });
  assert.equal(timedResponse.status, 200);
  assert.deepEqual(decodeEvents(await timedResponse.text()), [
    { type: "delta", channel: "thinking", text: "仍在思考。" },
    { type: "error", error: "GENERATION_TIMEOUT", requestId: timed.requestId },
  ]);
  const timedOutcome = await loggedOutcome(timed.requestId);
  assert.equal(timedOutcome.attempts, 1);
  assert.equal(timedOutcome.outcome, "timed_out");
  assert.equal(timedOutcome.thinking_tokens, null);

  identity.revokeSubject("task11-ordinary");
  assert.equal((await modelList(ordinary)).status, 401);
  assert.equal((await post("/api/chat", payload(google, "revoked"), ordinary.cookie)).status, 401);
});
