import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { conversation, fixture, identity, user } from "./fixtures.mjs";
import { withLocalDatabase } from "./local.mjs";
import { migratedState, temporaryDirectory } from "./test-database.mjs";

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
    contents: 'export * from "./server/ds-business/usage"; export * from "./server/ds-business/call-report";',
  },
  bundle: true, write: false, platform: "node", format: "esm",
});
const { readBusinessOperations, readBusinessCalls, readBusinessCall } =
  await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const start = Date.parse("2026-01-01T16:00:00Z");
const end = start + 86_400_000;
const range = { start, end };
const cny = (numerator, denominator) => JSON.stringify({
  currency: { code: "CNY", minorUnitExponent: 2 }, minorUnits: { numerator, denominator },
});
const meter = JSON.stringify([{ meter: "tool_search", unit: "request", units: "2", includedIn: "model_tokens" }]);

test("isolated D1 operations distinguish native messages, physical attempts, background work and HK days", async t => {
  const statePath = await migratedState(await temporaryDirectory(t));
  await withLocalDatabase({ statePath }, async db => {
    const alice = fixture.alice;
    const bob = fixture.bob;
    const hidden = "memory-only";
    const messages = (id, role, stamp) => db.prepare(`INSERT INTO chat_messages(id,conversation_id,role,content,created_at)
      VALUES(?,?,?,'Synthetic private content',?)`).bind(id, fixture.aliceConversation, role, new Date(stamp).toISOString());
    const call = ({ id, stamp = start, userId = alice, provider = "deepseek", model = null, actualModel = null,
      activity = "chat", status = "completed", evidence = "measured", tokens = null, meters = null, amount = null, currency = null,
      reasoning = "high", requestId = "synthetic-request", reservationId = null, rawUsage = '{"http_status":200}' }) =>
      db.prepare(`INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,model,actual_model,thinking,
        activity,started_at,status,evidence_state,token_total,meters_json,raw_usage_json,cost_amount,currency,funding,reservation_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'unbilled',?)`)
        .bind(id, userId, requestId, requestId, provider, model, actualModel, reasoning, activity, stamp, status, evidence, tokens, meters,
          rawUsage, amount, currency, reservationId);
    const sale = (id, status, estimate, actual, reason = null) => db.prepare(`INSERT INTO ds_call_sales
      (call_id,quoted_at,lines_json,estimated_json,calculated_json,measured_lines_json,state,reason)
      VALUES(?,?,'[]',?,?,?,?,?)`).bind(id, start, estimate, actual, actual === null ? null : "[]", status, reason);
    await db.batch([
      user(db, { status: "active", email: fixture.email, verifiedAt: fixture.time }),
      user(db, { id: bob }), user(db, { id: hidden }),
      identity(db), identity(db, { subject: fixture.bobSubject, userId: bob }),
      identity(db, { subject: hidden, userId: hidden }),
      db.prepare("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)")
        .bind(fixture.email, "a".repeat(43), alice, alice),
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,'test-terms')").bind(alice),
      conversation(db),
      messages("before-start", "user", start - 1),
      messages("at-start", "user", start),
      messages("eligible-assistant", "assistant", start + 100),
      messages("imported", "user", start + 200),
      messages("at-end", "user", end),
      db.prepare(`INSERT INTO ds_deepseek_source_sessions(conversation_id,user_id,source_session_id,original_json)
        VALUES(?,?,'source','{}')`).bind(fixture.aliceConversation, alice),
      db.prepare(`INSERT INTO ds_deepseek_source_messages(conversation_id,source_message_id,source_order,
        native_message_id,fingerprint,original_json,display_json,context_eligible) VALUES(?,1,1,'imported',?,'{}','{}',1)`)
        .bind(fixture.aliceConversation, "x".repeat(43)),
      call({ id: "before", stamp: start - 1, model: "outside", tokens: 77 }),
      call({ id: "first", model: "requested", actualModel: "measured-model", tokens: 17, meters: meter, amount: "0.0000001", currency: "CNY" }),
      call({ id: "retry", stamp: start + 100, model: "requested", evidence: "reconciliation_required", tokens: 88 }),
      call({ id: "voice", userId: bob, activity: "voice_asr", stamp: start + 200, reasoning: null, amount: "0", currency: "CNY" }),
      call({ id: "summary", userId: hidden, provider: "google", model: "gemini", activity: "summarize", stamp: start + 300, tokens: 3,
        rawUsage: '{"http_status":200,"private_annotation":"fixture-only","usage":{"input_tokens":2,"prompt":"fixture-only"}}' }),
      call({ id: "legacy_generation:once", model: "legacy", evidence: "reconciliation_required" }),
      call({ id: "outside-end", stamp: end, model: "outside", tokens: 55 }),
      sale("first", "calculated", cny("1", "1"), cny("1", "3")),
      sale("voice", "calculated", null, cny("1", "6")),
      sale("retry", "reconciliation_required", cny("1", "1"), cny("9", "1"), "CAP_EXCEEDED"),
      db.prepare(`INSERT INTO ds_supplier_call_reviews(id,call_id,amount,currency,source_reference,verified_by,verified_at)
        VALUES('earlier','summary','100','USD','synthetic-old',?,1),('latest','summary','0.0000002','USD','synthetic-current',?,2),
          ('superseded','first','999','USD','previous-manual',?,1)`)
        .bind(alice, alice, alice),
    ]);
    const operations = await readBusinessOperations(db, range, "test-terms");
    assert.deepEqual(operations.accounts, {
      registered: 3, registrations: 3, eligibilityQualified: 1, eligibilityReview: 0, active: 2, chat: 1,
    });
    assert.deepEqual(operations.usage, {
      calls: 4, modelCalls: 3, toolCalls: 1, backgroundCalls: 1, tokens: "20",
      tokenMissing: 1, pendingUsage: 2, legacyRecords: 1, userMessages: 1,
    });
    assert.deepEqual(operations.trend, [{ day: "2026-01-02", userMessages: 1, calls: 4, tokens: "20" }]);
    assert.deepEqual(operations.meters, [{ meter: "tool_search", unit: "request", includedIn: "model_tokens", units: "2" }]);
    assert.ok(operations.models.some(row => row.model === "measured-model" && row.reasoning === "high"));
    assert.ok(!JSON.stringify(operations).includes(alice));
    assert.equal((await readBusinessOperations(db, range, "outdated-terms")).accounts.eligibilityQualified, 0);
    assert.deepEqual((await readBusinessOperations(db, { start: end + 1, end: end + 86_400_001 }, "test-terms")).usage,
      { calls: 0, modelCalls: 0, toolCalls: 0, backgroundCalls: 0, tokens: null, tokenMissing: 0, pendingUsage: 0, legacyRecords: 0, userMessages: 0 });

    const report = await readBusinessCalls(db, range, {});
    assert.deepEqual(report.totals, {
      calls: 4, legacyRecords: 1, pendingUsage: 2, pendingCost: 2,
      actualCosts: [{ currency: "CNY", amount: "0.0000001", calls: 2 }, { currency: "USD", amount: "0.0000002", calls: 1 }],
      estimatedCosts: [], costsLimited: false,
      sales: { quoted: "0.02", calculated: "0.005", quotedCalls: 2, calculatedCalls: 2, pendingCalls: 2, amountsLimited: false },
    });
    assert.equal(report.calls.find(row => row.id === "retry").sale.calculated, null);
    assert.deepEqual((await readBusinessCalls(db, range, { userId: bob, feature: "voice", model: "", reasoning: "", day: "2026-01-02" })).calls.map(row => row.id), ["voice"]);
    assert.deepEqual((await readBusinessCalls(db, range, { provider: "google", model: "gemini", reasoning: "high",
      activity: "summarize", pending: true })).calls, []);
    assert.deepEqual((await readBusinessCalls(db, range, { pending: true })).calls.map(row => row.id), ["retry", "legacy_generation:once"]);
    assert.equal((await readBusinessCalls(db, range, { model: "absent" })).totals.sales.calculated, null);
    assert.equal((await readBusinessCalls(db, range, { page: 2 })).calls.length, 0);
    const detail = await readBusinessCall(db, "summary");
    assert.deepEqual(detail.purchaseCost, { currency: "USD", amount: "0.0000002", source: "manual" });
    assert.deepEqual(detail.review, { currency: "USD", amount: "0.0000002", source: "synthetic-current", verifiedAt: 2 });
    assert.deepEqual(detail.rawUsage, { http_status: 200, usage: { input_tokens: 2 } });
    assert.equal(await readBusinessCall(db, "nonexistent"), null);

    const nextRange = { start: end, end: end + 86_400_000 };
    await db.batch([
      db.prepare("INSERT INTO ds_openai_price_versions(model_external_id,version,input_micros_per_million,output_micros_per_million,context_tokens,max_output_tokens,source_url,verified_at) VALUES('gpt-test','price-test',1,1,100,10,'https://example.invalid',1)"),
      db.prepare("INSERT INTO ds_openai_budget_periods(id,organization_id,project_id,starts_at,ends_at,granted_micros,monthly_budget_micros,daily_budget_micros,request_limit_micros) VALUES('openai-budget-fixture','org','project',1,1000,70000000,1000000,100000,10000)"),
      db.prepare(`INSERT INTO ds_openai_usage_reservations(request_id,period_id,user_id,model_external_id,
        price_version,started_at,day,expires_at,reserved_micros,state,settled_micros)
        SELECT request,'openai-budget-fixture',?,'gpt-test','price-test',5,'2026-01-03',6,1000,'settled',123
        FROM (SELECT 'unique' AS request UNION ALL SELECT 'retried')`).bind(alice),
      call({ id: "openai-one", provider: "openai", stamp: end + 1, model: "gpt-test", requestId: "unique", reservationId: "unique" }),
      call({ id: "openai-retry1", provider: "openai", stamp: end + 2, model: "gpt-test", requestId: "retried", reservationId: "retried" }),
      call({ id: "openai-retry2", provider: "openai", stamp: end + 3, model: "gpt-test", requestId: "retried", reservationId: "retried" }),
    ]);
    const estimateOnly = await readBusinessCalls(db, nextRange, { provider: "openai" });
    assert.deepEqual(estimateOnly.totals.actualCosts, []);
    assert.deepEqual(estimateOnly.totals.estimatedCosts, [{ currency: "USD", amount: "0.000123", calls: 1 }]);
    assert.equal(estimateOnly.totals.pendingCost, 3);
    assert.deepEqual(estimateOnly.calls.map(row => row.estimatedCost?.amount ?? null), [null, null, "0.000123"]);

    await db.batch([
      db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1025)
        INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,activity,funding,started_at,status,evidence_state,cost_amount,currency)
        SELECT 'large:'||i,?,'request','source','openai','voice_asr','unbilled',?+i,'completed','measured',CAST(i AS TEXT),'USD' FROM seq`).bind(alice, end),
      db.prepare(`INSERT INTO ds_call_sales(call_id,quoted_at,lines_json,calculated_json,measured_lines_json,state)
        SELECT id,?,'[]',json_object('currency',json_object('code','CNY','minorUnitExponent',2),
          'minorUnits',json_object('numerator',cost_amount,'denominator','1')),'[]','calculated'
        FROM ds_supplier_calls WHERE id GLOB 'large:*'`).bind(end),
    ]);
    const limited = await readBusinessCalls(db, nextRange, { feature: "voice" });
    assert.equal(limited.totals.calls, 1025);
    assert.equal(limited.totals.pendingCost, 0);
    assert.equal(limited.totals.costsLimited, true);
    assert.deepEqual(limited.totals.actualCosts, []);
    assert.deepEqual(limited.totals.sales, { quoted: null, calculated: null, quotedCalls: 0, calculatedCalls: 1025,
      pendingCalls: 0, amountsLimited: true });
    assert.equal(limited.calls.length, 25);
    assert.equal(limited.hasMore, true);
  });
});
