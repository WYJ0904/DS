import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { cookies, randomToken } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectMigrations } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const origin = "http://127.0.0.1:9437";
const route = "/api/roles/draft";
const modelId = randomUUID();
const draft = {
  name: "晚风", description: "爱聊文学的老朋友", personality: "温和幽默", background: "",
  languageStyle: "亲切简洁", behavior: "先倾听，用户想听建议时给建议", greeting: "今天想聊什么？",
};
const description = "想要一位能和我聊文学的老朋友，平时温和简洁。";
const request = (extra = {}) => ({ requestId: randomUUID(), description, confirmed: true, ...extra });

test("Role draft is explicit, editable, bounded, accounted once and uses no wallet authorization", { timeout: 90_000 }, async t => {
  const cleanup = [];
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  const identity = await startProvider(cleanup);
  identity.register(origin);
  const bindings = identity.bindings(origin);
  const identityEndpoint = bindings.AERIS_ISSUER + "/api/internal/ds-identity/v1";
  const { outputFiles } = await build({
    stdin: { contents: 'import { onRequest } from "./functions/api/[[path]].ts";'
      + "export default { fetch(request, env, ctx) { return onRequest({request,env,waitUntil:ctx.waitUntil.bind(ctx)}); } };",
    resolveDir: root }, bundle: true, write: false, platform: "neutral", format: "esm", mainFields: ["module", "main"],
  });
  const master = randomToken();
  const credential = "task37-test-model-key";
  let calls = 0;
  let next = "success";
  const live = process.env.DS_TASK37_LIVE_DRAFT === "1";
  const acceptanceKey = live ? process.env.DS_ACCEPTANCE_PROVIDER_KEY : undefined;
  if (live) assert.ok(process.env.DS_ACCEPTANCE_PROVIDER === "deepseek" && acceptanceKey,
    "Use the existing controlled DeepSeek acceptance credential");
  let inferenceMs = 0;
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() },
    bindings: { ...bindings, DS_ENV: "local", DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true",
      DS_CHAT_FREE_ENABLED: "true", DS_CHAT_FREE_TIME_ZONE: "Asia/Hong_Kong", DS_CHAT_FREE_MODEL_ID: modelId,
      DS_WALLET_CHARGING_ENABLED: "true", DS_WALLET_AUTOMATIC_CHARGING_ENABLED: "true",
      DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }) },
    outboundService: async req => {
      if (req.url === identityEndpoint) return fetch(identityEndpoint,
        { method: req.method, headers: new Headers(req.headers), body: await req.text(), redirect: "manual" });
      assert.equal(req.url, "https://api.deepseek.com/chat/completions");
      assert.equal(req.headers.get("Authorization"), "Bearer " + credential);
      const body = await req.json();
      assert.equal(body.model, "deepseek-flash");
      assert.equal(body.stream, false);
      assert.equal(body.thinking.type, "disabled");
      assert.equal(body.max_tokens, 1024);
      assert.equal(body.response_format.type, "json_object");
      assert.equal(body.tools, undefined);
      assert.deepEqual(body.messages.map(message => message.role), ["system", "user"]);
      assert.deepEqual(JSON.parse(body.messages[1].content), { description });
      calls++;
      if (live) {
        assert.equal(calls, 1, "At most one bounded real draft");
        const started = performance.now();
        const upstream = await fetch("https://api.deepseek.com/chat/completions", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(40_000),
          headers: { Authorization: "Bearer " + acceptanceKey, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const raw = await upstream.text();
        inferenceMs = Math.round(performance.now() - started);
        assert.ok(Buffer.byteLength(raw) <= 96_000, "Unexpected size from Flash");
        return new Response(raw, { status: upstream.status, headers: { "Content-Type": "application/json" } });
      }
      return Response.json({ id: "draft-fixture-" + calls, model: "deepseek-flash",
        choices: [{ finish_reason: "stop", message: { content: next === "success" ? JSON.stringify(draft) : "{}" } }],
        ...(next === "unconfirmed" ? {} : { usage: { prompt_tokens: 28, prompt_cache_hit_tokens: 4,
          prompt_cache_miss_tokens: 24, completion_tokens: 20, total_tokens: 48 } }) });
    },
  }));
  cleanup.push(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  await db.prepare(`CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`).run();
  for (const name of await migrationNames(projectMigrations)) {
    const statements = unstable_splitSqlQuery(await readFile(join(projectMigrations, name), "utf8"));
    await db.batch([...statements.map(statement => db.prepare(statement)),
      db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name)]);
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", "deepseek", 1])));
  const encrypted = Buffer.concat([cipher.update(credential), cipher.final(), cipher.getAuthTag()]);
  await db.batch([
    db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,
      credential_revision,revision,operation_id,discovered_at) VALUES('deepseek','Task 37 test','enabled',?,?,1,1,1,?,unixepoch())`)
      .bind(encrypted.toString("base64url"), nonce.toString("base64url"), randomUUID()),
    db.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,
      input_token_limit,output_token_limit,context_window,chat_compatibility)
      VALUES(?,'deepseek','deepseek-flash','Flash','all',0,?,?,16000,2048,20000,'text_chat')`)
      .bind(modelId, randomToken(), randomUUID()),
  ]);
  function call(account, path, method = "GET", body) {
    return worker.dispatchFetch(origin + path, { method, body: JSON.stringify(body), headers: {
      Origin: origin, "X-DS-CSRF": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(account?.cookie ? { Cookie: account.cookie } : {}),
      ...(account?.accountContext ? { "X-DS-Account-Context": account.accountContext } : {}),
    } });
  }
  async function data(promise, status = 200) {
    const response = await promise;
    const body = await response.text();
    assert.equal(response.status, status, body);
    return JSON.parse(body);
  }
  const login = await call(null, "/api/auth/login", "POST", { username: "task37-draft-owner", secret: fixturePassword });
  assert.equal(login.status, 200, await login.clone().text());
  const cookie = cookies(login).find(item => item.startsWith("__Host-ds-session="));
  const actor = { ...await data(call({ cookie }, "/api/auth/session")), cookie };
  await db.batch([
    db.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
      .bind("task37-draft@example.test", new Date().toISOString(), actor.userId),
    db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
      .bind(actor.userId, eligibilityTerms.version),
  ]);
  const { context } = await data(call(actor, "/api/account/eligibility"));
  assert.equal((await data(call(actor, "/api/account/eligibility", "POST", { context }))).status, "READY");

  await data(call(null, route, "POST", request()), 401);
  assert.equal((await data(call({ ...actor, accountContext: "stale" }, route, "POST", request()), 409)).error,
    "ACCOUNT_CONTEXT_CHANGED");
  await data(call(actor, route, "POST", request({ confirmed: false })), 400);
  await data(call(actor, route, "POST", request({ description: "友".repeat(1501) })), 400);
  await data(call(actor, route, "POST", request({ modelId: "deepseek-v4-pro" })), 400);
  assert.equal(calls, 0);

  const same = request();
  const responses = await Promise.all([call(actor, route, "POST", same), call(actor, route, "POST", same)]);
  const [ok, duplicate] = responses.sort((a, b) => a.status - b.status);
  const generated = await data(ok);
  if (live) assert.ok(generated.fields.name && generated.fields.description && generated.fields.languageStyle);
  else assert.deepEqual(generated.fields, draft);
  assert.equal((await data(duplicate, 409)).error, "DUPLICATE_REQUEST");
  assert.equal(calls, 1);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM ds_roles").first("total"), 0);
  const created = await data(call(actor, "/api/roles", "POST",
    { requestId: randomUUID(), ...generated.fields, name: "我的晚风" }), 201);
  assert.equal(created.role.name, "我的晚风");
  if (live) {
    const row = await db.prepare(`SELECT actual_model AS model,thinking,evidence_state AS evidence,token_total AS tokens,
      raw_usage_json AS usage FROM ds_supplier_calls WHERE id=?`).bind(generated.usageId).first();
    const receipts = (await data(call(actor, "/api/account/usage?view=calls"))).records;
    assert.equal(receipts.filter(item => item.activity === "role_draft" && item.billing.state === "no_charge").length, 1);
    assert.equal(row.model, "deepseek-flash");
    assert.equal(row.thinking, "off");
    assert.equal(row.evidence, "measured");
    assert.equal(await db.prepare("SELECT count(*) AS total FROM ds_wallet_postings WHERE kind='usage'").first("total"), 0);
    console.log(JSON.stringify({ purpose: "task37-live-role-draft", model: row.model, thinking: row.thinking,
      tokenTotal: row.tokens, usage: JSON.parse(row.usage), inferenceMs, dispatches: calls, walletPostings: 0 }));
    return;
  }

  next = "unconfirmed";
  const lost = request();
  assert.equal((await data(call(actor, route, "POST", lost), 503)).error, "ROLE_MODEL_RECONCILIATION_REQUIRED");
  await data(call(actor, route, "POST", lost), 409);
  next = "invalid";
  assert.equal((await data(call(actor, route, "POST", request()), 502)).error, "ROLE_MODEL_RESPONSE_INVALID");
  assert.equal(calls, 3);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM ds_roles").first("total"), 1);

  await db.prepare("INSERT INTO ds_supplier_dispatch_policies(provider,enabled) VALUES('deepseek',0)").run();
  assert.equal((await data(call(actor, route, "POST", request()), 503)).error, "SUPPLIER_PAUSED");
  assert.equal(calls, 3);
  const receipt = (await data(call(actor, "/api/account/usage?view=calls"))).records
    .find(item => item.id === generated.usageId);
  assert.equal(receipt.activity, "role_draft");
  assert.equal(receipt.billing.state, "no_charge");
  assert.deepEqual(receipt.meters.find(item => item.meter === "output"), { meter: "output", unit: "token", units: "20" });
  const totals = await db.prepare(`SELECT count(*) AS rows,sum(tokens) AS tokens FROM ds_unbilled_usage
    WHERE activity='role_draft' AND free_month IS NOT NULL AND state='settled'`).first();
  assert.deepEqual(totals, { rows: 2, tokens: 96 });
  await db.prepare("DELETE FROM ds_supplier_dispatch_policies WHERE provider='deepseek'").run();
  await db.prepare(`INSERT INTO ds_unbilled_usage
    (id,account_id,operation_key,activity,provider,created_at,state,token_hold,tokens,free_month,free_user_key,free_email_key)
    SELECT 'synthetic-spent-allowance',account_id,'synthetic-spent-allowance','memory','deepseek',?1,'settled',
      1000000,1000000,free_month,free_user_key,free_email_key FROM ds_unbilled_usage
      WHERE account_id=?2 AND activity='role_draft' LIMIT 1`).bind(Date.now(), actor.userId).run();
  assert.equal((await data(call(actor, route, "POST", request()), 429)).error, "FREE_MONTHLY_LIMIT");
  await db.prepare("DELETE FROM ds_unbilled_usage WHERE id='synthetic-spent-allowance'").run();
  for (let index = 0; index < 8; index++) {
    const id = "synthetic-previous-draft-" + index;
    await db.prepare(`INSERT INTO ds_unbilled_usage(id,account_id,operation_key,activity,provider,created_at,state,token_hold)
      VALUES(?,?,?,'role_draft','deepseek',?,'released',0)`).bind(id, actor.userId, id, Date.now()).run();
  }
  assert.equal((await data(call(actor, route, "POST", request()), 429)).error, "ROLE_MODEL_LIMIT");
  assert.equal(calls, 3);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM ds_wallet_holds").first("total"), 0);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM ds_wallet_postings WHERE kind='usage'").first("total"), 0);
});
