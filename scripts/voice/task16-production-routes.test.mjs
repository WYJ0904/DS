import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { buildWorker, randomToken, sha256 } from "../auth/harness.mjs";
import { projectMigrations } from "../db/local.mjs";
import { syntheticWalletFunding } from "../db/task27/funding-fixture.mjs";
import { temporaryDirectory } from "../db/test-database.mjs";

const origin = "https://ds.thewyj.uk";
const issuer = "https://thewyj.uk";
const client = "ds-production-v1";
const terms = "ds-terms-2026-11-v1";
const version = "2026-11-23-v2";
const providerOrigin = "https://api.deepseek.com";
const syntheticKey = "sk-test-only-production-route-no-egress";
const submittedTts = "**验𠀀** A🙂 ";
const invalidTts = "坏音频";

function pcmWav(rate, streaming = false) {
  const wav = Buffer.alloc(364);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(streaming ? 0xffffffff : wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(streaming ? 0xffffffff : wav.length - 44, 40);
  wav.fill(1, 44);
  return wav;
}

test("compiled formal Pages voice routes authorize and reserve real mode using only synthetic outbound transport", {
  timeout: 90_000,
}, async t => {
  const directory = await temporaryDirectory(t);
  const worker = await buildWorker(directory);
  const application = join(dirname(worker), "application.js");
  await rename(worker, application);
  await writeFile(worker,
    'import app from "./application.js";\n'
      + 'export default {fetch(request,env,context) { const headers=new Headers(request.headers);\n'
      + ' const variant=headers.get("X-Voice-Test-Variant"); headers.delete("X-Voice-Test-Variant");\n'
      + ' headers.set("Host",new URL(request.url).host); let overrides={};\n'
      + ' if (variant==="off") overrides={DS_TASK16_PRODUCTION_VOICE_ENABLED:"false"};\n'
      + ' if (variant==="no-key") overrides={DS_TASK16_PRODUCTION_DEEPSEEK_KEY:undefined};\n'
      + ' if (variant==="usage" || variant==="wallet") overrides={DS_PLATFORM_USAGE_ONLY:"true",DS_CHAT_FREE_MODEL_ID:"fixture-model",DS_WALLET_CHARGING_ENABLED:variant==="wallet"?"true":"false"};\n'
      + ' return app.fetch(new Request(request,{headers}),{...env,...overrides},context); }};\n');
  const fixtureActor = (role, eligible = true) => ({
    userId: randomUUID(), subject: "synthetic-" + randomUUID(), role, eligible, grant: randomToken(), token: randomToken(),
  });
  const asrAdmin = fixtureActor("admin");
  const ttsAdmin = fixtureActor("super_admin");
  const nextAdmin = fixtureActor("admin");
  const failingAdmin = fixtureActor("admin");
  const unqualified = fixtureActor("admin", false);
  const ordinary = fixtureActor("user");
  const changedSession = { ...nextAdmin, token: randomToken(), grant: randomToken() };
  const actors = [asrAdmin, ttsAdmin, nextAdmin, failingAdmin, unqualified, ordinary];
  const now = Math.floor(Date.now() / 1000);
  const voiceCalls = [];
  const unexpectedOutbound = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [worker, application].map(path => ({ type: "ESModule", path })),
    modulesRoot: dirname(worker),
    compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
    serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) },
    bindings: {
      DS_ENV: "production", DS_AUTH_ORIGIN: origin, DS_AERIS_SSO_ENABLED: "true",
      DS_ELIGIBILITY_ENABLED: "true", DS_TERMS_VERSION: terms,
      DS_TASK16_PRODUCTION_VOICE_ENABLED: "true", DS_TASK16_PRODUCTION_DEEPSEEK_KEY: syntheticKey,
      AERIS_CLIENT_ID: client, AERIS_ISSUER: issuer, AERIS_CLIENT_SECRET: "dsprod_v1_" + randomToken(),
    },
    outboundService: async request => {
      if (request.url === issuer + "/api/internal/ds-identity/v1" && request.method === "POST") {
        assert.equal(request.headers.get("X-DS-Client"), client);
        const { op, grant } = await request.json();
        assert.equal(op, "introspect");
        const match = [...actors, changedSession].find(actor => actor.grant === grant);
        return Response.json(match ? { sub: match.subject, grant_id: grant, iat: now - 1, exp: now + 600,
          active: true, iss: issuer, aud: client } : { active: false });
      }
      const verb = new URL(request.url).pathname;
      if (new URL(request.url).origin === providerOrigin && request.method === "POST"
        && ["/v1/tools/asr", "/v1/tools/tts"].includes(verb)) {
        assert.ok(request.headers.get("Authorization") === "Bearer " + syntheticKey);
        voiceCalls.push(verb);
        if (verb.endsWith("/asr")) {
          const file = (await request.formData()).get("file");
          assert.equal(file.type, "audio/wav");
          assert.deepEqual(Buffer.from(await file.arrayBuffer()), pcmWav(16_000));
          return Response.json({ request_id: "asr-synthetic-" + voiceCalls.length, duration_ms: 10, text: "代理验证转写" });
        }
        const body = await request.json();
        assert.deepEqual(body, { text: body.text, voice_id: "tide", format: "wav", filter_markdown: true });
        if (body.text === "失败验证") return new Response(null, { status: 503 });
        if (body.text === invalidTts) {
          const invalid = pcmWav(24_000, true);
          invalid.writeUInt16LE(3, 20);
          return new Response(invalid, { headers: { "Content-Type": "audio/wav" } });
        }
        if (body.text === submittedTts) {
          return new Response(pcmWav(24_000, true), { headers: { "Content-Type": "audio/wav" } });
        }
        assert.equal(body.text, "验证");
        return new Response(pcmWav(24_000, true), { headers: { "Content-Type": "audio/wav", "x-request-id": "tts-synthetic-" + voiceCalls.length } });
      }
      unexpectedOutbound.push(new URL(request.url).origin);
      return new Response(null, { status: 502 });
    },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  for (const name of (await readdir(projectMigrations)).filter(name => /^\d{4}_.+\.sql$/u.test(name)).sort()) {
    const sql = await readFile(join(projectMigrations, name), "utf8");
    await db.exec(sql.replace(/^[ \t]*--[^\r\n]*$/gm, "").replace(/\r?\n/g, " "));
  }
  await db.batch(actors.flatMap(actor => {
    const email = actor.userId + "@example.test";
    return [
      db.prepare("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,'active',?,?)")
        .bind(actor.userId, email, new Date(now * 1000).toISOString()),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, actor.subject, actor.userId),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
        .bind(sha256(actor.token), actor.userId, issuer, actor.subject, actor.grant, now - 1, now + 600),
      db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(actor.userId, actor.role),
      ...(actor.eligible ? [
        db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)").bind(actor.userId, terms),
        db.prepare("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)")
          .bind(email, randomToken(), actor.userId, actor.userId),
      ] : []),
    ];
  }));
  await db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
    .bind(sha256(changedSession.token), changedSession.userId, issuer, changedSession.subject, changedSession.grant, now - 1, now + 600).run();
  function call(path, { actor = asrAdmin, host = origin, body, headers = {}, variant, prefix = "/api/voice" } = {}) {
    return mf.dispatchFetch(host + prefix + path, { method: body === undefined ? "GET" : "POST", body, headers: {
      Origin: host, "X-DS-CSRF": "1",
      ...(variant ? { "X-Voice-Test-Variant": variant } : {}),
      ...(actor ? { Cookie: "__Host-ds-session=" + actor.token,
        "X-DS-Account-Context": sha256("ds-aeris-account-v1:" + sha256(actor.token)) } : {}),
      ...headers,
    } });
  }
  async function check(response, status, expected) {
    const raw = await response.text();
    assert.equal(response.status, status, raw);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(JSON.parse(raw), expected);
  }
  const consent = (actor, accepted, extras = {}) => call("/consent", { actor,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version, accepted }), ...extras });
  const audio = (actor, requestId = randomUUID(), extras = {}) => call("/transcribe", {
    actor, body: pcmWav(16_000), headers: { "Content-Type": "audio/wav", "X-DS-Voice-Consent": version,
      "X-DS-Voice-Request-Id": requestId }, ...extras,
  });
  const synthesized = (actor, requestId, text = "验证") => call("/synthesize", { actor,
    body: JSON.stringify({ text, voice: "tide" }),
    headers: { "Content-Type": "application/json", "X-DS-Voice-Consent": version, "X-DS-Voice-Request-Id": requestId },
  });

  await check(await call("", { host: "https://preview-20.example.invalid" }), 404, { error: "NOT_FOUND" });
  await check(await call("", { variant: "off" }), 404, { error: "VOICE_DISABLED" });
  await check(await call("", { variant: "no-key" }), 404, { error: "VOICE_DISABLED" });
  await check(await call(""), 404, { error: "VOICE_DISABLED" });
  await check(await consent(asrAdmin, true), 404, { error: "VOICE_DISABLED" });
  await db.prepare("UPDATE ds_voice_production_control SET enabled=1,actor_daily_requests=20,site_daily_requests=20,"
    + "actor_daily_usd_micros=1000000,site_daily_usd_micros=2000000,actor_daily_cny_micros=7000000,"
    + "site_daily_cny_micros=10000000,min_actor_interval_seconds=1,max_concurrent_requests=2 WHERE id=1").run();
  await check(await call("", { actor: null }), 401, { error: "AUTHENTICATION_REQUIRED" });
  await check(await call("", { actor: ordinary }), 404, { error: "VOICE_DISABLED" });
  await check(await call("", { actor: unqualified }), 403, { error: "ELIGIBILITY_REQUIRED" });
  await check(await call("", { headers: { "X-DS-Account-Context": randomToken() } }), 409, { error: "ACCOUNT_CONTEXT_CHANGED" });
  await check(await call("", { headers: { "Sec-Fetch-Site": "cross-site" } }), 404, { error: "NOT_FOUND" });
  await check(await consent(asrAdmin, true, { headers: { "Content-Type": "application/json", "X-DS-CSRF": "0" } }),
    403, { error: "CSRF_REJECTED" });
  await check(await call(""), 200, { enabled: true, mode: "production", consentVersion: version, consentAccepted: false });
  await check(await audio(asrAdmin), 409, { error: "VOICE_CONSENT_REQUIRED" });
  await check(await consent(asrAdmin, true, { body: JSON.stringify({ version: "2026-11-23", accepted: true }) }),
    409, { error: "VOICE_CONSENT_REQUIRED" });
  assert.deepEqual(voiceCalls, []);

  for (const admin of [asrAdmin, ttsAdmin, nextAdmin, failingAdmin]) {
    await check(await consent(admin, true), 200, { version, accepted: true });
  }
  await check(await call(""), 200, { enabled: true, mode: "production", consentVersion: version, consentAccepted: true });
  await check(await audio(asrAdmin, "invalid-id"), 400, { error: "INVALID_REQUEST" });
  const asrId = randomUUID();
  await check(await audio(asrAdmin, asrId, {
    headers: { "Content-Type": "audio/wav", "X-DS-Voice-Request-Id": asrId },
  }), 409, { error: "VOICE_CONSENT_REQUIRED" });
  const priceVersion = randomUUID(), priceReceipt = randomUUID();
  const checkedAt = Date.now();
  const priorMidnight = Math.floor((checkedAt + 28_800_000) / 86_400_000) * 86_400_000 - 28_800_000;
  const asrMeter = { provider: "deepseek", service: "standalone_asr", model: null, meter: "audio_duration", unit: "second" };
  const key = JSON.stringify(["deepseek","standalone_asr",null,"audio_duration","second"]);
  const tariff = JSON.stringify({ meter: asrMeter, rates: [{ id: "fixture", basis: "list", priceForUnits: "3600",
    priceMinorUnits: { numerator: "1800", denominator: "1" } }] });
  await db.batch([
    db.prepare("INSERT INTO ds_price_catalog_versions VALUES(?,?,?,?,?)").bind(priceVersion,key,checkedAt,createHash("sha256").update(tariff).digest("hex"),tariff),
    db.prepare("INSERT INTO ds_price_sync_receipts(id,source_id,day_start_ms,checked_at_ms,state,snapshot_sha256) VALUES(?,'deepseek_cny',?,?,'verified',?)")
      .bind(priceReceipt,priorMidnight,checkedAt,"a".repeat(64)),
    db.prepare("INSERT INTO ds_price_sync_scopes VALUES(?,?,?)").bind(priceReceipt,key,priceVersion),
  ]);
  const quoteOptions = { prefix: "/api/account", body: JSON.stringify({ requestId: asrId, activity: "voice_asr", units: "1" }),
    headers: { "Content-Type": "application/json" } };
  await check(await call("/quote", { ...quoteOptions, actor: null }), 401, { error: "AUTHENTICATION_REQUIRED" });
  const quoted = await call("/quote", quoteOptions);
  assert.equal(quoted.status, 200);
  const quote = await quoted.json();
  assert.deepEqual(quote.lines, [{ meter: asrMeter, maximumUnits: "1", priceVersion, fxVersion: null }]);
  assert.equal(quote.maximumAmount, "0.01");
  assert.equal(quote.estimatedAmount, "0.01");
  assert.deepEqual(voiceCalls, []);
  const confirmed = (actor, requestId) => audio(actor,requestId, {
    headers: { "Content-Type": "audio/wav", "X-DS-Voice-Consent": version, "X-DS-Voice-Request-Id": requestId,
      "X-DS-Quote-Id": quote.quoteId },
  });
  await check(await confirmed(ttsAdmin, asrId), 409, { error: "PRICE_QUOTE_EXPIRED" });
  await check(await confirmed(asrAdmin, randomUUID()), 409, { error: "PRICE_QUOTE_EXPIRED" });
  assert.deepEqual(voiceCalls, []);
  const asr = [await confirmed(asrAdmin, asrId), await audio(asrAdmin, asrId)];
  await check(await confirmed(asrAdmin, asrId), 409, { error: "PRICE_QUOTE_EXPIRED" });
  const sale = await db.prepare("SELECT s.state,s.calculated_json AS amount FROM ds_call_sales s JOIN ds_supplier_calls c ON c.id=s.call_id WHERE c.request_id=?")
    .bind(asrId).first();
  assert.equal(sale.state, "calculated");
  assert.deepEqual(JSON.parse(sale.amount).minorUnits, { numerator: "1", denominator: "1" });
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings").first("n"), 0);
  await check(asr[0], 200, { text: "代理验证转写" });
  await check(asr[1], 409, { error: "VOICE_DUPLICATE_REQUEST" });

  const ttsId = randomUUID();
  const tts = await synthesized(ttsAdmin, ttsId);
  assert.equal(tts.status, 200);
  assert.equal(tts.headers.get("Content-Type"), "audio/wav");
  assert.equal(tts.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(Buffer.from(await tts.arrayBuffer()), pcmWav(24_000));
  const ledger = (await db.prepare("SELECT request_id,operation,usd_micros,cny_micros,status FROM ds_voice_production_requests ORDER BY operation").all()).results;
  assert.deepEqual(ledger, [
    { request_id: asrId, operation: "asr", usd_micros: 33, cny_micros: 217, status: "succeeded" },
    { request_id: ttsId, operation: "tts", usd_micros: 180, cny_micros: 1200, status: "succeeded" },
  ]);
  const unavailableId = randomUUID();
  await check(await synthesized(failingAdmin, unavailableId, "失败验证"), 503, { error: "VOICE_UNAVAILABLE" });
  await check(await synthesized(failingAdmin, unavailableId, "失败验证"), 409, { error: "VOICE_DUPLICATE_REQUEST" });
  assert.deepEqual(await db.prepare("SELECT usd_micros,cny_micros,status FROM ds_voice_production_requests WHERE request_id=?")
    .bind(unavailableId).first(), { usd_micros: 360, cny_micros: 2400, status: "unknown" });

  await db.prepare("UPDATE ds_voice_production_control SET min_actor_interval_seconds=60 WHERE id=1").run();
  await check(await audio(asrAdmin), 429, { error: "VOICE_RATE_LIMIT" });
  await db.prepare("UPDATE ds_voice_production_control SET site_daily_requests=3 WHERE id=1").run();
  await check(await audio(nextAdmin), 429, { error: "VOICE_BUDGET_LIMIT" });
  await db.prepare("UPDATE ds_voice_production_control SET site_daily_requests=20,site_daily_cny_micros=3817 WHERE id=1").run();
  await check(await audio(nextAdmin), 429, { error: "VOICE_BUDGET_LIMIT" });
  await db.prepare("UPDATE ds_voice_production_control SET enabled=0 WHERE id=1").run();
  await check(await audio(nextAdmin), 404, { error: "VOICE_DISABLED" });
  await check(await call("/consent", { actor: changedSession, variant: "off" }), 200, { version, accepted: true });
  await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?").bind(nextAdmin.userId).run();
  await check(await call("/consent", { actor: changedSession, variant: "no-key" }), 200, { version, accepted: true });
  await check(await consent(changedSession, false, { variant: "off" }), 200, { version, accepted: false });
  await check(await call("/consent", { actor: changedSession, variant: "off" }), 200, { version, accepted: false });
  await check(await consent(changedSession, true), 404, { error: "VOICE_DISABLED" });
  assert.equal(await db.prepare("SELECT count(*) AS count FROM ds_generation_events").first("count"), 0);
  assert.equal(await db.prepare("SELECT count(*) AS count FROM chat_messages").first("count"), 0);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
  assert.deepEqual(voiceCalls, ["/v1/tools/asr", "/v1/tools/tts", "/v1/tools/tts"]);
  const evidence = (await db.prepare("SELECT c.activity,c.account_id,c.status,c.evidence_state,c.cost_amount,c.raw_usage_json,c.meters_json "
    + "FROM ds_supplier_calls c JOIN ds_voice_production_requests r ON r.request_id=c.reservation_id ORDER BY c.started_at").all()).results;
  assert.deepEqual(evidence.map(row => [row.activity,row.account_id,row.status,row.evidence_state]), [
    ["voice_asr",asrAdmin.userId,"completed","measured"], ["voice_tts",ttsAdmin.userId,"completed","reconciliation_required"],
    ["voice_tts",failingAdmin.userId,"failed","reconciliation_required"],
  ]);
  assert.deepEqual(JSON.parse(evidence[0].meters_json), [{ meter: "audio_duration", unit: "second", units: "1" }]);
  assert.equal(JSON.parse(evidence[1].raw_usage_json).submitted_characters, 4);
  assert.ok(evidence.every(row => row.cost_amount === null));

  await check(await consent(ordinary, true, { variant: "wallet" }), 200, { version, accepted: true });
  const historicalFreeVoice = randomUUID();
  await check(await audio(ordinary, historicalFreeVoice, { variant: "usage" }), 200, { text: "代理验证转写" });
  assert.deepEqual(await db.prepare("SELECT funding,reservation_id FROM ds_supplier_calls WHERE request_id=?").bind(historicalFreeVoice).first(),
    { funding: "free", reservation_id: null });
  await check(await call("", { actor: ordinary, variant: "wallet" }), 404, { error: "VOICE_DISABLED" });
  await db.prepare("UPDATE ds_voice_production_control SET enabled=1,site_daily_cny_micros=10000000,min_actor_interval_seconds=1 WHERE id=1").run();
  await check(await call("", { actor: ordinary, variant: "wallet" }), 200, {
    enabled: true, mode: "production", consentVersion: version, consentAccepted: true, walletCharge: true,
  });
  await check(await audio(ordinary, randomUUID(), { variant: "wallet" }), 403, { error: "WALLET_AUTHORIZATION_REQUIRED" });
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
      contents: 'export * from "./server/ds-wallet/orders";' },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  const funding = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const fund = await syntheticWalletFunding(db, funding);
  const owner = { userId: ordinary.userId, tokenDigest: sha256(ordinary.token) };
  assert.equal((await fund(owner, "voice-wallet-fixture", 100, "wechat_pay"))?.status, "confirmed");
  const spending = await call("/wallet/spending", { actor: ordinary, variant: "wallet", prefix: "/api/account",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true, automatic: false, budgetMicros: "100000", revision: 0 }) });
  await check(spending, 200, { enabled: true, automatic: false, automaticAvailable: false, budgetMicros: "100000", committedMicros: "0", revision: 1 });

  const walletQuote = async (requestId, activity, units) => {
    const response = await call("/quote", { actor: ordinary, variant: "wallet", prefix: "/api/account",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId, activity, units, payment: "wallet" }) });
    const quote = await response.json();
    assert.equal(response.status, 200, JSON.stringify(quote));
    assert.equal(quote.payment, "wallet");
    const asr = activity === "voice_asr";
    const rate = asr ? "0.01" : "0.003";
    const amounts = { "6": "0.018", "11": "0.033", "12": "0.036" };
    const amount = asr ? "0.01" : amounts[units];
    assert.equal(quote.estimatedAmount, amount);
    assert.deepEqual(quote.lines, [{ meter: asr ? asrMeter : ttsScope, maximumUnits: units,
      priceVersion: asr ? priceVersion : ttsPriceVersion, fxVersion: null, unitPriceYuan: rate, maximumAmount: amount }]);
    assert.equal(quote.maximumAmount, amount);
    return quote.quoteId;
  };
  const paidVoiceHeaders = requestId => ({ "X-DS-Voice-Consent": version, "X-DS-Voice-Request-Id": requestId, "X-DS-Wallet-Charge": "1" });
  await check(await audio(ordinary, historicalFreeVoice, { variant: "wallet", headers: {
    ...paidVoiceHeaders(historicalFreeVoice), "Content-Type": "audio/wav",
    "X-DS-Quote-Id": await walletQuote(historicalFreeVoice, "voice_asr", "1"),
  } }), 409, { error: "VOICE_DUPLICATE_REQUEST" });
  const paidAsrId = randomUUID();
  const paidAsrHeaders = { ...paidVoiceHeaders(paidAsrId), "Content-Type": "audio/wav" };
  await check(await audio(ordinary, paidAsrId, { variant: "wallet", headers: paidAsrHeaders }), 409, { error: "WALLET_QUOTE_REQUIRED" });
  const paidAudio = () => audio(ordinary, paidAsrId, { variant: "wallet", headers: paidAsrHeaders });
  paidAsrHeaders["X-DS-Quote-Id"] = await walletQuote(paidAsrId, "voice_asr", "1");
  await check(await paidAudio(), 200, { text: "代理验证转写" });
  await check(await paidAudio(), 409, { error: "PRICE_QUOTE_EXPIRED" });
  assert.deepEqual(await db.prepare(`SELECT c.funding,h.state,s.charged_micros FROM ds_supplier_calls c
    JOIN ds_wallet_holds h ON h.id=c.reservation_id JOIN ds_wallet_call_settlements s ON s.hold_id=h.id
    WHERE c.request_id=?`).bind(paidAsrId).first(), { funding: "account_funded", state: "settled", charged_micros: 10000 });

  const ttsScope = { provider: "deepseek", service: "standalone_tts", model: null, meter: "characters", unit: "character" };
  const ttsScopeKey = JSON.stringify([ttsScope.provider, ttsScope.service, ttsScope.model, ttsScope.meter, ttsScope.unit]);
  const ttsTariff = JSON.stringify({ meter: ttsScope, rates: [{ id: "fixture", basis: "list", priceForUnits: "10000",
    priceMinorUnits: { numerator: "1500", denominator: "1" } }] });
  const ttsPriceVersion = randomUUID();
  await db.batch([
    db.prepare("INSERT INTO ds_price_catalog_versions VALUES(?,?,?,?,?)").bind(ttsPriceVersion, ttsScopeKey, checkedAt,
      createHash("sha256").update(ttsTariff).digest("hex"), ttsTariff),
    db.prepare("INSERT INTO ds_price_sync_scopes VALUES(?,?,?)").bind(priceReceipt, ttsScopeKey, ttsPriceVersion),
  ]);
  const paidTtsId = randomUUID();
  const paidTts = (requestId, text, quoteId) => call("/synthesize", {
    actor: ordinary, variant: "wallet",
    headers: { ...paidVoiceHeaders(requestId), "Content-Type": "application/json", "X-DS-Quote-Id": quoteId },
    body: JSON.stringify({ text, voice: "tide" }),
  });
  const waitForVoiceInterval = async requestId => {
    const earliest = await db.prepare("SELECT reserved_at+1 AS earliest FROM ds_voice_production_requests WHERE request_id=?")
      .bind(requestId).first("earliest");
    while (Math.floor(Date.now() / 1000) < earliest) await new Promise(resolve => setTimeout(resolve, 80));
  };
  const narrowTtsQuote = await walletQuote(paidTtsId, "voice_tts", "11");
  await check(await paidTts(paidTtsId, submittedTts, narrowTtsQuote), 409, { error: "PRICE_QUOTE_CAP_CHANGED" });
  const ttsQuote = await walletQuote(paidTtsId, "voice_tts", "12");
  await waitForVoiceInterval(paidAsrId);
  const spoken = await paidTts(paidTtsId, submittedTts, ttsQuote);
  assert.equal(spoken.status, 200);
  assert.deepEqual(Buffer.from(await spoken.arrayBuffer()), pcmWav(24_000, true));
  await check(await paidTts(paidTtsId, submittedTts, ttsQuote), 409, { error: "PRICE_QUOTE_EXPIRED" });
  const ttsEvidence = await db.prepare(`SELECT c.funding,h.state,c.evidence_state,c.cost_amount,c.meters_json,c.raw_usage_json,
    s.charged_micros FROM ds_supplier_calls c JOIN ds_wallet_holds h ON h.id=c.reservation_id
    JOIN ds_wallet_call_settlements s ON s.hold_id=h.id WHERE c.request_id=?`).bind(paidTtsId).first();
  assert.deepEqual(ttsEvidence, { funding: "account_funded", state: "settled", evidence_state: "reconciliation_required",
    cost_amount: null, meters_json: null, raw_usage_json: JSON.stringify({
      submitted_characters: 12, filter_markdown: true, customer_sale_basis: "submitted_tts_v1",
    }), charged_micros: 36000 });

  const badTtsId = randomUUID();
  const badTtsQuote = await walletQuote(badTtsId, "voice_tts", "6");
  await check(await paidTts(badTtsId, "\ud800", badTtsQuote), 400, { error: "VOICE_INVALID_TEXT" });
  await waitForVoiceInterval(paidTtsId);
  const broken = await paidTts(badTtsId, invalidTts, badTtsQuote);
  assert.equal(broken.status, 200);
  await assert.rejects(broken.arrayBuffer());
  assert.deepEqual(await db.prepare(`SELECT c.status,c.evidence_state,h.state,s.charged_micros FROM ds_supplier_calls c
    JOIN ds_wallet_holds h ON h.id=c.reservation_id LEFT JOIN ds_wallet_call_settlements s ON s.hold_id=h.id
    WHERE c.request_id=?`).bind(badTtsId).first(),
    { status: "failed", evidence_state: "reconciliation_required", state: "unknown", charged_micros: null });

  const staffVoiceId = randomUUID();
  await check(await audio(asrAdmin, staffVoiceId, { variant: "usage" }), 200, { text: "代理验证转写" });
  assert.deepEqual(await db.prepare("SELECT funding,reservation_id FROM ds_supplier_calls WHERE request_id=?").bind(staffVoiceId).first(),
    { funding: "platform_sponsored", reservation_id: null });
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_call_settlements").first("n"), 2);
  assert.deepEqual(voiceCalls, ["/v1/tools/asr", "/v1/tools/tts", "/v1/tools/tts", "/v1/tools/asr", "/v1/tools/asr", "/v1/tools/tts", "/v1/tools/tts", "/v1/tools/asr"]);
  assert.deepEqual(unexpectedOutbound, []);
});
