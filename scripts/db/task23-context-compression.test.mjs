import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { projectMigrations } from "./local.mjs";
import { migrationNames } from "./migrations.mjs";
import { syntheticWalletFunding } from "./task27/funding-fixture.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  stdin: { contents: [
    'export * from "./server/ds-context/planning.ts";',
    'export { addCompressedContext } from "./server/ds-context/chat-memory.ts";',
    'export * from "./server/ds-context/runtime.ts";',
    'export * from "./server/ds-context/settings.ts";',
    'export * from "./server/ds-context/store.ts";',
    'export { freeMonth } from "./server/ds-chat/quota.ts";',
    'export { freeUsageScope } from "./server/ds-chat/account-usage.ts";',
    'export { createWalletOrder, reviewWalletOrder } from "./server/ds-wallet/orders.ts";',
    'export { beijingPricingDay, publishPriceObservation } from "./server/ds-pricing/store.ts";',
    'export { deepSeekChatPriceMeter } from "./server/ds-pricing/deepseek.ts";',
  ].join("\n"), resolveDir: root, loader: "ts" },
  platform: "neutral", format: "esm", mainFields: ["module", "main"], bundle: true, write: false,
});
const compression = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
const model = { id: "current-deepseek", provider: "deepseek", externalId: "deepseek-flash" };
const otherModel = { id: "isolated-google", provider: "google", externalId: "gemini-3.6-flash" };
const freshPolicy = { revision: 0, enabled: true, authorized: true, modelMode: "current", modelId: null,
  allowCrossProvider: false };
const sessionIssuer = "https://identity.example.test";
const stamp = position => new Date(Date.UTC(2026, 9, 10, 0, position)).toISOString();
const rawId = (conversationId, position) => conversationId + "-" + position;
const answerId = (conversationId, position) => rawId(conversationId, position) + "-reply";

test("M16 oversized turns allow compression to advance and old verbatim anchors survive a later model omission", async t => {
  const fx = await fixture(t);
  const owner = await fx.actor();
  const scope = await fx.conversation(owner, 40);
  await compression.writeContextCompressionSettings(fx.db, owner, freshPolicy);
  const early = "我确认：北岸项目交付日期为 2027-03-11。";
  const instruction = "进度提要：下一步核对设备清单 IR-207。";
  const long = "长文开始 订单号 ML-037。\n" + "这是一段中间应省略的重复测试文本。".repeat(5_000) + instruction;
  await fx.db.batch([
    fx.db.prepare("UPDATE chat_messages SET content=? WHERE id=?").bind(long, rawId(scope.conversationId, 1)),
    fx.db.prepare("UPDATE chat_messages SET content=? WHERE id=?").bind(early, rawId(scope.conversationId, 2)),
  ]);
  const first = await compression.planContextCompression(fx.db, owner, scope);
  assert.equal(first.raw.length, 12);
  assert.match(first.raw[0].prompt, /^长文开始 订单号 ML-037。/u);
  assert.ok(first.raw[0].prompt.endsWith(instruction));
  assert.ok(Buffer.byteLength(first.raw[0].prompt) < 5_000);
  assert.equal(first.raw[1].prompt, early);
  const source = { messageId: first.raw[1].messageId, attemptId: null, position: 2 };
  const retained = compression.readPlanEntries(first, { entries: [] }, true);
  assert.deepEqual(retained, [{ kind: "fact", text: early, sources: [source] }]);
  const next = { ...first, previousEntries: retained, raw: first.raw.slice(2) };
  assert.deepEqual(compression.readPlanEntries(next, { entries: [] }, true), retained);
  const trace = newTrace(owner);
  assert.equal((await run(fx, owner, scope, simulatedPorts(trace, { entries: () => retained })))?.status, "completed");
  assert.equal((await compression.readContextSummary(fx.db, owner, scope))?.throughPosition, 12);
  assert.equal(await fx.db.prepare("SELECT content FROM chat_messages WHERE id=?")
    .bind(rawId(scope.conversationId, 1)).first("content"), long);
});

async function fixture(t) {
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response(null, {status: 404}); } };',
    compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() },
    outboundService() { throw Error("compression acceptance has no external network"); },
  }));
  t.after(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  for (const name of await migrationNames(projectMigrations)) {
    const sql = unstable_splitSqlQuery(await readFile(join(projectMigrations, name), "utf8"));
    await db.batch(sql.map(statement => db.prepare(statement)));
  }
  async function actor() {
    const userId = randomUUID(), tokenDigest = randomBytes(32).toString("base64url");
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(sessionIssuer, userId, userId),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
        + " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+3600)").bind(
        tokenDigest, userId, sessionIssuer, userId, randomBytes(32).toString("base64url")),
    ]);
    return { userId, tokenDigest };
  }
  async function conversation(owner, count) {
    const conversationId = randomUUID(), branchId = randomUUID();
    await db.batch([
      db.prepare("INSERT INTO conversations(id,user_id,role_key,title) VALUES(?,?,'general','Synthetic Task 23')").bind(
        conversationId, owner.userId),
      db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(branchId, conversationId),
      db.prepare("UPDATE conversations SET active_branch_id=? WHERE id=?").bind(branchId, conversationId),
    ]);
    for (let offset = 1; offset <= count; offset += 20) {
      const statements = [];
      for (let i = offset; i <= Math.min(count, offset + 19); i++) {
        const mid = rawId(conversationId, i), aid = answerId(conversationId, i);
        statements.push(
          db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content,created_at) VALUES(?,?,'user',?,?)")
            .bind(mid, conversationId, "人物-" + i + " 完成阶段，限制不得替换现有交付。", stamp(i)),
          db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,?)")
            .bind(branchId, conversationId, mid, i),
          db.prepare("INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,persona,"
            + "thinking_json,state,answer,created_at,updated_at) VALUES(?,?,?,?,'synthetic','{}','general','{}','done',?,?,?)")
            .bind(aid, conversationId, branchId, mid, "Older synthetic reply " + i, stamp(i), stamp(i)),
          db.prepare("INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position) VALUES(?,?,?,1)")
            .bind(branchId, mid, aid),
        );
      }
      await db.batch(statements);
    }
    return { conversationId, branchId, revision: 1, roleRef: "general" };
  }
  return { db, actor, conversation };
}

function simulatedPorts(trace, change = {}) {
  const wallet = {
    async canReserve() { return change.walletAllowed !== false; },
    async reserve({ idempotencyKey }) {
      trace.reserve.add(idempotencyKey);
      return { status: "reserved", reservation: { id: "mock-" + idempotencyKey, expiresAt: Date.now() + 90_000 } };
    },
    async release() {},
    async settle({ usage, idempotencyKey }) {
      trace.settle.add(idempotencyKey);
      trace.lastSale = usage.sale;
      assert.equal(usage.attribution.accountId, trace.owner);
      return { id: "mock-" + idempotencyKey };
    },
  };
  return {
    wallet,
    transport: { async send(request, attribution) {
      assert.equal(request.provider, "deepseek");
      assert.equal(request.body.stream, false);
      trace.outputCaps.push(request.body.max_tokens);
      const data = JSON.parse(request.body.messages.at(-1).content);
      trace.payloads.push(data);
      const turn = data.turns[0];
      const entry = { kind: "fact", text: turn.prompt, sources: [{ messageId: turn.messageId, attemptId: null, position: turn.position }] };
      const entries = change.entries ? change.entries(data, entry) : [...data.previous, entry];
      await change.send?.();
      return { status: "response", response: {
        id: "isolated-" + attribution.jobId.slice(0, 25), model: request.model,
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ entries }) } }],
        usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 80,
          completion_tokens: 20, total_tokens: 120 },
      } };
    } },
    async reviewedPrices(attribution) {
      return ["uncached_input", "cached_input", "cache_write", "output", "reasoning"].map((meter, index) => ({
        id: "task23-synthetic-" + meter,
        meter: { provider: attribution.provider, model: attribution.model, service: "chat_completions", meter, unit: "token" },
        currency: { code: "USD", minorUnitExponent: 2 },
        reviewedAt: 1_760_000_000_000, effectiveFrom: 1_761_000_000_000, effectiveUntil: 2_000_000_000_000,
        review: "verified_complete", terms: { kind: "priced", rates: [{
          id: "task23-synthetic-rate-" + meter, basis: "list", priceForUnits: "1000000",
          priceMinorUnits: { numerator: String(index + 1), denominator: "1" },
          receipt: { sourceUrl: "https://api-docs.deepseek.com/quick_start/pricing/", retrievedAt: 1_759_000_000_000,
            snapshotSha256: "b".repeat(64) },
        }] },
      }));
    },
  };
}
const newTrace = owner => ({ owner: owner.userId, reserve: new Set(), settle: new Set(), payloads: [], outputCaps: [] });
const run = ({ db }, actor, scope, ports, current = model) =>
  compression.runContextCompression(db, actor, scope, current, [model, otherModel], ports);

test("M16 local Qwen compresses a real D1 batch and answers from the persisted summary", {
  skip: process.env.DS_TASK36_REAL_MODEL !== "1", timeout: 240_000,
}, async t => {
  const fx = await fixture(t);
  const { db } = fx;
  const owner = await fx.actor();
  const scope = await fx.conversation(owner, 40);
  const activeModel = { ...model, id: randomUUID(), revision: 1, credentialRevision: 1, connectionRevision: 1,
    discoveryGeneration: 1, apiKey: "isolated-task36-compression", inputTokenLimit: 32_000, contextWindow: 64_000 };
  const facts = [
    [2, "我确认：雾杉项目最终交接日期为 2027-03-11。"],
    [6, "我确认：雾杉项目的交接负责人为陈溪。"],
    [10, "我确认：雾杉项目的交接单号为 IR-207。"],
  ];
  await db.batch([
    db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
      VALUES('deepseek','Task36 isolated Qwen compression','enabled',?,?,1,1,1,?,unixepoch())`)
      .bind("a".repeat(24), "b".repeat(16), randomUUID()),
    db.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,chat_compatibility)
      VALUES(?,'deepseek',?,?,'all',0,?,?,'text_chat')`)
      .bind(activeModel.id, activeModel.externalId, activeModel.externalId, randomBytes(32).toString("base64url"), randomUUID()),
    ...[...facts, [3, "我确认：雾柏项目的交接日期为 2027-05-30，负责人陈榕，单号 RM-506。"]]
      .map(([position, content]) => db.prepare("UPDATE chat_messages SET content=? WHERE id=?")
        .bind(content, rawId(scope.conversationId, position))),
  ]);
  await compression.writeContextCompressionSettings(db, owner, freshPolicy);
  const nativeFetch = globalThis.fetch;
  let actual;
  let rawCount;
  const localEndpoint = "http://127.0.0.1:11446";
  const localModel = "qwen3:4b";
  async function localChat(messages, format, outputTokens) {
    const result = await nativeFetch(localEndpoint + "/api/chat", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(100_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: localModel, messages, stream: false, think: false,
        format, keep_alive: "5m", options: { temperature: 0, seed: 36, num_ctx: 8192, num_predict: outputTokens } }),
    });
    assert.ok(result.ok, await result.clone().text());
    const data = await result.json();
    assert.ok(data.done && data.message.content.trim());
    return data;
  }
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (input !== "https://api.deepseek.com/chat/completions") return nativeFetch(input, init);
    assert.equal(actual, undefined, "One compression request for the first batch");
    const request = JSON.parse(init.body);
    const inputTurns = JSON.parse(request.messages.at(-1).content).turns;
    rawCount = inputTurns.length;
    assert.deepEqual(inputTurns.map(turn => turn.position), Array.from({ length: 12 }, (_, i) => i + 1));
    const format = JSON.parse(request.messages[0].content.split("\nJSON schema: ").at(-1));
    actual = await localChat(request.messages, format, request.max_tokens);
    assert.ok(Array.isArray(JSON.parse(actual.message.content).entries));
    return Response.json({ id: "task36-local-qwen-compress", model: request.model,
      choices: [{ finish_reason: "stop", message: { content: actual.message.content } }],
      usage: { prompt_tokens: actual.prompt_eval_count, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: actual.prompt_eval_count,
        completion_tokens: actual.eval_count, total_tokens: actual.prompt_eval_count + actual.eval_count } });
  });
  const result = await compression.runUnbilledContextCompression(db, owner, scope, activeModel, activeModel, null);
  assert.equal(result?.status, "completed", JSON.stringify(result));
  assert.ok(actual, "Compression ran through the isolated local model");
  const summary = await compression.readContextSummary(db, owner, scope);
  assert.equal(summary?.throughPosition, 12);
  assert.equal(summary?.fromPosition, 1);
  for (const [position, text] of facts) {
    assert.ok(summary.entries.some(entry => entry.kind === "fact" && entry.text === text
      && entry.sources.some(source => source.position === position && source.messageId === rawId(scope.conversationId, position)
        && source.attemptId === null)), "Missing stored verbatim anchor " + position);
  }
  const question = "只查正式名称为「雾杉项目」的已确认记录。请返回该项目的交接日期、负责人和交接单号。";
  const input = [{ role: "system", content: "请根据已提供的信息回答。" }, { role: "user", content: question }];
  const messages = compression.addCompressedContext(input, summary, 1_500, question);
  assert.notDeepEqual(messages, input);
  const expected = { handoverDate: "2027-03-11", responsiblePerson: "陈溪", handoverId: "IR-207" };
  const answer = await localChat(messages, { type: "object", properties: {
    handoverDate: { type: "string", description: "交接日期，YYYY-MM-DD" },
    responsiblePerson: { type: "string", description: "负责人姓名" },
    handoverId: { type: "string", description: "交接单号" },
  }, required: Object.keys(expected), additionalProperties: false }, 256);
  const recovered = JSON.parse(answer.message.content);
  t.diagnostic(JSON.stringify({ realModel: localModel, syntheticData: true, providerFees: 0, sourceTurns: rawCount,
    compressionPromptTokens: actual.prompt_eval_count, compressionAnswerTokens: actual.eval_count,
    modelEntries: JSON.parse(actual.message.content).entries.length, persistedEntries: summary.entries.length,
    exactAnchors: facts.length, injectedBytes: Buffer.byteLength(messages.at(-1).content) - Buffer.byteLength(question),
    answerPromptTokens: answer.prompt_eval_count, answerTokens: answer.eval_count, recovered }));
  assert.deepEqual(recovered, expected);
});

test("Task 28 production compression writes a summary against its verified CNY wallet settlement", async t => {
  const fx = await fixture(t);
  const { db } = fx;
  const owner = await fx.actor();
  const conversation = await fx.conversation(owner, 30);
  const scope = { ...conversation, beforePosition: 13 };
  const activeModel = { ...model, id: randomUUID(), revision: 1, credentialRevision: 1, connectionRevision: 1,
    discoveryGeneration: 1, apiKey: "fixture-context-model-key", inputTokenLimit: 32_000, contextWindow: 64_000 };
  const clock = Date.now();
  await db.batch([
    db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
      VALUES('deepseek','Synthetic compression','enabled',?, ?,1,1,1,?,unixepoch())`)
      .bind("a".repeat(24), "b".repeat(16), randomUUID()),
    db.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,chat_compatibility)
      VALUES(?,'deepseek',?,?,'all',0,?,?,'text_chat')`)
      .bind(activeModel.id, activeModel.externalId, activeModel.externalId, randomBytes(32).toString("base64url"), randomUUID()),
    db.prepare(`INSERT INTO ds_wallet_spending_consent(user_id,revision,budget_micros,enabled,automatic,changed_at)
      VALUES(?,1,1,1,1,?)`).bind(owner.userId, clock),
  ]);
  await compression.writeContextCompressionSettings(db, owner, freshPolicy);
  const fund = await syntheticWalletFunding(db, compression);
  assert.equal((await fund(owner, "task28-compression-funding", 100, "wechat_pay"))?.status, "confirmed");
  await compression.publishPriceObservation(db, { checkedAt: clock, dayStart: compression.beijingPricingDay(clock), state: "verified",
    snapshotSha256: "a".repeat(64), tariffs: ["cached_input", "uncached_input", "output"].map(name => ({
      meter: compression.deepSeekChatPriceMeter(activeModel.externalId, name),
      rates: [{ id: "task28-compression-synthetic", basis: "list", priceForUnits: "1000000",
        priceMinorUnits: { numerator: "100", denominator: "1" } }],
    })) });
  const userKey = "ds-user-v1:" + owner.userId;
  const free = compression.freeUsageScope({ DS_PLATFORM_USAGE_ONLY: "true", DS_CHAT_FREE_MODEL_ID: activeModel.id }, {
    userKey, emailKey: randomBytes(32).toString("base64url"), sourceUserKeys: [], relatedEmailKeys: [],
  }, false);
  await db.prepare(`INSERT INTO ds_unbilled_usage
    (id,account_id,operation_key,activity,provider,created_at,state,token_hold,tokens,free_month,free_user_key)
    VALUES(?,?,?,'memory','deepseek',?,'settled',1000000,1000000,?,?)`)
    .bind(randomUUID(), owner.userId, randomUUID(), clock, compression.freeMonth(new Date(clock), free.timeZone), userKey).run();
  const original = globalThis.fetch;
  let dispatches = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (input !== "https://api.deepseek.com/chat/completions") return original(input, init);
    const request = JSON.parse(init.body);
    const data = JSON.parse(request.messages.at(-1).content);
    const turn = data.turns[0];
    assert.equal(init.redirect, "manual");
    assert.equal(request.model, activeModel.externalId);
    dispatches++;
    if (dispatches === 2) {
      const appended = rawId(scope.conversationId, 31);
      await db.batch([
        db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content,created_at) VALUES(?,?,'user',?,?)")
          .bind(appended, scope.conversationId, "这是压缩派发之后追加的原始消息。", stamp(31)),
        db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,31)")
          .bind(scope.branchId, scope.conversationId, appended),
        db.prepare("UPDATE conversations SET revision=revision+1 WHERE id=?").bind(scope.conversationId),
      ]);
    }
    const proposal = { entries: [{ kind: "continuity", text: turn.prompt,
      sources: [{ messageId: turn.messageId, attemptId: null, position: turn.position }] }] };
    return Response.json({ id: "verified-compression-" + dispatches, model: request.model,
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(proposal) } }],
      usage: { prompt_tokens: 20, prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 13, completion_tokens: 3, total_tokens: 23 } });
  });
  const wallet = { env: { DS_WALLET_CHARGING_ENABLED: "true", DS_WALLET_AUTOMATIC_CHARGING_ENABLED: "true" },
    async supplierStock() { return { observedAt: Date.now(), lanes: [{ currency: "CNY", balanceMicros: "10000000", reservedMicros: 50_000 }] }; } };
  const compress = () => compression.runUnbilledContextCompression(db, owner, scope, activeModel, activeModel, free, { wallet });
  assert.equal((await compress())?.status, "authorization_required");
  assert.equal(dispatches, 0);
  await db.prepare("UPDATE ds_wallet_spending_consent SET budget_micros=100000,revision=2 WHERE user_id=?")
    .bind(owner.userId).run();
  // The old positive sentinel values stay unchanged when the shared budget is raised.
  assert.deepEqual(await db.prepare("SELECT single_budget_micros,daily_budget_micros,period_budget_micros"
    + " FROM ds_context_compression_settings WHERE user_id=?").bind(owner.userId).first(),
    { single_budget_micros: 1, daily_budget_micros: 1, period_budget_micros: 1 });
  assert.equal((await compress())?.status, "completed");
  assert.equal((await compress())?.status ?? "no_new_context", "no_new_context");
  assert.equal(dispatches, 1);
  const summary = await compression.readContextSummary(db, owner, scope);
  assert.equal(summary?.throughPosition, 12);
  assert.match(summary.content, /人物-1 /u);
  assert.deepEqual(await db.prepare(`SELECT c.funding,s.charged_micros,h.state FROM ds_context_summaries sm
    JOIN ds_intelligent_memory_tasks t ON t.usage_event_id=sm.usage_event_id
    JOIN ds_wallet_call_settlements s ON s.posting_id=t.settlement_id
    JOIN ds_supplier_calls c ON c.id=s.call_id AND c.source_id=t.usage_event_id
    JOIN ds_wallet_holds h ON h.id=s.hold_id WHERE sm.id=?`).bind(summary.id).first(),
    { funding: "account_funded", charged_micros: 46, state: "settled" });

  const continuation = { ...scope, beforePosition: 22 };
  const started = await compression.runFlashContextCompression(db, owner, continuation, activeModel, wallet, false, async () => true);
  assert.equal(started?.status, "completed");
  assert.ok(started.proposalId, "A charged compression must retain its valid earlier coverage after an append");
  const updated = { ...continuation, revision: continuation.revision + 1 };
  const next = await compression.readContextSummary(db, owner, updated);
  assert.equal(next?.throughPosition, 21);
  assert.equal(next.historyRevision, continuation.revision);
  assert.equal(await db.prepare("SELECT content FROM chat_messages WHERE id=?")
    .bind(rawId(scope.conversationId, 31)).first("content"), "这是压缩派发之后追加的原始消息。");
  assert.equal(await compression.runFlashContextCompression(db, owner, updated, activeModel, wallet, false, async () => true), null);
  assert.equal(dispatches, 2);
});

test("Task23 rolling summaries persist with one mock charge per batch, preserve raw history and inherit only a shared prefix", async t => {
  const fx = await fixture(t);
  const owner = await fx.actor();
  const outsider = await fx.actor();
  const scope = await fx.conversation(owner, 40);
  const { db } = fx;
  const policy = await compression.writeContextCompressionSettings(db, owner, freshPolicy);
  assert.equal(policy.revision, 1);
  assert.equal(await compression.compressionStatus(db, owner, scope), "paused");
  await assert.rejects(compression.writeContextCompressionSettings(db, owner, freshPolicy), { code: "MEMORY_REVISION_CONFLICT" });
  const trace = newTrace(owner), ports = simulatedPorts(trace);
  await Promise.all([run(fx, owner, scope, ports), run(fx, owner, scope, ports)]);
  assert.equal(trace.payloads.length, 1);
  const first = await compression.readContextSummary(db, owner, scope);
  assert.equal(first?.throughPosition, 12);
  assert.equal(first.actualMicros > 0, true);
  assert.match(first.content, /人物-1 /u);
  assert.equal(await compression.readContextSummary(db, outsider, scope), null);
  assert.equal(await compression.readContextSummary(db, owner, { ...scope, beforePosition: 12 }), null);
  assert.equal(await compression.readContextSummary(db, owner, { ...scope, beforeTimestamp: stamp(12) }), null);
  const secondTask = await run(fx, owner, scope, ports);
  assert.equal(secondTask?.status, "completed");
  const second = await compression.readContextSummary(db, owner, scope);
  assert.equal(second?.throughPosition, 24);
  assert.equal(trace.payloads.length, 2, JSON.stringify(secondTask));
  assert.equal(trace.payloads[1].turns[0].position, 13);
  assert.equal(trace.payloads[1].previous[0].sources[0].position, 1);
  assert.match(second.content, /人物-1 /u);
  assert.match(second.content, /人物-13 /u);
  assert.equal(trace.reserve.size, 2);
  assert.equal(trace.settle.size, 2);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM chat_messages").first("total"), 40);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM chat_history_attempts").first("total"), 40);

  const branchId = randomUUID();
  await db.batch([
    db.prepare("INSERT INTO chat_history_branches(id,conversation_id,parent_branch_id,fork_message_id) VALUES(?,?,?,?)")
      .bind(branchId, scope.conversationId, scope.branchId, rawId(scope.conversationId, 17)),
    db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position)"
      + " SELECT ?,conversation_id,message_id,position FROM chat_history_branch_messages WHERE branch_id=? AND position<17")
      .bind(branchId, scope.branchId),
    db.prepare("INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position)"
      + " SELECT ?,a.message_id,a.attempt_id,a.position FROM chat_history_branch_attempts a"
      + " JOIN chat_history_branch_messages bm ON bm.branch_id=? AND bm.message_id=a.message_id WHERE a.branch_id=?")
      .bind(branchId, branchId, scope.branchId),
    db.prepare("UPDATE conversations SET active_branch_id=?,revision=2 WHERE id=?").bind(branchId, scope.conversationId),
  ]);
  const fork = { ...scope, branchId, revision: 2 };
  const inherited = await compression.readContextSummary(db, owner, fork);
  assert.equal(inherited?.sourceBranchId, scope.branchId);
  assert.equal(inherited.throughPosition, 12);
  assert.equal(inherited.branchId, fork.branchId);
  const nextAttempt = randomUUID();
  await db.batch([
    db.prepare("INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,persona,"
      + "thinking_json,state,answer) VALUES(?,?,?,?,'another','{}','general','{}','done','Another selected response')")
      .bind(nextAttempt, scope.conversationId, branchId, rawId(scope.conversationId, 8)),
    db.prepare("INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position) VALUES(?,?,?,2)")
      .bind(branchId, rawId(scope.conversationId, 8), nextAttempt),
  ]);
  assert.equal(await compression.readContextSummary(db, owner, fork), null);
  await db.prepare("UPDATE conversations SET active_branch_id=?,revision=3 WHERE id=?").bind(scope.branchId, scope.conversationId).run();
  const current = { ...scope, revision: 3 };
  assert.equal((await compression.readContextSummary(db, owner, current)).id, second.id);
  await db.prepare("INSERT INTO ds_conversation_memory_settings(conversation_id,user_id,enabled) VALUES(?,?,0)")
    .bind(scope.conversationId, owner.userId).run();
  assert.equal(await compression.readContextSummary(db, owner, current), null);
  assert.equal(await compression.planContextCompression(db, owner, current), null);
  assert.equal(await compression.compressionStatus(db, owner, current, true), "disabled");
  assert.equal(await db.prepare("SELECT count(*) FROM chat_messages").first("count(*)"), 40);
  await compression.writeContextCompressionSettings(db, owner, { ...policy, enabled: false, authorized: false });
  assert.equal(await compression.readContextSummary(db, owner, current), null);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM ds_context_summaries WHERE entries_json<>'[]'").first("total"), 0);
});

test("Task23 the shared wallet limit and provider permission fail closed, and invalid model claims cannot persist", async t => {
  const fx = await fixture(t);
  const owner = await fx.actor();
  const scope = await fx.conversation(owner, 24);
  const trace = newTrace(owner);
  assert.equal(await run(fx, owner, scope, simulatedPorts(trace)), null);
  let policy = await compression.writeContextCompressionSettings(fx.db, owner, freshPolicy);
  assert.deepEqual(policy, { ...freshPolicy, revision: 1 });
  assert.equal(await run(fx, owner, scope, simulatedPorts(trace, { walletAllowed: false })), null);
  assert.equal(trace.payloads.length, 0);
  policy = await compression.writeContextCompressionSettings(fx.db, owner, { ...policy,
    modelMode: "specific", modelId: otherModel.id });
  assert.equal(await run(fx, owner, scope, simulatedPorts(trace)), null);
  assert.equal(trace.payloads.length, 0);
  await compression.writeContextCompressionSettings(fx.db, owner, { ...policy, modelMode: "current", modelId: null });
  assert.equal(await run(fx, owner, scope, simulatedPorts(trace), { ...model, inputTokenLimit: 256 }), null);
  assert.equal(await run(fx, owner, scope, simulatedPorts(trace), { ...model, outputTokenLimit: 127 }), null);
  assert.equal(trace.payloads.length, 0);
  assert.equal(trace.reserve.size, 0);
  const plan = await compression.planContextCompression(fx.db, owner, scope);
  const [origin, ...remaining] = plan.raw;
  const quote = { kind: "fact", text: "I work in the Senate",
    sources: [{ messageId: origin.messageId, attemptId: null, position: origin.position }] };
  const hypothetical = "Hypothetically, if I work in the Senate, how would I schedule lunch? This is fictional.";
  const altered = { ...plan, raw: [{ ...origin, prompt: hypothetical }, ...remaining] };
  assert.equal(compression.readPlanEntries(altered, { entries: [quote] }), null);
  assert.equal(compression.readPlanEntries(altered, { entries: [{ ...quote, text: hypothetical }] })[0].kind, "continuity");
  const explicit = "I confirm: I work in the Senate.";
  assert.equal(compression.readPlanEntries({ ...plan, raw: [{ ...origin, prompt: explicit }, ...remaining] },
    { entries: [{ ...quote, text: explicit }] })[0].kind, "fact");
  const task = await run(fx, owner, scope, simulatedPorts(trace, {
    entries(_data, entry) { return [{ ...entry, text: "Invented evidence not supported by the raw prompt" }]; },
  }), { ...model, contextWindow: 8192, outputTokenLimit: 256 });
  assert.equal(task?.status, "completed");
  assert.equal(trace.payloads.length, 1);
  assert.deepEqual(trace.outputCaps, [256]);
  assert.equal(trace.settle.size, 1);
  assert.equal(await compression.readContextSummary(fx.db, owner, scope), null);
});

test("Task23 rechecks memory expiration and revocation during a settled mock compression", async t => {
  const fx = await fixture(t);
  const owner = await fx.actor();
  const scope = await fx.conversation(owner, 24);
  const { db } = fx;
  const policy = await compression.writeContextCompressionSettings(db, owner, freshPolicy);
  const memoryId = randomUUID();
  await db.batch([
    db.prepare("INSERT INTO ds_conversation_memory_settings(conversation_id,user_id,enabled) VALUES(?,?,1)")
      .bind(scope.conversationId, owner.userId),
    db.prepare("INSERT INTO ds_conversation_memories(id,user_id,conversation_id,branch_id,category,content,"
      + "source_type,source_history_revision,created_at,updated_at) VALUES(?,?,?,?,'fact',?,'manual',1,?,?)")
      .bind(memoryId, owner.userId, scope.conversationId, scope.branchId, "可撤回的会话资料", stamp(1), stamp(1)),
    db.prepare("INSERT INTO ds_intelligent_memory_facts(layer,memory_id,user_id,scope_key,valid_until,status,nature,"
      + "source_conversation_id,source_branch_id,source_message_id,revision,confirmed)"
      + " VALUES('conversation',?,?,?,'2030-01-01T00:00:00.000Z','current','fact',?,?,?,1,1)")
      .bind(memoryId, owner.userId, scope.conversationId, scope.conversationId, scope.branchId, rawId(scope.conversationId, 1)),
  ]);
  const trace = newTrace(owner);
  const first = await run(fx, owner, scope, simulatedPorts(trace));
  assert.equal(first?.status, "completed");
  assert.equal(trace.payloads[0].confirmedConversationMemory[0].id, memoryId);
  assert.ok(await compression.readContextSummary(db, owner, scope));
  await db.prepare("UPDATE ds_intelligent_memory_facts SET valid_until=? WHERE memory_id=?").bind(stamp(2), memoryId).run();
  assert.equal(await compression.readContextSummary(db, owner, scope), null);

  const next = await fx.conversation(owner, 24);
  const during = await run(fx, owner, next, simulatedPorts(trace, {
    async send() {
      await compression.writeContextCompressionSettings(db, owner, { ...policy, enabled: false, authorized: false });
    },
  }));
  assert.equal(during.status, "completed");
  assert.equal(during.reason, "proposal_source_unavailable");
  assert.equal(trace.payloads.length, 2);
  assert.equal(trace.settle.size, 2);
  assert.equal(await compression.readContextSummary(db, owner, next), null);
  assert.equal(await run(fx, owner, next, simulatedPorts(trace)), null);
  assert.equal(trace.payloads.length, 2);
});

test("Task23 planner bounds each compression input over 100, 500 and 1,000 original turns", async t => {
  const fx = await fixture(t);
  const owner = await fx.actor();
  await compression.writeContextCompressionSettings(fx.db, owner, freshPolicy);
  for (const count of [100, 500, 1000]) {
    const scope = await fx.conversation(owner, count);
    const start = performance.now();
    const plan = await compression.planContextCompression(fx.db, owner, scope);
    const elapsed = performance.now() - start;
    assert.equal(plan.raw.length, 12);
    assert.equal(plan.throughPosition, 12);
    assert.equal(plan.scope.beforePosition, count - 7);
    assert.equal(await fx.db.prepare("SELECT count(*) AS count FROM chat_history_branch_messages WHERE branch_id=?")
      .bind(scope.branchId).first("count"), count);
    assert.equal(compression.readPlanEntries(plan, { entries: [{
      kind: "continuity", text: "Untrusted cross-branch citation",
      sources: [{ messageId: "different-branch", attemptId: null, position: 1 }],
    }] }), null);
    t.diagnostic(count + " turns, " + plan.raw.length + " input turns, local D1 planner " + elapsed.toFixed(1) + " ms");
  }
});
