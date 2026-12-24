import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations, usageBaseline } from "../db/task27/schema.mjs";
import { syntheticDeepSeekUsdPricing } from "../billing/ds-price-catalog-fixtures.mjs";

const origin = "https://ds.thewyj.uk";
const header = "X-DS-Admin-Tool-Self-Test";
const admin = { userId: "synthetic-live-admin", tokenDigest: randomBytes(32).toString("base64url") };
const member = { userId: "synthetic-live-member", tokenDigest: randomBytes(32).toString("base64url") };
const supplierKey = "synthetic-live-admin-test-key";

async function compile() {
  const { outputFiles } = await build({ stdin: { loader: "ts", resolveDir: fileURLToPath(new URL("../../", import.meta.url)), contents: `
    export * from "./server/ds-tools/admin-self-test";
    export * from "./server/ds-tools/admin-self-test-scope";
    export * from "./server/ds-tools/charging";
    export { encryptCredential } from "./server/ds-models/credentials";
    export { historyRequestHash } from "./server/ds-chat/history";
    export { reserveGeneration } from "./server/ds-chat/usage";
    export { deepSeekChatPriceMeter } from "./server/ds-pricing/deepseek";
    export { beijingPricingDay, publishPriceObservation } from "./server/ds-pricing/store";
    export { digest } from "./server/auth/tokens";
    export { accountContext } from "./server/auth/native-routes";
    export { readUsageReceipts } from "./server/ds-tools/receipts";
    export { onRequest } from "./functions/api/[[path]].ts";` },
  write: false, bundle: true, platform: "neutral", format: "esm", mainFields: ["module", "main"] });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
}

async function database(t, through) {
  const local = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() }, script: "export default { fetch(){ return new Response(null); } }",
    outboundService() { assert.fail("No network egress in the formal self-test fixture"); } }));
  t.after(() => local.dispose());
  const db = await local.getD1Database("DB");
  await applyFixtureMigrations(db, through);
  return db;
}

test("formal self-test scope is opt-in, account-bound and tied to the balance-verified DeepSeek credential", async t => {
  const [service, db] = await Promise.all([compile(), database(t)]);
  const now = Date.now();
  const meter = service.deepSeekToolMeter("search");
  const currency = { code: "USD", minorUnitExponent: 2 };
  const config = { DB: db, DS_ENV: "production", DS_AUTH_ORIGIN: origin, DS_TASK15_PRODUCTION_ENABLED: "true",
    DS_CHAT_HISTORY_ENABLED: "true", DS_ADMIN_REAL_TOOLS_ENABLED: "true",
    DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: randomBytes(32).toString("base64url") } }),
    DS_ADMIN_REAL_TOOLS_POLICY: JSON.stringify({ currency: "USD", singleMicros: 50_000, dailyMicros: 200_000,
      reviewedPrices: [{ id: "synthetic-admin-search-prices-v1", meter, currency, review: "verified_complete",
        reviewedAt: now - 1, effectiveFrom: now - 1, effectiveUntil: now + 300_000,
        terms: { kind: "priced", rates: [{ id: "synthetic-list", basis: "list", priceForUnits: "1000",
          priceMinorUnits: { numerator: "75", denominator: "1" }, receipt: {
            sourceUrl: "https://api-docs.deepseek.com/quick_start/pricing/", retrievedAt: now - 1, snapshotSha256: "a".repeat(64),
          } }] } }],
    }),
  };
  const encrypted = await service.encryptCredential(config, "deepseek", supplierKey);
  for (const actor of [admin, member]) {
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(actor.userId),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES('https://thewyj.uk',?,?)").bind(actor.userId, actor.userId),
      db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
        VALUES(?,?,'https://thewyj.uk',?,?,unixepoch(),unixepoch()+600)`).bind(actor.tokenDigest, actor.userId, actor.userId,
        randomBytes(32).toString("base64url")),
    ]);
  }
  await db.batch([
    db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(admin.userId),
    db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
      VALUES('deepseek','Synthetic DeepSeek','enabled',?,?,?,1,1,?,unixepoch())`)
      .bind(encrypted.ciphertext, encrypted.nonce, encrypted.keyVersion, randomUUID()),
  ]);
  // Run the real outbound option in Workerd rather than trusting a Node mock.
  // Workerd throws before network for redirect:"error".
  const contacted = [];
  const transportWorker = new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18",
    script: 'export default { async fetch(request) { const init = await request.json();'
      + ' return fetch("https://api.deepseek.com/user/balance", init); }};',
    outboundService(request) {
      contacted.push(new URL(request.url).origin);
      assert.equal(new URL(request.url).pathname, "/user/balance");
      if (request.headers.get("X-Fixture-Redirect") === "1") return new Response(null, {
        status: 302, headers: { Location: "https://unexpected-origin.example/" },
      });
      return Response.json({ is_available: true, balance_infos: [
        { currency: "USD", total_balance: "1.00", granted_balance: "0.00", topped_up_balance: "1.00" },
      ] });
    },
  }));
  t.after(() => transportWorker.dispose());
  const workerd = init => transportWorker.dispatchFetch("http://127.0.0.1/workerd-transport", {
    method: "POST", redirect: "manual", body: JSON.stringify({ method: init.method ?? "GET", redirect: init.redirect, cache: init.cache,
      headers: Object.fromEntries(new Headers(init.headers)) }),
  });
  const requests = [];
  const mock = async (url, init) => {
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + supplierKey);
    assert.equal(init.redirect, "manual");
    requests.push(new URL(url).pathname);
    if (url.endsWith("/user/balance")) return workerd(init);
    return Response.json({ id: "synthetic-live-search-result" });
  };
  const request = (headers = {}, url = origin + "/api/chat") => new Request(url, { method: "POST", headers });
  const withoutSession = await service.onRequest({ request: request({ [header]: "1", Origin: origin, "X-DS-CSRF": "1" }),
    env: config, waitUntil() { assert.fail("Anonymous self-test cannot schedule work"); } });
  assert.equal(withoutSession.status, 401);
  assert.equal(await service.adminToolSelfTestAvailable(request(), config, db, admin), true);
  assert.equal(await service.adminToolSelfTestAvailable(request(), config, db, member), false);
  assert.equal(service.hasAdminToolSelfTestScope(config, admin), false);
  await assert.rejects(() => service.prepareAdminToolSelfTest(request(), config, db, admin, mock), /ADMIN_TOOL_SELF_TEST_UNAVAILABLE/u);
  await assert.rejects(() => service.prepareAdminToolSelfTest(request({ [header]: "1" }), config, db, member, mock), /ADMIN_REQUIRED/u);
  await assert.rejects(() => service.prepareAdminToolSelfTest(request({ [header]: "1", Origin: "https://untrusted.example" }), config, db, admin, mock),
    /ADMIN_TOOL_SELF_TEST_UNAVAILABLE/u);
  const live = await service.prepareAdminToolSelfTest(request({ [header]: "1" }), config, db, admin, mock);
  assert.equal(service.hasAdminToolSelfTestScope(live.env, admin), true);
  assert.equal(service.hasAdminToolSelfTestScope(live.env, member), false);
  assert.deepEqual(requests, []);
  await assert.rejects(() => live.web.fetcher("https://api.deepseek.com/user/balance", { headers: { Authorization: "Bearer rotated" } }), /PROVIDER_DENIED/u);
  await assert.rejects(() => live.web.fetcher("https://untrusted.example/user/balance", {
    headers: { Authorization: "Bearer " + supplierKey },
  }), /PROVIDER_DENIED/u);
  const result = await service.runMeteredTool(db, { accountId: admin.userId, key: "synthetic-route-search",
    operation: "search", inputDigest: "a".repeat(64) }, live.web.charging, [{ meter, maxUnits: "1" }], async () => {
    await live.web.fetcher("https://api.deepseek.com/v1/tools/search", { method: "POST", headers: { Authorization: "Bearer " + supplierKey } });
    return { status: "measured", value: "fixture-only", usage: [{ meter, units: "1" }],
      supplierCost: { status: "unconfirmed", supplierRequestId: "synthetic-live-search-result" } };
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(requests, ["/user/balance", "/v1/tools/search"]);
  const redirection = await live.web.fetcher("https://api.deepseek.com/user/balance", { method: "GET",
    headers: { Authorization: "Bearer " + supplierKey, "X-Fixture-Redirect": "1" } });
  assert.equal(redirection.status, 302);
  assert.equal(redirection.headers.has("Location"), false);
  assert.deepEqual(contacted, ["https://api.deepseek.com", "https://api.deepseek.com"]);
  const chatId = randomUUID();
  await service.reserveGeneration(db, admin, { id: chatId, purpose: "chat", adminToolSelfTest: true,
    model: { id: "fixture-model", provider: "deepseek", revision: 1, credentialRevision: 1, discoveryGeneration: 1,
      externalId: "deepseek-flash", thinkingCapability: { protocol: "deepseek-chat-completions" } },
    configuration: { selection: { choice: "off", version: "fixture-caps" }, parameters: {}, outputTokenCap: 30 },
    access: { mode: "staff" },
  });
  await db.prepare("UPDATE ds_generation_events SET outcome='completed',input_tokens=7,output_tokens=4,finished_at=unixepoch() WHERE id=?")
    .bind(chatId).run();
  const { records } = await service.readUsageReceipts(db, admin);
  const chat = records.find(row => row.id === chatId);
  const search = records.find(row => row.activity === "search");
  assert.equal(chat.activity, "chat");
  assert.deepEqual(chat.meters.map(item => [item.meter, item.units]), [["input", "7"], ["output", "4"]]);
  assert.equal(chat.billing.state, "production_usage_recorded");
  assert.equal(search.billing.state, "production_usage_recorded");
  assert.equal(chat.billing.chargedAmount, null);
  assert.equal(search.billing.chargedAmount, null);
  await db.prepare("UPDATE ds_model_connections SET state='disabled' WHERE provider='deepseek'").run();
  await assert.rejects(() => live.web.fetcher("https://api.deepseek.com/v1/tools/search", {
    method: "POST", headers: { Authorization: "Bearer " + supplierKey },
  }), /PROVIDER_DENIED/u);
  assert.equal(requests.length, 3);
  const candidate = { modelId: "one-model", persona: "general", conversationId: "one-conversation", branchId: "main", revision: 1,
    mode: "send", prompt: "same input", attachmentIds: [] };
  assert.notEqual(await service.historyRequestHash(candidate, true), await service.historyRequestHash(candidate));
});

test("ordinary formal tool chat uses existing free quotas and verified supplier balance without configured caps", async t => {
  const [service, db] = await Promise.all([compile(), database(t, usageBaseline)]);
  const now = Math.floor(Date.now() / 1000);
  const token = randomBytes(32).toString("base64url"), grantId = randomBytes(32).toString("base64url");
  const userId = randomUUID(), tokenDigest = await service.digest(token), modelId = randomUUID();
  const context = await service.accountContext(tokenDigest);
  const fixtureGrants = new Map([[grantId, userId]]);
  const terms = "ds-terms-2026-11-v1", email = "ordinary-eligible@example.test";
  const prices = [service.deepSeekToolMeter("search"), service.deepSeekToolMeter("read"), service.deepSeekToolMeter("ocr"),
    ...["cached_input", "uncached_input", "output"].map(meter => service.deepSeekChatPriceMeter("deepseek-flash", meter))];
  const priceAt = Date.now() - 100;
  const env = {
    DB: db, DS_ENV: "production", DS_AUTH_ORIGIN: origin, DS_TASK15_PRODUCTION_ENABLED: "true",
    DS_AERIS_SSO_ENABLED: "true", DS_ELIGIBILITY_ENABLED: "true", DS_TERMS_VERSION: terms,
    AERIS_ISSUER: "https://thewyj.uk", AERIS_CLIENT_ID: "ds-production-v1", AERIS_CLIENT_SECRET: "dsprod_v1_" + randomBytes(32).toString("base64url"),
    DS_CHAT_HISTORY_ENABLED: "true", DS_CHAT_FILES_ENABLED: "true", DS_CHAT_WEB_TOOLS_ENABLED: "true",
    DS_CHAT_FREE_ENABLED: "true", DS_CHAT_FREE_MODEL_ID: modelId, DS_CHAT_FREE_TIME_ZONE: "Asia/Shanghai",
    DS_PLATFORM_SPONSORED_TOOLS_ENABLED: "true",
    DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: randomBytes(32).toString("base64url") } }),
  };
  await service.publishPriceObservation(db, { dayStart: service.beijingPricingDay(priceAt), checkedAt: priceAt,
    snapshotSha256: "b".repeat(64), state: "verified",
    tariffs: prices.map(meter => ({ meter, rates: [{
      id: "synthetic-list", basis: "list", priceForUnits: meter.unit === "token" ? "1000000" : "1000",
      priceMinorUnits: { numerator: meter.model ? "500" : "25", denominator: "1" },
    }] })),
  });
  const encrypted = await service.encryptCredential(env, "deepseek", supplierKey);
  const stmt = (sql, ...args) => db.prepare(sql).bind(...args);
  await db.batch([
    stmt("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,'active',?,datetime('now'))", userId, email),
    stmt("INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,transaction_digest,"
      + "verification_digest,amount_micros,received_at,verified_at) VALUES('synthetic-credit',?,'synthetic-order','alipay',"
      + "?,?,?,1000000,?,?)", userId, "1".repeat(64), "2".repeat(64), "3".repeat(64), now, now),
    stmt("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES('https://thewyj.uk',?,?)", userId, userId),
    stmt("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
      + " VALUES(?,?,'https://thewyj.uk',?,?,?,?)", tokenDigest, userId, userId, grantId, now, now + 600),
    stmt("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)", userId, terms),
    stmt("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)",
      email, randomBytes(32).toString("base64url"), userId, userId),
    stmt("INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)"
      + " VALUES('deepseek','Synthetic DeepSeek','enabled',?,?,?,1,1,?,unixepoch())", encrypted.ciphertext, encrypted.nonce, encrypted.keyVersion, randomUUID()),
    stmt("INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,"
      + "verified_at,verified_credential_revision,chat_compatibility) VALUES(?,'deepseek','deepseek-flash','Synthetic Flash','all',0,?,?,?,1,'text_chat')",
    modelId, randomBytes(32).toString("base64url"), randomUUID(), now),
  ]);
  await applyFixtureMigrations(db);
  const customerFunds = () => stmt("SELECT balance_micros,reserved_micros,usage_micros FROM ds_wallet_balances WHERE owner_id=?", userId).first();
  const opening = { balance_micros: 1_000_000, reserved_micros: 0, usage_micros: 0 };
  assert.deepEqual(await customerFunds(), opening);
  const calls = [];
  let officialPriceReads = 0;
  let hasBalance = true;
  let walletChat = 0;
  let walletOutputTokens;
  let lastChatMessages;
  let walletWeb = false;
  let walletWebResponse = "results";
  let webDispatches = 0;
  const standaloneQueries = [];
  let ocrDispatches = 0;
  const directFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return directFetch(input, init);
    if (url.origin === "https://thewyj.uk") {
      assert.equal(url.pathname, "/api/internal/ds-identity/v1");
      const grant = JSON.parse(init.body).grant;
      assert.ok(fixtureGrants.has(grant));
      return Response.json({ active: true, iss: url.origin, aud: "ds-production-v1", sub: fixtureGrants.get(grant),
        grant_id: grant, iat: now, exp: now + 600 });
    }
    if (url.origin === "https://api-docs.deepseek.com") {
      assert.equal(url.pathname, "/quick_start/pricing.md");
      assert.equal(new Headers(init.headers).has("Authorization"), false);
      officialPriceReads++;
      return new Response(syntheticDeepSeekUsdPricing(), { headers: { "Content-Type": "text/markdown" } });
    }
    assert.equal(url.origin, "https://api.deepseek.com");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + supplierKey);
    const completion = url.pathname === "/chat/completions" ? JSON.parse(init.body) : undefined;
    if (completion?.stream === false && completion.response_format?.type === "json_object") {
      const data = JSON.parse(completion.messages[1].content);
      const topic = data.previous?.topic ?? (data.question?.startsWith("What brought") ? "Tallinn tram disruption" : "合成港口公開資料");
      const result = data.candidates ? { accept: data.candidates.map(candidate => candidate.id), read: [], queries: [] }
        : data.conditional && data.question?.startsWith("Explain the difference") ? { skip: true }
        : { topic, category: "other", depth: "lookup", dateKind: "none", queries: [{ text: topic }] };
      return Response.json({ id: "fixture-web-quality-" + randomUUID(), model: "deepseek-flash",
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(result) } }],
        usage: { prompt_tokens: 50, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 40, completion_tokens: 8, total_tokens: 58 } });
    }
    calls.push(url.pathname);
    const balance = "100.00";
    if (url.pathname === "/user/balance") return Response.json({ is_available: hasBalance,
      balance_infos: [
        { currency: "CNY", total_balance: balance, granted_balance: balance, topped_up_balance: "0.00" },
        { currency: "USD", total_balance: balance, granted_balance: balance, topped_up_balance: "0.00" },
      ] });
    if (url.pathname === "/v1/tools/search") {
      webDispatches++;
      const query = JSON.parse(init.body);
      standaloneQueries.push(query);
      if (walletWebResponse === "timeout") throw new DOMException("Search response timed out", "TimeoutError");
      return Response.json({ results: walletWebResponse === "empty" ? [] : [{
        url: "https://api-docs.deepseek.com/", title: "Synthetic search source", date: new Date().toISOString(), summary: "SYNTHETIC_SPONSORED_WEB_SOURCE",
      }] });
    }
    if (url.pathname === "/v1/tools/fetch") {
      assert.deepEqual(JSON.parse(init.body), { url: "https://api-docs.deepseek.com/" });
      return Response.json({ title: "Synthetic search source", content: "SYNTHETIC_SPONSORED_WEB_SOURCE" });
    }
    if (url.pathname === "/v1/tools/ocr") {
      if (init.body instanceof ReadableStream) assert.match(await new Response(init.body).text(), /%PDF-1\.7/u);
      const id = "synthetic-intake-ocr-" + (++ocrDispatches);
      const tokenCount = ocrDispatches === 1 ? 1_000_000 : 2;
      return Response.json({ id, object: "ocr.result", purpose: "text_recognition", page_count: 1,
        pages: [{ index: 0, text: "合成文档页面", finish_reason: "stop" }],
        usage: { input_tokens: tokenCount - 1, output_tokens: 1, total_tokens: tokenCount },
      }, { headers: { "x-request-id": id } });
    }
    assert.equal(url.pathname, "/chat/completions");
    if (walletChat) {
      const payload = JSON.parse(init.body);
      walletOutputTokens = payload.max_tokens;
      const context = JSON.stringify(payload.messages);
      lastChatMessages = context;
      if (walletWeb) assert.match(context, /SYNTHETIC_SPONSORED_WEB_SOURCE/u);
      else assert.doesNotMatch(context, /SYNTHETIC_SPONSORED_WEB_SOURCE/u);
      return new Response("data: " + JSON.stringify({
        id: "fixture-wallet-chat-" + walletChat++, model: "deepseek-flash",
        choices: [{ delta: { content: "合成钱包答复" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 35, completion_tokens: 7, prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 30 },
      }) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    }
    assert.match(JSON.stringify(JSON.parse(init.body).messages), /SYNTHETIC_SPONSORED_WEB_SOURCE/u);
    return new Response("data: " + JSON.stringify({ id: "fixture-sponsored-chat", choices: [{ delta: { content: "合成答复" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 35, completion_tokens: 7, prompt_cache_hit_tokens: 5 } }) + "\n\ndata: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
  });
  const call = (path, body, bindings = env, headers = {}, actor = { token, context }) => service.onRequest({
    request: new Request(origin + path, { method: body ? "POST" : "GET",
      headers: { Cookie: "__Host-ds-session=" + actor.token, "X-DS-CSRF": "1", "X-DS-Account-Context": actor.context,
        ...(body ? { Origin: origin, "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }),
    env: bindings, waitUntil() {},
  });
  const catalog = await (await call("/api/chat/models")).json();
  assert.equal(catalog.usage.mode, "free");
  assert.equal(catalog.platformToolsSponsored, true);
  assert.equal(catalog.adminLiveToolsAvailable, undefined);
  assert.equal(catalog.models[0].webCapability.status, "supported");
  assert.equal(catalog.models[0].fileCapability.status, "supported");
  const blockedCatalog = await (await call("/api/chat/models", undefined, { ...env, DS_PLATFORM_SPONSORED_TOOLS_ENABLED: undefined })).json();
  assert.equal(blockedCatalog.platformToolsSponsored, undefined);
  assert.equal(blockedCatalog.models[0].webCapability.status, "unavailable");
  assert.deepEqual(calls, []);
  const { conversation } = await (await call("/api/history", { id: randomUUID(), roleKey: "general" })).json();
  const generation = { requestId: randomUUID(), modelId, persona: "general", searchEnabled: true, history: {
    conversationId: conversation.id, branchId: conversation.activeBranchId, revision: conversation.revision, mode: "send", prompt: "查询合成港口天气",
  } };
  const response = await call("/api/chat", generation);
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.match(body, /"type":"done"/u);
  assert.match(body, /Synthetic search source/u);
  assert.deepEqual(calls, ["/user/balance", "/user/balance", "/v1/tools/search", "/user/balance", "/chat/completions"]);
  assert.equal((await (await call("/api/chat", generation)).json()).duplicate, true);
  assert.equal(calls.length, 5);
  assert.equal(officialPriceReads, 1, "The selected request reuses its verified USD tariff observation");
  const accounting = await stmt(`SELECT g.access_class,g.input_tokens,g.output_tokens,h.state,h.currency
    FROM ds_generation_events g JOIN ds_sponsored_generation_holds h ON h.request_id=g.id WHERE g.id=?`, generation.requestId).first();
  assert.deepEqual(accounting, { access_class: "free", input_tokens: 35, output_tokens: 7, state: "settled", currency: "CNY" });
  const allocation = await stmt("SELECT quote_json AS audit FROM ds_sponsored_generation_holds WHERE request_id=?", generation.requestId).first();
  assert.deepEqual(JSON.parse(allocation.audit).supplierBudget.lanes.map(item => item.currency), ["CNY", "USD"]);
  assert.doesNotMatch(allocation.audit, /balanceMicros/u);
  const receipts = await (await call("/api/account/usage")).json();
  assert.deepEqual(receipts.records.map(item => [item.activity, item.billing.state, item.billing.chargedAmount]).sort(),
    [["chat", "platform_sponsored", null], ["search", "platform_sponsored", null]]);
  assert.deepEqual(await customerFunds(), opening);

  hasBalance = false;
  const fresh = await (await call("/api/history/" + conversation.id)).json();
  const refused = await call("/api/chat", { ...generation, requestId: randomUUID(), history: { ...generation.history,
    revision: fresh.conversation.revision, prompt: "另一条合成查询" } });
  assert.match(await refused.text(), /DEEPSEEK_BALANCE_INSUFFICIENT/u);
  assert.deepEqual(calls.slice(5), ["/user/balance"]);

  hasBalance = true;
  const legacyEnv = { ...env, DS_CHAT_FREE_ENABLED: undefined, DS_CHAT_LEGACY_TRIAL_ENABLED: "true" };
  const legacy = await (await call("/api/chat/models", undefined, legacyEnv)).json();
  assert.equal(legacy.usage.mode, "legacy");
  assert.equal(legacy.models[0].webCapability.status, "supported");
  const current = await (await call("/api/history/" + conversation.id)).json();
  const legacyId = randomUUID();
  const legacyResult = await call("/api/chat", { ...generation, requestId: legacyId, history: { ...generation.history,
    revision: current.conversation.revision, prompt: "搜索并验证原有聊天试用路径" } }, legacyEnv);
  assert.match(await legacyResult.text(), /"type":"done"/u);
  assert.equal(await stmt("SELECT access_class FROM ds_generation_events WHERE id=?", legacyId).first("access_class"), "legacy");

  const usageOnly = { ...env, DS_PLATFORM_USAGE_ONLY: "true", DS_CHAT_FREE_TIME_ZONE: "Asia/Hong_Kong" };
  const usageCatalog = await (await call("/api/chat/models", undefined, usageOnly)).json();
  assert.equal(usageCatalog.usage.mode, "free");
  const latest = await (await call("/api/history/" + conversation.id)).json();
  const unbilledId = randomUUID();
  const unbilled = await call("/api/chat", { ...generation, requestId: unbilledId, history: { ...generation.history,
    revision: latest.conversation.revision, prompt: "搜索合成港口最新记录" } }, usageOnly);
  assert.match(await unbilled.text(), /"type":"done"/u);
  assert.equal(await stmt("SELECT access_class FROM ds_generation_events WHERE id=?", unbilledId).first("access_class"), "free");
  assert.ok(await stmt("SELECT id FROM ds_unbilled_usage WHERE account_id=? AND activity='search' AND state='settled'", userId).first());
  assert.deepEqual(await customerFunds(), opening);

  await t.test("a verified higher-tier chat spends only wallet cash and a free-tier chat still uses its free quota", async () => {
    // The free-trial probes above share this isolated actor. Start the wallet
    // scenario after their one-minute technical rate window, keeping their quota history.
    await stmt("UPDATE ds_generation_events SET started_at=min(started_at,unixepoch()-61) WHERE user_id=?", userId).run();
    const paidEnv = { ...usageOnly, DS_WALLET_CHARGING_ENABLED: "true" };
    assert.equal((await call("/api/account/wallet/spending", undefined, usageOnly)).status, 404);
    const consent = await call("/api/account/wallet/spending", {
      revision: 0, budgetMicros: "1200000", enabled: true, automatic: false,
    }, paidEnv);
    assert.equal(consent.status, 200, await consent.clone().text());
    const paidCatalog = await (await call("/api/chat/models", undefined, paidEnv)).json();
    assert.equal(paidCatalog.walletCharging, true);
    const freeBefore = paidCatalog.freeQuota;
    const nextChat = async choice => {
      const history = await (await call("/api/history", { id: randomUUID(), roleKey: "general" }, paidEnv)).json();
      return { ...generation, requestId: randomUUID(), searchEnabled: false,
        thinking: { choice, version: paidCatalog.models[0].thinkingCapability.version },
        history: { ...generation.history, conversationId: history.conversation.id, branchId: history.conversation.activeBranchId,
          revision: history.conversation.revision, prompt: "合成钱包测试" } };
    };
    const high = await nextChat("high");
    const rejected = await call("/api/chat", high, paidEnv);
    assert.equal((await rejected.json()).error, "WALLET_QUOTE_REQUIRED");
    const quoteChat = async ({ requestId, thinking }, tools = false) => {
      const quote = await call("/api/account/quote", { requestId, modelId, activity: "chat", payment: "wallet", thinking,
        ...(tools ? { tools: true } : {}) }, paidEnv);
      assert.equal(quote.status, 200, await quote.clone().text());
      const price = await quote.json();
      assert.equal(price.payment, "wallet");
      if (tools) {
        const search = price.toolQuotes.find(group => group.operations.includes("search")).lines[0];
        assert.equal(search.unitPriceYuan, "0.0005");
        assert.equal(search.maximumAmount, "0.0005");
        assert.equal(search.maximumUnits, "1");
      }
      return price;
    };
    const confirm = price => ({ "X-DS-Wallet-Charge": "1", "X-DS-Quote-Id": price.quoteId });
    const quotedOutput = price => Number(price.lines.find(line => line.meter.meter === "output").maximumUnits);
    walletChat = 1;
    const oneYuan = await quoteChat(high);
    assert.ok(Number(oneYuan.maximumAmount) > 0 && Number(oneYuan.maximumAmount) <= 1);
    const wrongTier = await call("/api/chat", { ...high, thinking: { ...high.thinking, choice: "max" } }, paidEnv, confirm(oneYuan));
    assert.equal((await wrongTier.json()).error, "PRICE_QUOTE_CAP_CHANGED");
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_supplier_calls WHERE request_id=?", high.requestId).first("n"), 0);
    const charged = await call("/api/chat", high, paidEnv, confirm(oneYuan));
    assert.match(await charged.text(), /"type":"done"/u);
    assert.equal(walletOutputTokens, quotedOutput(oneYuan));
    assert.deepEqual(await stmt(`SELECT s.charged_micros,g.free_month,c.funding
      FROM ds_generation_events g JOIN ds_supplier_calls c ON c.source_id=g.id
      JOIN ds_wallet_call_settlements s ON s.call_id=c.id WHERE g.id=?`, high.requestId).first(),
    { charged_micros: 420, free_month: null, funding: "account_funded" });
    assert.deepEqual((await (await call("/api/chat/models", undefined, paidEnv)).json()).freeQuota, freeBefore);

    const low = await nextChat("low");
    const freeReference = await call("/api/chat", low, paidEnv, { "X-DS-Chat-Quote": "1", "X-DS-Wallet-Charge": "1" });
    assert.equal(freeReference.status, 200, await freeReference.clone().text());
    assert.equal((await freeReference.json()).paymentSource, "platform");
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_supplier_calls WHERE request_id=?", low.requestId).first("n"), 0);
    const free = await call("/api/chat", low, paidEnv, confirm(await quoteChat(low)));
    assert.match(await free.text(), /"type":"done"/u);
    assert.equal(await stmt("SELECT funding FROM ds_supplier_calls WHERE source_id=?", low.requestId).first("funding"), "free");
    assert.deepEqual(await customerFunds(), { balance_micros: 999_580, reserved_micros: 0, usage_micros: 420 });

    const withTools = await nextChat("high");
    withTools.searchEnabled = true;
    withTools.history.prompt = "搜索合成港口最新记录";
    const webPreflight = await call("/api/chat", withTools, paidEnv, { "X-DS-Chat-Quote": "1", "X-DS-Wallet-Charge": "1" });
    assert.equal(webPreflight.status, 200, await webPreflight.clone().text());
    const quotedWeb = await webPreflight.json();
    const quoteMicros = amount => Math.round(Number(amount) * 1_000_000);
    const toolMicros = operation => quoteMicros(quotedWeb.toolQuotes.find(group => group.operations.includes(operation)).maximumAmount);
    assert.deepEqual(quotedWeb.toolQuotes.flatMap(group => group.operations).sort(), ["read", "search"]);
    assert.equal(quoteMicros(quotedWeb.operationMaximumAmount),
      quoteMicros(quotedWeb.maximumAmount) + 5 * toolMicros("search") + 6 * toolMicros("read"));
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_supplier_calls WHERE request_id=?", withTools.requestId).first("n"), 0);
    const withoutToolLock = await call("/api/chat", withTools, paidEnv, confirm(await quoteChat(withTools)));
    assert.equal((await withoutToolLock.json()).error, "PRICE_QUOTE_EXPIRED");
    walletWeb = true;
    const compoundHeaders = confirm(await quoteChat(withTools, true));
    const compound = await call("/api/chat", withTools, paidEnv, compoundHeaders);
    const compoundStream = await compound.text();
    assert.match(compoundStream, /"type":"done"/u);
    assert.match(compoundStream, /"sources":\[\{"url":"https:\/\/api-docs\.deepseek\.com\//u);
    assert.doesNotMatch(compoundStream, /WEB_TOOL_RECONCILIATION_REQUIRED/u);
    assert.equal(await stmt("SELECT supplier_request_id FROM ds_supplier_calls WHERE request_id=? AND activity='search'",
      withTools.requestId).first("supplier_request_id"), null);
    const afterCompound = webDispatches;
    assert.equal((await (await call("/api/chat", withTools, paidEnv, compoundHeaders)).json()).duplicate, true);
    assert.equal(webDispatches, afterCompound);
    assert.deepEqual((await stmt(`SELECT c.activity,s.charged_micros
      FROM ds_supplier_calls c JOIN ds_wallet_call_settlements s ON s.call_id=c.id
      WHERE c.request_id=? ORDER BY c.activity`, withTools.requestId).all()).results,
    [{ activity: "chat", charged_micros: 420 }, { activity: "search", charged_micros: 500 }]);
    assert.deepEqual((await stmt(`SELECT activity,funding,reservation_id FROM ds_supplier_calls
      WHERE request_id=? AND activity IN ('search_plan','search_review') ORDER BY activity`, withTools.requestId).all()).results,
    [{ activity: "search_plan", funding: "unbilled", reservation_id: null },
      { activity: "search_review", funding: "unbilled", reservation_id: null }]);
    assert.deepEqual(await customerFunds(), { balance_micros: 998_660, reserved_micros: 0, usage_micros: 1_340 });

    walletWeb = false;
    const beforeFallback = (await (await call("/api/chat/models", undefined, paidEnv)).json()).freeQuota;
    const simulatedUsage = randomUUID();
    await stmt(`INSERT INTO ds_unbilled_usage
      (id,account_id,operation_key,activity,provider,created_at,state,token_hold,tokens,free_month,free_user_key,free_email_key)
      SELECT ?2,g.user_id,?2,'memory','deepseek',?3,'settled',0,?4,free_month,free_user_key,free_email_key
      FROM ds_generation_events g WHERE id=?1`, low.requestId, simulatedUsage, Date.now(),
    beforeFallback.tokenLimit - beforeFallback.tokens - 1).run();
    const fallback = await nextChat("low");
    const freeLimit = await call("/api/chat", fallback, paidEnv);
    assert.equal((await freeLimit.json()).error, "WALLET_QUOTE_REQUIRED");
    const confirmedFallback = await call("/api/chat", fallback, paidEnv, confirm(await quoteChat(fallback)));
    assert.match(await confirmedFallback.text(), /"type":"done"/u);
    assert.equal(await stmt("SELECT funding FROM ds_supplier_calls WHERE request_id=?", fallback.requestId).first("funding"), "account_funded");
    assert.equal((await (await call("/api/chat/models", undefined, paidEnv)).json()).freeQuota.tokens, beforeFallback.tokenLimit - 1);
    await stmt("DELETE FROM ds_unbilled_usage WHERE id=?", simulatedUsage).run();
    await stmt("UPDATE ds_generation_events SET started_at=min(started_at,unixepoch()-61) WHERE user_id=?", userId).run();

    const operator = await nextChat("high");
    await stmt("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')", userId).run();
    const paused = await call("/api/chat", operator, { ...paidEnv, DS_RUNTIME_PAUSED: "provider:deepseek" });
    assert.equal((await paused.json()).error, "CHAT_DISABLED");
    assert.equal((await call("/api/account/wallet", undefined, { ...paidEnv, DS_RUNTIME_PAUSED: "all" })).status, 200);
    hasBalance = false;
    const refusedOperator = await call("/api/chat", operator, paidEnv);
    assert.match(await refusedOperator.text(), /DEEPSEEK_BALANCE_INSUFFICIENT/u);
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_supplier_calls WHERE request_id=?", operator.requestId).first("n"), 0);
    hasBalance = true;
    const allowedOperator = await nextChat("high");
    const staffed = await call("/api/chat", allowedOperator, paidEnv);
    assert.match(await staffed.text(), /"type":"done"/u);
    assert.equal(await stmt("SELECT funding FROM ds_supplier_calls WHERE source_id=?", allowedOperator.requestId).first("funding"), "platform_sponsored");
    assert.deepEqual(await customerFunds(), { balance_micros: 998_240, reserved_micros: 0, usage_micros: 1_760 });

    // A separate, verified fixture recharge exercises the ¥6 amount. The
    // optional total budget leaves exactly ¥6 by including earlier spending.
    const reviewerId = randomUUID(), orderId = randomUUID(), receiptAt = Date.now();
    await db.batch([
      stmt("UPDATE ds_access_roles SET role='user' WHERE user_id=?", userId),
      stmt("INSERT INTO users(id,status) VALUES(?,'active')", reviewerId),
      stmt("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)", reviewerId),
      stmt("INSERT INTO ds_wallet_orders(id,user_id,provider,amount_micros,operation_key,created_at) VALUES(?,?,'alipay',6000000,?,?)",
        orderId, userId, orderId, receiptAt),
      stmt("INSERT INTO ds_wallet_order_reviews(order_id,reviewer_user_id,decision,receiving_account_digest,transaction_digest,verification_digest,"
        + "received_at,reviewed_at) VALUES(?,?,'confirmed',?,?,?,?,?)", orderId, reviewerId,
        "4".repeat(64), "5".repeat(64), "6".repeat(64), receiptAt, receiptAt),
    ]);
    const current = await (await call("/api/account/wallet/spending", undefined, paidEnv)).json();
    const increased = await call("/api/account/wallet/spending", {
      revision: current.revision, budgetMicros: String(6_000_000n + BigInt(current.committedMicros)),
      enabled: true, automatic: false,
    }, paidEnv);
    assert.equal(increased.status, 200, await increased.clone().text());
    const afterRecharge = await nextChat("high");
    const sixYuan = await quoteChat(afterRecharge);
    assert.ok(Number(sixYuan.maximumAmount) > 1 && Number(sixYuan.maximumAmount) <= 6);
    assert.ok(quotedOutput(sixYuan) > quotedOutput(oneYuan));
    const renewed = await call("/api/chat", afterRecharge, paidEnv, confirm(sixYuan));
    assert.match(await renewed.text(), /"type":"done"/u);
    assert.equal(walletOutputTokens, quotedOutput(sixYuan));
    assert.deepEqual(await customerFunds(), { balance_micros: 6_997_820, reserved_micros: 0, usage_micros: 2_180 });

    await stmt("UPDATE ds_generation_events SET started_at=min(started_at,unixepoch()-61) WHERE user_id=?", userId).run();
    const exact = await nextChat("high");
    const preflight = await call("/api/chat", exact, paidEnv, { "X-DS-Chat-Quote": "1", "X-DS-Wallet-Charge": "1" });
    assert.equal(preflight.status, 200, await preflight.clone().text());
    const fittedQuote = await preflight.json();
    assert.equal(fittedQuote.paymentSource, "wallet");
    assert.ok(Number(fittedQuote.maximumAmount) < 0.1);
    assert.notEqual(fittedQuote.estimatedAmount, null);
    assert.equal(quotedOutput(fittedQuote), 8192);
    const quoteInput = name => Number(fittedQuote.lines.find(line => line.meter.meter === name).maximumUnits);
    assert.ok(quoteInput("uncached_input") < 8_192);
    assert.equal(quoteInput("cached_input"), quoteInput("uncached_input"));
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_supplier_calls WHERE request_id=?", exact.requestId).first("n"), 0);
    const changed = await call("/api/chat", { ...exact, history: { ...exact.history, prompt: "同长不同测试" } }, paidEnv, confirm(fittedQuote));
    assert.equal((await changed.json()).error, "PRICE_QUOTE_CAP_CHANGED");
    const fitted = await call("/api/chat", exact, paidEnv, confirm(fittedQuote));
    assert.match(await fitted.text(), /"type":"done"/u);
    assert.equal(walletOutputTokens, quotedOutput(fittedQuote));
    const closed = await stmt(`SELECT h.maximum_micros,h.state,s.charged_micros
      FROM ds_supplier_calls c JOIN ds_wallet_holds h ON h.id=c.reservation_id
      JOIN ds_wallet_call_settlements s ON s.call_id=c.id WHERE c.request_id=?`, exact.requestId).first();
    assert.equal(closed.state, "settled");
    assert.equal(closed.charged_micros, 420);
    assert.ok(closed.maximum_micros <= Math.round(Number(fittedQuote.maximumAmount) * 1_000_000));
    t.diagnostic(JSON.stringify({ legacyMaximumYuan: oneYuan.maximumAmount,
      fittedMaximumYuan: fittedQuote.maximumAmount, fittedEstimatedYuan: fittedQuote.estimatedAmount,
      heldMicros: closed.maximum_micros, settledMicros: closed.charged_micros }));
    const silent = await nextChat("high");
    const sent = await call("/api/chat", silent, paidEnv, { "X-DS-Wallet-Charge": "1" });
    assert.match(await sent.text(), /"type":"done"/u);
    assert.equal(walletOutputTokens, 8192);
    assert.equal(await stmt("SELECT funding FROM ds_supplier_calls WHERE source_id=?", silent.requestId).first("funding"), "account_funded");

    const currentPolicy = await (await call("/api/account/wallet/spending", undefined, paidEnv)).json();
    const savePolicy = async (revision, enabled, budgetMicros = currentPolicy.budgetMicros) => await call("/api/account/wallet/spending", {
      revision, budgetMicros, enabled, automatic: false,
    }, paidEnv);
    const disabled = await savePolicy(currentPolicy.revision, false);
    assert.equal(disabled.status, 200, await disabled.clone().text());
    const unconsented = await nextChat("high");
    const denied = await call("/api/chat", unconsented, paidEnv, { "X-DS-Wallet-Charge": "1" });
    assert.equal((await denied.json()).error, "WALLET_AUTHORIZATION_REQUIRED");
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_supplier_calls WHERE request_id=?", unconsented.requestId).first("n"), 0);
    const constrained = await savePolicy((await disabled.json()).revision, true,
      String(BigInt(currentPolicy.committedMicros) + 20_000n));
    assert.equal(constrained.status, 200, await constrained.clone().text());
    const constrainedRequest = await nextChat("high");
    const constrainedPreview = await call("/api/chat", constrainedRequest, paidEnv,
      { "X-DS-Chat-Quote": "1", "X-DS-Wallet-Charge": "1" });
    assert.equal(constrainedPreview.status, 200, await constrainedPreview.clone().text());
    const constrainedQuote = await constrainedPreview.json();
    assert.ok(Number(constrainedQuote.maximumAmount) <= 0.02);
    assert.ok(quotedOutput(constrainedQuote) >= 256 && quotedOutput(constrainedQuote) < 8192);
    const constrainedInput = constrainedQuote.lines.find(line => line.meter.meter === "uncached_input").maximumUnits;
    assert.ok(Math.abs(Number(constrainedInput) - quoteInput("uncached_input")) < 6, "Funds only scale the output budget");
    assert.equal((await savePolicy((await constrained.json()).revision, true)).status, 200);

    await stmt("UPDATE ds_generation_events SET started_at=min(started_at,unixepoch()-61) WHERE user_id=?", userId).run();
    for (const response of ["empty", "timeout"]) {
      walletWebResponse = response;
      const before = webDispatches;
      const search = await nextChat("high");
      search.searchEnabled = true;
      search.history.prompt = "查找公开港口资料";
      const headers = confirm(await quoteChat(search, true));
      const result = await call("/api/chat", search, paidEnv, headers);
      assert.match(await result.text(), response === "empty" ? /WEB_STANDALONE_EMPTY/u : /WEB_TOOL_RECONCILIATION_REQUIRED/u);
      const calls = (await stmt(`SELECT h.state, c.settlement_id AS settlementId FROM ds_supplier_calls c
        JOIN ds_wallet_holds h ON h.id=c.reservation_id WHERE c.request_id=? AND c.activity='search'`, search.requestId).all()).results;
      assert.ok(calls.length > 0 && calls.length <= 2, JSON.stringify(calls));
      assert.deepEqual(calls, Array.from({ length: calls.length }, () => ({
        state: response === "empty" ? "released" : "unknown", settlementId: null,
      })));
      assert.equal(webDispatches - before, calls.length);
      assert.equal((await (await call("/api/chat", search, paidEnv, headers)).json()).duplicate, true);
      assert.equal(webDispatches - before, calls.length);
    }
    walletWebResponse = "results";
  });
  await t.test("multipart OCR preserves free priority and requires an exact wallet upload quote after exhaustion", async () => {
    await stmt("UPDATE ds_access_roles SET role='user' WHERE user_id=?", userId).run();
    const paidEnv = { ...usageOnly, DS_WALLET_CHARGING_ENABLED: "true" };
    const target = (await (await call("/api/history", { id: randomUUID(), roleKey: "general" }, paidEnv)).json()).conversation.id;
    const other = (await (await call("/api/history", { id: randomUUID(), roleKey: "general" }, paidEnv)).json()).conversation.id;
    const makeFile = label => new File(["%PDF-1.7\n1 0 obj\n<< /Type /Page >>\nendobj\n% " + label + "\n%%EOF\n"],
      label + ".pdf", { type: "application/pdf" });
    const upload = (uploadId, file, quoted, bindings = paidEnv, conversationId = target) => {
      const form = new FormData();
      form.append("id", uploadId);
      form.append("modelId", modelId);
      form.append("file", file);
      return service.onRequest({
        request: new Request(origin + "/api/chat/files?" + new URLSearchParams({ conversationId }), {
          method: "POST", body: form, headers: {
            Cookie: "__Host-ds-session=" + token, "X-DS-CSRF": "1", "X-DS-Account-Context": context,
            Origin: origin, ...(quoted ? { "X-DS-Wallet-Charge": "1", "X-DS-Quote-Id": quoted } : {}),
          },
        }),
        env: bindings, waitUntil() {},
      });
    };
    const quote = async (requestId, file, bindings = paidEnv) => {
      const response = await call("/api/account/quote", { activity: "file_upload", payment: "wallet",
        requestId, conversationId: target, modelId, name: file.name, bytes: file.size }, bindings);
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.lines[0].meter.service, "standalone_ocr");
      assert.equal(result.lines[0].unitPriceYuan, "0.0005");
      return result.quoteId;
    };
    const previousBalance = await customerFunds();
    const included = makeFile("included");
    const freeId = randomUUID(), freeQuote = await quote(freeId, included);
    const freeResult = await upload(freeId, included, freeQuote);
    assert.equal(freeResult.status, 200, await freeResult.clone().text());
    assert.equal(ocrDispatches, 1);
    assert.deepEqual(await customerFunds(), previousBalance);
    assert.equal(await stmt("SELECT state FROM ds_unbilled_usage WHERE account_id=? AND operation_key=? AND activity='ocr'",
      userId, freeId).first("state"), "settled");

    const denied = await upload(randomUUID(), makeFile("denied"));
    assert.equal(denied.status, 429, await denied.clone().text());
    assert.equal((await denied.json()).error, "FREE_MONTHLY_LIMIT");
    assert.equal(ocrDispatches, 1);

    const paidId = randomUUID(), document = makeFile("authorized"), paidQuote = await quote(paidId, document);
    const wrong = await upload(paidId, document, paidQuote, paidEnv, other);
    assert.equal((await wrong.json()).error, "PRICE_QUOTE_EXPIRED");
    const paused = await upload(paidId, document, paidQuote, { ...paidEnv, DS_RUNTIME_PAUSED: "provider:deepseek" });
    assert.equal(paused.status, 403, await paused.clone().text());
    assert.equal((await paused.json()).error, "FILE_DISABLED");
    assert.deepEqual(await stmt("SELECT claimed_at FROM ds_consumer_quotes WHERE id=? AND account_id=?",
      paidQuote, userId).first(), { claimed_at: null });
    assert.deepEqual(await customerFunds(), previousBalance);
    assert.equal(ocrDispatches, 1);
    const paid = await upload(paidId, document, paidQuote);
    assert.equal(paid.status, 200, await paid.clone().text());
    assert.equal((await paid.json()).file.billingStatus, "usage_recorded");
    assert.equal(ocrDispatches, 2);
    assert.deepEqual(await stmt(`SELECT s.charged_micros,c.funding,p.gift_micros FROM ds_supplier_calls c
      JOIN ds_tool_charge_events t ON t.id=c.source_id JOIN ds_wallet_call_settlements s ON s.call_id=c.id
      JOIN ds_wallet_postings p ON p.id=s.posting_id WHERE t.account_id=? AND t.operation_key=?`, userId, paidId).first(),
    { charged_micros: 500, funding: "account_funded", gift_micros: 0 });
    const replay = await upload(paidId, document, paidQuote);
    assert.equal((await replay.json()).error, "PRICE_QUOTE_EXPIRED");
    const receipt = await upload(paidId, document);
    assert.equal((await receipt.json()).file.id, paidId);
    assert.equal(ocrDispatches, 2);

    crypto.DigestStream = class extends WritableStream {
      constructor(algorithm) {
        assert.equal(algorithm, "SHA-256");
        const digest = createHash("sha256");
        const { promise, resolve } = Promise.withResolvers();
        super({ write(bytes) { digest.update(bytes); }, close() { resolve(Uint8Array.from(digest.digest()).buffer); } });
        this.digest = promise;
      }
    };
    globalThis.FixedLengthStream = class extends TransformStream {
      constructor(length) {
        let written = 0;
        super({ transform(bytes, controller) { written += bytes.length; controller.enqueue(bytes); },
          flush() { assert.equal(written, length); } });
      }
    };
    t.after(() => { delete crypto.DigestStream; delete globalThis.FixedLengthStream; });
    const staging = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: "2026-11-18",
      r2Buckets: { INTAKE: randomUUID() }, script: "export default { fetch(){return new Response(null)} }",
      outboundService() { assert.fail("Isolated staging forbids network egress"); },
    }));
    t.after(() => staging.dispose());
    const stagedEnv = { ...paidEnv, DS_CHAT_LARGE_FILES_ENABLED: "true",
      DS_CHAT_FILE_STAGING: await staging.getR2Bucket("INTAKE"), DS_CHAT_FILE_STAGING_KEY: randomBytes(32).toString("base64url") };
    const stagedId = randomUUID(), stagedFile = makeFile("staged"), payload = new Uint8Array(await stagedFile.arrayBuffer());
    const path = "/api/chat/files/uploads";
    const query = "?" + new URLSearchParams({ conversationId: target });
    const opened = await call(path + query, { id: stagedId, modelId, name: stagedFile.name, bytes: stagedFile.size }, stagedEnv);
    assert.equal(opened.status, 201, await opened.clone().text());
    const request = (suffix, method, headers = {}, body) => service.onRequest({
      request: new Request(origin + path + "/" + stagedId + suffix + query, {
        method, body, headers: { Cookie: "__Host-ds-session=" + token, "X-DS-CSRF": "1",
          "X-DS-Account-Context": context, Origin: origin, ...headers },
      }),
      env: stagedEnv, waitUntil() {},
    });
    const stored = await request("/chunks/0", "PUT", { "Content-Type": "application/octet-stream",
      "X-DS-Chunk-SHA256": createHash("sha256").update(payload).digest("base64url") }, payload);
    assert.equal(stored.status, 200, await stored.clone().text());
    assert.equal(ocrDispatches, 2);
    const stagedQuote = await quote(stagedId, stagedFile, stagedEnv);
    const committed = await request("/commit", "POST", { "X-DS-Wallet-Charge": "1", "X-DS-Quote-Id": stagedQuote });
    assert.equal(committed.status, 200, await committed.clone().text());
    assert.equal((await committed.json()).file.billingStatus, "usage_recorded");
    assert.equal((await (await request("", "GET")).json()).upload.state, "complete");
    assert.equal(ocrDispatches, 3);
  });

  await t.test("ordinary formal Auto uses the public subject across turns and stops at a private boundary", async () => {
    const id = randomUUID(), ordinaryToken = randomBytes(32).toString("base64url"), grant = randomBytes(32).toString("base64url");
    const email = "task35-ordinary@example.test", digest = await service.digest(ordinaryToken);
    fixtureGrants.set(grant, id);
    await db.batch([
      stmt("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,'active',?,datetime('now'))", id, email),
      stmt("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES('https://thewyj.uk',?,?)", id, id),
      stmt("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
        + " VALUES(?,?,'https://thewyj.uk',?,?,?,?)", digest, id, id, grant, now, now + 600),
      stmt("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)", id, terms),
      stmt("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)",
        email, randomBytes(32).toString("base64url"), id, id),
    ]);
    const actor = { token: ordinaryToken, context: await service.accountContext(digest) };
    const request = (path, body) => call(path, body, usageOnly, {}, actor);
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_access_roles WHERE user_id=?", id).first("n"), 0);
    const models = await request("/api/chat/models");
    assert.equal(models.status, 200, await models.clone().text());
    assert.equal((await models.json()).usage?.mode, "free");
    const { conversation } = await (await request("/api/history", { id: randomUUID(), roleKey: "general" })).json();
    let revision = conversation.revision;
    const send = async (prompt, searchEnabled = true) => {
      const requestId = randomUUID();
      const result = await request("/api/chat", { requestId, modelId, persona: "general", searchEnabled,
        history: { conversationId: conversation.id, branchId: conversation.activeBranchId, revision, mode: "send", prompt } });
      const text = await result.text();
      const events = text.startsWith("data: ") ? text.trim().split("\n\n").filter(item => item.startsWith("data: "))
        .map(item => JSON.parse(item.slice(6))) : [];
      if (events[0]?.history) revision = events[0].history.revision;
      return { requestId, status: result.status, text, events };
    };
    const before = standaloneQueries.length;
    walletWeb = false;
    assert.equal((await send("我在讨论《亢奋》中的 Jules。", false)).events.at(-1)?.type, "done");
    assert.equal((await send("好的，谢谢。")).events[0]?.webMode, "off");
    assert.equal(standaloneQueries.length, before);

    walletWeb = true;
    const followup = await send("那她是谁？");
    assert.equal(followup.status, 200, followup.text);
    assert.equal(followup.events.at(-1)?.type, "done", followup.text);
    assert.equal(followup.events[0]?.webMode, "search");
    assert.match(standaloneQueries.at(-1).query, /Jules/u);
    assert.doesNotMatch(JSON.stringify(standaloneQueries.at(-1)), /她是谁|谢谢|我在讨论/u);
    assert.ok(followup.events.some(event => event.type === "web" && event.evidence.sources.length > 0));
    assert.ok(await stmt("SELECT id FROM ds_unbilled_usage WHERE account_id=? AND activity='search' AND state='settled'", id).first());

    const after = standaloneQueries.length;
    walletWeb = false;
    const privateTurn = "我的邮箱是 owner-private@example.test。";
    assert.equal((await send(privateTurn, false)).events.at(-1)?.type, "done");
    const clarification = await send("继续查");
    assert.equal(clarification.status, 400);
    assert.equal(JSON.parse(clarification.text).error, "WEB_SEARCH_QUERY_REQUIRED");
    assert.equal(standaloneQueries.length, after);
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_wallet_postings WHERE user_id=?", id).first("n"), 0);
  });

  await t.test("commercial agreement enables zero-balance free search and direct paid chat on the normal entry point", async () => {
    const version = "ds-terms-2026-12-v2";
    const commercial = { ...usageOnly, DS_TERMS_VERSION: version, DS_WALLET_CHARGING_ENABLED: "true",
      DS_WALLET_AUTOMATIC_CHARGING_ENABLED: "true" };
    const freeId = randomUUID(), freeToken = randomBytes(32).toString("base64url"), freeGrant = randomBytes(32).toString("base64url");
    const email = "task38-free-zero@example.test", freeDigest = await service.digest(freeToken);
    fixtureGrants.set(freeGrant, freeId);
    await db.batch([
      stmt("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,'active',?,datetime('now'))", freeId, email),
      stmt("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES('https://thewyj.uk',?,?)", freeId, freeId),
      stmt(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
        VALUES(?,?,'https://thewyj.uk',?,?,?,?)`, freeDigest, freeId, freeId, freeGrant, now, now + 600),
      stmt("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)", freeId, version),
      stmt("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)",
        email, randomBytes(32).toString("base64url"), freeId, freeId),
      stmt("UPDATE ds_age_attestation SET revoked_at=unixepoch() WHERE user_id=? AND revoked_at IS NULL", userId),
      stmt("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)", userId, version),
      stmt("UPDATE ds_wallet_spending_consent SET unlimited_budget=1,enabled=0,automatic=0 WHERE user_id=?", userId),
      stmt("UPDATE ds_generation_events SET started_at=min(started_at,unixepoch()-61) WHERE user_id=?", userId),
    ]);
    const freeActor = { token: freeToken, context: await service.accountContext(freeDigest) };
    async function draftFor(actor, thinking, prompt, webMode) {
      const catalog = await call("/api/chat/models", undefined, commercial, {}, actor);
      assert.equal(catalog.status, 200, await catalog.clone().text());
      const available = await catalog.json();
      assert.equal(available.directCharging, true);
      assert.equal(available.usage.thinking, "off");
      const created = await call("/api/history", { id: randomUUID(), roleKey: "general" }, commercial, {}, actor);
      assert.equal(created.status, 200, await created.clone().text());
      const { conversation } = await created.json();
      return { requestId: randomUUID(), modelId, persona: "general",
        ...(webMode === undefined ? { searchEnabled: true } : { webMode }),
        thinking: { choice: thinking, version: available.models[0].thinkingCapability.version },
        history: { conversationId: conversation.id, branchId: conversation.activeBranchId,
          revision: conversation.revision, mode: "send", prompt } };
    }

    walletWeb = true;
    const free = await draftFor(freeActor, "off", "搜索合成港口最新记录", "search");
    const freeResult = await call("/api/chat", free, commercial, {}, freeActor);
    assert.match(await freeResult.text(), /"type":"done"/u);
    const meters = (await stmt("SELECT activity,funding FROM ds_supplier_calls WHERE request_id=? ORDER BY activity", free.requestId).all()).results;
    assert.ok(meters.some(row => row.activity === "search" && row.funding === "platform_sponsored"), JSON.stringify(meters));
    assert.ok(meters.some(row => row.activity === "chat" && row.funding === "free"), JSON.stringify(meters));
    assert.equal(await stmt(`SELECT count(*) AS n FROM ds_unified_web_results r
      JOIN ds_supplier_calls c ON c.request_id=r.attempt_id AND c.activity=r.operation
      JOIN ds_tool_charge_events t ON t.id=c.source_id AND t.state='settled'
      WHERE r.attempt_id=? AND r.operation='search' AND r.user_id=c.account_id`, free.requestId).first("n"), 1);
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_wallet_postings WHERE user_id=?", freeId).first("n"), 0);
    const freeQuota = (await (await call("/api/chat/models", undefined, commercial, {}, freeActor)).json()).freeQuota;
    assert.equal(freeQuota.questions, 1);
    assert.equal(freeQuota.tokens, 42, "Only final chat tokens count towards the ordinary free limit");

    const indirect = await draftFor(freeActor, "off", "What brought the trams to a standstill in Tallinn?");
    const indirectResult = await call("/api/chat", indirect, commercial, {}, freeActor);
    const stream = await indirectResult.text();
    assert.match(stream, /"type":"done"/u);
    assert.match(stream, /"query":"Tallinn tram disruption","requested":6,"received":1,"dateMatched":null,"accepted":1/u);
    walletWeb = false;
    const stable = await draftFor(freeActor, "off", "Explain the difference between TCP and UDP.");
    const normal = await call("/api/chat", stable, commercial, {}, freeActor);
    const normalStream = await normal.text();
    assert.match(normalStream, /"type":"done"/u);
    assert.doesNotMatch(normalStream, /"type":"web(?:_tool)?"/u);
    assert.deepEqual((await stmt("SELECT activity FROM ds_supplier_calls WHERE request_id=? ORDER BY activity", stable.requestId).all()).results,
      [{ activity: "chat" }], "stable explanations skip both planner and search even when permission is on");
    const disabled = await draftFor(freeActor, "off", "What brought the trams to a standstill in Tallinn?", "off");
    const disabledResult = await call("/api/chat", disabled, commercial, {}, freeActor);
    assert.match(await disabledResult.text(), /"type":"done"/u);
    assert.deepEqual((await stmt("SELECT activity FROM ds_supplier_calls WHERE request_id=?", disabled.requestId).all()).results, [{ activity: "chat" }]);
    const finalFreeQuota = (await (await call("/api/chat/models", undefined, commercial, {}, freeActor)).json()).freeQuota;
    assert.equal(finalFreeQuota.tokens, 4 * 42);
    assert.equal(await stmt("SELECT count(*) AS n FROM ds_wallet_postings WHERE user_id=?", freeId).first("n"), 0);

    walletWeb = false;
    const paid = await draftFor(undefined, "high", "合成付费路径，核对实际分录", "off");
    const paidResult = await call("/api/chat", paid, commercial);
    assert.match(await paidResult.text(), /"type":"done"/u);
    assert.deepEqual(await stmt(`SELECT c.funding,s.charged_micros,p.gift_micros
      FROM ds_supplier_calls c JOIN ds_wallet_call_settlements s ON s.call_id=c.id
      JOIN ds_wallet_postings p ON p.id=s.posting_id WHERE c.request_id=? AND c.activity='chat'`, paid.requestId).first(),
    { funding: "account_funded", charged_micros: 420, gift_micros: 0 });

    const topic = await draftFor(undefined, "high", "搜索合成港口最新记录");
    const follow = async (prompt, searchEnabled) => {
      const requestId = randomUUID();
      const result = await call("/api/chat", { ...topic, requestId, searchEnabled, history: { ...topic.history, prompt } }, commercial);
      const data = await result.text();
      assert.equal(result.status, 200, data);
      const events = data.trim().split(/\r?\n\r?\n/u).filter(item => item.startsWith("data: ")).map(item => JSON.parse(item.slice(6)));
      assert.equal(events.at(-1)?.type, "done", data);
      topic.history.revision = events[0].history.revision;
      return { requestId, evidence: events.findLast(event => event.type === "web")?.evidence };
    };
    walletWeb = true;
    const original = await follow(topic.history.prompt, true);
    assert.equal(original.evidence.sources.length, 1);
    walletWebResponse = "empty";
    const refresh = await follow("继续查。", true);
    assert.equal(refresh.evidence.complete, false);
    assert.equal(refresh.evidence.sources[0].historical.originalRef, 1);
    assert.equal(refresh.evidence.sources[0].historical.excerpt, true);
    assert.equal(refresh.evidence.sources[0].url, original.evidence.sources[0].url);
    assert.match(lastChatMessages, /历史检索记录/u);
    walletWeb = false;
    const offline = await follow("不要联网，复述上轮来源", false);
    assert.match(lastChatMessages, /本轮未联网/u);
    assert.match(lastChatMessages, /Synthetic search source/u);
    assert.deepEqual((await stmt("SELECT activity FROM ds_supplier_calls WHERE request_id=?", offline.requestId).all()).results,
      [{ activity: "chat" }]);
  });
});
