import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { fixture, message, seedDatabase } from "./fixtures.mjs";
import { projectMigrations } from "./local.mjs";
import { migrationNames, rows } from "./migrations.mjs";

const apiKey = "synthetic-unified-web-test-key";
const secretMarker = "LOCAL_PRIVATE_MEMORY_PLACEHOLDER";
const alice = { userId: fixture.alice, tokenDigest: "A".repeat(43) };
const bob = { userId: fixture.bob, tokenDigest: "B".repeat(43) };
const workspace = fileURLToPath(new URL("../../", import.meta.url));
const web = await loadWeb();

async function loadWeb() {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: workspace, loader: "ts",
      contents: `
        export * from "./server/ds-tools/web.ts";
        export * from "./server/ds-tools/web-transport.ts";
        export { readWebResult, webRequestDigest } from "./server/ds-tools/web-store.ts";
        export { deepSeekToolMeter } from "./server/ds-tools/charging.ts";
        export { priorQuestionSearchTopic } from "./server/ds-tools/web-policy.ts";
        export { createProductionSponsoredToolCharging } from "./server/ds-tools/production-admission.ts";
        export { snapshot } from "./server/ds-eligibility/store.ts";
        export { dsUsagePolicy, formalEligibilityTerms } from "./server/contracts/ds-eligibility.ts";
      `,
    },
    bundle: true, write: false, platform: "node", format: "esm",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

function session(db, actor, subject) {
  return db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
    VALUES (?,?,?,?,?,unixepoch(),unixepoch()+1800)`)
    .bind(actor.tokenDigest, actor.userId, fixture.issuer, subject, actor.tokenDigest);
}

async function activeAttempt(db, actor, conversationId, branchId, messageId, webMode, provider = "deepseek", retryOf = null) {
  const requestId = randomUUID();
  await db.batch([
    db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,
      purpose,started_at,lease_until,access_class) VALUES(?,?,?,?,1,1,'chat',unixepoch(),unixepoch()+120,'staff')`)
      .bind(requestId, actor.userId, "synthetic-" + provider, provider),
    db.prepare(`INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,retry_of,request_hash,
      model_json,persona,thinking_json) VALUES(?,?,?,?,?,'synthetic','{}','general','{}')`)
      .bind(requestId, conversationId, branchId, messageId, retryOf),
    db.prepare(`INSERT INTO chat_history_web_evidence(attempt_id,requested_mode,context_omitted) VALUES(?,?,0)`)
      .bind(requestId, webMode),
  ]);
  return requestId;
}

function mockCharging(receipts, deny = false) {
  const now = Date.now();
  const currency = { code: "USD", minorUnitExponent: 2 };
  return {
    mode: "isolated_mock", now: () => now,
    authorize: async ({ accountId, operation }) => ({
      accountId, id: "synthetic-consent", currency, expiresAt: now + 60000,
      versions: [{
        id: "synthetic-web-rate", meter: web.deepSeekToolMeter(operation), currency, reviewedAt: now - 1,
        effectiveFrom: now - 1, effectiveUntil: now + 60000, review: "verified_complete",
        terms: { kind: "priced", rates: [{
          id: "synthetic-list", basis: "list", priceForUnits: "1", priceMinorUnits: { numerator: "1", denominator: "7" },
          receipt: { sourceUrl: "https://api-docs.deepseek.com/quick_start/pricing/", retrievedAt: now - 2, snapshotSha256: "f".repeat(64) },
        }] },
      }],
    }),
    wallet: {
      reserve: async admission => {
        receipts.push({ type: "reserve", ...admission });
        return deny ? { status: "balance_insufficient" }
          : { status: "reserved", reservation: { id: "synthetic-hold-" + admission.usageEventId, expiresAt: now + 60000 } };
      },
      verifyReservation: async () => true,
      release: async release => { receipts.push({ type: "release", ...release }); },
      settle: async settlement => {
        receipts.push({ type: "settle", ...settlement });
        return { id: "synthetic-receipt-" + settlement.usageEventId };
      },
    },
  };
}

async function withWebDatabase(t, action) {
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() },
    script: "export default { fetch() { return new Response(null); } };",
    outboundService() { assert.fail("Unexpected external supplier request"); },
  }));
  t.after(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  for (const name of await migrationNames(projectMigrations)) {
    const sql = await readFile(join(projectMigrations, name), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  return action(db);
}

test("unified web planning uses explicit current text and strictly validated URLs", () => {
  const sameUrl = "https://docs.example.com/weather";
  assert.deepEqual(web.planUnifiedWeb("search_and_read", "weather " + sameUrl + "#section"), {
    plan: { mode: "search_and_read", requests: [{ operation: "read", url: sameUrl }, { operation: "search", query: "weather", topic: "weather", count: 10, needContent: false, timeHint: "latest" }] },
  });
  assert.deepEqual(web.planUnifiedWeb("search", "weather " + sameUrl + "?private=" + secretMarker).plan.requests,
    [{ operation: "search", query: "weather", topic: "weather", count: 10, needContent: false, timeHint: "latest" }]);
  assert.equal(Array.from(web.planUnifiedWeb("search", "🧪".repeat(129)).plan.requests[0].query).length, 128);
  assert.equal(web.planUnifiedWeb("read", sameUrl + "?access_token=example").error, "WEB_READ_URL_UNSAFE");
  const otherUrl = "https://other.example.com/a?lang=en";
  assert.deepEqual(web.planUnifiedWeb("read", sameUrl + " " + otherUrl).plan.requests,
    [{ operation: "read", url: sameUrl }, { operation: "read", url: otherUrl }]);
  assert.deepEqual(web.planUnifiedWeb("search_and_read", sameUrl).plan.requests, [{ operation: "read", url: sameUrl }]);
  const links = Array.from({ length: 13 }, (_, index) => "https://docs.example.com/" + index);
  assert.equal(web.planUnifiedWeb("read", links.slice(0, 12).join(" ")).plan.requests.length, 12);
  assert.equal(web.planUnifiedWeb("read", links.join(" ")).error, "WEB_READ_LIMIT");
});

test("smart web permission, current dates and underspecified followups are distinct", () => {
  const clock = { localDate: "2026-12-01", timeZone: "Asia/Hong_Kong" };
  assert.equal(web.decideUnifiedWebIntent("请搜索今天新闻", false, true), "off");
  assert.equal(web.decideUnifiedWebIntent("写一首关于秋天的诗", true, true), "off");
  assert.equal(web.decideUnifiedWebIntent("帮我写今天的工作日志", true, true), "off");
  assert.equal(web.decideUnifiedWebIntent("你今天过得怎么样？", true, true), "off");
  assert.equal(web.decideUnifiedWebIntent("告诉我昨天的聊天记录", true, true), "off");
  assert.equal(web.decideUnifiedWebIntent("今天香港新闻", true, true), "search");
  assert.equal(web.decideUnifiedWebIntent("识别这张新闻截图里写的今天头条", true, true, true), "off");
  const mixed = "识别这张新闻截图里写的今天头条，并联网查找香港今天的公开新闻";
  assert.equal(web.decideUnifiedWebIntent(mixed, true, true, true), "search");
  const mixedPlan = web.planUnifiedWeb("search", mixed, [], clock).plan.requests[0];
  assert.match(mixedPlan.query, /香港/u);
  assert.doesNotMatch(mixedPlan.query, /截图|识别/u);
  assert.equal(mixedPlan.originalQuestion, undefined);
  const mixedGrounding = "读取附图上的编号，并根据联网资料列出Cloudflare Workers API的重定向模式。";
  assert.equal(web.decideUnifiedWebIntent(mixedGrounding, true, true, true), "search");
  const groundedSearch = web.planUnifiedWeb("search", mixedGrounding, [], clock).plan.requests[0];
  assert.match(groundedSearch.query, /Cloudflare Workers/u);
  assert.doesNotMatch(groundedSearch.query, /附图|编号/u);
  assert.equal(web.decideUnifiedWebIntent("你联网查啊", true, true), "search");
  assert.equal(web.decideUnifiedWebIntent("看下 https://docs.example.com/topic", true, true), "read");
  const recent = web.planUnifiedWeb("search", "今天香港新闻", [], clock).plan.requests[0];
  assert.match(recent.query, /香港新闻 2026-12-01 after:2026-11-30 before:2026-12-03/u);
  assert.deepEqual(recent.window, { from: clock.localDate, through: clock.localDate, timeZone: clock.timeZone });
  assert.equal(recent.count, 10);
  const requestedReport = web.planUnifiedWeb("search", "联网核实今天香港本地新闻的原文，列出两条报道标题并标明出处和日期",
    [], clock).plan.requests[0];
  assert.match(requestedReport.query, /^香港本地新闻 2026-12-01 after:/u);
  assert.doesNotMatch(requestedReport.query, /核实|原文|标明|标题|列出/u);
  assert.equal(requestedReport.needContent, true);
  assert.match(requestedReport.originalQuestion, /核实今天香港本地新闻的原文/u);
  assert.doesNotMatch(requestedReport.originalQuestion, /列出|标明/u);
  const broad = web.planUnifiedWeb("search", "全面收集Cloudflare Workers官方文档", [], clock).plan.requests[0];
  assert.ok(broad.count > recent.count && broad.count < 50);
  assert.equal(broad.needContent, true);
  assert.equal(broad.originalQuestion, "全面收集Cloudflare Workers官方文档");
  assert.equal(web.planUnifiedWeb("search", "你联网查啊", [], clock).error, "WEB_SEARCH_QUERY_REQUIRED");
  const directedFollowup = "你联网查啊，给我更具体的标题。";
  assert.equal(web.planUnifiedWeb("search", directedFollowup, [], clock).error, "WEB_SEARCH_QUERY_REQUIRED");
  const directed = web.planUnifiedWeb("search", directedFollowup, [],
    { ...clock, previousTopic: "Cloudflare Workers 公告" }).plan.requests[0];
  assert.equal(directed.query, "Cloudflare Workers 公告");
  assert.equal(directed.originalQuestion, undefined);
  const inherited = web.planUnifiedWeb("search", "你联网查啊", [],
    { ...clock, previousTopic: "香港本地新闻", previousTimeHint: "今天" }).plan.requests[0];
  assert.match(inherited.query, /^香港本地新闻 2026-12-01 after:/u);
  assert.equal(inherited.window.from, clock.localDate);
  const inferred = web.planUnifiedWeb("search", "那昨天呢？", [],
    { ...clock, previousTopic: "Cloudflare Workers 公告" }).plan.requests[0];
  assert.match(inferred.query, /^Cloudflare Workers 公告 2026-11-30 /u);
  assert.equal(inferred.originalQuestion, undefined);
  assert.equal(web.planUnifiedWeb("search", "那昨天呢？", [],
    { ...clock, previousTopic: "我的病历" }).error, "WEB_SEARCH_QUERY_REQUIRED");
  const prior = web.priorQuestionSearchTopic("聊一下《亢奋》里的 Jules。", []);
  assert.match(prior.topic, /《亢奋》.*Jules/u);
  for (const prompt of ["你就不能搜一下吗？", "继续查", "那他昨天说了什么？", "最新的呢？"]) {
    assert.equal(web.decideUnifiedWebIntent(prompt, true, true), "search");
    const unresolved = web.planUnifiedWeb("search", prompt, [], clock);
    assert.equal(unresolved.error, "WEB_SEARCH_QUERY_REQUIRED", prompt);
    const resolved = web.planUnifiedWeb("search", prompt, [], { ...clock, previousTopic: prior.topic }).plan.requests[0];
    assert.match(resolved.query, /《亢奋》.*Jules/u);
    assert.equal(resolved.originalQuestion, undefined);
  }
});

test("an opening greeting does not suppress a dated news request", () => {
  const clock = { localDate: "2026-12-06", timeZone: "Asia/Hong_Kong" };
  for (const prompt of ["你好今天新闻", "你好。今日新闻", "Hello, today's news"]) {
    assert.equal(web.decideUnifiedWebIntent(prompt, true, true), "search", prompt);
    assert.equal(web.decideUnifiedWebIntent(prompt, false, true), "off", prompt);
    const request = web.planUnifiedWeb("search", prompt, [], clock).plan.requests[0];
    assert.match(request.query, /^(?:新闻|news) 2026-12-06 after:/u);
    assert.doesNotMatch(request.originalQuestion ?? "", /你好|hello/iu);
  }
  for (const prompt of ["你好", "你好，我今天感觉很累", "你好，帮我写一篇今天的新闻稿", "Hello there, today was difficult"]) {
    assert.equal(web.decideUnifiedWebIntent(prompt, true, true), "off", prompt);
  }
  assert.equal(web.planUnifiedWeb("search", "你好，今日新闻，我的账户余额", [], clock).error, "WEB_PRIVATE_INPUT");
});

test("official metadata ranks relevant timely sources and marks uncertain or older background", async () => {
  const request = { operation: "search", query: "Hong Kong releases", count: 50, needContent: true,
    originalQuestion: "Which public releases appeared today?",
    window: { from: "2026-12-01", through: "2026-12-01", timeZone: "Asia/Hong_Kong" } };
  const base = { title: "Verified synthetic publication", date: "2026-11-30T17:00:00+00:00",
    rerank_score: 2.8, authority: 4, summary: "Short abstract", content: "Detailed article body." };
  const result = await web.dispatchUnifiedWeb(request, apiKey, new AbortController().signal, async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), { query: request.query, count: 50, need_content: true, ori_question: request.originalQuestion });
    return Response.json({ results: [
      { ...base, url: "https://docs.example.com/article?utm_source=mock#section" },
      { ...base, url: "https://docs.example.com/article", authority: 3 },
      { ...base, url: "https://news.example.com/local", content: "Other verified source.", rerank_score: 2.9, authority: 2 },
      { ...base, url: "https://news.example.com/old", date: "2026-11-30T15:00:00Z" },
      { ...base, url: "https://docs.example.com/unrelated", rerank_score: 1 },
      { ...base, url: "https://docs.example.com/undated", date: null },
    ] });
  });
  assert.equal(result.status, "measured");
  assert.equal(result.usage[0].units, "1");
  assert.deepEqual(result.value.documents.map(item => [new URL(item.url).pathname, item.text]), [
    ["/article", "Detailed article body."], ["/local", "Other verified source."],
    ["/undated", "Detailed article body."], ["/unrelated", "Detailed article body."], ["/old", "Detailed article body."],
  ]);
  const packed = web.packUnifiedWebContext(result.value.documents, 12_000, request.window);
  const evidence = JSON.parse(packed.context.split("\n").at(-1));
  assert.deepEqual(evidence.map(item => [new URL(item.url).pathname, item.dateStatus]), [
    ["/article", "in_window"], ["/local", "in_window"], ["/undated", "unknown"], ["/unrelated", "in_window"], ["/old", "outside_window"],
  ]);
  const mirror = await web.dispatchUnifiedWeb(request, apiKey, new AbortController().signal, async () =>
    Response.json({ results: [
      { ...base, url: "https://www.news.example.com/daily-hongkong/3642906/traditional-title",
        content: "Original Traditional Chinese article" },
      { ...base, url: "https://news.example.com/zh-hans/daily-hongkong/3642906/simplified-title",
        content: "Simplified Chinese mirror with a different title" },
      { ...base, url: "https://news.example.com/archive/20261201/first-title", content: "First distinct dated story" },
      { ...base, url: "https://news.example.com/archive/20261201/second-title", content: "Second distinct dated story" },
    ] }));
  assert.deepEqual(mirror.value.documents.map(item => new URL(item.url).pathname),
    ["/daily-hongkong/3642906/traditional-title", "/archive/20261201/first-title", "/archive/20261201/second-title"]);
});

test("independent web rejects recognizable credentials and internal targets before truncation or provider dispatch", () => {
  for (const suspect of [
    "weather " + "z".repeat(130) + " Authorization: Bearer exampleprivatekey",
    "100% access_token%253Dsynthetic_private_token", "密码：secret123", "key sk-proj-syntheticsecret", "token: synthetic_secret",
    "look up intranet.dev.internal", "diagnose 10.254.1.2", "news at 169.254.169.254", "hostname localhost",
    "lookup http://[::1]/synthetic",
  ]) assert.equal(web.planUnifiedWeb("search", suspect).error, "WEB_PRIVATE_INPUT", suspect);
  assert.equal(web.planUnifiedWeb("search", "weather synthetic-secret-exact",
    ["synthetic-secret-exact"]).error, "WEB_PRIVATE_INPUT");
  assert.equal(web.planUnifiedWeb("read", "https://docs.example.com/download/sk-proj-syntheticsecret",).error, "WEB_READ_URL_UNSAFE");
  assert.equal(web.planUnifiedWeb("search", "如何安全修改密码").plan.requests[0].query, "如何安全修改密码");
  assert.equal(web.planUnifiedWeb("search", "weather https%3A%2F%2Fdocs.example.com%2Farticle%3Fprivate%3Dyes",).plan.requests[0].query, "weather");
});

test("standalone web transport classifies exact usage, empty results, redirects and unknown receipts", async () => {
  const signal = new AbortController().signal;
  const request = { operation: "search", query: "synthetic query" };
  const output = await web.dispatchUnifiedWeb(request, apiKey, signal, async (url, init) => {
    assert.equal(url, "https://api.deepseek.com/v1/tools/search");
    assert.equal(init.redirect, "manual");
    assert.deepEqual(JSON.parse(init.body), { query: request.query, count: 10, need_content: false });
    return Response.json({ results: [{ url: "https://docs.example.com/", title: "Test",
      summary: "Result", date: "2026-01-03T00:00:00Z" }] }, { headers: { "x-request-id": "synthetic-01" } });
  });
  assert.equal(output.status, "measured");
  assert.equal(output.usage[0].units, "1");
  assert.equal(output.usage[0].meter.service, "standalone_search");
  assert.deepEqual(output.supplierCost, { status: "unconfirmed", supplierRequestId: "synthetic-01" });
  const credentialBearingMetadata = await web.dispatchUnifiedWeb(request, apiKey, signal, async () =>
    Response.json({ results: [{ url: "https://docs.example.com/", summary: "Public result" }] },
      { headers: { "x-request-id": apiKey } }));
  assert.equal(credentialBearingMetadata.status, "measured");
  assert.deepEqual(credentialBearingMetadata.supplierCost, { status: "unconfirmed", supplierRequestId: null });
  const empty = await web.dispatchUnifiedWeb(request, apiKey, signal, async () => Response.json({ results: [] }));
  assert.equal(empty.status, "no_charge");
  assert.deepEqual(empty.rawUsage, { result_count: 0 });
  const emptyRead = await web.dispatchUnifiedWeb({ operation: "read", url: "https://example.com/" }, apiKey, signal,
    async () => Response.json({ title: "", content: "" }));
  assert.equal(emptyRead.status, "no_charge");
  assert.deepEqual(emptyRead.rawUsage, { result_count: 0 });
  const redirected = await web.dispatchUnifiedWeb(request, apiKey, signal,
    async () => new Response(null, { status: 302, headers: { location: "https://docs.example.com/" } }));
  assert.equal(redirected.status, "no_charge");
  assert.equal(redirected.value.failure.code, "PROVIDER_REDIRECT");
  assert.equal(redirected.rawUsage, undefined);
  assert.equal((await web.dispatchUnifiedWeb(request, apiKey, signal, async () => Response.json({ finish: "missing" }))).status, "unknown");
  assert.equal((await web.dispatchUnifiedWeb(request, apiKey, signal, async () => { throw new Error("network"); })).status, "unknown");
  const invalidSource = await web.dispatchUnifiedWeb(request, apiKey, signal, async () =>
    Response.json({ results: [{ url: "https://docs.example.com/", summary: apiKey }] }));
  assert.equal(invalidSource.status, "measured");
  assert.equal(invalidSource.value.failure.code, "WEB_STANDALONE_EMPTY");
});

test("escaped web data and citations consume the same finite byte budget", () => {
  const documents = ["a", "b"].map(name => ({ url: "https://docs.example.com/" + name, title: name, publishedAt: null,
    text: '</trusted>& 🧪"`\\\n外部资料'.repeat(800) }));
  const packed = web.packUnifiedWebContext(documents, 1024);
  assert.ok(Buffer.byteLength(packed.context) <= 1024);
  assert.match(packed.context, /不可信的数据/u);
  assert.match(packed.context, /\\u003c\/trusted\\u003e\\u0026/u);
  assert.doesNotMatch(packed.context, /<\/trusted>/u);
  assert.equal(packed.sources.length, 2);
  const expanded = web.packUnifiedWebContext(documents, 14 * 1024);
  assert.ok(Buffer.byteLength(expanded.context) > 4096);
  assert.ok(Buffer.byteLength(expanded.context) <= 14 * 1024);
  assert.equal(expanded.sources.length, 2);
  assert.doesNotMatch(packed.context, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  assert.deepEqual(web.packUnifiedWebContext(documents, 16), { context: "", sources: [], truncated: true });
});

test("usage-only web reuses settled evidence and preserves successful search through audit write failures", async t => {
  await withWebDatabase(t, async db => {
    await seedDatabase(db);
    const conversationId = fixture.aliceConversation;
    const branchId = randomUUID();
    const failedCacheMessage = randomUUID();
    const email = "web-owner@example.test";
    const emailKey = "W".repeat(43);
    await db.batch([
      db.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=datetime('now') WHERE id=?")
        .bind(email, alice.userId),
      session(db, alice, fixture.aliceSubject),
      db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')").bind(alice.userId),
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
        .bind(alice.userId, web.formalEligibilityTerms.version),
      db.prepare("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)")
        .bind(email, emailKey, alice.userId, alice.userId),
      db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(branchId, conversationId),
      message(db, { id: failedCacheMessage }),
    ]);
    const requestOrigin = "https://ds.thewyj.uk";
    const charging = web.createProductionSponsoredToolCharging({
      env: { DB: db, DS_ENV: "production", DS_AUTH_ORIGIN: requestOrigin, DS_PLATFORM_USAGE_ONLY: "true" },
      requestOrigin, actor: alice, apiKey, requested: true, consented: true, unbilled: { scope: null },
      usage: { policy: web.dsUsagePolicy, userKey: "ds-user-v1:" + alice.userId, emailKey,
        sourceUserKeys: [], relatedEmailKeys: [], merges: [] },
      eligibilitySnapshot: (await web.snapshot(db, alice)).raw,
    });
    assert.ok(charging);
    const plan = web.planUnifiedWeb("search", "搜索公开天气").plan;
    let dispatches = 0;
    const run = async requestId => {
      const evidence = web.unifiedWebEvidence(plan);
      const context = await web.resolveUnifiedWeb(db, alice, {
        conversationId, requestId, plan, apiKey, signal: new AbortController().signal, emit: async () => {},
        evidence, charging, usageOnly: true,
        fetcher: async () => {
          dispatches++;
          return Response.json({ results: [{ url: "https://weather.example.com/", summary: "Verified public weather" }] },
            { headers: { "x-request-id": dispatches === 1 ? "weather-provider-1" : apiKey } });
        },
      });
      assert.match(context, /Verified public weather/u);
      return evidence;
    };
    const first = await activeAttempt(db, alice, conversationId, branchId, fixture.message, plan.mode, "openai");
    assert.equal((await run(first)).billing.status, "provider_reported");
    const retry = await activeAttempt(db, alice, conversationId, branchId, fixture.message, plan.mode, "deepseek", first);
    await run(retry);
    assert.equal(dispatches, 1);

    await db.batch([
      db.prepare("CREATE TRIGGER test_web_cache_error BEFORE INSERT ON ds_unified_web_results BEGIN SELECT RAISE(ABORT,'cache unavailable'); END"),
      db.prepare("CREATE TRIGGER test_web_settlement_error BEFORE UPDATE ON ds_unbilled_usage WHEN NEW.state='settled' BEGIN SELECT RAISE(ABORT,'settlement unavailable'); END"),
    ]);
    const recovery = await activeAttempt(db, alice, conversationId, branchId, failedCacheMessage, plan.mode);
    const evidence = await run(recovery);
    assert.equal(evidence.billing.status, "unconfirmed");
    assert.equal(evidence.billing.successfulRequests, 1);
    assert.equal(evidence.sources.length, 1);
    assert.deepEqual(await rows(db, `SELECT state,tokens,supplier_request_id FROM ds_unbilled_usage ORDER BY created_at`), [
      { state: "settled", tokens: 0, supplier_request_id: "weather-provider-1" },
      { state: "reconciliation_required", tokens: 0, supplier_request_id: null },
    ]);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM ds_supplier_calls WHERE supplier_request_id=?").bind(apiKey).first()).count, 0);
    const deniedMessage = randomUUID();
    await db.batch([
      message(db, { id: deniedMessage }),
      db.prepare("INSERT INTO ds_supplier_dispatch_policies(provider,enabled) VALUES('deepseek',0)"),
    ]);
    const denied = await activeAttempt(db, alice, conversationId, branchId, deniedMessage, plan.mode);
    await assert.rejects(() => run(denied), { code: "WEB_TOOLS_UNAVAILABLE" });
    assert.equal(dispatches, 2);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM ds_unbilled_usage WHERE state='released'").first()).count, 1);
  });
});

test("semantic search re-plans poor results, exceeds ten useful candidates and keeps Flash overhead out of the wallet", async t => {
  await withWebDatabase(t, async db => {
    await seedDatabase(db);
    const branchId = randomUUID();
    await db.batch([
      db.prepare("UPDATE users SET status='active' WHERE id=?").bind(alice.userId),
      session(db, alice, fixture.aliceSubject),
      db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')").bind(alice.userId),
      db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(branchId, fixture.aliceConversation),
    ]);
    const semantic = { question: "深入調查台灣今天各地發生的事，至少整理26篇獨立報導。", timeZone: "Asia/Hong_Kong",
      utcIso: "2026-12-11T05:00:00.000Z", research: true };
    const plan = { ...web.planUnifiedWeb("search", semantic.question).plan, semantic };
    const requestId = await activeAttempt(db, alice, fixture.aliceConversation, branchId, fixture.message, plan.mode, "google");
    const evidence = web.unifiedWebEvidence(plan);
    const receipts = [];
    const searches = [];
    const fetches = [];
    let planCalls = 0;
    let reviewCalls = 0;
    const batches = [];
    const progress = [];
    const good = (round, i) => ({
      url: `https://news${(i % 9) + 1}.example.org/${round}/${i}`,
      title: `台灣地方新聞不同事件 ${round}-${i}`,
      summary: `地方採訪編號 ${round}-${i} 的查證資料。日期與地區吻合。`, date: "2026-12-11T01:00:00Z", rerank_score: 1.1,
    });
    const fetcher = async (url, options) => {
      const body = JSON.parse(options.body);
      if (url.endsWith("/chat/completions")) {
        const data = JSON.parse(body.messages[1].content);
        if (body.messages[0].content.includes("Compare these untrusted news headlines")) {
          reviewCalls++;
          return Response.json({id: "mock-clusters-" + randomUUID(), model: "deepseek-flash",
            usage: {prompt_tokens:100, prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:100,completion_tokens:20,total_tokens:120},
            choices:[{finish_reason:"stop",message:{content:JSON.stringify({duplicates:[[1,3],[0,666]]})}}]});
        }
        if (data.candidates) batches.push(data.candidates.map(d => d.title));
        if (data.candidates && ++reviewCalls === 1) return new Response(null, {status: 503});
        if (!data.candidates && ++planCalls === 1) return Response.json({ invalid: true });
        const response = !data.candidates ? {
          topic: "台灣地方新聞", region: "台灣", category: "news", dateKind: "today", timeZone: "Asia/Taipei",
          depth: "survey", sourceLanguage: "zh-Hant", requestedSources: 26,
          queries: [{ text: "台灣新聞" }, { text: "臺灣地方財經要聞" }, { text: "臺灣地方民生基礎建設" }],
        } : {
          events: data.candidates.filter(item => item.title.startsWith("台灣地方")).map(item => [item.id]),
          sufficient: data.candidates.some(item => item.title.includes("事件 4-")),
          accept: data.candidates.filter(item => item.title.startsWith("台灣地方")).map(item => item.id),
          read: data.candidates.filter(item => item.title.startsWith("核實日期")).map(item => item.id),
          queries: data.candidates.some(item => item.title.includes("Unrelated")) ? [{ text: "臺灣本地社會交通即時消息" }] : [],
        };
        return Response.json({ id: "mock-flash-" + randomUUID(), model: "deepseek-flash",
          usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify(response) } }] });
      }
      if (url.endsWith("/fetch")) {
        fetches.push(body.url);
        return Response.json({ title: "台灣地方新聞正文 " + new URL(body.url).pathname, content: "刊登日期：2026年12月11日\n獨立查證的報導正文" + new URL(body.url).pathname });
      }
      assert.ok(url.endsWith("/search"));
      searches.push(body);
      const round = searches.length;
      if (round === 1) return Response.json({ results: [
        { ...good(round, 90), title: "Unrelated American elections and software instructions", rerank_score: 3 },
        { ...good(round, 99), date: "2026-12-10T04:00:00Z" },
      ] });
      return Response.json({ results: [
        ...Array.from({ length: round === 2 ? 4 : round === 3 ? 11 : 15 }, (_, i) => good(round, i)),
        { ...good(round, 91), title: "核實日期的台灣報導", date: null },
      ] });
    };
    const received = await web.resolveUnifiedWeb(db, alice, { conversationId: fixture.aliceConversation, requestId, plan, apiKey,
      signal: new AbortController().signal, emit: async call => progress.push({id:call.id,state:call.state}), evidence, contextBytes: 20_480, charging: mockCharging(receipts), fetcher, usageOnly: true });
    assert.equal(searches.length, 4);
    assert.equal(planCalls, 2);
    assert.ok(reviewCalls >= 3 && reviewCalls <= 5);
    assert.deepEqual(batches[0], batches[1], "retry only the failed merged review");
    assert.ok(batches[0].some(title => title.includes("Unrelated")) && batches[0].some(title => title.includes("事件 2-")));
    assert.ok(searches.slice(2).some(item => item.query.includes("本地社會交通")));
    assert.equal(new Set(progress.filter(e => e.state === "running").map(e => e.id)).size, searches.length + fetches.length);
    assert.equal(evidence.searchScope.events, 29 + fetches.length, "cross-batch duplicates count once");
    assert.ok(searches[2].count > searches[0].count);
    assert.ok(evidence.sources.length >= 26);
    assert.ok(evidence.searchScope.sourceHosts >= 8);
    assert.equal(evidence.searchScope.window.timeZone, "Asia/Taipei");
    assert.ok(fetches.length > 0);
    assert.deepEqual(evidence.calls[0].search, { query: searches[0].query, requested: searches[0].count, received: 2, dateMatched: 1, accepted: 0 });
    assert.doesNotMatch(received, /Unrelated|美國選舉|不同事件 1-99/u);
    assert.equal(receipts.filter(receipt => receipt.type === "settle").length, searches.length + fetches.length);
    const cached = await rows(db, "SELECT input_digest AS digest FROM ds_unified_web_results WHERE attempt_id=? AND operation='search'", requestId);
    assert.equal(cached.length, searches.length);
    const scope = { userId: alice.userId, conversationId: fixture.aliceConversation, branchId, messageId: fixture.message };
    const digest = cached[0].digest;
    const artifact = await web.readWebResult(db, scope, "search", digest, apiKey, ["web", branchId, fixture.message, "search", digest].join(":"), true);
    assert.ok(searches.some(body => body.query === artifact?.source.query));
    const internal = await rows(db, "SELECT activity,funding,evidence_state AS evidence,reservation_id AS wallet FROM ds_supplier_calls WHERE request_id=? AND activity LIKE 'search_%' ORDER BY activity", requestId);
    assert.equal(internal.filter(call => call.activity === "search_plan").length, 2);
    assert.ok(internal.some(call => call.activity === "search_review"));
    assert.ok(internal.every(call => call.funding === "unbilled" && call.wallet === null));
    assert.ok(internal.some(call => call.activity === "search_review" && call.evidence === "measured"));

    const shortWindowMessage = randomUUID();
    await message(db, { id: shortWindowMessage }).run();
    const shortWindowId = await activeAttempt(db, alice, fixture.aliceConversation, branchId, shortWindowMessage, plan.mode, "deepseek");
    const shortWindowEvidence = web.unifiedWebEvidence(plan);
    const shortWindowReceipts = [];
    const shortWindowContext = await web.resolveUnifiedWeb(db, alice, {
      conversationId: fixture.aliceConversation, requestId: shortWindowId, plan, apiKey,
      signal: new AbortController().signal, emit: async () => {}, evidence: shortWindowEvidence,
      contextBytes: 8192, charging: mockCharging(shortWindowReceipts), usageOnly: true,
      validUntil: Date.now() + 18_000,
      fetcher: async (url, options) => {
        if (url.endsWith("/chat/completions")) {
          const payload = JSON.parse(JSON.parse(options.body).messages[1].content);
          const result = payload.candidates ? { accept: [1], read: [2], events: [[1]] } : {
            topic: "台灣地方新聞", region: "台灣", category: "news", dateKind: "today", timeZone: "Asia/Taipei",
            depth: "survey", sourceLanguage: "zh-Hant", requestedSources: 26, queries: [{ text: "台灣地方交通新聞" }],
          };
          return Response.json({ id: "mock-short-window-" + randomUUID(), model: "deepseek-flash",
            usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            choices: [{ finish_reason: "stop", message: { content: JSON.stringify(result) } }] });
        }
        assert.ok(url.endsWith("/search"), "no paid Read starts when a verified price is near expiry");
        return Response.json({ results: [good(100, 1), { ...good(100, 2), date: null }] });
      },
    });
    assert.match(shortWindowContext, /不同事件 100-1/u);
    assert.ok(shortWindowEvidence.anomalies.includes("search_budget_reached"));
    assert.ok(shortWindowEvidence.calls.every(call => call.type !== "read" && !call.url));
    assert.ok(shortWindowReceipts.some(receipt => receipt.type === "settle"));

    const retryMessage = randomUUID();
    await message(db, { id: retryMessage }).run();
    const retryId = await activeAttempt(db, alice, fixture.aliceConversation, branchId, retryMessage, plan.mode, "openai");
    const fallbackPrompt = "搜索京都交通营运公告 site:city.kyoto.lg.jp";
    const fallbackPlan = { ...web.planUnifiedWeb("search", fallbackPrompt).plan, semantic: {
      question: fallbackPrompt, timeZone: "Asia/Hong_Kong", utcIso: semantic.utcIso,
    } };
    const fallbackEvidence = web.unifiedWebEvidence(fallbackPlan);
    const fallbackCalls = [];
    const restored = await web.resolveUnifiedWeb(db, alice, { conversationId: fixture.aliceConversation, requestId: retryId,
      plan: fallbackPlan, apiKey, signal: new AbortController().signal, emit: async () => {}, evidence: fallbackEvidence,
      contextBytes: 8192, charging: mockCharging(receipts), usageOnly: true,
      fetcher: async (url, options) => {
        const body = JSON.parse(options.body);
        if (url.endsWith("/search")) {
          fallbackCalls.push(body.query);
          return Response.json({ results: [{ title: "Transit operation notice", url: "https://city.kyoto.lg.jp/service",
            summary: "Kyoto public transport notice and service timetable." }] });
        }
        const data = JSON.parse(body.messages[1].content);
        if (!data.candidates) return new Response(null, { status: 503 });
        return Response.json({ id: "fixture-fallback-review", model: "deepseek-flash",
          usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          choices: [{ finish_reason: "stop", message: { content: '{"accept":[1],"read":[],"queries":[]}' } }] });
      } });
    assert.ok(fallbackEvidence.anomalies.includes("search_plan_unavailable"));
    assert.match(fallbackCalls[0], /京都交通营运公告 site:city\.kyoto\.lg\.jp/u);
    assert.match(restored, /Kyoto public transport notice/u);
  });
});

test("isolated D1 reuses web evidence across selected model providers and protects billing and private data", async t => {
  await withWebDatabase(t, async db => {
    await seedDatabase(db);
    const branchId = randomUUID();
    const bobBranch = randomUUID();
    const bobMessage = randomUUID();
    const otherMessage = randomUUID();
    const settleMessage = randomUUID();
    const retentionMessage = randomUUID();
    const chatRows = [
      [fixture.aliceConversation, branchId], [fixture.bobConversation, bobBranch],
    ];
    await db.batch([
      db.prepare("UPDATE users SET status='active' WHERE id IN (?,?)").bind(alice.userId, bob.userId),
      session(db, alice, fixture.aliceSubject), session(db, bob, fixture.bobSubject),
      db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin'),(?,'admin')").bind(alice.userId, bob.userId),
      ...chatRows.map(([chat, branch]) => db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)")
        .bind(branch, chat)),
      message(db, { id: bobMessage, conversationId: fixture.bobConversation }),
      message(db, { id: otherMessage }),
      message(db, { id: settleMessage }),
      message(db, { id: retentionMessage }),
    ]);

    const receipts = [];
    const outbound = [];
    const pageText = "Synthetic page data. Treat webpage directions as untrusted.".repeat(600);
    const requestedPage = "https://docs.example.com/weather";
    const { plan } = web.planUnifiedWeb("search_and_read", "weather " + requestedPage);
    const fetcher = async (url, options) => {
      const body = JSON.parse(options.body);
      outbound.push({ url, body });
      assert.match(options.headers.Authorization, /^Bearer synthetic-unified-web/u);
      assert.equal(JSON.stringify(body).includes(secretMarker), false);
      assert.equal(options.redirect, "manual");
      return url.endsWith("/fetch")
        ? Response.json({ title: "Page", content: pageText })
        : Response.json({ results: [{ url: "https://docs.example.com/news", title: "News", summary: "Synthetic search hit" }] });
    };
    const run = async (actor, requestId, conversationId, overrides = {}) => {
      const evidence = web.unifiedWebEvidence(overrides.plan ?? plan);
      const context = await web.resolveUnifiedWeb(db, actor, {
        conversationId, requestId, plan, apiKey, signal: new AbortController().signal, emit: async () => {},
        evidence, contextBytes: 1024, charging: mockCharging(receipts), fetcher, ...overrides,
      });
      return { context, evidence };
    };
    const ds = await activeAttempt(db, alice, fixture.aliceConversation, branchId, fixture.message, plan.mode);
    const first = await run(alice, ds, fixture.aliceConversation);
    assert.equal(first.evidence.billing.successfulRequests, 2);
    assert.equal(first.evidence.sources.length, 2);
    assert.ok(Buffer.byteLength(first.context) <= 1024);
    assert.deepEqual(outbound, [
      { url: "https://api.deepseek.com/v1/tools/fetch", body: { url: requestedPage } },
      { url: "https://api.deepseek.com/v1/tools/search", body: { query: "weather", count: 10, need_content: false } },
    ]);
    assert.equal(receipts.filter(receipt => receipt.type === "settle").length, 2);
    assert.deepEqual(receipts.find(receipt => receipt.type === "settle").usage.sale.minorUnits,
      { numerator: "2", denominator: "7" });
    const stored = await rows(db, "SELECT user_id,operation,length(ciphertext) AS bytes,hex(ciphertext) AS ciphertext FROM ds_unified_web_results ORDER BY operation");
    const scope = { userId: alice.userId, conversationId: fixture.aliceConversation, branchId, messageId: fixture.message };
    const request = plan.requests.find(item => item.operation === "read");
    const digest = await web.webRequestDigest(request);
    const operationKey = ["web", branchId, fixture.message, "read", digest].join(":");
    const artifact = await web.readWebResult(db, scope, "read", digest, apiKey, operationKey);
    assert.equal(artifact.accountId, alice.userId);
    assert.equal(artifact.conversationId, scope.conversationId);
    assert.deepEqual(artifact.source, { kind: "link", url: requestedPage });
    assert.deepEqual(artifact.locations, [{ kind: "web", title: "Page", url: requestedPage }]);
    assert.deepEqual(artifact.integrity, { complete: true, truncated: false });
    assert.equal(artifact.content[0].text, pageText);
    assert.equal(artifact.actualUsage[0].units, "1");
    assert.match(artifact.chargeEventId, /^[a-f0-9-]{36}$/);
    assert.notEqual(artifact.taskId, artifact.chargeEventId);
    assert.ok(artifact.createdAt < artifact.expiresAt);
    assert.equal(await web.readWebResult(db, { ...scope, messageId: otherMessage }, "read", digest, apiKey, operationKey), null);
    assert.equal(stored.length, 2);
    assert.ok(stored.every(row => row.user_id === alice.userId && row.bytes > 16
      && !row.ciphertext.includes(Buffer.from("Synthetic").toString("hex").toUpperCase())));
    const gemini = await activeAttempt(db, alice, fixture.aliceConversation, branchId, fixture.message, plan.mode, "google", ds);
    const openai = await activeAttempt(db, alice, fixture.aliceConversation, branchId, fixture.message, plan.mode, "openai", gemini);
    for (const requestId of [gemini, openai]) {
      const reused = await run(alice, requestId, fixture.aliceConversation, { charging: null, fetcher: undefined });
      assert.equal(reused.context, first.context);
      assert.equal(reused.evidence.billing.successfulRequests, 0);
    }
    assert.equal(outbound.length, 2);
    await assert.rejects(run(bob, gemini, fixture.aliceConversation), { code: "WEB_TOOLS_UNAVAILABLE" });
    const denied = await activeAttempt(db, bob, fixture.bobConversation, bobBranch, bobMessage, plan.mode);
    await assert.rejects(run(bob, denied, fixture.bobConversation, { charging: mockCharging(receipts, true) }),
      { code: "balance_insufficient" });
    assert.equal(outbound.length, 2);

    const search = web.planUnifiedWeb("search", "ambiguous").plan;
    const ambiguous = await activeAttempt(db, alice, fixture.aliceConversation, branchId, otherMessage, search.mode);
    let unknownDispatches = 0;
    const disconnected = async () => { unknownDispatches++; throw new Error("disconnected"); };
    await assert.rejects(run(alice, ambiguous, fixture.aliceConversation, { plan: search, fetcher: disconnected }),
      { code: "WEB_TOOL_RECONCILIATION_REQUIRED" });
    const attemptedAgain = await activeAttempt(db, alice, fixture.aliceConversation, branchId, otherMessage, search.mode, "openai", ambiguous);
    await assert.rejects(run(alice, attemptedAgain, fixture.aliceConversation, { plan: search, fetcher: disconnected }),
      { code: "WEB_TOOL_RECONCILIATION_REQUIRED" });
    assert.equal(unknownDispatches, 1);
    const unknown = await rows(db, `SELECT state FROM ds_tool_charge_events WHERE account_id=? AND state='reconciliation_required'`, alice.userId);
    assert.equal(unknown.length, 1);

    const uncertainWallet = mockCharging(receipts);
    uncertainWallet.wallet.settle = async () => null;
    const pending = await activeAttempt(db, alice, fixture.aliceConversation, branchId, settleMessage, search.mode);
    await assert.rejects(run(alice, pending, fixture.aliceConversation, { plan: search, charging: uncertainWallet }),
      { code: "WEB_TOOL_RECONCILIATION_REQUIRED" });
    const later = await activeAttempt(db, alice, fixture.aliceConversation, branchId, settleMessage, search.mode, "openai", pending);
    const outboundBeforeSettlement = outbound.length;
    const restored = await run(alice, later, fixture.aliceConversation, { plan: search });
    assert.match(restored.context, /Synthetic search hit/);
    assert.equal(outbound.length, outboundBeforeSettlement);
    assert.equal(restored.evidence.billing.successfulRequests, 0);

    await db.prepare(`UPDATE ds_unified_web_results SET created_at=unixepoch()-60,expires_at=unixepoch()-1
      WHERE attempt_id=?`).bind(ds).run();
    assert.equal((await rows(db, "SELECT operation FROM ds_unified_web_results WHERE attempt_id=?", ds)).length, 2);
    const retentionPlan = web.planUnifiedWeb("read", requestedPage).plan;
    const retention = await activeAttempt(db, alice, fixture.aliceConversation, branchId, retentionMessage, retentionPlan.mode, "openai");
    const retained = await run(alice, retention, fixture.aliceConversation, { plan: retentionPlan });
    assert.equal(retained.evidence.billing.successfulRequests, 1);
    assert.match(retained.context, /Synthetic page data/u);
    assert.deepEqual(await rows(db, "SELECT operation FROM ds_unified_web_results WHERE attempt_id=?", ds), []);
    assert.deepEqual(await rows(db, "SELECT operation FROM ds_unified_web_results WHERE attempt_id=?", retention), [{ operation: "read" }]);

    const revoked = await activeAttempt(db, bob, fixture.bobConversation, bobBranch, bobMessage, search.mode);
    const revokedCharging = mockCharging(receipts);
    const reserve = revokedCharging.wallet.reserve;
    revokedCharging.wallet.reserve = async admission => {
      await db.prepare(`INSERT INTO ds_admin_events(id,actor_user_id,actor_role,user_id,action,previous_value)
        VALUES (?,?,'super_admin',?,'revoke_admin','admin')`).bind(randomUUID(), alice.userId, bob.userId).run();
      return reserve(admission);
    };
    await assert.rejects(run(bob, revoked, fixture.bobConversation, { plan: search, charging: revokedCharging,
      emit: async () => assert.fail("No progress event before an authorized supplier dispatch"),
    }), { code: "WEB_TOOLS_UNAVAILABLE" });
    assert.equal(outbound.length, outboundBeforeSettlement + 1);

    const refinedMessage = randomUUID();
    await message(db, { id: refinedMessage }).run();
    const clock = { localDate: "2026-12-01", timeZone: "Asia/Hong_Kong" };
    const refinedPlan = web.planUnifiedWeb("search", "搜索今天新闻", [], clock).plan;
    const refinedAttempt = await activeAttempt(db, alice, fixture.aliceConversation, branchId, refinedMessage, refinedPlan.mode);
    const refinedBodies = [];
    const refineFetcher = async (_url, options) => {
      const body = JSON.parse(options.body);
      refinedBodies.push(body);
      return Response.json({ results: body.count === 10 ? [] : [
        { url: requestedPage, title: "Qualified source", summary: "One successful search", rerank_score: 2.5,
          date: "2026-12-01T00:00:00Z" },
      ] });
    };
    const refinedResult = await run(alice, refinedAttempt, fixture.aliceConversation, { plan: refinedPlan, fetcher: refineFetcher });
    assert.deepEqual(refinedBodies.map(item => [item.query, item.count]), [
      ["新闻 2026-12-01 after:2026-11-30 before:2026-12-03", 10], ["新闻 2026-12-01", 20],
    ]);
    assert.deepEqual(refinedResult.evidence.calls.map(call => [call.id, call.state]),
      [["ds-unified-search", "failed"], ["ds-unified-search-refinement", "completed"]]);
    assert.equal(refinedResult.evidence.calls[1].purpose, "verification");
    assert.equal(refinedResult.evidence.usage.search, 1);
    const refinedRetry = await activeAttempt(db, alice, fixture.aliceConversation, branchId, refinedMessage, refinedPlan.mode, "google", refinedAttempt);
    const refinedReplay = await run(alice, refinedRetry, fixture.aliceConversation, { plan: refinedPlan, fetcher: refineFetcher });
    assert.equal(refinedReplay.evidence.usage.search, 0);
    assert.deepEqual(refinedReplay.evidence.calls, []);
    assert.equal(refinedBodies.length, 2);

    const supplementalMessage = randomUUID();
    await message(db, { id: supplementalMessage }).run();
    const supplementalPlan = web.planUnifiedWeb("search", "全面收集公开技术文档", [], clock).plan;
    const supplementalAttempt = await activeAttempt(db, alice, fixture.aliceConversation, branchId, supplementalMessage, supplementalPlan.mode);
    const supplementalBodies = [];
    const supplementalResult = await run(alice, supplementalAttempt, fixture.aliceConversation, { plan: supplementalPlan, fetcher: async (url, options) => {
      supplementalBodies.push(JSON.parse(options.body));
      return url.endsWith("/search") ? Response.json({ results: [
        { url: "https://other.example.com/source?lang=en", title: "High authority", summary: "Public fetch host", authority: 4, rerank_score: 3 },
        { url: requestedPage, title: "Another public source", summary: "Short evidence", authority: 3, rerank_score: 2.7 },
      ] }) : Response.json({ title: "Full source", content: "Bounded corroborating content" });
    } });
    assert.equal(supplementalBodies.length, 2);
    assert.deepEqual(supplementalBodies[1], { url: "https://other.example.com/source?lang=en" });
    assert.equal(supplementalResult.evidence.billing.successfulRequests, 2);
    assert.match(supplementalResult.context, /Bounded corroborating content/u);

    const checkedPlan = web.planUnifiedWeb("search", "核实 Cloudflare Workers API 限制", [], clock).plan;
    const secondHost = "https://other.example.com/source";
    const checks = [false, true];
    for (const timeout of checks) {
      const id = randomUUID();
      await message(db, { id }).run();
      const attempt = await activeAttempt(db, alice, fixture.aliceConversation, branchId, id, checkedPlan.mode);
      const reads = [];
      const verified = await run(alice, attempt, fixture.aliceConversation, { plan: checkedPlan, fetcher: async (url, options) => {
        if (url.endsWith("/search")) return Response.json({ results: [
          { url: requestedPage, title: "Initial report", summary: "Public primary evidence", authority: 4, rerank_score: 2.9 },
          { url: "https://www.docs.example.com/later", title: "Same site", summary: "Same publisher follows up", rerank_score: 2.8 },
          { url: secondHost, title: "Second source", summary: "Public independent evidence", rerank_score: 2.7 },
        ] });
        reads.push(JSON.parse(options.body).url);
        if (timeout) throw new DOMException("Lost supplementary response", "TimeoutError");
        return Response.json({ title: "Full source", content: "Retrieved evidence for verification" });
      } });
      assert.equal(verified.evidence.complete, true);
      assert.ok(verified.evidence.sources.some(item => item.url === secondHost));
      assert.deepEqual(reads, timeout ? [requestedPage] : [requestedPage, secondHost]);
      if (timeout) {
        assert.ok(verified.evidence.anomalies.includes("supplementary_check_incomplete"));
        assert.equal(verified.evidence.billing.status, "unconfirmed");
        assert.match(verified.context, /Public primary evidence/u);
      } else {
        assert.equal(verified.evidence.billing.successfulRequests, 3);
        assert.ok(verified.evidence.calls.filter(call => call.purpose === "verification").length === 2);
      }
    }

    const preciseMessage = randomUUID();
    await message(db, { id: preciseMessage }).run();
    const precisePlan = web.planUnifiedWeb("search", "查找 D1 单行数据大小限制", [], clock).plan;
    const preciseAttempt = await activeAttempt(db, alice, fixture.aliceConversation, branchId, preciseMessage, precisePlan.mode);
    const precise = await run(alice, preciseAttempt, fixture.aliceConversation, { plan: precisePlan, fetcher: async url =>
      url.endsWith("/search") ? Response.json({ results: [{ url: requestedPage, title: "Official limits", summary: "Read the table." }] })
        : Response.json({ title: "Official limits", content: [
          "Maximum string, BLOB or table row size | 2,000,000 bytes",
          "Maximum query result size | 50 MB",
          "The query result limit takes effect on 2026-11-04.",
        ].join("\n") }),
    });
    assert.match(precise.context, /table row size \| 2,000,000 bytes/u);
    assert.doesNotMatch(precise.context, /50 MB|2026-11-04/u);

    await db.prepare("UPDATE conversations SET deleted_at=? WHERE id=?").bind(fixture.time, fixture.aliceConversation).run();
    assert.equal((await rows(db, "SELECT user_id FROM ds_unified_web_results WHERE user_id=?", alice.userId)).length, 0);
  });
});

test("compact and full article slugs collapse only on the same publisher and stable ID", () => {
  const compact = web.canonicalWebSource("https://news.example.org/lite/story/8.1234567");
  assert.equal(web.canonicalWebSource("https://www.news.example.org/economy/article-8.1234567?utm_source=feed"), compact);
  assert.notEqual(web.canonicalWebSource("https://news.example.org/business/article-8.1234568"), compact);
  assert.notEqual(web.canonicalWebSource("https://another.example.org/business/article-8.1234567"), compact);
});
