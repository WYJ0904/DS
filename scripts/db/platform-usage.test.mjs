import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { randomToken } from "../auth/harness.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { projectMigrations } from "./local.mjs";
import { migrationNames } from "./migrations.mjs";

async function withUsageDatabase(t, run) {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {}", compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() },
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  for (const name of await migrationNames(projectMigrations)) {
    const sql = await readFile(join(projectMigrations, name), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  return run(db);
}

const { outputFiles } = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: [
    'export * from "./server/ds-chat/account-usage";',
    'export * from "./server/ds-chat/quota";',
    'export * from "./server/ds-chat/usage";',
    'export * from "./server/ds-usage/calls";',
    'export { runUnbilledMemoryTask } from "./server/ds-intelligent-memory/tasks";',
    'export * from "./server/ds-usage/model-usage";',
    'export * from "./server/ds-memory/defaults";',
    'export { createMemory, listMemories } from "./server/ds-memory/store";',
  ].join("\n") },
  bundle: true, write: false, format: "esm", platform: "node",
});
const ds = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const model = {
  id: randomUUID(), provider: "deepseek", externalId: "deepseek-flash", revision: 1,
  credentialRevision: 1, discoveryGeneration: 1, thinkingCapability: { protocol: "deepseek-chat-completions" },
};
const config = { selection: { choice: "low", version: "fixture" }, parameters: {}, outputTokenCap: 100 };
const env = { DS_ENV: "production", DS_PLATFORM_USAGE_ONLY: "true", DS_CHAT_FREE_MODEL_ID: model.id,
  DS_CHAT_LEGACY_TRIAL_ENABLED: "true", DS_USER_MEMORY_ENABLED: "true", DS_ROLE_MEMORY_ENABLED: "true",
  DS_CONVERSATION_MEMORY_ENABLED: "true", DS_INTELLIGENT_MEMORY_ENABLED: "true",
  DS_HISTORY_RETRIEVAL_ENABLED: "true", DS_CONTEXT_COMPRESSION_ENABLED: "true" };

async function account(db, staff = false) {
  const userId = randomUUID(), tokenDigest = randomToken(), emailKey = randomToken();
  const issuer = "https://usage-identity.example.test";
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
    db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
    db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) "
      + "VALUES(?,?,?,?,?,unixepoch(),unixepoch()+3600)").bind(tokenDigest, userId, issuer, userId, randomToken()),
    ...(staff ? [db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(userId)] : []),
  ]);
  return { userId, tokenDigest, qualification: { userKey: "ds-user-v1:" + userId, emailKey, sourceUserKeys: [], relatedEmailKeys: [] } };
}

test("formal usage-only path enforces the monthly free contract atomically and measures each token once", { timeout: 90_000 }, async t => {
  await withUsageDatabase(t, async db => {
    await verifyIndependentHiddenCalls(t, db);
    const actor = await account(db);
    const staff = await account(db, true);
    const call = { accountId: actor.userId, requestId: "chat-1", sourceId: "chat-1", id: "verified-call",
      model: "deepseek-flash", provider: "deepseek", activity: "chat", funding: "free" };
    await ds.beginSupplierCall(db, call);
    await assert.rejects(() => ds.beginSupplierCall(db, call));
    const raw = { prompt_tokens: 65, prompt_cache_hit_tokens: 12, prompt_cache_miss_tokens: 53,
      completion_tokens: 13, completion_tokens_details: { reasoning_tokens: 8 }, total_tokens: 78,
      server_tool_use: { tool_search: 2 } };
    const measuredCall = ds.normalizeModelUsage(call.provider, raw);
    await ds.finishSupplierCall(db, call.id, { status: "completed", ...measuredCall, rawUsage: ds.modelUsageSnapshot(raw) });
    await ds.finishSupplierCall(db, call.id, { status: "failed" });
    const recorded = await db.prepare("SELECT status,evidence_state,cost_amount,meters_json FROM ds_supplier_calls WHERE id=?")
      .bind(call.id).first();
    assert.deepEqual([recorded.status, recorded.evidence_state, recorded.cost_amount], ["completed","measured",null]);
    const independent = JSON.parse(recorded.meters_json).filter(m => !m.includedIn);
    assert.equal(independent.reduce((sum, m) => sum + Number(m.units), 0), 78);
    const scope = ds.freeUsageScope(env, actor.qualification, false);
    assert.equal(scope.timeZone, "Asia/Hong_Kong");
    assert.equal(ds.chatUsagePolicy(env, false).mode, "free");
    assert.equal(ds.freeUsageScope(env, staff.qualification, true), null);
    const commercialActor = await account(db);
    const commercialEnv = { ...env, DS_TERMS_VERSION: "ds-terms-2026-12-v2" };
    const off = { ...config, selection: { ...config.selection, choice: "off" } };
    const commercialAccess = ds.authorizeChatAccess(ds.chatUsagePolicy(commercialEnv, false), commercialEnv,
      commercialActor.qualification, model, off, false);
    const first = { id: randomUUID(), model, purpose: "chat", configuration: off, access: commercialAccess, usageOnly: true };
    commercialAccess.scope.tokenHold = 1_000_005;
    await ds.reserveGeneration(db, commercialActor, first);
    await ds.adjustGenerationTokenHold(db, commercialActor, first.id, commercialAccess.scope, 1_000_010);
    await ds.finishGeneration(db, first.id, "completed", null, {
      upstreamId: first.id, inputTokens: 999_900, outputTokens: 102, cachedInputTokens: 9, thinkingTokens: 6, upstreamStatus: 200,
    }, "stop");
    assert.equal((await ds.readMonthlyFreeUsage(db, commercialAccess.scope)).tokens, 1_000_002);
    commercialAccess.scope.tokenHold = 100;
    await assert.rejects(ds.reserveGeneration(db, commercialActor, { ...first, id: randomUUID() }), { code: "FREE_MONTHLY_LIMIT" });
    assert.throws(() => ds.authorizeChatAccess(ds.chatUsagePolicy(env, false), env, actor.qualification,
      { ...model, externalId: "deepseek-v4-pro" }, config, false), { code: "FREE_CHAT_UNAVAILABLE" });
    const access = ds.authorizeChatAccess(ds.chatUsagePolicy(env, false), env, actor.qualification, model,
      { ...config, webMode: "search" }, true);
    access.scope.tokenHold = 150;
    const attempt = (access) => ({ id: randomUUID(), model, purpose: "chat", configuration: config, access, usageOnly: true });
    const attempts = Array.from({ length: 7 }, () => attempt(access));
    const sent = await Promise.allSettled(attempts.map(item => ds.reserveGeneration(db, actor, item)));
    const admitted = attempts.filter((_, index) => sent[index].status === "fulfilled");
    assert.equal(admitted.length, 5);
    assert.equal(sent.filter(result => result.status === "rejected" && result.reason.code === "FREE_MONTHLY_LIMIT").length, 2);
    assert.equal((await ds.readMonthlyFreeUsage(db, scope)).tokens, 750);
    const search = { activity: "search", provider: "deepseek", key: "request-search", scope, tokenHold: 0 };
    await assert.rejects(() => ds.reserveUnbilledUsage(db, actor, search), { code: "FREE_MONTHLY_LIMIT" });
    const allowedSearch = await ds.reserveUnbilledUsage(db, actor, { ...search, parentRequestId: admitted.at(-1).id });
    await ds.finishUnbilledUsage(db, allowedSearch, "settled", { tokens: 0, usage: [{ meter: { meter: "successful_requests", unit: "request" }, units: "1" }] });
    const vision = await ds.reserveUnbilledUsage(db, actor, {
      activity: "vision", provider: "deepseek", key: "request-vision", scope, tokenHold: 300, parentRequestId: admitted.at(-1).id,
    });
    await ds.finishUnbilledUsage(db, vision, "settled", { tokens: 210 });
    await ds.adjustGenerationTokenHold(db, actor, admitted[0].id, scope, 100);
    for (const [index, item] of admitted.entries()) {
      await ds.finishGeneration(db, item.id, index === 0 ? "canceled" : "completed", null, {
        upstreamId: item.id, inputTokens: 20, outputTokens: 10, cachedInputTokens: 9, thinkingTokens: 6, upstreamStatus: 200,
      }, "stop");
    }
    // Last-response counters on the generation still read 30. Two separately dispatched calls
    // carrying supplier evidence account for that generation exactly once in the monthly sum.
    const sourceId = admitted[0].id;
    for (const [i, tokens] of [[1, 29], [2, 11]]) {
      const id = "generation:" + sourceId + ":" + i;
      await ds.beginSupplierCall(db, { ...call, id, sourceId, requestId: sourceId });
      await ds.finishSupplierCall(db, id, { status: i === 1 ? "failed" : "completed", tokens,
        meters: [{ meter: "input", unit: "token", units: String(tokens) }] });
    }
    const usage = await ds.readMonthlyFreeUsage(db, scope);
    assert.deepEqual([usage.questions, usage.tokens, usage.questionLimit, usage.tokenLimit], [5, 370, 5, 1_000_000]);
    assert.equal(await db.prepare("SELECT count(*) FROM ds_wallet_postings").first("count(*)"), 0);
    await assert.rejects(() => ds.reserveUnbilledUsage(db, actor, { ...search, key: "later", parentRequestId: admitted[0].id }),
      { code: "FREE_MONTHLY_LIMIT" });

    const paying = await account(db);
    await db.batch(Array.from({ length: 20 }, () => db.prepare(`INSERT INTO ds_generation_events
      (id,user_id,model_id,provider,model_revision,credential_revision,purpose,started_at,lease_until,finished_at,outcome)
      VALUES(?,?,?,'deepseek',1,1,'chat',unixepoch()-300,unixepoch()-210,unixepoch()-299,'completed')`)
      .bind(randomUUID(), paying.userId, model.id)));
    await assert.rejects(() => ds.reserveGeneration(db, paying, attempt({ mode: "legacy" })), { code: "GENERATION_LIMIT" });
    const paidAttempt = attempt({ mode: "paid" });
    await ds.reserveGeneration(db, paying, paidAttempt);
    await assert.rejects(() => ds.reserveGeneration(db, paying, attempt({ mode: "paid" })), { code: "GENERATION_IN_PROGRESS" });
    await assert.rejects(() => ds.reserveGeneration(db, staff, attempt({ mode: "paid" })), { code: "CHAT_ACCESS_CHANGED" });
    assert.deepEqual(await db.prepare(`SELECT access_class,free_month,json_extract(thinking_config_json,'$.walletPaid') AS walletPaid
      FROM ds_generation_events WHERE id=?`).bind(paidAttempt.id).first(), { access_class: "legacy", free_month: null, walletPaid: 1 });
    await ds.finishGeneration(db, paidAttempt.id, "completed", null, {
      upstreamId: paidAttempt.id, inputTokens: 20, outputTokens: 10, cachedInputTokens: 0, thinkingTokens: 0, upstreamStatus: 200,
    }, "stop");

    const staffAccess = ds.authorizeChatAccess(ds.chatUsagePolicy(env, true), env, staff.qualification, model, config, false);
    for (let chat = 0; chat < 6; chat++) {
      const item = attempt(staffAccess);
      await ds.reserveGeneration(db, staff, item);
      if (chat === 0) {
        await assert.rejects(() => ds.reserveGeneration(db, staff, attempt(staffAccess)), { code: "GENERATION_IN_PROGRESS" });
      }
      await ds.recordDispatch(db, staff, item.id);
      await ds.finishGeneration(db, item.id, "completed", null, {
        upstreamId: item.id, inputTokens: 20, outputTokens: 10, cachedInputTokens: 0, thinkingTokens: 0, upstreamStatus: 200,
      }, "stop");
      await db.prepare("UPDATE ds_generation_events SET started_at=unixepoch()-120 WHERE id=?").bind(item.id).run();
    }
    const awaitingDispatch = attempt(staffAccess);
    await ds.reserveGeneration(db, staff, awaitingDispatch);
    await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?").bind(staff.userId).run();
    await assert.rejects(() => ds.recordDispatch(db, staff, awaitingDispatch.id), { code: "CHAT_ACCESS_CHANGED" });
    await assert.rejects(() => ds.reserveGeneration(db, staff, attempt(staffAccess)), { code: "CHAT_ACCESS_CHANGED" });
    assert.deepEqual(await db.prepare("SELECT attempts,free_month FROM ds_generation_events WHERE id=?")
      .bind(awaitingDispatch.id).first(), { attempts: 0, free_month: null });
    const full = await account(db);
    const tokenScope = ds.freeUsageScope(env, full.qualification, false);
    const compression = await ds.reserveUnbilledUsage(db, full, { activity: "compression", provider: "deepseek",
      key: "full-capacity", scope: tokenScope, tokenHold: 1_000_000 });
    await ds.finishUnbilledUsage(db, compression, "settled", { tokens: 1_000_000 });
    await assert.rejects(() => ds.reserveUnbilledUsage(db, full, { ...search, scope: tokenScope }),
      { code: "FREE_MONTHLY_LIMIT" });
  });
});

test("representative Flash quota rolls over at simulated Hong Kong midnight", { timeout: 90_000 }, async t => {
  await withUsageDatabase(t, async db => {
    const actor = await account(db);
    const access = ds.authorizeChatAccess(ds.chatUsagePolicy(env, false), env, actor.qualification, model, config, false);
    access.scope.tokenHold = 50;
    const attempt = () => ({ id: randomUUID(), model, purpose: "chat", configuration: config, access, usageOnly: true });
    const before = new Date("2026-11-30T15:59:59Z");
    const midnight = new Date("2026-11-30T16:00:00Z");
    t.mock.timers.enable({ apis: ["Date"], now: before });
    try {
      for (let index = 0; index < 5; index++) {
        const item = attempt();
        await ds.reserveGeneration(db, actor, item);
        await ds.finishGeneration(db, item.id, "completed", null, {
          upstreamId: item.id, inputTokens: 35, outputTokens: 15, cachedInputTokens: 0,
          thinkingTokens: 0, upstreamStatus: 200,
        }, "stop");
      }
      await assert.rejects(() => ds.reserveGeneration(db, actor, attempt()), { code: "FREE_MONTHLY_LIMIT" });
      const full = await ds.readMonthlyFreeUsage(db, access.scope);
      assert.deepEqual([full.month, full.questions, full.tokens], ["2026-11", 5, 250]);

      t.mock.timers.setTime(midnight.getTime());
      const reset = await ds.readMonthlyFreeUsage(db, access.scope);
      assert.deepEqual([reset.month, reset.questions, reset.tokens], ["2026-12", 0, 0]);
      const accepted = attempt();
      await ds.reserveGeneration(db, actor, accepted);
      assert.deepEqual(await db.prepare("SELECT free_month,free_token_hold FROM ds_generation_events WHERE id=?")
        .bind(accepted.id).first(), { free_month: "2026-12", free_token_hold: 50 });
      assert.equal(await db.prepare("SELECT count(*) FROM ds_generation_events WHERE free_month='2026-11'").first("count(*)"), 5);
      assert.equal(await db.prepare("SELECT count(*) FROM ds_supplier_calls").first("count(*)"), 0);
      assert.equal(await db.prepare("SELECT count(*) FROM ds_wallet_postings").first("count(*)"), 0);
    } finally { t.mock.timers.reset(); }
  });
});

test("operational generation limits constrain current staff without changing free entitlement", { timeout: 90_000 }, async t => {
  await withUsageDatabase(t, async db => {
    const staff = await account(db, true);
    const other = await account(db, true);
    const limits = ds.generationAdmissionLimits({
      DS_CHAT_MAX_USER_PER_MINUTE: "2", DS_CHAT_MAX_USER_CONCURRENT: "1", DS_CHAT_MAX_CONCURRENT: "1",
    });
    assert.throws(() => ds.generationAdmissionLimits({ DS_CHAT_MAX_USER_CONCURRENT: "0" }), { code: "CHAT_UNAVAILABLE" });
    const attempt = (id, purpose = "chat") => ({
      id, model, purpose, configuration: config, access: { mode: "staff" }, usageOnly: true, ...limits,
    });
    const e = { upstreamId: null, inputTokens: null, outputTokens: null, cachedInputTokens: null,
      thinkingTokens: null, upstreamStatus: null };
    await ds.reserveGeneration(db, staff, attempt("active-chat-1"));
    await assert.rejects(() => ds.reserveGeneration(db, staff, attempt("active-second")), { code: "GENERATION_IN_PROGRESS" });
    await assert.rejects(() => ds.reserveGeneration(db, other, attempt("active-other")), { code: "GENERATION_BUSY" });
    await ds.finishGeneration(db, "active-chat-1", "canceled", null, e, null);
    await ds.reserveGeneration(db, staff, attempt("active-chat-2"));
    await ds.finishGeneration(db, "active-chat-2", "failed", null, e, null);
    await assert.rejects(() => ds.reserveGeneration(db, staff, attempt("chat-rate-limit")), { code: "GENERATION_RATE_LIMIT" });
    await ds.reserveGeneration(db, staff, attempt("independent-model-test", "model_test"));
    await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?").bind(staff.userId).run();
    await assert.rejects(() => ds.recordDispatch(db, staff, "independent-model-test", true), { code: "CHAT_ACCESS_CHANGED" });
    assert.equal(await db.prepare("SELECT attempts FROM ds_generation_events WHERE id=?")
      .bind("independent-model-test").first("attempts"), 0);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings").first("n"), 0);
  });
});

test("default memory settings are scoped and preserve account opt-outs", { timeout: 90_000 }, async t => {
  await withUsageDatabase(t, async db => {
    const actor = await account(db);
    const other = await account(db);
    const conversationId = randomUUID();
    await db.prepare("INSERT INTO conversations(id,user_id,role_key,title) VALUES(?,?,'general','test')")
      .bind(conversationId, actor.userId).run();
    await ds.ensureMemoryDefaults(db, other, env, { conversationId, roleRef: "general" });
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_conversation_memory_settings WHERE conversation_id=?")
      .bind(conversationId).first("n"), 0);
    await ds.ensureMemoryDefaults(db, actor, env, { conversationId, roleRef: "general" });
    assert.equal(await db.prepare("SELECT enabled FROM ds_conversation_memory_settings WHERE conversation_id=?")
      .bind(conversationId).first("enabled"), 1);
    assert.equal(await db.prepare("SELECT mode FROM ds_history_retrieval_settings WHERE user_id=? AND role_ref='general'")
      .bind(actor.userId).first("mode"), "role");
    await db.prepare("UPDATE ds_profile_memory_settings SET enabled=0,revision=revision+1 WHERE user_id=?").bind(actor.userId).run();
    await db.prepare("UPDATE ds_history_retrieval_settings SET mode='off',revision=revision+1 WHERE user_id=?").bind(actor.userId).run();
    await ds.ensureMemoryDefaults(db, actor, env, { conversationId, roleRef: "general" });
    assert.equal(await db.prepare("SELECT enabled FROM ds_profile_memory_settings WHERE user_id=?").bind(actor.userId).first("enabled"), 0);
    assert.equal(await db.prepare("SELECT mode FROM ds_history_retrieval_settings WHERE user_id=?").bind(actor.userId).first("mode"), "off");
    for (let start = 0; start < 100; start += 25) {
      await db.batch(Array.from({ length: 25 }, (_, index) => {
        const text = "Older memory " + (start + index);
        return db.prepare(`INSERT INTO ds_profile_memories (id,user_id,content,content_fingerprint,category,source_type,confidence,
          user_confirmed,authorized,sensitive,visibility,revision) VALUES(?,?,?,?,'other','manual','user_stated',1,1,0,'private',1)`)
          .bind(randomUUID(), actor.userId, text, String(start + index).padStart(64, "0"));
      }));
    }
    const longMemory = "Expanded memory " + "内容 ".repeat(2000);
    assert.equal((await ds.createMemory(db, actor, { content: longMemory })).content, longMemory.trim());
    const first = await ds.listMemories(db, actor);
    assert.ok(first.nextOffset);
    const second = await ds.listMemories(db, actor, { offset: first.nextOffset });
    assert.equal(first.memories.some(row => second.memories.some(next => next.id === row.id)), false);
    assert.equal((await ds.listMemories(db, actor, { q: "Older memory 99" })).memories.length, 1);
  });
});

test("model counters preserve provider inclusion boundaries, partial usage and malformed responses", () => {
  const raw = { promptTokenCount: 10, cachedContentTokenCount: 2, candidatesTokenCount: 3,
    thoughtsTokenCount: 138, toolUsePromptTokenCount: 9, totalTokenCount: 160,
    promptTokensDetails: [{ modality: "AUDIO", tokenCount: 3 }], privateText: "secret" };
  const snapshot = ds.modelUsageSnapshot(raw);
  assert.equal("privateText" in snapshot, false);
  const normalized = ds.normalizeModelUsage("google", snapshot);
  assert.equal(normalized.tokens, 160);
  assert.equal(normalized.meters.filter(m => !m.includedIn).reduce((sum, m) => sum + Number(m.units), 0), 160);
  assert.equal(normalized.meters.find(m => m.meter === "input_audio").includedIn, "input");
  for (const change of [{ cachedContentTokenCount: 11 }, { totalTokenCount: 159 }, { thoughtsTokenCount: -1 }]) {
    assert.equal(ds.normalizeModelUsage("google", ds.modelUsageSnapshot({ ...raw, ...change })).tokens, null);
  }
  const alias = { prompt_tokens: 12, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 5 } };
  assert.deepEqual(ds.normalizeModelUsage("deepseek", alias).meters.map(({meter,units}) => [meter,units]),
    [["uncached_input","7"],["cached_input","5"],["output","2"]]);
  assert.equal(ds.normalizeModelUsage("deepseek", { ...alias, prompt_cache_hit_tokens: 3 }).incomplete, true);
  assert.equal(ds.normalizeModelUsage("deepseek", {}).tokens, null);
});

async function verifyIndependentHiddenCalls(t, db) {
  const actor = await account(db);
  const source = { accountId: actor.userId, conversationId: randomUUID(), branchId: randomUUID(), messageId: randomUUID(),
    sourceRevision: 1, provider: "deepseek", model: "deepseek-flash" };
  await db.batch([
    db.prepare("INSERT INTO conversations(id,user_id,role_key,title) VALUES(?,?,'general','Usage check')").bind(source.conversationId,actor.userId),
    db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(source.branchId,source.conversationId),
    db.prepare("UPDATE conversations SET active_branch_id=? WHERE id=?").bind(source.branchId,source.conversationId),
    db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user','fixture')").bind(source.messageId,source.conversationId),
    db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)")
      .bind(source.branchId,source.conversationId,source.messageId),
  ]);
  const endpoint = "https://api.deepseek.com/chat/completions";
  const execution = { actor, scope: ds.freeUsageScope(env, actor.qualification, false), model: { ...model, apiKey: "fixture-only" },
    request: { provider: source.provider, model: source.model, endpoint, body: { thinking: { type: "disabled" } } },
    tokenHold: 64, recheck: async () => true, record: async () => null };
  let calls = 0;
  const fetchOriginal = globalThis.fetch;
  const googleModel = "gemini-3.5-flash", googleEndpoint = "https://generativelanguage.googleapis.com/v1beta/models/" + googleModel + ":generateContent";
  let googleCalls = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (input === googleEndpoint) {
      const cacheUsage = googleCalls++ === 0 ? {} : { cachedContentTokenCount: 4 };
      return Response.json({ responseId:"google-hidden-" + googleCalls, modelVersion:googleModel,
        candidates:[{ finishReason:"STOP",content:{ parts:[{ text:'{"type":"no_action"}' }] } }],
        usageMetadata:{ promptTokenCount:8,candidatesTokenCount:3,totalTokenCount:11,...cacheUsage } });
    }
    if (input !== endpoint) return fetchOriginal(input, init);
    calls++;
    return Response.json({ id: "synthetic-hidden-" + calls, model: source.model, choices: [],
      usage: { prompt_tokens: 20, prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 13,
        completion_tokens: 3, total_tokens: 23 } });
  });
  for (const task of ["extract","compress","extract"]) {
    const row = await ds.runUnbilledMemoryTask(db, { ...source, task }, execution);
    assert.equal(row?.status, "completed");
  }
  assert.equal(calls, 2);
  const result = await db.prepare("SELECT s.activity,s.source_id=u.id AS linked,s.token_total,s.evidence_state,s.cost_amount "
    + "FROM ds_supplier_calls s JOIN ds_unbilled_usage u ON u.id=s.source_id WHERE s.account_id=? ORDER BY s.activity")
    .bind(actor.userId).all();
  assert.deepEqual(result.results.map(row => Object.values(row)), [
    ["compress",1,23,"measured",null], ["extract",1,23,"measured",null],
  ]);
  const googleRequest = { provider:"google",model:googleModel,endpoint:googleEndpoint,body:{} };
  for (const task of ["interpret","resolve_conflict"]) {
    const row = await ds.runUnbilledMemoryTask(db, { ...source, provider:"google",model:googleModel,task },
      { ...execution,scope:null,model:{ ...model,provider:"google", externalId:googleModel,apiKey:"fixture-only" },request:googleRequest });
    assert.equal(row?.status, "completed");
    const saved = await db.prepare("SELECT usage_json,tokens FROM ds_unbilled_usage WHERE id=?").bind(row.usageEventId).first();
    const meters = JSON.parse(saved.usage_json).meters;
    assert.equal(meters.find(item => item.meter.meter === "cached_input")?.units, task === "interpret" ? undefined : "4");
    assert.equal(saved.tokens, 11);
  }
  const quota = await ds.readMonthlyFreeUsage(db, execution.scope);
  assert.equal(quota.questions, 0);
  assert.equal(quota.tokens, 46);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings").first("n"), 0);
}
