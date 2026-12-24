import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { projectMigrations } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `export * from "./server/ds-memory/model-cost";
      export * from "./server/ds-intelligent-memory/providers";
      export * from "./server/ds-intelligent-memory/tasks";`, resolveDir: root, loader: "ts",
  },
  bundle: true, write: false, platform: "node", format: "esm",
});
const {
  authorizeMemoryModelWork, buildMemoryProviderRequest, cancelMemoryTask, getMemoryTask, listMemoryTasks, measureMemoryTask,
  memorySaleWithin, memoryTokenMeterCaps, parseMemoryProviderResponse, quoteMemoryTask, reconcileMemoryTask, runMemoryTask, stageMemoryTask,
} = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

const currency = { code: "USD", minorUnitExponent: 2 };
const now = 1_795_593_000_000;
const priceEnd = now + 90_000;
const proposal = { type: "create", layer: "role", evidence: "我一直喜欢白色" };
const proposalText = JSON.stringify(proposal);
const providerModels = {
  deepseek: { model: "deepseek-flash", service: "chat_completions", sourceUrl: "https://api-docs.deepseek.com/quick_start/pricing/" },
  google: { model: "gemini-3.1-flash-lite", service: "generate_content", sourceUrl: "https://aistudio.google.com/docs/pricing" },
  openai: { model: "gpt-6-luna", service: "responses", sourceUrl: "https://developers.openai.com/api/docs/pricing/" },
};
const baseInput = {
  accountId: "account-a", task: "extract", provider: "openai", model: "gpt-6-luna",
  conversationId: "conversation-a", branchId: "branch-a", messageId: "message-a", sourceRevision: 1,
};
const attribution = { ...baseInput, jobId: "synthetic-job", usageEventId: "synthetic-event" };
const caps = memoryTokenMeterCaps(1_000, 200);
const authorization = {
  id: "synthetic-authorization", expiresAt: now + 120_000, currency,
  dailyLimitMinorUnits: "100", periodLimitMinorUnits: "500",
};
const money = (numerator, denominator = "1") => ({ currency, minorUnits: { numerator, denominator } });

function makeRequest(provider = "openai") {
  return buildMemoryProviderRequest({ provider, model: providerModels[provider].model,
    system: "Return a proposed memory operation", input: "我一直喜欢白色", maxOutputTokens: 200 });
}

function prices(provider = "openai", extra = false) {
  const { service, model, sourceUrl } = providerModels[provider];
  const receipt = { sourceUrl, retrievedAt: now - 2_000, snapshotSha256: "1".repeat(64) };
  const meter = (name, unit = "token") => ({ provider, service, model, meter: name, unit });
  const version = (name, terms, unit) => ({ id: "test-" + name + "-v1", meter: meter(name, unit), currency, reviewedAt: now - 500,
    effectiveFrom: now - 1_000, effectiveUntil: priceEnd, review: "verified_complete", terms });
  const priced = (name, numerator, forUnits, unit) => version(name, { kind: "priced", rates: [
    { id: "maximum-list", basis: "list", priceForUnits: forUnits,
      priceMinorUnits: { numerator, denominator: "1" }, receipt },
    { id: "lower-list", basis: "list", priceForUnits: forUnits,
      priceMinorUnits: { numerator, denominator: "10" }, receipt },
    { id: "gift-credit", basis: "credit", priceForUnits: forUnits,
      priceMinorUnits: { numerator: "0", denominator: "1" }, receipt },
  ] }, unit);
  return [priced("uncached_input", "1", "100"), priced("cached_input", "1", "1000"),
    ...(provider === "openai" ? [priced("cache_write", "1", "50")] : [
      version("cache_write", { kind: "included", billedInMeter: meter("uncached_input"), receipt }),
    ]),
    priced("output", "2", "100"), version("reasoning", { kind: "included", billedInMeter: meter("output"), receipt }),
    ...(extra ? [priced("additional_request", "3", "1", "request")] : []),
  ];
}

function providerResponse(provider, id = "mock-response", content = proposalText) {
  const model = providerModels[provider].model;
  if (provider === "deepseek") return { id, model,
    choices: [{ finish_reason: "stop", message: { content } }],
    usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 80,
      completion_tokens: 20, total_tokens: 120, completion_tokens_details: { reasoning_tokens: 5 } },
  };
  if (provider === "google") return {
    responseId: id, modelVersion: model,
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "unshared thoughts", thought: true }, { text: content }] } }],
    usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 20, candidatesTokenCount: 15, thoughtsTokenCount: 5,
      totalTokenCount: 120, promptTokensDetails: [{ modality: "TEXT", tokenCount: 100 }] },
  };
  return { id, model, status: "completed", service_tier: "default",
    output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: content }] }],
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, output_tokens_details: { reasoning_tokens: 5 },
      input_tokens_details: { cached_tokens: 20, cache_write_tokens: 10,
        cache_write_tokens_details: { ttl_30m_tokens: 10, ttl_12h_tokens: 0 } } },
  };
}

test("each provider protocol emits a bounded structured request and separates refusal from billable usage", () => {
  for (const provider of Object.keys(providerModels)) {
    const request = makeRequest(provider);
    assert.equal(request.provider, provider);
    assert.equal(request.model, providerModels[provider].model);
    assert.equal(request.body.tools, undefined);
    assert.equal(request.body.stream, provider === "google" ? undefined : false);
    if (provider === "deepseek") assert.equal(request.body.response_format.type, "json_object");
    if (provider === "google") {
      assert.equal(request.body.store, false);
      assert.equal(request.body.generationConfig.responseJsonSchema.additionalProperties, false);
    }
    if (provider === "openai") {
      assert.equal(request.body.text.format.strict, true);
      assert.equal(request.body.store, false);
      assert.equal(request.body.prompt_cache_options.ttl, "30m");
    }
    const parsed = parseMemoryProviderResponse(provider, providerResponse(provider));
    assert.equal(parsed.providerModel, request.model);
    assert.deepEqual(parsed.proposal, proposal);
    assert.deepEqual(parsed.usage, { inputTokens: 100, cachedInputTokens: 20,
      cacheWriteTokens: provider === "openai" ? 10 : 0, outputTokens: 20, reasoningTokens: 5 });
    const rejected = parseMemoryProviderResponse(provider, providerResponse(provider, "mock-refusal", " "));
    assert.equal(rejected.proposal, null);
    assert.deepEqual(rejected.usage, parsed.usage, "A malformed or empty proposal may still cost money");
  }
  const fallback = buildMemoryProviderRequest({ provider: "openai", model: "whisper-1",
    system: "JSON", input: "message", maxOutputTokens: 200 });
  assert.equal(fallback, null);
  const googleTool = providerResponse("google");
  googleTool.usageMetadata.toolUsePromptTokenCount = 1;
  assert.equal(parseMemoryProviderResponse("google", googleTool).usage, null);
  const unknownCache = providerResponse("openai");
  delete unknownCache.usage.input_tokens_details.cache_write_tokens;
  assert.equal(parseMemoryProviderResponse("openai", unknownCache).usage, null);
});

test("all meters lock exact list pricing and separate sale, supplier cost and generation reuse", () => {
  const extra = { meter: "additional_request", unit: "request", maxUnits: "1" };
  const locked = quoteMemoryTask(attribution, [...caps, extra], prices("openai", true), currency, now);
  assert.deepEqual(locked.maximumSale, money("76"));
  assert.equal(locked.validUntil, priceEnd);
  const raw = parseMemoryProviderResponse("openai", providerResponse("openai"));
  const supplierCost = { status: "confirmed", supplierRequestId: raw.providerRequestId, receiptId: "mock-supplier-receipt",
    actualCost: money("3", "2") };
  const actual = measureMemoryTask(locked, { ...raw.usage, additional: [{ ...extra, units: "1" }] }, supplierCost);
  assert.deepEqual(actual.sale, money("216", "25"));
  assert.deepEqual(actual.supplierCost, supplierCost);
  assert.equal(actual.attribution.accountId, attribution.accountId);
  assert.deepEqual(Object.fromEntries(actual.meters.map(row => [row.meter.meter, row.units])), {
    additional_request: "1", cache_write: "10", cached_input: "20", output: "20", reasoning: "5", uncached_input: "70",
  });
  assert.equal(actual.meters.find(row => row.meter.meter === "reasoning").sale.minorUnits.numerator, "0");
  assert.equal(measureMemoryTask(locked, raw.usage, supplierCost), null, "Missing additional usage fails closed");
  assert.equal(measureMemoryTask(locked, { ...raw.usage, additional: [{ ...extra, units: "1" }] },
    { ...supplierCost, actualCost: money("-1") }), null);
  assert.equal(quoteMemoryTask(attribution, caps, prices().slice(1), currency, now), null, "Every base meter must be priced or included");
  assert.equal(quoteMemoryTask(attribution, caps, prices(), currency, priceEnd), null, "Expired tariff cannot create a new quote");
  assert.equal(memorySaleWithin(money("1", "4"), "2500", 10_000n), true);
  assert.equal(memorySaleWithin(money("1", "4"), "2499", 10_000n), false);
  assert.deepEqual(authorizeMemoryModelWork({ mode: "existing_generation", accountId: "account-a", generationEventId: "chat-event" }, {}), {
    status: "included_in_generation", accountId: "account-a", chargeEventId: "chat-event",
  });
});

async function isolatedD1(t) {
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default { fetch(){return new Response('isolated')} }",
    compatibilityDate: "2026-11-18", d1Databases: { DB: "task22-isolated" },
  }));
  t.after(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  const baseline = (await migrationNames(projectMigrations)).filter(name => name < "0044");
  for (const name of [...baseline, "0045_ds_intelligent_memory_tasks.sql"]) {
    const sql = await readFile(join(projectMigrations, name), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(command => db.prepare(command)));
  }
  const a = baseInput;
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES(?,'active'),('account-b','active')").bind(a.accountId),
    db.prepare("INSERT INTO conversations(id,user_id,role_key,title) VALUES(?,?,'general','Controlled Task 22 fixture')").bind(a.conversationId,a.accountId),
    db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(a.branchId,a.conversationId),
    db.prepare("UPDATE conversations SET active_branch_id=? WHERE id=?").bind(a.branchId,a.conversationId),
    db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user','我一直喜欢白色')").bind(a.messageId,a.conversationId),
    db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)")
      .bind(a.branchId,a.conversationId,a.messageId),
  ]);
  return db;
}

function isolatedRuntime() {
  const state = {
    at: now, allowed: true, canReserve: true, prices: prices(), unknownTransport: false, lostSettlement: false,
    sends: 0, proposals: 0, settleAttempts: 0, reservations: new Map(), settlements: new Map(), releases: new Set(),
  };
  const wallet = {
    async canReserve() { return state.canReserve; },
    async reserve({ quote, authorization: allowed, idempotencyKey }) {
      assert.equal(quote.attribution.jobId, idempotencyKey);
      assert.equal(quote.attribution.accountId, baseInput.accountId);
      assert.equal(allowed.id, authorization.id);
      assert.deepEqual(quote.maximumSale, money("70"));
      if (!state.canReserve) return { status: "balance_insufficient" };
      const reservation = state.reservations.get(idempotencyKey) ?? { id: "test-hold", expiresAt: priceEnd };
      state.reservations.set(idempotencyKey, reservation);
      if (state.withdrawOnReserve) state.allowed = false;
      return { status: "reserved", reservation };
    },
    async release({ attribution: task, idempotencyKey }) {
      assert.equal(task.accountId, baseInput.accountId);
      if (state.releaseFailsOnce) {
        state.releaseFailsOnce = false;
        throw Error("simulated wallet release interruption");
      }
      state.releases.add(idempotencyKey);
    },
    async settle({ usage, reservationId, idempotencyKey }) {
      state.settleAttempts += 1;
      assert.equal(reservationId, "test-hold");
      assert.equal(usage.attribution.accountId, baseInput.accountId);
      assert.equal(usage.attribution.usageEventId, "memory:" + usage.attribution.jobId);
      assert.deepEqual(usage.sale, money("66", "25"));
      const receipt = state.settlements.get(idempotencyKey) ?? { id: "test-settled" };
      state.settlements.set(idempotencyKey, receipt);
      if (state.lostSettlement) {
        state.lostSettlement = false;
        throw Error("simulated loss after idempotent wallet commit");
      }
      return receipt;
    },
  };
  const runtime = {
    mode: "isolated_mock", now: () => state.at, wallet,
    async prepare() {
      return state.allowed ? { authorization: state.authorization ?? authorization,
        versions: state.prices, caps, request: makeRequest() } : null;
    },
    transport: {
      async send(request, task) {
        assert.deepEqual(request, makeRequest());
        assert.equal(task.messageId, baseInput.messageId);
        state.sends += 1;
        if (state.unknownTransport) throw Error("simulated interruption after dispatch");
        return { status: "response", response: providerResponse("openai") };
      },
    },
    async recordProposal(task, value) {
      assert.ok(state.settlements.has(task.jobId + ":settle"));
      assert.deepEqual(value, proposal);
      state.proposals += 1;
      if (state.failProposal) throw Error("simulated lost proposal write");
      return "test-proposal";
    },
  };
  return { state, runtime };
}

test("isolated D1 admits authorized sources, reserves all meters and safely replays concurrent calls", async t => {
  const db = await isolatedD1(t);
  const { state, runtime } = isolatedRuntime();
  assert.equal(await stageMemoryTask(db, baseInput, null), null);
  assert.equal(await stageMemoryTask(db, { ...baseInput, accountId: "account-b" }, runtime), null);
  state.canReserve = false;
  assert.equal(await stageMemoryTask(db, baseInput, runtime), null);
  state.canReserve = true;
  state.authorization = { ...authorization, dailyLimitMinorUnits: "0", periodLimitMinorUnits: "0",
    dailyLimitMicros: "699999", periodLimitMicros: "700000" };
  assert.equal(await stageMemoryTask(db, baseInput, runtime), null);
  state.authorization.dailyLimitMicros = "700000";
  const staged = await Promise.all([stageMemoryTask(db, baseInput, runtime), stageMemoryTask(db, baseInput, runtime)]);
  assert.equal(staged[0].status, "pending");
  assert.equal(staged[0].id, staged[1].id);
  const { id } = staged[0];
  await Promise.all([runMemoryTask(db, baseInput.accountId, id, runtime), runMemoryTask(db, baseInput.accountId, id, runtime)]);
  const task = await runMemoryTask(db, baseInput.accountId, id, runtime);
  assert.equal(task.status, "completed");
  assert.deepEqual(task.sale, money("66", "25"));
  assert.equal(task.proposalId, "test-proposal");
  assert.equal(state.reservations.size, 1);
  assert.equal(state.sends, 1);
  assert.equal(state.settlements.size, 1);
  assert.equal(state.proposals, 1);
  assert.deepEqual(await listMemoryTasks(db, "account-b"), []);

  await db.prepare("UPDATE conversations SET revision=2 WHERE id=?").bind(baseInput.conversationId).run();
  const existing = await stageMemoryTask(db, { ...baseInput, sourceRevision: 2 }, runtime);
  assert.equal(existing.id, id, "Unrelated appends preserve the task identity");
  assert.equal(existing.sourceRevision, 1, "Keep the source revision admitted at dispatch");
  assert.equal(state.sends, 1);
  const fks = await db.prepare("PRAGMA foreign_key_check").all();
  assert.deepEqual(fks.results, []);
});

test("component failure after dispatch resumes from authoritative receipts without dispatching or debiting twice", async t => {
  const db = await isolatedD1(t);
  const { state, runtime } = isolatedRuntime();
  state.unknownTransport = true;
  const { id } = await stageMemoryTask(db, baseInput, runtime);
  const unknown = await runMemoryTask(db, baseInput.accountId, id, runtime);
  assert.equal(unknown.status, "reconciliation_required");
  assert.equal(unknown.reason, "dispatch_unknown");
  assert.equal((await runMemoryTask(db, baseInput.accountId, id, runtime)).status, "reconciliation_required");
  assert.equal(state.sends, 1);
  assert.equal(state.settlements.size, 0);

  runtime.transport.lookup = async () => ({ status: "response", response: providerResponse("openai") });
  state.lostSettlement = true;
  await reconcileMemoryTask(db, baseInput.accountId, id, runtime);
  assert.equal((await getMemoryTask(db, baseInput.accountId, id)).reason, "settlement_pending");
  assert.equal(state.proposals, 0);
  assert.equal(state.settlements.size, 1);
  state.failProposal = true;
  assert.equal((await reconcileMemoryTask(db, baseInput.accountId, id, runtime)).reason, "proposal_recovery_required");
  assert.equal(state.settleAttempts, 2);
  delete runtime.transport.lookup;
  assert.equal((await reconcileMemoryTask(db, baseInput.accountId, id, runtime)).reason, "proposal_recovery_required");
  assert.equal(state.settleAttempts, 2);
  state.failProposal = false;
  runtime.transport.lookup = async () => ({ status: "response", response: providerResponse("openai", undefined, "{}") });
  assert.equal((await reconcileMemoryTask(db, baseInput.accountId, id, runtime)).reason, "proposal_recovery_required");
  assert.equal(state.proposals, 1, "A changed receipt payload cannot be delivered after settlement");
  runtime.transport.lookup = async () => ({ status: "response", response: providerResponse("openai") });
  assert.equal((await reconcileMemoryTask(db, baseInput.accountId, id, runtime)).status, "completed");
  assert.equal(state.settlements.size, 1);
  assert.equal(state.sends, 1);
  assert.equal(state.settleAttempts, 2);
});

test("expiry, cancellation and revocation prevent independent model dispatch", async t => {
  const db = await isolatedD1(t);
  const { state, runtime } = isolatedRuntime();
  const expired = await stageMemoryTask(db, baseInput, runtime);
  state.at = priceEnd;
  const denied = await runMemoryTask(db, baseInput.accountId, expired.id, runtime);
  assert.equal(denied.reason, "price_unknown");
  assert.equal(denied.status, "authorization_required");
  assert.equal(await cancelMemoryTask(db, "account-b", expired.id, runtime), null);
  const canceled = await cancelMemoryTask(db, baseInput.accountId, expired.id, runtime);
  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.cancelRequested, true);

  state.at = now;
  state.withdrawOnReserve = true;
  const withdrawn = await stageMemoryTask(db, { ...baseInput, task: "interpret" }, runtime);
  const noDispatch = await runMemoryTask(db, baseInput.accountId, withdrawn.id, runtime);
  assert.equal(noDispatch.status, "canceled");
  assert.equal(noDispatch.reason, "authorization_required");
  assert.equal(state.releases.size, 2);
  assert.equal(state.sends, 0);
  assert.equal(state.settlements.size, 0);

  state.allowed = true;
  state.withdrawOnReserve = false;
  state.releaseFailsOnce = true;
  const held = await stageMemoryTask(db, { ...baseInput, task: "merge" }, runtime);
  const releasePending = await cancelMemoryTask(db, baseInput.accountId, held.id, runtime);
  assert.equal(releasePending.status, "reconciliation_required");
  assert.equal(releasePending.reason, "reservation_release_pending");
  const released = await reconcileMemoryTask(db, baseInput.accountId, held.id, runtime);
  assert.equal(released.status, "canceled");
  assert.equal(state.sends, 0);
  await db.prepare("INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through) VALUES(?,'profile','','2099-01-01T00:00:00.000Z')")
    .bind(baseInput.accountId).run();
  assert.equal(await stageMemoryTask(db, { ...baseInput, task: "summarize" }, runtime), null);
});

test("memory tasks retain the response tier and reject an unverified Standard quotation", () => {
  for (const [actual, expected, canPrice] of [["default","default",true], ["priority","priority",false],
    ["fast","fast",false], [undefined,null,false], ["unexpected-value",null,false]]) {
    const parsed = parseMemoryProviderResponse("openai", { ...providerResponse("openai"), service_tier: actual });
    assert.equal(parsed.serviceTier, expected);
    assert.equal(parsed.usage !== null, canPrice);
    if (actual === undefined) {
      const unbilled = parseMemoryProviderResponse("openai", { ...providerResponse("openai"), service_tier: undefined }, "unbilled");
      assert.ok(unbilled.usage);
      assert.equal(unbilled.serviceTier, null);
    }
  }
});
