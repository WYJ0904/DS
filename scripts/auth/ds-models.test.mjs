import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { projectMigrations, withLocalDatabase } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";
import { migratedFixtureState, temporaryDirectory } from "../db/test-database.mjs";
import { now, randomToken, sha256 } from "./harness.mjs";

const origin = "http://127.0.0.1:9123";
const issuer = "http://127.0.0.1:9124";
const modelPath = "/api/admin/models";
const key1 = "fixture-deepseek-key";
const key2 = "fixture-google-key";
const rotatedKey = "fixture-replacement-google-key";
const badKey = "fixture-invalid-key";
const deniedKey = "fixture-permission-denied";
const quotaKey = "fixture-quota-reached";

async function scriptModules() {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { outputFiles } = await build({
    stdin: {
      resolveDir: root, loader: "ts",
      contents: `
        export { onRequest } from "./functions/api/[[path]].ts";
        export { modelVisible } from "./server/ds-models/policy";
        export { decryptCredential, encryptCredential } from "./server/ds-models/credentials";
        export { eligibilityTerms } from "./server/contracts/ds-eligibility";
      `,
    },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

function registry(result) {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.headers.get("cache-control"), "no-store");
  const serialized = JSON.stringify(result.body);
  for (const key of [key1, key2, rotatedKey, badKey, "ciphertext", "nonce", "keyVersion"]) {
    assert.ok(!serialized.includes(key));
  }
  return result.body.connections;
}

function model(id, supports = ["generateContent"], attributes = {}) {
  return { name: "models/" + id, displayName: id, supportedGenerationMethods: supports, ...attributes };
}

test("Workerd imports both providers through the admin route and never follows provider redirects", { timeout: 30_000 }, async t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { outputFiles } = await build({
    stdin: {
      resolveDir: root, loader: "ts",
      contents: `
        import { onRequest } from "./functions/api/[[path]].ts";
        export default { fetch(request, env, ctx) {
          return onRequest({ request, env, waitUntil: ctx.waitUntil.bind(ctx) });
        } };
      `,
    },
    bundle: true, write: false, format: "esm", platform: "neutral",
    mainFields: ["module", "main"],
  });
  const operator = { id: crypto.randomUUID(), token: randomToken(), grant: randomToken(), subject: "workerd-fixture-admin" };
  const timestamp = now();
  const grantProof = { active: true, iss: issuer, aud: "workerd-model-fixture", sub: operator.subject,
    grant_id: operator.grant, iat: timestamp, exp: timestamp + 3600 };
  const contacted = [];
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: "2026-11-18",
    d1Databases: { DB: crypto.randomUUID() },
    bindings: {
      DS_ENV: "local", DS_AUTH_ORIGIN: origin, DS_AERIS_SSO_ENABLED: "true", DS_ELIGIBILITY_ENABLED: "true",
      AERIS_ISSUER: issuer, AERIS_CLIENT_ID: grantProof.aud, AERIS_CLIENT_SECRET: randomToken(),
      DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: randomToken() } }),
    },
    outboundService: async request => {
      const { origin: target, pathname, searchParams } = new URL(request.url);
      if (target === issuer) {
        const { op, grant } = await request.json();
        assert.equal(op, "introspect");
        assert.equal(grant, operator.grant);
        return Response.json(grantProof);
      }
      contacted.push(target);
      if (target === "https://api.deepseek.com") {
        assert.equal(pathname, "/models");
        const auth = request.headers.get("Authorization");
        if (auth === "Bearer fixture-redirect") {
          return new Response(null, { status: 307, headers: { Location: "https://redirect.example.test/destination" } });
        }
        assert.equal(auth, "Bearer " + key1);
        return Response.json({ data: [{ id: "deepseek-v4-pro", input_modalities: ["text"], output_modalities: ["text"] }] });
      }
      if (target === "https://generativelanguage.googleapis.com") {
        assert.equal(pathname, "/v1beta/models");
        assert.equal(request.headers.get("x-goog-api-key"), key2);
        return searchParams.has("pageToken")
          ? Response.json({ models: [model("gemini-second")] })
          : Response.json({ models: [model("gemini-first"), model("gemini-embedding", ["embedContent"])], nextPageToken: "fixture-next" });
      }
      return new Response(null, { status: 500 });
    },
  }));
  t.after(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  for (const name of await migrationNames(projectMigrations)) {
    const statements = unstable_splitSqlQuery(await readFile(join(projectMigrations, name), "utf8"));
    await db.batch(statements.map(sql => db.prepare(sql)));
  }
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(operator.id),
    db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, operator.subject, operator.id),
    db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(sha256(operator.token), operator.id, issuer, operator.subject, operator.grant, timestamp, grantProof.exp),
    db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(operator.id),
  ]);

  async function post(path, input) {
    const response = await worker.dispatchFetch(origin + path, {
      method: "POST",
      headers: {
        Cookie: "__Host-ds-session=" + operator.token, Origin: origin,
        "X-DS-CSRF": "1", "X-DS-Admin-Context": sha256("ds-admin-context-v1:" + sha256(operator.token)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }

  const deep = registry(await post(modelPath, {
    action: "import", provider: "deepseek", name: "Workerd DeepSeek", apiKey: key1, mode: "all", percent: 0,
  }))[0];
  assert.deepEqual(deep.models.map(model => [model.externalId, model.mode]), [["deepseek-v4-pro", "all"]]);
  const google = registry(await post(modelPath, {
    action: "import", provider: "google", name: "Workerd Gemini", apiKey: key2, mode: "all", percent: 0,
  }))[1];
  assert.deepEqual(google.models.map(model => [model.externalId, model.mode]), [["gemini-first", "all"], ["gemini-second", "all"]]);

  const failedRotation = await post(modelPath, { action: "rotate", provider: "deepseek", apiKey: "fixture-redirect", revision: deep.revision });
  assert.equal(failedRotation.status, 424);
  assert.deepEqual(failedRotation.body, { error: "PROVIDER_REDIRECT" });
  assert.equal(failedRotation.headers.get("X-DS-Model-Stage"), "provider_discovery");
  assert.equal(await db.prepare("SELECT revision FROM ds_model_connections WHERE provider='deepseek'").first("revision"), deep.revision);
  const blockedTest = await post(modelPath + "/test", { id: deep.models[0].id });
  assert.equal(blockedTest.status, 403);
  assert.equal(blockedTest.body.error, "ELIGIBILITY_REQUIRED");
  assert.deepEqual(contacted, [
    "https://api.deepseek.com", "https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com",
    "https://api.deepseek.com",
  ]);
});

test("Task 11 encrypted model registry and deterministic admission", { timeout: 90_000 }, async t => {
  const module = await scriptModules();
  const vault = { current: 1, keys: { 1: randomToken() } };

  await t.test("nonce, AES-GCM provider binding and versioned key recovery", async () => {
    const env = { DS_MODEL_KEYS: JSON.stringify(vault) };
    const first = await module.encryptCredential(env, "deepseek", key1);
    const second = await module.encryptCredential(env, "deepseek", key1);
    assert.notEqual(first.nonce, second.nonce);
    assert.notEqual(first.ciphertext, second.ciphertext);
    assert.equal(first.keyVersion, 1);
    assert.equal(await module.decryptCredential(env, "deepseek", first), key1);
    await assert.rejects(module.decryptCredential(env, "google", first), { message: "MODEL_ENCRYPTION_UNAVAILABLE" });
    const newEnv = { DS_MODEL_KEYS: JSON.stringify({ current: 2, keys: { ...vault.keys, 2: randomToken() } }) };
    assert.equal(await module.decryptCredential(newEnv, "deepseek", first), key1);
    assert.equal((await module.encryptCredential(newEnv, "deepseek", key1)).keyVersion, 2);
  });

  await t.test("stable user hash is monotonic from 0 to 100", async () => {
    const base = { mode: "percentage", rolloutKey: randomToken(), rolloutAlgorithm: "sha256-uint32-v1" };
    for (let index = 0; index < 120; index++) {
      const id = "fixture-user-" + index;
      const allowed = percent => module.modelVisible({ ...base, percent }, id, false);
      const low = await allowed(25);
      assert.equal(await allowed(0), false);
      assert.equal(await allowed(100), true);
      assert.equal(await allowed(25), low);
      if (low) assert.equal(await allowed(55), true);
    }
    assert.equal(await module.modelVisible({ ...base, percent: 0 }, "fixture-user", true), true);
  });

  const statePath = await migratedFixtureState(await temporaryDirectory(t));
  await withLocalDatabase({ statePath }, async db => {
    const grants = new Map();
    const env = {
      DB: db, DS_ENV: "local", DS_AUTH_ORIGIN: origin, DS_AERIS_SSO_ENABLED: "true", DS_ELIGIBILITY_ENABLED: "true",
      AERIS_ISSUER: issuer, AERIS_CLIENT_ID: "fixture-models", AERIS_CLIENT_SECRET: randomToken(), DS_MODEL_KEYS: JSON.stringify(vault),
    };
    const timestamp = now();
    async function fixtureAccount(subject, role, ready = true) {
      const userId = crypto.randomUUID();
      const token = randomToken();
      const grantId = randomToken();
      const expiresAt = timestamp + 3600;
      const email = ready ? subject + "@example.test" : null;
      grants.set(grantId, { active: true, iss: issuer, aud: env.AERIS_CLIENT_ID, sub: subject,
        grant_id: grantId, iat: timestamp, exp: expiresAt });
      const statements = [
        db.prepare("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,'active',?,?)")
          .bind(userId, email, email ? new Date().toISOString() : null),
        db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, subject, userId),
        db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
          VALUES(?,?,?,?,?,?,?)`).bind(sha256(token), userId, issuer, subject, grantId, timestamp, expiresAt),
        db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(userId, role),
      ];
      if (email) {
        statements.push(db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
          .bind(userId, module.eligibilityTerms.version));
        statements.push(db.prepare(`INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id)
          VALUES(?,?,?,?)`).bind(email, randomToken(), userId, userId));
      }
      await db.batch(statements);
      return { userId, token, context: sha256("ds-admin-context-v1:" + sha256(token)),
        accountContext: sha256("ds-aeris-account-v1:" + sha256(token)) };
    }

    const staff = await fixtureAccount("fixture-admin", "admin");
    const setupStaff = await fixtureAccount("fixture-setup-admin", "admin", false);
    const person = await fixtureAccount("fixture-user", "user");
    const ineligible = await fixtureAccount("fixture-ineligible", "user", false);
    const specialized = {
      "deep-research-preview-04-2026": "interactions_agent",
      "deep-research-max-preview-04-2026": "interactions_agent",
      "antigravity-preview-05-2026": "interactions_agent",
      "antigravity-preview-09-2026": "interactions_agent",
      "antigravity-preview-latest": "interactions_agent",
      "gemini-3.5-transcribe": "audio_transcription",
      "gemini-3.5-transcribe-live": "audio_transcription",
      "gemini-nano-banana-2.1": "unsupported_protocol",
      "nano-banana-pro-preview": "unsupported_protocol",
      "gemini-omni-1.1-flash": "unsupported_protocol",
      "gemini-omni-1.2-flash": "unsupported_protocol",
      "lyria-3-clip-preview": "unsupported_protocol",
      "lyria-3-pro-preview": "unsupported_protocol",
      "lyria-3.5": "unsupported_protocol",
    };
    const flashVersions = ["gemini-2.5-flash", "gemini-3.8-flash", "gemini-3.8-flash-preview-09-2026", "gemini-flash-latest"];

    let discoveredAgain = false;
    let omitTextModel = false;
    let providerLists = 0;
    let generationCalls = 0;
    let generationReject = false;
    let googleGenerationStatus = 200;
    const providerPaths = [];
    const actualFetch = globalThis.fetch;
    const mock = t.mock.method(globalThis, "fetch", async (target, options) => {
      const url = new URL(target instanceof Request ? target.url : target);
      const headers = new Headers(options?.headers);
      if (url.origin === issuer) {
        const { op, grant } = JSON.parse(options.body);
        assert.equal(op, "introspect");
        return Response.json(grants.get(grant) ?? { active: false });
      }
      if (url.origin === "https://api.deepseek.com") {
        if (url.pathname === "/chat/completions") {
          generationCalls++;
          assert.equal(headers.get("Authorization"), "Bearer " + key1);
          if (generationReject) return Response.json({ error: key1 }, { status: 401 });
          const events = [
            { id: "fixture-response", choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] },
            { id: "fixture-response", choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } },
          ];
          return new Response(events.map(item => "data: " + JSON.stringify(item) + "\n\n").join("") + "data: [DONE]\n\n",
            { headers: { "Content-Type": "text/event-stream" } });
        }
        providerLists++;
        assert.equal(url.pathname, "/models");
        if (headers.get("Authorization") !== "Bearer " + key1) return Response.json({ error: badKey }, { status: 401 });
        return Response.json({ data: [
          { id: "deepseek-chat", name: "DeepSeek Chat", max_output_tokens: 4096 },
          { id: "future-text", name: key1, input_modalities: ["text"], output_modalities: ["text"] },
          { id: "audio-only", input_modalities: ["audio"], output_modalities: ["audio"] },
        ] });
      }
      if (url.origin === "https://generativelanguage.googleapis.com") {
        const key = headers.get("x-goog-api-key");
        if (url.pathname.endsWith(":streamGenerateContent")) {
          generationCalls++;
          assert.ok(key === key2 || key === rotatedKey);
          if (googleGenerationStatus !== 200) return Response.json({ error: "fixture" }, { status: googleGenerationStatus });
          return new Response('data: {"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1}}\n\n',
            { headers: { "Content-Type": "text/event-stream" } });
        }
        providerLists++;
        assert.equal(url.pathname, "/v1beta/models");
        assert.equal(url.searchParams.get("key"), null);
        assert.equal(url.searchParams.get("pageSize"), "50");
        if (key === deniedKey || key === quotaKey) {
          return Response.json({ error: { message: key } }, { status: key === deniedKey ? 403 : 429 });
        }
        if (key !== key2 && key !== rotatedKey) {
          return Response.json({ error: { details: [{ reason: "API_KEY_INVALID" }], message: badKey } }, { status: 400 });
        }
        const page = url.searchParams.get("pageToken");
        providerPaths.push(page);
        return page === null
          ? Response.json({ models: [...(omitTextModel ? [] : [model("gemini-text", ["generateContent"], { outputTokenLimit: 2048, thinking: true })]),
            model("gemini-embedding", ["embedContent"]), model("gemini-tts")], nextPageToken: "opaque-token/+" })
          : Response.json({ models: [model("gemini-second"), ...(discoveredAgain ? [
            model("gemini-new"), ...flashVersions.map(id => model(id)),
            ...Object.keys(specialized).map(id => model(id, ["generateContent"])),
            ...Array.from({ length: 16 }, (_, index) => model("gemini-fixture-" + index)),
          ] : [])] });
      }
      return actualFetch(target, options);
    });
    try {
      async function call(account, path, body, extra = {}) {
        const request = new Request(origin + path, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Cookie: "__Host-ds-session=" + account.token,
            Origin: origin, "X-DS-CSRF": "1", "X-DS-Admin-Context": account.context,
            "X-DS-Account-Context": account.accountContext,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...extra,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const response = await module.onRequest({ request, env, waitUntil() {} });
        return { status: response.status, headers: response.headers, body: await response.json() };
      }
      const send = (account, body) => call(account, modelPath, body);
      const models = async account => {
        const result = await call(account, "/api/chat/models");
        assert.equal(result.status, 200, JSON.stringify(result.body));
        return result.body.models;
      };
      const importGoogle = { action: "import", provider: "google", name: "Gemini", apiKey: key2 };
      const [rejected, spoof] = await Promise.all([
        send(person, importGoogle),
        call(person, modelPath, importGoogle, { "X-DS-Admin-Context": staff.context }),
      ]);
      assert.equal(rejected.status, 403);
      assert.equal(spoof.status, 403);
      assert.equal(providerLists, 0);
      assert.deepEqual(registry(await send(staff)), []);

      const logger = t.mock.method(console, "error", () => {});
      try {
        const previousKeyring = env.DS_MODEL_KEYS;
        env.DS_MODEL_KEYS = "invalid-fixture-keyring";
        const broken = await send(staff, importGoogle);
        env.DS_MODEL_KEYS = previousKeyring;
        const requestId = broken.headers.get("X-DS-Request-Id");
        assert.equal(broken.status, 503);
        assert.equal(broken.body.error, "MODEL_ENCRYPTION_UNAVAILABLE");
        assert.equal(broken.headers.get("X-DS-Model-Stage"), "credential");
        assert.match(requestId, /^[a-f0-9-]{36}$/);
        const [entry] = logger.mock.calls;
        assert.deepEqual(JSON.parse(entry.arguments[0]), {
          event: "ds_model_admin_failed", requestId, stage: "credential", provider: "google",
          status: 503, code: "MODEL_ENCRYPTION_UNAVAILABLE",
        });
      } finally {
        logger.mock.restore();
      }
      const bad = await send(staff, { ...importGoogle, apiKey: badKey });
      assert.equal(bad.status, 424);
      assert.equal(bad.body.error, "PROVIDER_KEY_INVALID");
      assert.equal(bad.headers.get("X-DS-Model-Stage"), "provider_discovery");
      assert.match(bad.headers.get("X-DS-Request-Id"), /^[a-f0-9-]{36}$/);
      assert.ok(!JSON.stringify(bad.body).includes(badKey));
      for (const [apiKey, error, status] of [[deniedKey, "PROVIDER_DENIED", 424], [quotaKey, "PROVIDER_QUOTA", 429]]) {
        const result = await send(staff, { ...importGoogle, apiKey });
        assert.equal(result.status, status);
        assert.equal(result.body.error, error);
        assert.ok(!JSON.stringify(result.body).includes(apiKey));
      }
      const deepSeek = { action: "import", provider: "deepseek", name: "DeepSeek", apiKey: key1 };
      const echoed = await send(staff, { ...deepSeek, name: "My " + key1 });
      assert.equal(echoed.body.error, "MODEL_LABEL_CONTAINS_KEY");
      assert.ok(!JSON.stringify(echoed.body).includes(key1));
      const deepModels = registry(await send(setupStaff, deepSeek))[0].models;
      const unqualifiedTest = await call(setupStaff, modelPath + "/test", { id: deepModels[0].id });
      assert.equal(unqualifiedTest.body.error, "ELIGIBILITY_REQUIRED");
      assert.equal(unqualifiedTest.headers.get("X-DS-Model-Stage"), "generation");
      assert.deepEqual(deepModels.map(row => row.externalId).sort(), ["deepseek-chat", "future-text"]);
      assert.equal(generationCalls, 0, "Discovery must never trigger a generation");

      const imported = registry(await send(staff, importGoogle));
      assert.deepEqual(providerPaths, [null, "opaque-token/+"]);
      const google = imported.find(row => row.provider === "google");
      assert.deepEqual(google.models.map(row => row.externalId).sort(), ["gemini-second", "gemini-text"]);
      assert.ok(google.models.every(row => row.mode === "admins" && row.verifiedAt === null));
      assert.deepEqual(await models(person), []);
      assert.equal((await models(staff)).length, 4);

      const listsBefore = providerLists;
      assert.deepEqual(registry(await send(staff, importGoogle)), imported);
      assert.equal(providerLists, listsBefore, "Retrying an identical import is idempotent");

      const rotationEcho = await send(staff, { action: "rotate", provider: "google", revision: google.revision, apiKey: "Gemini" });
      assert.equal(rotationEcho.body.error, "MODEL_LABEL_CONTAINS_KEY");
      const row = google.models.find(item => item.externalId === "gemini-text");
      const deepRow = deepModels.find(item => item.externalId === "deepseek-chat");
      const presentation = { category: "reasoning", family: "Fixture Family", version: "Fixture Version", recommended: true, sortOrder: 12 };
      const scopeWrite = (revision, mode, percent) => ({
        action: "update_model", id: row.id, revision, name: "Gemini Test", enabled: true, mode, percent,
      });
      const generation = { requestId: crypto.randomUUID(), modelId: row.id, persona: "general", turns: [{ role: "user", content: "Hi" }] };
      assert.equal((await call(person, "/api/chat", generation)).body.error, "MODEL_UNAVAILABLE");
      for (const item of [row, deepRow]) {
        const check = await call(staff, modelPath + "/test", { id: item.id });
        assert.equal(check.status, 200, JSON.stringify(check.body));
        assert.equal(check.body.verified, true);
      }
      assert.equal(generationCalls, 2);
      generationReject = true;
      const upstreamTest = await call(staff, modelPath + "/test", { id: deepRow.id });
      assert.equal(upstreamTest.status, 424);
      assert.equal(upstreamTest.body.error, "PROVIDER_KEY_INVALID");
      assert.equal(upstreamTest.headers.get("X-DS-Model-Stage"), "generation");
      assert.equal(upstreamTest.headers.get("X-DS-Request-Id"), upstreamTest.body.requestId);
      assert.ok(!JSON.stringify(upstreamTest.body).includes(key1));
      generationReject = false;

      const identity = () => db.prepare("SELECT id,provider,external_id,rollout_key,rollout_algorithm FROM ds_models WHERE id=?").bind(row.id).first();
      const beforeIdentity = await identity();
      const catalogWrite = { ...scopeWrite(row.revision, "percentage", 0), presentation };
      assert.equal((await send(staff, { ...catalogWrite, presentation: { ...presentation, sortOrder: -1 } })).status, 400);
      assert.equal((await send(staff, { ...catalogWrite, presentation: { ...presentation, family: key2 } })).body.error, "MODEL_LABEL_CONTAINS_KEY");
      let updated = registry(await send(staff, catalogWrite));
      assert.deepEqual(await models(person), []);
      const match = () => updated.find(item => item.provider === "google").models.find(item => item.id === row.id);
      const listedGoogle = async () => (await models(staff)).find(item => item.id === row.id);
      assert.ok(match().verifiedAt);
      updated = registry(await send(staff, scopeWrite(match().revision, "percentage", 100)));
      assert.deepEqual((await models(person)).map(item => item.id), [row.id]);
      updated = registry(await send(staff, scopeWrite(match().revision, "all", 0)));
      const published = await listedGoogle();
      assert.deepEqual(await models(person), [published]);
      assert.equal(published.externalId, "gemini-text");
      assert.equal(published.availability, "ready");
      for (const [field, value] of Object.entries(presentation)) assert.equal(published[field], value);
      assert.doesNotMatch(JSON.stringify(published), /credential|effortMetadata|rollout|ciphertext/);
      assert.equal((await call(ineligible, "/api/chat/models")).body.error, "ELIGIBILITY_REQUIRED");

      googleGenerationStatus = 404;
      const notFound = await call(staff, modelPath + "/test", { id: row.id });
      assert.equal(notFound.status, 424);
      assert.equal(notFound.body.error, "PROVIDER_MODEL_UNAVAILABLE");
      assert.equal((await listedGoogle()).availability, "provider_unavailable");
      assert.equal((await call(staff, "/api/chat", generation)).status, 424);
      assert.equal(generationCalls, 4, "Known per-model 404 must prevent chat dispatch");

      googleGenerationStatus = 200;
      assert.equal((await call(staff, modelPath + "/test", { id: row.id })).status, 200);
      assert.equal((await listedGoogle()).availability, "ready", "An administrator can verify recovery");

      const connectionGeneration = () => db.prepare("SELECT credential_revision,discovery_generation FROM ds_model_connections WHERE provider='google'").first();
      const originalGeneration = await connectionGeneration();
      const recordProviderObservation = ({ credential_revision, discovery_generation }, errorCode, attempts, upstreamStatus = 404) =>
        db.prepare(`INSERT INTO ds_generation_events (id,user_id,model_id,provider,purpose,started_at,lease_until,
          model_revision,credential_revision,discovery_generation,outcome,finished_at,error_code,attempts,upstream_status)
          VALUES (?,?,?,'google','model_test',unixepoch(),unixepoch()+90,?,?,?,'failed',unixepoch(),?,?,?)`)
          .bind(crypto.randomUUID(), staff.userId, row.id, row.revision, credential_revision, discovery_generation,
            errorCode, attempts, upstreamStatus).run();
      await recordProviderObservation({ ...originalGeneration, credential_revision: originalGeneration.credential_revision + 1 },
        "PROVIDER_MODEL_UNAVAILABLE", 1);
      await recordProviderObservation(originalGeneration, "PROVIDER_MODEL_UNAVAILABLE", 0);
      await recordProviderObservation(originalGeneration, "PROVIDER_KEY_INVALID", 1, 401);
      await recordProviderObservation(originalGeneration, "PROVIDER_MODEL_UNAVAILABLE", 1, 503);
      assert.equal((await listedGoogle()).availability, "ready", "Only a dispatched upstream 404 on this credential marks a model unavailable");
      await recordProviderObservation(originalGeneration, "PROVIDER_MODEL_UNAVAILABLE", 1);
      assert.equal((await listedGoogle()).availability, "provider_unavailable");

      discoveredAgain = true;
      updated = registry(await send(staff, { action: "rediscover", provider: "google", revision: google.revision }));
      const latest = () => updated.find(item => item.provider === "google");
      assert.equal((await connectionGeneration()).discovery_generation, originalGeneration.discovery_generation + 1);
      await recordProviderObservation(originalGeneration, "PROVIDER_MODEL_UNAVAILABLE", 1);
      assert.equal((await listedGoogle()).availability, "ready", "A late prior-discovery result must not undo refresh");
      assert.equal(match().mode, "all");
      for (const [field, value] of Object.entries(presentation)) assert.equal(match()[field], value);
      assert.deepEqual(await identity(), beforeIdentity);
      const newlyDiscovered = latest().models.find(item => item.externalId === "gemini-new");
      assert.equal(newlyDiscovered.mode, "admins");
      assert.equal(newlyDiscovered.recommended, false);
      assert.equal(newlyDiscovered.category, "other");
      const fullCatalog = await models(staff);
      assert.equal(fullCatalog.length, 39);
      assert.deepEqual(new Set(fullCatalog.map(item => item.externalId)).size, 39);
      for (const id of flashVersions) {
        const member = fullCatalog.find(item => item.externalId === id);
        assert.equal(member.availability, "ready");
        assert.equal(member.family, "Gemini Flash");
        assert.equal(member.category, "everyday");
        assert.ok(member.version);
      }
      for (const [id, compatibility] of Object.entries(specialized)) {
        const managed = latest().models.find(item => item.externalId === id);
        assert.equal(managed.chatCompatibility, compatibility);
        const visible = fullCatalog.find(item => item.externalId === id);
        assert.equal(visible.availability, "unsupported");
        assert.equal(visible.category, "specialized");
      }
      assert.deepEqual(await models(person), [published]);
      const agent = fullCatalog.find(item => item.externalId === "antigravity-preview-latest");
      assert.equal((await call(staff, "/api/chat", { ...generation, modelId: agent.id })).body.error, "MODEL_CHAT_UNSUPPORTED");
      assert.equal((await call(staff, modelPath + "/test", { id: agent.id })).body.error, "MODEL_CHAT_UNSUPPORTED");
      assert.equal((await call(person, "/api/chat", { ...generation, modelId: agent.id })).body.error, "MODEL_UNAVAILABLE");

      omitTextModel = true;
      updated = registry(await send(staff, { action: "rotate", provider: "google", revision: google.revision + 1, apiKey: rotatedKey }));
      assert.equal(match().verifiedAt, null);
      assert.equal(match().mode, "all");
      assert.deepEqual(await identity(), beforeIdentity);
      assert.equal((await listedGoogle()).availability, "provider_unavailable");
      assert.equal((await call(staff, "/api/chat", generation)).body.error, "PROVIDER_MODEL_UNAVAILABLE");
      const stored = await db.prepare("SELECT ciphertext,nonce,key_version FROM ds_model_connections WHERE provider='google'").first();
      assert.equal(stored.key_version, 1);
      assert.equal(stored.nonce.length, 16);
      assert.ok(!stored.ciphertext.includes(rotatedKey));
      assert.equal((await send(staff, { ...scopeWrite(row.revision, "admins", 0), enabled: false })).status, 409);

      updated = registry(await send(staff, { ...scopeWrite(match().revision, "all", 0), enabled: false }));
      assert.equal((await listedGoogle()).availability, "disabled");
      assert.equal((await call(staff, "/api/chat", generation)).body.error, "MODEL_DISABLED");
      assert.equal(generationCalls, 5);
      updated = registry(await send(staff, { action: "remove_model", id: row.id, revision: match().revision }));
      assert.equal(match().removed, true);
      updated = registry(await send(staff, { action: "restore_model", id: row.id, revision: match().revision }));
      assert.equal(match().removed, false);
      assert.equal(match().mode, "admins");
      assert.ok((await models(staff)).some(item => item.id === row.id));
      assert.deepEqual(await models(person), []);
      assert.equal((await call(person, "/api/chat", generation)).body.error, "MODEL_UNAVAILABLE");
      updated = registry(await send(staff, { action: "update_connection", provider: "google", revision: latest().revision,
        name: "Gemini", enabled: false }));
      assert.equal(latest().enabled, false);
      assert.ok((await models(staff)).filter(item => item.provider === "google")
        .every(item => item.availability === "disabled" || item.availability === "unsupported"));
      updated = registry(await send(staff, { action: "remove_connection", provider: "google", revision: latest().revision }));
      assert.equal(updated.length, 1);
      assert.equal(await db.prepare("SELECT ciphertext FROM ds_model_connections WHERE provider='google'").first("ciphertext"), null);
      assert.equal(await db.prepare("SELECT mode FROM ds_models WHERE id=?").bind(row.id).first("mode"), "admins");
      const events = await db.prepare("SELECT action FROM ds_model_events ORDER BY rowid").all();
      assert.deepEqual(events.results.map(event => event.action), [
        "import", "import", "update_model", "update_model", "update_model", "rediscover", "rotate", "update_model",
        "remove_model", "restore_model", "update_connection", "remove_connection",
      ]);
    } finally {
      mock.mock.restore();
    }
  });
});
