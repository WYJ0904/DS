import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { buildWorker, cookies, randomToken, request, startPages } from "./harness.mjs";
import { fixturePassword, startProvider } from "./native-provider.mjs";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";

const endpoint = "/api/admin/models/openai/budget";

test("compiled OpenAI budget route requires admin context and explicit grant verification", { timeout: 180_000 }, async t => {
  const cleanup = [];
  t.after(async () => { for (const stop of cleanup.reverse()) await stop(); });
  const directory = await temporaryDirectory(t);
  await cp(projectConfig, join(directory, "wrangler.jsonc"));
  const [, statePath, identity] = await Promise.all([buildWorker(directory), migratedState(directory), startProvider(cleanup)]);
  const origin = await startPages(cleanup, directory, statePath, "local", local => identity.bindings(local));
  identity.register(origin);
  async function login(username) {
    const response = await request(origin, "/api/auth/login", { method: "POST", body: JSON.stringify({ username, secret: fixturePassword }),
      headers: { "Content-Type": "application/json" } });
    assert.equal(response.status, 200);
    const cookie = cookies(response).filter(value => value.startsWith("__Host-ds-session="));
    const session = await request(origin, "/api/auth/session", { cookie });
    assert.equal(session.status, 200);
    return { cookie, userId: (await session.json()).userId };
  }
  const [admin, ordinary] = await Promise.all([login("openai-budget-admin"), login("openai-budget-ordinary")]);
  const externalModelId = "gpt-6.2-sol";
  await withLocalDatabase({ statePath }, async db => db.batch([
    db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(admin.userId),
    db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
      VALUES('openai','Synthetic OpenAI','disabled',?,?,1,1,1,?,unixepoch())`).bind(randomToken(), "b".repeat(16), randomUUID()),
    db.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,enabled,mode,percent,rollout_key,operation_id,chat_compatibility)
      VALUES(?,'openai',?,'Synthetic model',0,'admins',0,?,?,'text_chat')`).bind(randomUUID(), externalModelId, randomToken(), randomUUID()),
  ]));
  const grant = await request(origin, "/api/admin/session", { cookie: admin.cookie, headers: { "X-DS-CSRF": "1" } });
  assert.equal(grant.status, 200);
  const { context } = await grant.json();
  const billing = (actor, body, ctx = context, path = "") => request(origin, "/api/admin/billing" + path, {
    cookie: actor.cookie, method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: { "X-DS-CSRF": "1", "X-DS-Admin-Context": ctx, ...(body ? { "Content-Type": "application/json" } : {}) },
  });
  assert.equal((await billing(ordinary)).status, 403);
  assert.equal((await billing(admin, null, "stale")).status, 409);
  const callId = randomUUID();
  await withLocalDatabase({statePath}, async db => db.prepare(`INSERT INTO ds_supplier_calls
    (id,account_id,request_id,source_id,provider,activity,funding,started_at,status,evidence_state)
    VALUES (?,?,?,?,'openai','chat','unbilled',?,'unknown','reconciliation_required')`)
    .bind(callId, ordinary.userId, callId, callId, Date.now()-1000).run());
  const review = {action:"review", callId, amount:"0.000003", currency:"USD", source:"sample-invoice/42"};
  assert.equal((await billing(ordinary,review)).status, 403);
  assert.equal((await billing(admin,review)).status, 200);
  assert.equal((await billing(admin,review)).status, 409);
  const dashboard = await (await billing(admin,null,context,"?group=account&pending=1")).json();
  assert.equal(dashboard.groups[0].label, ordinary.userId);
  assert.equal(dashboard.calls[0].amount, null);
  assert.equal(dashboard.calls[0].serviceTier, null);
  assert.equal(dashboard.calls[0].actualModel, null);
  assert.equal(dashboard.calls[0].reviewedCost, review.amount + " USD");
  assert.equal(dashboard.groups[0].pendingCost, 0);
  assert.equal(dashboard.reviews[0].reviewer, admin.userId);
  assert.equal(dashboard.reviews[0].amount, review.amount);
  assert.deepEqual(dashboard.sales, {}, "Historical supplier records have no retrospective sale");
  const quotedAt = Date.now() - 1000;
  const reference = { meter: { provider: "openai", service: "responses", model: externalModelId, meter: "output", unit: "token" },
    quotedAt, priceVersion: "fixture-price", fxVersion: "fixture-fx", billedPriceVersion: null };
  const amount = numerator => ({currency:{code:"CNY",minorUnitExponent:2},minorUnits:{numerator,denominator:"1000"}});
  await withLocalDatabase({statePath}, async db => db.prepare(`INSERT INTO ds_call_sales
    (call_id,quoted_at,state,lines_json,estimated_json,maximum_json,calculated_json,measured_lines_json)
    VALUES(?,?,'calculated',?,?,?,?,?)`).bind(callId,quotedAt,JSON.stringify([{reference,units:"10",amount:amount("10")}]),
    JSON.stringify(amount("2")),JSON.stringify(amount("10")),JSON.stringify(amount("3")),
    JSON.stringify([{reference,units:"3",amount:amount("3")}])).run());
  const saleView = await (await billing(admin,null,context,"?group=account&pending=1")).json();
  assert.equal(saleView.calls[0].amount, null);
  assert.equal(saleView.calls[0].reviewedCost, review.amount + " USD");
  assert.deepEqual(saleView.sales[callId], { state:"calculated", quotedAt, reason:null, estimated:"0.00002",
    maximum:"0.0001",calculated:"0.00003",lines:[{meter:"output",unit:"token",priceVersion:"fixture-price",fxVersion:"fixture-fx",
      billedPriceVersion:null,maximumUnits:"10",measuredUnits:"3",calculated:"0.00003"}] });
  assert.deepEqual((await (await billing(admin,null,context,"?account=unrelated")).json()).sales, {});
  const recordedCall = `INSERT INTO ds_supplier_calls
    (id,account_id,request_id,source_id,provider,model,actual_model,activity,funding,started_at,status,evidence_state,raw_usage_json,meters_json)
    VALUES (?,?,'evidence-request','evidence-request',?,?,?,'chat','unbilled',?,'completed','measured',?,?)`;
  await withLocalDatabase({statePath}, async db => db.batch([
    db.prepare(recordedCall).bind("evidence-openai", ordinary.userId, "openai", "gpt-fixture", "gpt-fixture-actual",
      Date.now()-500, JSON.stringify({response_evidence:{service_tier:"priority"}}), null),
    db.prepare(recordedCall).bind("evidence-gemini", ordinary.userId, "google", "gemini-fixture", "gemini-fixture-actual",
      Date.now()-500, JSON.stringify({promptTokenCount:100,cachedContentTokenCount:60}),
      JSON.stringify([{meter:"cached_input",unit:"token",units:"60"},{meter:"uncached_input",unit:"token",units:"40"}])),
  ]));
  const observed = await (await billing(admin)).json();
  const openAiCall = observed.calls.find(row => row.id === "evidence-openai");
  const geminiCall = observed.calls.find(row => row.id === "evidence-gemini");
  assert.equal(openAiCall.serviceTier, "priority");
  assert.deepEqual([geminiCall.requestedModel, geminiCall.actualModel, geminiCall.modelRedirected,
    geminiCall.cachedInput, geminiCall.uncachedInput], ["gemini-fixture","gemini-fixture-actual",1,"60","40"]);
  assert.equal((await billing(ordinary)).status, 403);
  assert.equal((await billing(admin,null,context,"?account=unrelated")).status,200);
  assert.equal((await billing(admin,{action:"refresh",provider:"deepseek"})).status,503);

  function call(actor, body, headers = {}) {
    return request(origin, endpoint, { cookie: actor?.cookie, method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { "X-DS-CSRF": "1", "X-DS-Admin-Context": context, ...(body ? { "Content-Type": "application/json" } : {}), ...headers } });
  }
  async function checked(response, status = 200) {
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  assert.equal((await checked(await call(null), 401)).error, "AUTHENTICATION_REQUIRED");
  assert.equal((await checked(await call(ordinary), 403)).error, "ADMIN_REQUIRED");
  assert.equal((await checked(await call(admin, null, { "X-DS-Admin-Context": "mismatched" }), 409)).error, "ADMIN_CONTEXT_CHANGED");
  assert.equal((await checked(await call(admin, null, { "X-DS-CSRF": "0" }), 403)).error, "CSRF_REJECTED");
  const initial = await checked(await call(admin));
  assert.deepEqual(initial.periods, []);
  assert.deepEqual(initial.prices, []);
  assert.deepEqual(initial.usage, []);
  assert.equal(initial.balanceSource, "manual_upstream_confirmation");
  assert.equal(initial.defaults.monthlyBudgetMicros, 90_000_000);

  const now = Math.floor(Date.now() / 1000);
  const price = { action: "publish_price", externalModelId, version: "synthetic-rate-v1", inputMicrosPerMillion: 2_000_000,
    cachedInputMicrosPerMillion: 100_000, cacheWriteMicrosPerMillion: 2_500_000, outputMicrosPerMillion: 10_000_000,
    contextTokens: 1000, maxOutputTokens: 100, sourceUrl: "https://developers.openai.com/api/docs/pricing", verifiedAt: now };
  await checked(await call(admin, { ...price, sourceUrl: "https://developers.openai.com.invalid/api/docs/pricing" }), 400);
  await checked(await call(admin, { ...price, cacheWriteMicrosPerMillion: null }), 400);
  assert.equal((await checked(await call(admin, { ...price, outputMicrosPerMillion: 0 }), 400)).error,
    "OPENAI_PRICE_BELOW_REVIEWED_MINIMUM");
  assert.equal((await checked(await call(admin, { ...price, externalModelId: "not-reviewed-openai-model" }), 409)).error,
    "OPENAI_PRICE_UNVERIFIED");
  const published = await checked(await call(admin, price));
  assert.equal(published.prices[0].version, price.version);
  const reviewedRate = 2_123_456;
  await checked(await call(admin, { ...price, inputMicrosPerMillion: reviewedRate }), 409);
  const adjusted = await checked(await call(admin, { ...price, version: "synthetic-rate-v2", inputMicrosPerMillion: reviewedRate }));
  assert.equal(adjusted.prices.find(row => row.version === "synthetic-rate-v2").inputMicrosPerMillion, reviewedRate);
  assert.equal(adjusted.prices.find(row => row.version === price.version).inputMicrosPerMillion, price.inputMicrosPerMillion);

  const period = { action: "save_period", organizationId: "org-synthetic", projectId: "proj_synthetic",
    startsAt: now - 1000, endsAt: now + 1000, grantedMicros: 70_000_000, confirmedUpstreamUsageMicros: 69_500_000,
    balanceVerifiedAt: now, monthlyBudgetMicros: 69_990_000, dailyBudgetMicros: 5_000_000, requestLimitMicros: 500_000,
    maxConcurrent: 2, enabled: true, manualConfirmation: true };
  await checked(await call(admin, { ...period, manualConfirmation: false }), 400);
  await checked(await call(admin, { ...period, grantedMicros: 50_000_000 }), 400);
  await checked(await call(admin, { ...period, projectId: "proj-synthetic" }), 400);
  await checked(await call(admin, { ...period, organizationId: "org-" + "a".repeat(97) }), 400);
  const saved = await checked(await call(admin, period));
  assert.deepEqual(await checked(await call(ordinary), 403), { error: "ADMIN_REQUIRED" });
  assert.deepEqual(await checked(await request(origin, "/api/admin/models", {
    cookie: ordinary.cookie, headers: { "X-DS-CSRF": "1", "X-DS-Admin-Context": context },
  }), 403), { error: "ADMIN_REQUIRED" });
  const { id, revision, estimatedRemainingMicros, status } = saved.periods[0];
  assert.equal(status, "active");
  assert.equal(estimatedRemainingMicros, 500_000);
  await checked(await call(admin, { ...period, startsAt: period.startsAt + 1 }), 409);
  await checked(await call(admin, { action: "disable_period", id, revision: revision + 1 }), 409);
  const disabled = await checked(await call(admin, { action: "disable_period", id, revision }));
  assert.equal(disabled.periods[0].enabled, false);
  assert.equal(disabled.periods[0].estimatedRemainingMicros, 0);
  assert.equal(disabled.periods[0].status, "disabled");
  assert.equal(disabled.periods[0].revision, revision + 1);
  const periods = async () => (await checked(await billing(admin))).budgets;
  const [current] = await periods();
  assert.deepEqual([current.status,current.enabled,current.grantMicros,current.monthlyMicros,current.confirmedUpstreamUsageMicros,
    current.availableGrantMicros,current.snapshotRemainingMicros], ["active",false,70_000_000,69_990_000,69_500_000,500_000,500_000]);
  const confirm = { action:"confirm_openai_grant", organization:period.organizationId, project:period.projectId,
    startsAt:current.startsAt, endsAt:current.endsAt, grantMicros:70_000_000, confirmedUpstreamUsageMicros:69_900_000,
    verifiedAt:now, id:current.id, revision:current.revision };
  await checked(await billing(ordinary,confirm),403);
  await checked(await billing(admin,confirm,"wrong-context"),409);
  await checked(await billing(admin,{ ...confirm, monthlyMicros:70_000_000 }),400);
  await checked(await billing(admin,{ ...confirm, grantMicros:60_000_000 }),409);
  await checked(await billing(admin,{ ...confirm, project:"proj_unrelated" }),409);
  assert.deepEqual(await checked(await billing(admin,confirm)), { saved:true });
  assert.equal((await checked(await billing(admin,confirm),409)).error, "OPENAI_GRANT_CONFLICT");
  const [updated] = await periods();
  assert.deepEqual([updated.monthlyMicros,updated.availableGrantMicros,updated.enabled,updated.source],
    [69_990_000,100_000,false,"manual_upstream_confirmation"]);

  const past = { action:"confirm_openai_grant", organization:period.organizationId, project:period.projectId,
    startsAt:now-4000,endsAt:now-3000,verifiedAt:now-3500,grantMicros:17_000_000,confirmedUpstreamUsageMicros:1_000_000 };
  await checked(await billing(admin,{ ...past, project:"proj_unrelated" }),409);
  await checked(await billing(admin,{ ...past, confirmedUpstreamUsageMicros:null }),400);
  await checked(await billing(admin,past));
  await checked(await billing(admin,past),409);
  const expired = (await periods()).find(row=>row.startsAt===past.startsAt);
  assert.deepEqual([expired.status,expired.enabled,expired.grantMicros,expired.monthlyMicros,expired.snapshotRemainingMicros,
    expired.availableGrantMicros], ["expired",false,17_000_000,0,16_000_000,0]);

  const unverified = { ...period, enabled:false, manualConfirmation:false, balanceVerifiedAt:null,
    startsAt:now-2800,endsAt:now-2100,confirmedUpstreamUsageMicros:0 };
  await checked(await call(admin,unverified));
  await checked(await call(admin,{ ...unverified,startsAt:now+2000,endsAt:now+3000 }));
  const history = await periods();
  const unknownExpired = history.find(row=>row.startsAt===unverified.startsAt);
  const future = history.find(row=>row.status==="future");
  for (const unclaimed of [unknownExpired,future]) {
    assert.deepEqual([unclaimed.grantMicros,unclaimed.confirmedUpstreamUsageMicros,unclaimed.snapshotRemainingMicros,
      unclaimed.availableGrantMicros], [null,null,null,0]);
  }
});
