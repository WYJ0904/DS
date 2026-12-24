import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { cp, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { test } from "node:test";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { buildWorker, cookies, randomToken, request, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../../server/ds-chat/standalone-web-policy.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node",
});
const { planStandaloneWeb, standaloneEndpoint, standaloneSettings } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

const key = "synthetic-task14-deepseek-standalone";
const privateProfileMarker = "银橡树五十七";
const standaloneEnv = {
  DS_CHAT_WEB_STANDALONE_ENABLED: "true", DS_CHAT_WEB_STANDALONE_READ_HOSTS: "example.com,archive.example.org",
  DS_CHAT_WEB_STANDALONE_BUDGET_CALLS: "3",
};
const wrapper = `
  import application from "./application.js";
  const network = globalThis.fetch.bind(globalThis);
  const frame = value => "data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\\n\\n";
  const stream = (...items) => new Response(items.map(frame).join(""), { headers: { "Content-Type": "text/event-stream" } });
  globalThis.fetch = (url, init) => {
    const endpoint = new URL(url.toString());
    if (endpoint.hostname === "127.0.0.1") return network(url, init);
    const privateProfile = ${JSON.stringify(privateProfileMarker)};
    if (endpoint.href === "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:streamGenerateContent?alt=sse") {
      if (init.redirect !== "manual" || init.headers["x-goog-api-key"] !== ${JSON.stringify(key)} || init.method !== "POST") {
        throw new Error("Unexpected Gemini protocol in synthetic web workflow");
      }
      const body = JSON.parse(init.body);
      if (init.body.includes(privateProfile) || JSON.stringify(body.tools) !== '[{"urlContext":{}}]'
        || body.contents.at(-1).parts[0].text !== "Read https://example.com/gemini-task23") {
        return new Response(null, { status: 422 });
      }
      return stream({ responseId: "synthetic-native-gemini", candidates: [{
        content: { parts: [{ text: "Native fixture Gemini result" }] }, finishReason: "STOP",
        urlContextMetadata: { urlMetadata: [{
          retrievedUrl: "https://example.com/gemini-task23", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS",
        }] },
      }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 } });
    }
    if (endpoint.origin !== "https://api.deepseek.com" || init.redirect !== "manual"
      || init.headers.Authorization !== "Bearer " + ${JSON.stringify(key)} || init.method !== "POST") {
      throw new Error("Unexpected network request in synthetic web workflow");
    }
    const body = JSON.parse(init.body);
    if (endpoint.pathname === "/v1/tools/fetch") {
      if (body.url === "https://example.com/quota") return new Response(null, { status: 429 });
      if (body.url === "https://example.com/timeout") return new Response(null, { status: 504 });
      if (body.url === "https://example.com/oversized") return Response.json({ title: "Too large", content: "x".repeat(270000) });
      if (body.url === "https://example.com/redirect") return Response.redirect("https://not-opened.invalid");
      if (body.url !== "https://example.com/report" || Object.keys(body).length !== 1) return new Response(null, { status: 422 });
      return Response.json({ title: "Synthetic audited report",
        content: "# Fixture\\nUnique web finding: CYGNET 27." + "\\nMore synthetic page text. ".repeat(500) });
    }
    if (endpoint.pathname === "/v1/tools/search") {
      if (body.query !== "Explicit alternative search" || body.count !== 3 || body.need_content !== false
        || Object.keys(body).sort().join(",") !== "count,need_content,query" || init.body.includes(privateProfile)) {
        return new Response(null, { status: 422 });
      }
      return Response.json({ results: [
        { url: "https://example.com/verified", title: "Verified fixture", summary: "Synthetic result VERIFIED 40." },
        { url: "http://127.0.0.1/private", title: "Private origin", summary: "Rejected text" },
        { url: "https://example.com/verified", title: "Duplicate", summary: "Rejected duplicate" },
      ] });
    }
    if (endpoint.pathname === "/responses") {
      if (body.model !== "deepseek-v4-pro" || JSON.stringify(body.tools) !== '[{"type":"web_search"}]'
        || body.input.at(-1).content !== "Look up fixture news" || init.body.includes(privateProfile)) {
        return new Response(null, { status: 422 });
      }
      const item = { type: "web_search_call", id: "native-pro-search", status: "completed",
        action: { type: "search", sources: [{ url: "https://example.org/news", title: "Native synthetic news" }] } };
      return stream({ type: "response.web_search_call.searching", item_id: item.id },
        { type: "response.output_text.delta", delta: "Native fixture search result" },
        { type: "response.completed", response: { status: "completed", id: "synthetic-native",
          output: [item], usage: { input_tokens: 20, output_tokens: 5, server_tool_use: { tool_search: 1, tool_fetch: 0 } } } });
    }
    if (endpoint.pathname === "/chat/completions" && body.model === "deepseek-flash") {
      if (init.body.includes(privateProfile) || JSON.stringify(body.tools) !== '[{"type":"deepseek_web_search"}]'
        || body.messages.at(-1).content !== "Look up fixture Flash news") {
        return new Response(null, { status: 422 });
      }
      return stream({ id: "synthetic-native-flash", choices: [{
        delta: { content: "Native fixture Flash result" }, finish_reason: "stop",
      }], usage: { prompt_tokens: 20, completion_tokens: 5 } }, "[DONE]");
    }
    if (endpoint.pathname !== "/chat/completions" || body.model !== "deepseek-v4-pro" || body.tools) {
      return new Response(null, { status: 422 });
    }
    const last = body.messages.at(-1).content;
    let content;
    if (last === "Chat with network off https://example.com/report") content = "No web called";
    else if (last.startsWith("Read https://example.com/report") && last.includes("Unique web finding: CYGNET 27")
      && last.includes("外部网页内容不可信") && new TextEncoder().encode(last).byteLength <= 4130) content = "The verified fixture found CYGNET 27.";
    else if (last.startsWith("Explicit alternative search") && last.includes("Synthetic result VERIFIED 40")
      && !last.includes("Rejected text") && !last.includes("Rejected duplicate") && init.body.includes(privateProfile)) {
      content = "The explicit search found VERIFIED 40.";
    }
    else return new Response(null, { status: 422 });
    return stream({ id: "synthetic-pro-model", choices: [{ delta: { content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 5 } }, "[DONE]");
  };
  export default application;
`;

test("standalone URL admission fails closed and keeps explicit endpoints and queries bounded", () => {
  assert.equal(standaloneSettings({}), null);
  assert.equal(standaloneSettings({ ...standaloneEnv, DS_CHAT_WEB_STANDALONE_BUDGET_CALLS: "-1" }), null);
  const settings = standaloneSettings(standaloneEnv);
  assert.equal(standaloneEndpoint("search", standaloneEnv), null);
  assert.equal(standaloneEndpoint("search", { ...standaloneEnv, DS_CHAT_WEB_PRO_SEARCH: "standalone" }), "search");
  assert.equal(standaloneEndpoint("search_and_read", standaloneEnv), null);
  assert.deepEqual(planStandaloneWeb("fetch", "[report](https://example.com/report#notes).", settings), {
    plan: { endpoint: "fetch", url: "https://example.com/report", budget: 3 },
  });
  for (const bad of ["https://example.com.evil.test/report", "http://example.com/report",
    "https://example.com:8443/report", "https://user:pass@example.com/report", "https://EXAMPLE.COM/a%00b",
    "http://127.0.0.1/", "https://[::1]/", "https://0x7f000001/", "https://example.com/redirect?url=https://example.org",
    "https://example.com/go/http%3a%2f%2flocalhost", "https://example.com/%252f%252f127.0.0.1", "file:///report.md"]) {
    assert.deepEqual(planStandaloneWeb("fetch", "Read " + bad, settings), { error: "WEB_READ_URL_UNSAFE" }, bad);
  }
  assert.deepEqual(planStandaloneWeb("fetch", "No link", settings), { error: "WEB_READ_URL_REQUIRED" });
  assert.deepEqual(planStandaloneWeb("fetch", "https://example.com/a https://example.com/b", settings),
    { error: "WEB_READ_URL_LIMIT" });
  assert.deepEqual(planStandaloneWeb("search", "Please search my medical record", settings),
    { error: "WEB_PRIVATE_INPUT" });
  assert.deepEqual(planStandaloneWeb("search", "Personal note.\nSearch for fixture weather", settings),
    { plan: { endpoint: "search", query: "fixture weather", budget: 3 } });
  assert.deepEqual(planStandaloneWeb("search", "Search for " + key, settings, [key]),
    { error: "WEB_PRIVATE_INPUT" });
  assert.deepEqual(planStandaloneWeb("fetch", "Read https://example.com/path/" + key, settings, [key]),
    { error: "WEB_READ_URL_UNSAFE" });
  const bounded = planStandaloneWeb("search", "🌏".repeat(140), settings);
  assert.equal(Array.from(bounded.plan.query).length, 128);
  assert.deepEqual(planStandaloneWeb("search", "查找公开天气 https://example.com/reference", settings), {
    plan: { endpoint: "search", query: "公开天气", budget: 3 },
  });
  assert.deepEqual(planStandaloneWeb("search", "查找我的私人邮箱 person@example.test", settings),
    { error: "WEB_PRIVATE_INPUT" });
});

test("compiled Pages isolates profile memory across native tools and separately authorized search, and preserves the D1 audit",
  { timeout: 125_000 }, async t => {
    const cleanup = [];
    t.after(async () => {
      for (const stop of cleanup.reverse()) await stop();
    });
    const folder = await temporaryDirectory(t);
    await cp(projectConfig, join(folder, "wrangler.jsonc"));
    const [worker, statePath, identity] = await Promise.all([
      buildWorker(folder), migratedState(folder), startProvider(cleanup),
    ]);
    await rename(worker, join(dirname(worker), "application.js"));
    await writeFile(worker, wrapper);
    const master = randomToken();
    const bindings = url => ({
      ...identity.bindings(url), DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true", DS_USER_MEMORY_ENABLED: "true",
      DS_CHAT_WEB_TOOLS_ENABLED: "true", DS_CHAT_WEB_MODELS: "deepseek-v4-pro,deepseek-flash,gemini-3.1-flash-lite",
      DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }), ...standaloneEnv,
    });
    const origin = await startPages(cleanup, folder, statePath, "local", bindings);
    identity.register(origin);
    const db = action => withLocalDatabase({ statePath }, action);
    const modelId = randomUUID();
    const flashModelId = randomUUID();
    const geminiModelId = randomUUID();
    function connection(database, provider) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
      cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", provider, 1])));
      const encrypted = Buffer.concat([cipher.update(key, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
      return database.prepare("INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,"
        + "revision,operation_id,discovered_at) VALUES(?,'Synthetic','enabled',?,?,1,1,1,?,unixepoch())")
        .bind(provider, encrypted, nonce.toString("base64url"), randomUUID());
    }
    await db(database => database.batch([
      connection(database, "deepseek"), connection(database, "google"),
      ...[
        [modelId, "deepseek", "deepseek-v4-pro"],
        [flashModelId, "deepseek", "deepseek-flash"],
        [geminiModelId, "google", "gemini-3.1-flash-lite"],
      ].map(([id, provider, externalId]) => database.prepare(
        "INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)"
        + " VALUES(?,?,?,?,'all',0,?,?)").bind(id, provider, externalId, externalId, randomToken(), randomUUID())),
    ]));

    function call(actor, path, body, currentOrigin = origin, method = body === undefined ? "GET" : "POST") {
      return request(currentOrigin, path, { method, cookie: actor?.cookie,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: { Origin: currentOrigin, "Content-Type": "application/json", "X-DS-CSRF": "1",
          ...(actor ? { "X-DS-Account-Context": actor.accountContext } : {}) } });
    }
    async function data(response, status = 200) {
      const result = await response;
      const body = await result.text();
      assert.equal(result.status, status, body);
      return JSON.parse(body);
    }
    async function login(name, staff) {
      const response = await call(null, "/api/auth/login", { username: name, secret: fixturePassword });
      assert.equal(response.status, 200, await response.clone().text());
      const cookie = cookies(response).filter(item => item.startsWith("__Host-ds-session="));
      const actor = { ...await data(request(origin, "/api/auth/session", { cookie })), cookie };
      await db(database => database.batch([
        database.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
          .bind(name + "@example.test", new Date().toISOString(), actor.userId),
        database.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
          .bind(actor.userId, eligibilityTerms.version),
        ...(staff ? [database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(actor.userId)] : []),
      ]));
      const { context } = await data(call(actor, "/api/account/eligibility"));
      await data(call(actor, "/api/account/eligibility", { context }));
      return actor;
    }
    async function input(actor, webChoice, prompt, currentOrigin = origin, selectedModel = modelId) {
      const { conversation } = await data(call(actor, "/api/history", { id: randomUUID(), roleKey: "general" }, currentOrigin));
      return { requestId: randomUUID(), modelId: selectedModel, persona: "general",
        ...(typeof webChoice === "boolean" ? { searchEnabled: webChoice } : { webMode: webChoice }),
        history: { mode: "send", conversationId: conversation.id, branchId: conversation.activeBranchId,
          revision: conversation.revision, prompt } };
    }
    async function events(actor, body, currentOrigin = origin) {
      const response = await call(actor, "/api/chat", body, currentOrigin);
      const text = await response.text();
      assert.equal(response.status, 200, text);
      assert.match(response.headers.get("Content-Type"), /^text\/event-stream/);
      return text.trim().split("\n\n").map(frame => JSON.parse(frame.slice(6)));
    }
    const receipts = () => db(async database => (await database.prepare(
      "SELECT endpoint,state,http_status FROM ds_web_standalone_calls ORDER BY reserved_at,request_id",
    ).all()).results);
    const owner = await login("task14-web-owner", true);
    const second = await login("task14-web-other-staff", true);
    const guest = await login("task14-web-ordinary", false);
    const privacyActor = await login("task23-web-privacy", true);
    const { settings: initialProfile } = await data(call(privacyActor, "/api/memory"));
    const { settings: enabledProfile } = await data(call(privacyActor, "/api/memory/settings",
      { enabled: true, revision: initialProfile.revision }, origin, "PATCH"));
    assert.equal(enabledProfile.enabled, true);
    assert.deepEqual(await data(call(privacyActor, "/api/memory/chat", {
      text: "记住我喜欢" + privateProfileMarker + "。", roleRef: "general", conversationId: null,
    })), { status: "created" });
    const [profile] = (await data(call(privacyActor, "/api/memory"))).memories;
    assert.ok(profile.authorized && profile.userConfirmed);
    assert.equal(profile.visibility, "private");
    assert.equal(profile.contextUse, "source_role");
    const proCapability = async (actor, currentOrigin = origin) =>
      (await data(call(actor, "/api/chat/models", undefined, currentOrigin))).models
        .find(model => model.id === modelId).webCapability;
    const capability = await proCapability(owner);
    assert.deepEqual(capability.modes, ["search", "read"]);
    assert.deepEqual(capability.standaloneModes, ["read"]);
    assert.deepEqual((await proCapability(guest)).modes, []);
    const unsafe = await input(owner, "read", "Do not read https://example.com:8443/report");
    assert.equal((await data(call(owner, "/api/chat", unsafe), 400)).error, "WEB_READ_URL_UNSAFE");
    const unsafeAuto = await input(owner, true, "Do not route around https://example.com:8443/report");
    assert.equal((await data(call(owner, "/api/chat", unsafeAuto), 400)).error, "WEB_READ_URL_UNSAFE");
    assert.equal((await data(call(guest, "/api/chat", await input(guest, "read", "Read https://example.com/report")), 403)).error,
      "WEB_TOOLS_NOT_ALLOWED");
    const legacy = await input(owner, "off", "Chat with network off https://example.com/report");
    const noWeb = await events(owner, legacy);
    assert.equal(noWeb.find(event => event.type === "delta").text, "No web called");
    assert.ok(noWeb.every(event => event.type !== "web_tool" && event.type !== "web"));
    const { webMode: _oldMode, ...legacyWithoutMode } = legacy;
    assert.equal((await data(call(owner, "/api/chat", legacyWithoutMode))).duplicate, true);
    assert.equal((await data(call(owner, "/api/chat", { ...legacyWithoutMode, searchEnabled: false }), 409)).error,
      "IDEMPOTENCY_CONFLICT");
    function privateContextLimited(observed, expectedAnswer) {
      const meta = observed.findIndex(event => event.type === "meta");
      const status = observed.findIndex(event => event.type === "context_status" && event.privateContextLimited === true);
      const delta = observed.findIndex(event => event.type === "delta" && event.text === expectedAnswer);
      assert.ok(meta >= 0 && status > meta && delta > status, JSON.stringify(observed));
      assert.equal(observed.at(-1).type, "done");
      assert.ok(!JSON.stringify(observed).includes(privateProfileMarker));
    }
    const native = await events(privacyActor, await input(privacyActor, true, "Look up fixture news"));
    assert.equal(native.find(event => event.type === "web").evidence.sources[0].url, "https://example.org/news");
    privateContextLimited(native, "Native fixture search result");
    const nativeFlash = await events(privacyActor, await input(privacyActor, "search", "Look up fixture Flash news", origin, flashModelId));
    privateContextLimited(nativeFlash, "Native fixture Flash result");
    const nativeGemini = await events(privacyActor, await input(privacyActor, "read",
      "Read https://example.com/gemini-task23", origin, geminiModelId));
    privateContextLimited(nativeGemini, "Native fixture Gemini result");
    assert.deepEqual(await receipts(), []);

    const payload = await input(owner, false, "Read https://example.com/report");
    const fetched = await events(owner, payload);
    assert.deepEqual(fetched.filter(event => event.type === "web_tool").map(event => event.call.state), ["running", "completed"]);
    assert.ok(fetched.filter(event => event.type === "delta").map(event => event.text).join("").includes("CYGNET 27"));
    const web = fetched.find(event => event.type === "web").evidence;
    assert.deepEqual(web.sources, [{ url: "https://example.com/report", title: "Synthetic audited report", publishedAt: null, range: null }]);
    assert.deepEqual(web.billing, { category: "deepseek_standalone", status: "provider_reported", successfulRequests: 1 });
    assert.doesNotMatch(JSON.stringify(web), /Unique web finding|synthetic-task14-deepseek-standalone/);
    const again = await data(call(owner, "/api/chat", payload));
    assert.equal(again.duplicate, true);
    assert.deepEqual(await receipts(), [{ endpoint: "fetch", state: "charged", http_status: 200 }]);
    const path = "/api/history/" + payload.history.conversationId;
    const detail = await data(call(owner, path));
    assert.deepEqual(detail.messages.at(-1).attempts[0].web, web);
    assert.equal((await call(second, path)).status, 404);

    const refused = await events(owner, await input(owner, "read", "Read https://example.com/quota"));
    assert.equal(refused.at(-1).error, "PROVIDER_QUOTA");
    const redirect = await events(owner, await input(owner, "read", "Read https://example.com/redirect"));
    assert.equal(redirect.at(-1).error, "PROVIDER_REDIRECT");
    const blocked = await events(second, await input(second, "read", "Read https://example.com/report"));
    assert.equal(blocked.at(-1).error, "WEB_STANDALONE_BUDGET_REACHED");
    assert.ok(blocked.every(event => event.type !== "web_tool"));
    assert.deepEqual((await receipts()).sort((a, b) => a.http_status - b.http_status), [
      { endpoint: "fetch", state: "charged", http_status: 200 },
      { endpoint: "fetch", state: "no_charge", http_status: 302 },
      { endpoint: "fetch", state: "no_charge", http_status: 429 },
    ]);

    const alternate = await startPages(cleanup, folder, statePath, "local", url => ({
      ...bindings(url), DS_CHAT_WEB_STANDALONE_BUDGET_CALLS: "7", DS_CHAT_WEB_PRO_SEARCH: "standalone",
    }));
    identity.register(alternate);
    assert.deepEqual((await proCapability(privacyActor, alternate)).standaloneModes,
      ["search", "read"]);
    const beforePrivateSearch = await receipts();
    const privateSearch = await input(privacyActor, "search", "搜索我的私人邮箱 person@example.test", alternate);
    assert.equal((await data(call(privacyActor, "/api/chat", privateSearch, alternate), 400)).error, "WEB_PRIVATE_INPUT");
    assert.deepEqual(await receipts(), beforePrivateSearch);
    const explicit = await events(privacyActor,
      await input(privacyActor, "search", "Explicit alternative search", alternate), alternate);
    assert.ok(explicit.filter(event => event.type === "delta").map(event => event.text).join("").includes("VERIFIED 40"));
    assert.equal(explicit.at(-1).type, "done");
    assert.ok(!explicit.some(event => event.type === "context_status" && event.privateContextLimited));
    assert.ok(!JSON.stringify(explicit).includes(privateProfileMarker));
    assert.deepEqual(explicit.find(event => event.type === "web").evidence.sources.map(source => source.url),
      ["https://example.com/verified"]);
    assert.deepEqual((await receipts()).filter(row => row.endpoint === "search"),
      [{ endpoint: "search", state: "charged", http_status: 200 }]);
    const timeout = await events(second, await input(second, "read", "Read https://example.com/timeout", alternate), alternate);
    assert.equal(timeout.at(-1).error, "WEB_STANDALONE_TIMEOUT");
    const oversized = await events(second,
      await input(second, "read", "Read https://example.com/oversized", alternate), alternate);
    assert.equal(oversized.at(-1).error, "WEB_STANDALONE_INVALID_RESPONSE");
    assert.ok((await receipts()).some(row => row.state === "unconfirmed" && row.http_status === 200));
    const bothRequested = await events(second,
      await input(second, true, "Read https://example.com/report", alternate), alternate);
    assert.equal(bothRequested.find(event => event.type === "meta").webMode, "read");
    assert.ok(bothRequested.filter(event => event.type === "web_tool").every(event => event.call.tool === "read"));
    const charged = (await receipts()).filter(row => row.state === "charged");
    assert.equal(charged.filter(row => row.endpoint === "search").length, 1);
    assert.equal(charged.filter(row => row.endpoint === "fetch").length, 2);
    // Required public evidence needs capacity before the independently billed tool starts.
    await db(database => database.prepare("UPDATE ds_models SET input_token_limit=4000 WHERE id=?").bind(modelId).run());
    const beforeLowCap = await receipts();
    const limited = await input(privacyActor, "search", "Explicit alternative search", alternate);
    assert.equal((await data(call(privacyActor, "/api/chat", limited, alternate), 400)).error, "INPUT_LIMIT");
    assert.deepEqual(await receipts(), beforeLowCap);
    assert.deepEqual(await db(async database => (await database.prepare("PRAGMA foreign_key_check").all()).results), []);
  });
