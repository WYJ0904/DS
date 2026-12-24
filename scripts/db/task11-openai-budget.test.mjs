import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";

const bundled = await build({ stdin: {
  resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: [
    'export * from "./server/ds-models/aeris-ai";',
    'export * from "./server/ds-models/openai-budget";',
    'export * from "./server/ds-models/openai-price";',
    'export { recordAdminAction } from "./server/ds-admin/store";',
  ].join("\n"),
}, bundle: true, write: false, format: "esm", platform: "node" });
const { aerisAi, estimateOpenAiMicros, calculateOpenAiMicros, reserveOpenAiBudget: reserve, dispatchOpenAiBudget: dispatch,
  finishOpenAiBudget: finish, recordAdminAction } = await import("data:text/javascript;base64," +
  Buffer.from(bundled.outputFiles[0].text + "\n//# sourceURL=task11-openai-budget-fixture.mjs\n").toString("base64"));

const issuer = "https://synthetic-openai-budget.test";
const opaque = () => randomBytes(32).toString("base64url");
const price = {
  version: "synthetic-v1", inputMicrosPerMillion: 2_000_000, cachedInputMicrosPerMillion: 500_000,
  cacheWriteMicrosPerMillion: 2_500_000, outputMicrosPerMillion: 8_000_000,
  contextTokens: 1000, maxOutputTokens: 100,
};
const usage = {
  upstreamId: "req_synthetic", inputTokens: 103, cachedInputTokens: 19, cacheWriteTokens: 41, outputTokens: 7, thinkingTokens: 5,
};
const externalModelId = "gpt-6-luna";
const attempt = (overrides = {}) => ({
  requestId: randomUUID(), externalModelId, inputTokenBound: 100, outputTokenCap: 10, purpose: "chat", ...overrides,
});

async function actor(db, userId, role) {
  const tokenDigest = opaque();
  const grantId = opaque();
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
    db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
    db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) " +
      "VALUES(?,?,?,?,?,unixepoch(),unixepoch()+3600)").bind(tokenDigest, userId, issuer, userId, grantId),
    ...(role ? [db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(userId, role)] : []),
  ]);
  return { userId, tokenDigest, issuer, subject: userId, grantId };
}

function savePrice(db, record = price, modelName = externalModelId) {
  return db.prepare(`INSERT INTO ds_openai_price_versions(model_external_id,version,input_micros_per_million,
    cached_input_micros_per_million,cache_write_micros_per_million,output_micros_per_million,context_tokens,max_output_tokens,
    source_url,verified_at) VALUES(?,?,?,?,?,?,?,?,'https://developers.openai.com/api/docs/pricing',unixepoch()-
    CASE WHEN ?='synthetic-v1' THEN 100 ELSE 20 END)`).bind(modelName, record.version, record.inputMicrosPerMillion,
      record.cachedInputMicrosPerMillion, record.cacheWriteMicrosPerMillion, record.outputMicrosPerMillion,
      record.contextTokens, record.maxOutputTokens, record.version).run();
}

test("OpenAI charges each input subset once, bills reasoning inside output, and uses exact micros", () => {
  assert.equal(estimateOpenAiMicros(price, 100, 10), 330);
  assert.equal(calculateOpenAiMicros(price, usage), 254);
  assert.equal(calculateOpenAiMicros(price, { ...usage, thinkingTokens: 0 }), 254);
  assert.equal(calculateOpenAiMicros(price, { ...usage, thinkingTokens: 8 }), null);
  assert.equal(calculateOpenAiMicros(price, { ...usage, cachedInputTokens: 90 }), null);
  assert.equal(calculateOpenAiMicros(price, { ...usage, cacheWriteTokens: null }), null);
  assert.equal(estimateOpenAiMicros({ ...price, cacheWriteMicrosPerMillion: null }, 100, 10), null);
  const one = { ...price, inputMicrosPerMillion: Number.MAX_SAFE_INTEGER, cachedInputMicrosPerMillion: 0,
    cacheWriteMicrosPerMillion: Number.MAX_SAFE_INTEGER, outputMicrosPerMillion: 0 };
  assert.equal(estimateOpenAiMicros(one, 1_000_000, 0), Number.MAX_SAFE_INTEGER);
  assert.equal(estimateOpenAiMicros(one, 1_000_001, 0), null);
  const rounding = { ...price, inputMicrosPerMillion: 250_000, cachedInputMicrosPerMillion: 0,
    cacheWriteMicrosPerMillion: 250_000, outputMicrosPerMillion: 750_000 };
  assert.equal(calculateOpenAiMicros(rounding, { ...usage, inputTokens: 1, cachedInputTokens: 0,
    cacheWriteTokens: 0, outputTokens: 1, thinkingTokens: 1 }), 1);
});

test("Earlier GPT price versions preserve unavailable cache meters and fail closed on changed meters", () => {
  const earlier = { ...price, inputMicrosPerMillion: 5_000_000, cachedInputMicrosPerMillion: 500_000,
    cacheWriteMicrosPerMillion: null, outputMicrosPerMillion: 30_000_000 };
  const response = { ...usage, inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, thinkingTokens: 6, cacheWriteTokens: null };
  assert.equal(estimateOpenAiMicros(earlier, 100, 10, "gpt-5.5"), 800);
  assert.equal(calculateOpenAiMicros(earlier, response, "gpt-5.5"), 710);
  assert.equal(calculateOpenAiMicros(earlier, { ...response, cacheWriteTokens: 0 }, "gpt-5.5"), 710);
  assert.equal(calculateOpenAiMicros(earlier, { ...response, cacheWriteTokens: 2 }, "gpt-5.5"), null);
  assert.equal(calculateOpenAiMicros(earlier, { ...response, openAiStandardTier: false }, "gpt-5.5"), null);
  assert.equal(calculateOpenAiMicros(earlier, response, "gpt-6-luna"), null);
  const pro = { ...earlier, cachedInputMicrosPerMillion: null, inputMicrosPerMillion: 30_000_000, outputMicrosPerMillion: 180_000_000 };
  assert.equal(calculateOpenAiMicros(pro, { ...response, cachedInputTokens: null }, "gpt-5.4-pro"), 4800);
  assert.equal(calculateOpenAiMicros(pro, response, "gpt-5.4-pro"), null);
});

test("migrated D1 atomically protects OpenAI budget and retains uncertain charges", { timeout: 90_000 }, async t => {
  const app = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() }, script: "export default {fetch(){return new Response(null,{status:404})}}",
    outboundService() { throw new Error("Isolated OpenAI budget tests must not make external requests"); },
  }));
  t.after(() => app.dispose());
  const db = await app.getD1Database("DB");
  await applyFixtureMigrations(db);
  await t.test("preserves administrator budget and applies ordinary rollouts to the same project guard", async () => {
    const admin = await actor(db, "synthetic-openai-admin", "admin");
    const peer = await actor(db, "synthetic-openai-super-admin", "super_admin");
    const ordinary = await actor(db, "synthetic-openai-ordinary");
    const model = { id: randomUUID(), revision: 1, credentialRevision: 1, discoveryGeneration: 1, connectionRevision: 1 };
    await db.batch([
      db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
        VALUES('openai','Synthetic OpenAI','enabled',?,?,1,1,1,?,unixepoch())`).bind(opaque(), "a".repeat(16), randomUUID()),
      db.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,chat_compatibility,
        verified_at,verified_credential_revision) VALUES(?,'openai',?,'Synthetic model','admins',0,?,?,'text_chat',unixepoch(),1)`).bind(model.id, externalModelId, opaque(), randomUUID()),
    ]);
    await assert.rejects(reserve(db, ordinary, attempt()), { code: "ADMIN_REQUIRED", status: 403 });
    await assert.rejects(reserve(db, admin, attempt()), { code: "OPENAI_PRICE_UNVERIFIED" });
    await savePrice(db);
    await assert.rejects(reserve(db, admin, attempt()), { code: "OPENAI_BUDGET_UNVERIFIED" });
    const period = randomUUID();
    await db.prepare(`INSERT INTO ds_openai_budget_periods(id,organization_id,project_id,starts_at,ends_at,granted_micros,
      balance_verified_at,monthly_budget_micros,daily_budget_micros,request_limit_micros,max_concurrent,enabled)
      VALUES(?,'org-synthetic','proj_synthetic',unixepoch()-3600,unixepoch()+3600,2000,unixepoch()-1,1200,650,500,2,1)`).bind(period).run();
    const commercial = attempt();
    await db.batch([
      db.prepare(`INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version)
        VALUES(?,1,'ds-terms-2026-12-v2')`).bind(ordinary.userId),
      db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,external_model_id,model_revision,
        credential_revision,discovery_generation,purpose,started_at,lease_until,thinking_config_json)
        VALUES(?,?,?,'openai',?,1,1,1,'chat',unixepoch(),unixepoch()+300,'{"walletPaid":true}')`)
        .bind(commercial.requestId, ordinary.userId, model.id, externalModelId),
    ]);
    await assert.rejects(reserve(db, ordinary, commercial, true), { code: "OPENAI_DISPATCH_UNAVAILABLE", status: 403 });
    await db.prepare("INSERT INTO ds_openai_rollout(model_id,credential_revision,mode,percent) VALUES(?,1,'all',0)").bind(model.id).run();
    assert.equal((await reserve(db, ordinary, commercial, true)).reservedMicros, 330);
    await db.prepare("UPDATE ds_openai_rollout SET mode='percentage' WHERE model_id=?").bind(model.id).run();
    await assert.rejects(dispatch(db, ordinary, commercial.requestId, model, true), { code: "OPENAI_DISPATCH_UNAVAILABLE" });
    await db.prepare("UPDATE ds_openai_rollout SET mode='all' WHERE model_id=?").bind(model.id).run();
    assert.deepEqual(await dispatch(db, ordinary, commercial.requestId, model, true),
      { organizationId: "org-synthetic", projectId: "proj_synthetic" });
    await finish(db, commercial.requestId, null, true);
    await assert.rejects(reserve(db, admin, attempt({ inputTokenBound: 991 })), { code: "OPENAI_CONTEXT_LIMIT" });
    await assert.rejects(reserve(db, admin, attempt({ inputTokenBound: 200 })), { code: "OPENAI_REQUEST_BUDGET_EXCEEDED" });

    const first = attempt();
    const second = attempt({ purpose: "model_test" });
    const concurrent = await Promise.allSettled([reserve(db, admin, first), reserve(db, peer, second)]);
    assert.equal(concurrent.filter(result => result.status === "fulfilled").length, 1);
    const admitted = concurrent[0].status === "fulfilled" ? { actor: admin, request: first } : { actor: peer, request: second };
    const rejected = concurrent.find(result => result.status === "rejected");
    assert.equal(rejected.reason.code, "OPENAI_DAILY_BUDGET_EXCEEDED");
    const id = admitted.request.requestId;
    await assert.rejects(reserve(db, admitted.actor, admitted.request), { code: "DUPLICATE_REQUEST" });
    await assert.rejects(dispatch(db, ordinary, id, model), { code: "ADMIN_REQUIRED" });
    await assert.rejects(dispatch(db, admitted.actor, id, { ...model, revision: 2 }), { code: "OPENAI_DISPATCH_UNAVAILABLE" });
    await assert.rejects(dispatch(db, admitted.actor, id, { ...model, connectionRevision: 2 }), { code: "OPENAI_DISPATCH_UNAVAILABLE" });
    assert.deepEqual(await dispatch(db, admitted.actor, id, model), { organizationId: "org-synthetic", projectId: "proj_synthetic" });
    await assert.rejects(dispatch(db, admitted.actor, id, model), { code: "OPENAI_DISPATCH_UNAVAILABLE" });
    await finish(db, id, { ...usage, cacheWriteTokens: null });
    const unknown = await db.prepare("SELECT state,reserved_micros,settled_micros FROM ds_openai_usage_reservations WHERE request_id=?")
      .bind(id).first();
    assert.deepEqual(unknown, { state: "unknown", reserved_micros: 330, settled_micros: null });
    await assert.rejects(reserve(db, admin, attempt()), { code: "OPENAI_DAILY_BUDGET_EXCEEDED" });
    await savePrice(db, { ...price, version: "synthetic-v2", inputMicrosPerMillion: 100_000, cachedInputMicrosPerMillion: 10_000,
      cacheWriteMicrosPerMillion: 125_000, outputMicrosPerMillion: 500_000 });
    await finish(db, id, usage);
    await finish(db, id, null);
    const settled = await db.prepare(`SELECT state,price_version,settled_micros,input_tokens,cached_input_tokens,cache_write_tokens,
      output_tokens,reasoning_tokens,upstream_request_id FROM ds_openai_usage_reservations WHERE request_id=?`).bind(id).first();
    assert.deepEqual(settled, { state: "settled", price_version: price.version, settled_micros: 254, input_tokens: 103,
      cached_input_tokens: 19, cache_write_tokens: 41, output_tokens: 7, reasoning_tokens: 5, upstream_request_id: usage.upstreamId });

    await db.prepare("UPDATE ds_openai_budget_periods SET daily_budget_micros=1000,confirmed_upstream_usage_micros=1999 WHERE id=?")
      .bind(period).run();
    await assert.rejects(reserve(db, admin, attempt()), { code: "OPENAI_GIFT_BUDGET_EXCEEDED" });
    await db.prepare("UPDATE ds_openai_budget_periods SET confirmed_upstream_usage_micros=0 WHERE id=?").bind(period).run();
    const [hold, testHold, excess] = [attempt(), attempt({ purpose: "model_test" }), attempt()];
    await reserve(db, admin, hold);
    const held = await Promise.allSettled([reserve(db, peer, testHold), reserve(db, peer, excess)]);
    assert.equal(held.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(held.find(result => result.status === "rejected").reason.code, "OPENAI_CONCURRENT_LIMIT");
    assert.ok(await recordAdminAction(db, { ...peer, role: "super_admin" }, admin.userId, "revoke_admin", null));
    await assert.rejects(dispatch(db, admin, hold.requestId, model), { code: "ADMIN_REQUIRED", status: 403 });
    await finish(db, hold.requestId, null);
    assert.equal(await db.prepare("SELECT state FROM ds_openai_usage_reservations WHERE request_id=?")
      .bind(hold.requestId).first("state"), "released");

    const [undispatched, dispatched] = [randomUUID(), randomUUID()];
    for (const [requestId, state] of [[undispatched, "reserved"], [dispatched, "dispatched"]]) {
      await db.prepare(`INSERT INTO ds_openai_usage_reservations(request_id,period_id,user_id,model_external_id,price_version,
        started_at,day,expires_at,reserved_micros,state) VALUES(?,?,?,?,?,unixepoch()-100,date('now'),unixepoch()-1,5,?)`)
        .bind(requestId, period, admin.userId, externalModelId, price.version, state).run();
    }
    const otherAdmin = peer;
    const disableHold = attempt({ purpose: "model_test" });
    await reserve(db, otherAdmin, disableHold);
    await db.prepare("UPDATE ds_openai_budget_periods SET enabled=0 WHERE id=?").bind(period).run();
    await assert.rejects(dispatch(db, otherAdmin, disableHold.requestId, model), { code: "OPENAI_DISPATCH_UNAVAILABLE" });
    await finish(db, disableHold.requestId, null);
    await db.prepare("UPDATE ds_openai_budget_periods SET enabled=1 WHERE id=?").bind(period).run();
    const scopeHold = attempt();
    await reserve(db, otherAdmin, scopeHold);
    await db.prepare("UPDATE ds_openai_budget_periods SET project_id='proj-invalid' WHERE id=?").bind(period).run();
    await assert.rejects(dispatch(db, otherAdmin, scopeHold.requestId, model), { code: "OPENAI_BUDGET_UNVERIFIED" });
    await assert.rejects(reserve(db, otherAdmin, attempt()), { code: "OPENAI_BUDGET_UNVERIFIED" });
    const expired = requestId => db.prepare("SELECT state FROM ds_openai_usage_reservations WHERE request_id=?").bind(requestId).first("state");
    assert.equal(await expired(scopeHold.requestId), "reserved");
    assert.equal(await expired(undispatched), "released");
    assert.equal(await expired(dispatched), "unknown");
    await db.prepare("UPDATE ds_openai_budget_periods SET enabled=0 WHERE id=?").bind(period).run();
    await assert.rejects(reserve(db, otherAdmin, attempt()), { code: "OPENAI_BUDGET_UNVERIFIED" });
    await savePrice(db, { ...price, version: "synthetic-v3", outputMicrosPerMillion: 0 });
    await assert.rejects(reserve(db, otherAdmin, attempt()), { code: "OPENAI_PRICE_UNVERIFIED" });
  });
});

test("Task70 shares the grant fence across Aeris and DS even for administrators", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({ modules:true, compatibilityDate:"2026-11-18",
    d1Databases:{DB:randomUUID()}, script:"export default {fetch(){return new Response(null)}}",
    outboundService(){ throw Error("No provider"); } }));
  t.after(()=>app.dispose());
  const db = await app.getD1Database("DB");
  await applyFixtureMigrations(db);
  const admin = await actor(db,"synthetic-owner","admin");
  await actor(db,"synthetic-peer");
  const model = "gpt-5.4-mini";
  await savePrice(db);
  await savePrice(db,{ ...price, cacheWriteMicrosPerMillion:null },model);
  const intent = { action:"dispatch", issuer, subject:admin.userId, model, id:"a".repeat(64), paidMember:true, input:100, output:10 };
  const catalog = { ...intent, action:"catalog" };
  assert.deepEqual(await aerisAi(db,catalog), { ok:false,error:"OPENAI_BUDGET_UNVERIFIED" });
  assert.deepEqual(await aerisAi(db,intent), { ok:false,error:"OPENAI_BUDGET_UNVERIFIED" });
  await db.prepare(`INSERT INTO ds_openai_budget_periods(id,organization_id,project_id,starts_at,ends_at,granted_micros,
    confirmed_upstream_usage_micros,balance_verified_at,monthly_budget_micros,daily_budget_micros,request_limit_micros,max_concurrent,enabled)
    VALUES('cap','org-synthetic','proj_synthetic',unixepoch()-600,unixepoch()+600,150000000,
    99999670,unixepoch()-1,150000000,10000000,50000,5,1)`).run();
  assert.deepEqual(await aerisAi(db,{ ...intent,paidMember:false }),{ok:false,error:"OPENAI_ACCESS_DENIED"});
  assert.deepEqual(await aerisAi(db,catalog),{ok:false,error:"OPENAI_PRICE_UNVERIFIED"});
  for (const [update,code] of [
    ["ends_at=unixepoch()-5,balance_verified_at=unixepoch()-10","OPENAI_BUDGET_PERIOD_UNAVAILABLE"],
    ["ends_at=unixepoch()+10","OPENAI_BUDGET_CLOSING"],
    ["ends_at=unixepoch()+600,enabled=0,balance_verified_at=NULL","OPENAI_BUDGET_UNVERIFIED"],
    ["enabled=1,balance_verified_at=unixepoch()-1,confirmed_upstream_usage_micros=100000000","OPENAI_GIFT_BUDGET_EXCEEDED"],
    ["confirmed_upstream_usage_micros=99999670,request_limit_micros=1","OPENAI_REQUEST_BUDGET_EXCEEDED"],
  ]) {
    await db.prepare("UPDATE ds_openai_budget_periods SET "+update).run();
    assert.deepEqual(await aerisAi(db,intent),{ok:false,error:code});
    await assert.rejects(reserve(db,admin,attempt()),{code});
  }
  await db.prepare("UPDATE ds_openai_budget_periods SET request_limit_micros=50000").run();
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM ds_openai_usage_reservations").first("n"),0);
  const paired = await Promise.all([aerisAi(db,intent),aerisAi(db,intent)]);
  assert.equal(paired.filter(x=>x.ok).length,1);
  await assert.rejects(reserve(db,admin,attempt()),{code:"OPENAI_BUDGET_HELD"});
  const finishIntent = { ...intent,action:"finish",input:10,output:2,reasoning:0,cached:2,upstream:"resp_test" };
  assert.equal((await aerisAi(db,{...finishIntent,subject:"synthetic-peer"})).ok,false);
  assert.equal((await aerisAi(db,finishIntent)).usdMicros,33);
  assert.equal((await aerisAi(db,finishIntent)).usdMicros,33);
  // Both asks fit individually in the remaining 297 micros. Their sum must never fit.
  const race = await Promise.allSettled([reserve(db,admin,attempt({inputTokenBound:70})),
    aerisAi(db,{...intent,id:"c".repeat(64)})]);
  assert.equal(Number(race[0].status==="fulfilled")+Number(race[1].value?.ok),1);
  assert.equal(race[0].reason?.code ?? race[1].value.error,"OPENAI_BUDGET_HELD");
  const spend = await db.prepare("SELECT sum(coalesce(settled_micros,reserved_micros)) n FROM ds_openai_usage_reservations").first("n");
  assert.ok(99999670+spend<=100000000);
  assert.equal((await aerisAi(db,{...intent,id:"b".repeat(64)})).ok,false);
});
