import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { cp, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// Keep the native workflow unchanged. The existing Task 15 entry runs the
// isolated unified suite as part of the same contract regression.
import "./task15-unified-generation.test.mjs";
import "./task15-admin-tool-self-test.test.mjs";
import "../db/task15-unified-attachments.test.mjs";
import "../db/task15-unified-web.test.mjs";
import "../db/task15-tool-charging.test.mjs";
import "../db/task15-funded-wallet.test.mjs";
import "../billing/ds-price-catalog.test.mjs";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { buildWorker, cookies, randomToken, request, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { openLocalDatabase, projectConfig } from "../db/local.mjs";
import { migratedFixtureState, temporaryDirectory } from "../db/test-database.mjs";
import { deepSeekFixtureAnswer, deepSeekFixtureKey, deepSeekFixtureSignature, deepSeekFixtureUrl } from "./task15-deepseek-fixture.mjs";
import { geminiContextCheck, geminiFixtureAnswer, geminiFixtureKey, geminiFixtureModel, geminiUnexpectedSearch } from "./task15-gemini-fixture.mjs";

const fixtureModule = fileURLToPath(new URL("./task15-deepseek-fixture.mjs", import.meta.url));
const geminiModule = fileURLToPath(new URL("./task15-gemini-fixture.mjs", import.meta.url));
const wrapper = `
  import application from "./application.js";
  import { deepSeekFilesEndpoint, task15DeepSeekFilesResponse, task15DeepSeekResponse } from "./task15-deepseek-fixture.mjs";
  import { geminiFixtureEndpoint, task15GeminiResponse } from "./task15-gemini-fixture.mjs";
  const network = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (url, init) => {
    if (url === "https://api.deepseek.com/chat/completions") return task15DeepSeekResponse(init);
    if (url === deepSeekFilesEndpoint || url.startsWith(deepSeekFilesEndpoint + "/")) return task15DeepSeekFilesResponse(url, init);
    if (url === geminiFixtureEndpoint) return task15GeminiResponse(init);
    if (new URL(url.toString()).hostname === "127.0.0.1") return network(url, init);
    throw new Error("Unexpected fixture network request");
  };
  export default application;
`;
const parseEvents = text => text.trim().split("\n\n").map(frame => JSON.parse(frame.slice(6)));
const target = ({ conversationId, branchId, revision }) => ({ conversationId, branchId, revision });

test("Task 15 compiled Pages stores real synthetic tool evidence per attempt and enforces ownership and tool permissions",
  { timeout: process.platform === "win32" ? 150_000 : 90_000 }, async t => {
    const cleanup = [];
    t.after(async () => {
      const errors = [];
      for (const stop of cleanup.reverse()) {
        try { await stop(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Native tools fixture cleanup failed");
    });
    const directory = await temporaryDirectory(t);
    await cp(projectConfig, join(directory, "wrangler.jsonc"));
    const [worker, statePath, identity] = await Promise.all([
      buildWorker(directory), migratedFixtureState(directory), startProvider(cleanup),
    ]);
    await rename(worker, join(dirname(worker), "application.js"));
    await cp(fixtureModule, join(dirname(worker), "task15-deepseek-fixture.mjs"));
    await cp(geminiModule, join(dirname(worker), "task15-gemini-fixture.mjs"));
    await writeFile(worker, wrapper);
    const master = randomToken();
    const origin = await startPages(cleanup, directory, statePath, "local", url => ({
      ...identity.bindings(url), DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true",
      DS_CHAT_WEB_TOOLS_ENABLED: "true", DS_CHAT_WEB_MODELS: "deepseek-flash,gemini-3.1-flash-lite",
      DS_CHAT_FILES_ENABLED: "true", DS_CHAT_FILE_MODELS: "deepseek-flash",
      DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }),
    }));
    identity.register(origin);
    const { database, dispose } = await openLocalDatabase({ statePath });
    cleanup.push(dispose);
    const db = async action => action(database);
    function call(account, path, method = "GET", body) {
      return request(origin, path, {
        method, body: body === undefined ? undefined : JSON.stringify(body), cookie: account?.cookie,
        headers: {
          Origin: origin, "X-DS-CSRF": "1", "Content-Type": "application/json",
          ...(account ? { "X-DS-Account-Context": account.context } : {}),
        },
      });
    }
    async function login(username) {
      const response = await call(null, "/api/auth/login", "POST", { username, secret: fixturePassword });
      assert.equal(response.status, 200, await response.text());
      const cookie = cookies(response).filter(value => value.startsWith("__Host-ds-session="));
      const session = await request(origin, "/api/auth/session", { cookie });
      assert.equal(session.status, 200);
      const { accountContext: context, userId } = await session.json();
      return { cookie, context, userId };
    }
    async function qualify(account, name) {
      await db(database => database.batch([
        database.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
          .bind(name + "@example.test", new Date().toISOString(), account.userId),
        database.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
          .bind(account.userId, eligibilityTerms.version),
      ]));
      const eligibility = await (await call(account, "/api/account/eligibility")).json();
      const response = await call(account, "/api/account/eligibility", "POST", { context: eligibility.context });
      assert.equal(response.status, 200, await response.text());
    }
    async function conversation(account) {
      const response = await call(account, "/api/history", "POST", { id: randomUUID(), roleKey: "general" });
      assert.equal(response.status, 200, await response.clone().text());
      const { conversation } = await response.json();
      return { conversationId: conversation.id, branchId: conversation.activeBranchId, revision: conversation.revision };
    }
    const modelId = randomUUID();
    const googleId = randomUUID();
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", "deepseek", 1])));
    const ciphertext = Buffer.concat([cipher.update(deepSeekFixtureKey, "utf8"), cipher.final(), cipher.getAuthTag()]);
    const googleNonce = randomBytes(12);
    const googleCipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), googleNonce);
    googleCipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", "google", 1])));
    const googleCiphertext = Buffer.concat([googleCipher.update(geminiFixtureKey, "utf8"), googleCipher.final(), googleCipher.getAuthTag()]);
    const ownerName = "task15-operator";
    const owner = await login(ownerName);
    const other = await login("task15-other");
    await qualify(owner, ownerName);
    await qualify(other, "task15-other");
    const second = await login(ownerName);
    assert.equal(second.userId, owner.userId);
    assert.notDeepEqual(second.cookie, owner.cookie);
    await db(database => database.batch([
      database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(owner.userId),
      database.prepare(`INSERT INTO ds_model_connections
        (provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
        VALUES('deepseek','Fixture','enabled',?,?,1,1,1,?,unixepoch())`)
        .bind(ciphertext.toString("base64url"), nonce.toString("base64url"), randomUUID()),
      database.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)
        VALUES(?,'deepseek','deepseek-flash','隔离合成模型','all',0,?,?)`).bind(modelId, randomToken(), randomUUID()),
      database.prepare(`INSERT INTO ds_model_connections
        (provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
        VALUES('google','Fixture','enabled',?,?,1,1,1,?,unixepoch())`)
        .bind(googleCiphertext.toString("base64url"), googleNonce.toString("base64url"), randomUUID()),
      database.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)
        VALUES(?,'google',?,'Gemini 隔离合成模型','admins',0,?,?)`).bind(googleId, geminiFixtureModel, randomToken(), randomUUID()),
    ]));
    const { models } = await (await call(owner, "/api/chat/models")).json();
    const model = models.find(item => item.id === modelId);
    const gemini = models.find(item => item.id === googleId);
    assert.equal(model.webCapability.status, "supported");
    assert.equal(model.fileCapability.status, "supported");
    assert.deepEqual(model.webCapability.modes, ["search", "read", "search_and_read"]);
    assert.deepEqual(gemini.webCapability.modes, ["read"]);
    const { models: ordinaryModels } = await (await call(other, "/api/chat/models")).json();
    assert.deepEqual(ordinaryModels.map(item => item.id), [modelId]);
    const [otherModel] = ordinaryModels;
    assert.equal(otherModel.webCapability.status, "unavailable");
    assert.equal(otherModel.fileCapability.status, "unavailable");
    assert.deepEqual(otherModel.webCapability.modes, []);
    const original = await conversation(owner);
    const someoneElse = await conversation(other);
    const generation = (base, prompt, webMode = "search", thinking = "off") => ({
      requestId: randomUUID(), modelId, persona: "general", webMode,
      thinking: { choice: thinking, version: model.thinkingCapability.version },
      history: { ...base, mode: "send", prompt },
    });
    async function reject(account, input, status, code) {
      const response = await call(account, "/api/chat", "POST", input);
      const body = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      assert.equal(body.error, code);
      assert.equal(await db(database => database.prepare("SELECT 1 FROM ds_generation_events WHERE id=?").bind(input.requestId).first()), null);
    }
    await reject(other, generation(someoneElse, "联网"), 403, "WEB_TOOLS_NOT_ALLOWED");
    await reject(owner, generation(original, "读链接", "read"), 400, "WEB_READ_URL_REQUIRED");
    await reject(owner, generation(original, "混合链接 " + deepSeekFixtureUrl + " http://127.1/admin", "read"), 400, "WEB_READ_URL_UNSAFE");
    await reject(owner, generation(original, "读 file:///etc/example", "search_and_read"), 400, "WEB_READ_URL_UNSAFE");
    await reject(owner, { ...generation(original, "客户端伪造"), webMode: true }, 400, "INVALID_REQUEST");
    const google = (base, webMode, prompt = deepSeekFixtureUrl) => ({
      ...generation(base, prompt, webMode, "low"), modelId: googleId,
      thinking: { choice: "low", version: gemini.thinkingCapability.version },
    });
    await reject(other, google(someoneElse, "read"), 403, "MODEL_UNAVAILABLE");
    await reject(owner, google(original, "search"), 400, "WEB_TOOLS_UNSUPPORTED");
    function fileRoute(conversationId, id) {
      return "/api/chat/files" + (id ? "/" + id : "") + "?conversationId=" + conversationId;
    }
    function upload(account, conversationId, id, name, bytes, type) {
      const form = new FormData();
      form.set("id", id);
      form.set("modelId", modelId);
      form.set("file", new Blob([bytes], { type }), name);
      return request(origin, fileRoute(conversationId), {
        method: "POST", body: form, cookie: account.cookie, headers: { "X-DS-Account-Context": account.context },
      });
    }
    const unauthorizedUpload = await upload(other, someoneElse.conversationId, randomUUID(), "普通.txt", "未授权", "text/plain");
    assert.equal(unauthorizedUpload.status, 403);
    assert.equal((await unauthorizedUpload.json()).error, "FILE_DISABLED");

    async function stream(account, input) {
      const response = await call(account, "/api/chat", "POST", input);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.ok(response.headers.get("content-type").includes("text/event-stream"));
      assert.ok(!body.includes(deepSeekFixtureSignature) && !body.includes("FIXTURE_PRIVATE_ERROR"));
      assert.ok(!body.includes("file-api-synthetic-"));
      const events = parseEvents(body);
      assert.equal(events[0].type, "meta");
      return { events, saved: events[0].history, evidence: events.find(event => event.type === "web")?.evidence };
    }
    const requestBody = { ...generation(original, "测试思考关闭 " + deepSeekFixtureUrl),
      webMode: undefined, searchEnabled: true };
    const first = await stream(owner, requestBody);
    assert.equal(first.events[0].webMode, "search_and_read");
    assert.equal(first.events.at(-2).type, "web");
    assert.deepEqual(first.events.at(-1), { type: "done", reason: "stop" });
    assert.deepEqual(first.events.filter(event => event.type === "web_tool").map(event => event.call.state),
      ["running", "completed", "running", "completed"]);
    assert.deepEqual(first.evidence.usage, { search: 1, fetch: 1, imageSearch: 0 });
    assert.deepEqual(first.evidence.billing, { category: "deepseek_native", status: "included_in_tokens" });
    assert.deepEqual(first.evidence.sources[0].range, { start: 0, end: 7 });
    assert.equal(Array.from(deepSeekFixtureAnswer).slice(0, 7).join(""), "武汉😊今天下雨");
    const usage = () => db(database => database.prepare(`SELECT attempts,outcome,input_tokens,output_tokens,thinking_tokens
      FROM ds_generation_events WHERE id=?`).bind(requestBody.requestId).first());
    assert.deepEqual(await usage(), { attempts: 1, outcome: "completed", input_tokens: 40, output_tokens: 50, thinking_tokens: 12 });

    const duplicate = await call(second, "/api/chat", "POST", requestBody);
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).duplicate, true);
    const conflict = await call(second, "/api/chat", "POST", { ...requestBody, searchEnabled: false });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, "IDEMPOTENCY_CONFLICT");
    assert.equal((await usage()).attempts, 1);

    const readHistory = "/api/history/" + original.conversationId;
    const viewed = await call(second, readHistory);
    const historyText = await viewed.text();
    assert.ok(!historyText.includes(deepSeekFixtureSignature));
    const loaded = JSON.parse(historyText).messages[0].attempts[0];
    assert.equal(loaded.id, requestBody.requestId);
    assert.equal(loaded.answer, deepSeekFixtureAnswer);
    assert.deepEqual(loaded.web, first.evidence);
    assert.equal((await call(other, readHistory)).status, 404);
    assert.equal((await call(other, readHistory + "/export?format=json")).status, 404);

    const next = await stream(second, { ...generation(target(first.saved), "测试私有重放 " + deepSeekFixtureUrl, "read", "low"),
      webMode: undefined, searchEnabled: false });
    assert.equal(next.events[0].webMode, "read");
    assert.deepEqual(next.evidence.usage, { search: 0, fetch: 1, imageSearch: 0 });
    const editedInput = generation(target(next.saved), "不触发工具", "search");
    editedInput.history.mode = "edit";
    editedInput.history.messageId = first.saved.messageId;
    const edited = await stream(owner, editedInput);
    assert.notEqual(edited.saved.branchId, first.saved.branchId);
    assert.deepEqual(edited.evidence.calls, []);
    assert.deepEqual(edited.evidence.sources, []);
    assert.deepEqual(edited.evidence.usage, { search: 0, fetch: 0, imageSearch: 0 });
    const retried = generation(target(edited.saved), "未发送重试正文", "off");
    retried.history.mode = "retry";
    retried.history.messageId = edited.saved.messageId;
    delete retried.history.prompt;
    retried.retryOf = editedInput.requestId;
    const retry = await stream(second, retried);
    assert.equal(retry.evidence, undefined);
    assert.deepEqual(retry.events.at(-1), { type: "done", reason: "stop" });

    const failedInput = generation(target(retry.saved), "中途错误");
    const failed = await stream(owner, failedInput);
    assert.equal(failed.events.at(-1).type, "error");
    assert.equal(failed.evidence.complete, false);
    assert.deepEqual(failed.evidence.sources, []);
    assert.equal(failed.evidence.usage.search, 1);

    const json = await (await call(second, readHistory + "/export?format=json")).text();
    const markdown = await (await call(second, readHistory + "/export?format=markdown")).text();
    assert.equal(JSON.parse(json).schema_version, 1);
    for (const exportText of [json, markdown]) {
      assert.ok(exportText.includes(deepSeekFixtureUrl));
      assert.ok(exportText.includes("武汉😊今天下雨"));
      assert.ok(exportText.includes(requestBody.requestId));
      assert.ok(!exportText.includes(deepSeekFixtureSignature));
    }
    const { conversation: current } = await (await call(second, readHistory)).json();
    const deleted = await call(second, readHistory, "PATCH", { revision: current.revision, action: "delete" });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    const trash = (await deleted.json()).conversation;
    const purged = await call(second, readHistory, "PATCH", { revision: trash.revision, action: "purge" });
    assert.equal(purged.status, 204, await purged.text());
    assert.equal((await call(second, readHistory + "/export?format=json")).status, 404);
    assert.equal((await usage()).attempts, 1);
    assert.equal(await db(database => database.prepare("SELECT count(*) AS total FROM chat_history_web_evidence")
      .first("total")), 0);
    assert.equal(await db(database => database.prepare("SELECT count(*) AS total FROM chat_history_web_replay")
      .first("total")), 0);
    await db(database => database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(other.userId).run());
    const urlContext = await stream(other, google(someoneElse, "read"));
    assert.deepEqual(urlContext.events.at(-1), { type: "done", reason: "stop" });
    assert.equal(urlContext.evidence.usage.toolInputTokens, 22);
    assert.equal(urlContext.evidence.calls[0].state, "completed");
    assert.equal(urlContext.evidence.sources[0].url, deepSeekFixtureUrl);
    assert.equal(urlContext.evidence.sources[0].range, null);
    assert.deepEqual(urlContext.evidence.billing, { category: "gemini_url_context", status: "included_in_tokens" });
    const geminiHistory = "/api/history/" + someoneElse.conversationId;
    const blockedInput = google(target(urlContext.saved), "read", geminiUnexpectedSearch.prompt + " " + deepSeekFixtureUrl);
    const blockedSearch = await stream(other, blockedInput);
    assert.deepEqual(blockedSearch.events.map(event => event.type), ["meta", "web_tool", "web", "error"]);
    assert.deepEqual(blockedSearch.events.at(-1), {
      type: "error", requestId: blockedInput.requestId, error: "GEMINI_GROUNDING_UNVERIFIED",
    });
    assert.deepEqual(blockedSearch.evidence.anomalies, ["GEMINI_SEARCH_METADATA_UNREQUESTED"]);
    assert.equal(blockedSearch.evidence.complete, false);
    assert.deepEqual(blockedSearch.evidence.sources, []);
    assert.equal(blockedSearch.evidence.usage.toolInputTokens, 22);
    assert.deepEqual(await db(database => database.prepare(`SELECT a.state,a.answer,a.thinking,g.attempts,g.error_code AS code
      FROM chat_history_attempts a JOIN ds_generation_events g ON g.id=a.id WHERE a.id=?`)
      .bind(blockedInput.requestId).first()), {
      state: "failed", answer: "", thinking: "", attempts: 1, code: "GEMINI_GROUNDING_UNVERIFIED",
    });

    const otherBrowser = await login("task15-other");
    assert.equal(otherBrowser.userId, other.userId);
    assert.notDeepEqual(otherBrowser.cookie, other.cookie);
    const secondTurn = await stream(otherBrowser,
      google(target(blockedSearch.saved), "read", geminiContextCheck.prompt + " " + deepSeekFixtureUrl));
    assert.deepEqual(secondTurn.events.at(-1), { type: "done", reason: "stop" });
    assert.equal(secondTurn.events.filter(event => event.type === "delta" && event.channel === "answer")
      .map(event => event.text).join(""), geminiContextCheck.answer);

    const detail = await (await call(otherBrowser, geminiHistory)).text();
    const historyAttempts = JSON.parse(detail).messages.flatMap(message => message.attempts);
    assert.equal(historyAttempts.find(attempt => attempt.id === blockedInput.requestId)?.answer, "");
    assert.ok(historyAttempts.some(attempt => attempt.answer === geminiFixtureAnswer));
    const geminiJson = await (await call(otherBrowser, geminiHistory + "/export?format=json")).text();
    const exportedBlocked = JSON.parse(geminiJson).attempts.find(attempt => attempt.id === blockedInput.requestId);
    assert.equal(exportedBlocked?.answer, "");
    assert.deepEqual(exportedBlocked?.web.sources, []);
    const geminiMarkdown = await (await call(otherBrowser, geminiHistory + "/export?format=markdown")).text();
    assert.match(geminiMarkdown, /工具输入 Token 22/);
    assert.match(geminiMarkdown, /GEMINI_GROUNDING_UNVERIFIED/);
    const { prompt: _prompt, ...restricted } = geminiUnexpectedSearch;
    for (const surface of [JSON.stringify(blockedSearch.events), detail, geminiJson, geminiMarkdown]) {
      for (const value of Object.values(restricted)) assert.ok(!surface.includes(value));
    }

    const filesCase = await conversation(other);
    const fileConversationId = filesCase.conversationId;
    const textId = randomUUID();
    const pdfId = randomUUID();
    const textFile = () => upload(other, fileConversationId, textId, "合成笔记.txt", "中文资料 " + deepSeekFixtureUrl, "text/plain");
    const pdf = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
    const invalid = await upload(other, fileConversationId, randomUUID(), "伪造.pdf", "plain content", "application/pdf");
    assert.equal(invalid.status, 415);
    assert.equal((await invalid.json()).error, "FILE_FORMAT_UNSUPPORTED");
    const textUpload = await textFile();
    const textData = await textUpload.json();
    assert.equal(textUpload.status, 200, JSON.stringify(textData));
    assert.equal(textData.file.status, "ready");
    assert.equal(textData.file.billingStatus, "not_separately_billed");
    assert.equal((await (await textFile()).json()).duplicate, true);
    const pdfUpload = await upload(other, fileConversationId, pdfId, "合成报告.pdf", pdf, "application/pdf");
    const pdfData = await pdfUpload.json();
    assert.equal(pdfUpload.status, 200, JSON.stringify(pdfData));
    assert.equal(pdfData.file.billingStatus, "parse_usage_unconfirmed");
    assert.equal((await call(owner, fileRoute(fileConversationId))).status, 404);
    await reject(owner, { ...generation(await conversation(owner), "越权附件", "off"), attachmentIds: [textId] },
      409, "FILE_UNAVAILABLE");

    const fileMessage = { ...generation(filesCase, "分析合成附件", "off"), webMode: undefined,
      searchEnabled: false, attachmentIds: [textId, pdfId] };
    const fileAnswer = await stream(other, fileMessage);
    assert.equal(fileAnswer.events.at(-1).type, "done");
    assert.equal(fileAnswer.events[0].webMode, undefined);
    assert.equal(fileAnswer.evidence, undefined);
    assert.deepEqual(fileAnswer.events[0].files.map(file => file.id), [textId, pdfId]);
    const fileHistory = "/api/history/" + fileConversationId;
    const metadata = await (await call(other, fileHistory)).text();
    assert.ok(!metadata.includes("file-api-synthetic-"));
    assert.deepEqual(JSON.parse(metadata).messages[0].attempts[0].files.map(file => file.id), [textId, pdfId]);
    for (const format of ["json", "markdown"]) {
      const exportText = await (await call(other, fileHistory + "/export?format=" + format)).text();
      assert.match(exportText, /合成笔记|合成报告/);
      assert.ok(!exportText.includes("file-api-synthetic-"));
    }
    const removed = await call(other, fileRoute(fileConversationId, textId), "DELETE");
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.equal((await removed.json()).file.status, "deleted");
    const deletedFileAttempt = { ...generation(target(fileAnswer.saved), "已删除附件", "off"), attachmentIds: [textId] };
    await reject(other, deletedFileAttempt, 409, "FILE_UNAVAILABLE");
    const trashedFiles = await call(other, fileHistory, "PATCH", { revision: fileAnswer.saved.revision, action: "delete" });
    assert.equal(trashedFiles.status, 200, await trashedFiles.clone().text());
    const purgedFiles = await call(other, fileHistory, "PATCH", { revision: (await trashedFiles.json()).conversation.revision, action: "purge" });
    assert.equal(purgedFiles.status, 204, await purgedFiles.text());
    assert.equal(await db(database => database.prepare("SELECT count(*) AS n FROM chat_history_files WHERE conversation_id=?")
      .bind(fileConversationId).first("n")), 0);
    assert.deepEqual(await db(database => database.prepare("PRAGMA foreign_key_check").all()).then(result => result.results), []);
  });
