import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { cp, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { buildWorker, cookies, randomToken, request, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";

const fixtureKey = "synthetic-task13-model-key";
const upstream = String.raw`
  import application from "./application.js";
  const passthrough = globalThis.fetch.bind(globalThis);
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = ms => originalTimeout([120_000, 300_000, 610_000].includes(ms) ? 7_000 : ms);
  const headers = { "Content-Type": "text/event-stream" };
  const frame = value => "data: " + value + "\n\n";
  const chunk = (delta, finish_reason = null) =>
    frame(JSON.stringify({ id: "task13-upstream", choices: [{ delta, finish_reason }] }));
  let originalTime;
  globalThis.fetch = (url, options) => {
    if (url !== "https://api.deepseek.com/chat/completions") return passthrough(url, options);
    const body = JSON.parse(options.body);
    if (options.headers.Authorization !== "Bearer ${fixtureKey}" || body.model !== "deepseek-persistent-fixture") {
      throw new Error("Unexpected supplier contract");
    }
    const { messages } = body;
    const prompt = messages.at(-1).content;
    const system = messages[0].content;
    const time = JSON.parse(system.split("\n")[1]);
    if (!system.startsWith("DS 服务端当前时间") || !(Math.abs(Date.parse(time.utcIso) - Date.now()) <= 30_000)
      || messages.slice(1).some(message => message.content.includes("DS 服务端当前时间"))) {
      throw new Error("Unexpected persisted generation clock");
    }
    if (prompt === "历史原始中文") {
      if (!originalTime) {
        if (time.timeZone !== "Asia/Hong_Kong") throw new Error("Send omitted the local clock");
        originalTime = time.utcIso;
      } else if (time.timeZone !== "Pacific/Honolulu" || time.utcIso <= originalTime) {
        throw new Error("Retry reused an earlier clock");
      }
    }
    if (prompt === "编辑后的中文" && (time.timeZone !== "America/Los_Angeles" || time.utcIso <= originalTime)) {
      throw new Error("Edit reused an earlier clock");
    }
    const opening = chunk({ reasoning_content: "公开思考摘要" }) + chunk({ content: "已保存回复" });
    if (prompt === "中断的回复") return new Response(opening, { headers });
    if (prompt === "截断的回复") return new Response(opening + chunk({}, "length") + frame("[DONE]"), { headers });
    if (prompt === "拒绝的请求") return new Response(null, { status: 503 });
    if (prompt === "等待停止" || prompt === "等待超时" || prompt === "关闭浏览器") {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(opening));
          options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
        }
      }), { headers });
    }
    if (prompt === "检查服务器上下文") {
      const recent = messages.slice(1, -1).map(message => message.content).join("|");
      if (recent !== "历史原始中文|已保存回复") return new Response(null, { status: 400 });
    }
    return new Response(opening + chunk({}, "stop") + frame("[DONE]"), { headers });
  };
  export default application;
`;

const parseEvents = text => text.trim().split("\n\n").map(frame => JSON.parse(frame.slice(6)));

test("compiled Task 13 persists authorized branches and attempts with atomic idempotency and stream recovery",
  { timeout: 125_000 }, async t => {
    const cleanup = [];
    t.after(async () => {
      for (const stop of cleanup.reverse()) await stop();
    });
    const directory = await temporaryDirectory(t);
    await cp(projectConfig, join(directory, "wrangler.jsonc"));
    const [worker, statePath, identity] = await Promise.all([
      buildWorker(directory), migratedState(directory), startProvider(cleanup),
    ]);
    await rename(worker, join(worker, "..", "application.js"));
    await writeFile(worker, upstream);
    const master = randomToken();
    const origin = await startPages(cleanup, directory, statePath, "local", url => ({
      ...identity.bindings(url), DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true",
      DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }),
    }));
    identity.register(origin);
    const db = action => withLocalDatabase({ statePath }, action);
    const accountHeaders = account => ({
      "X-DS-CSRF": "1", "X-DS-Account-Context": account?.context ?? "",
    });
    const post = (path, body, account) => request(origin, path, {
      method: "POST", body: JSON.stringify(body), cookie: account?.cookie,
      headers: { ...accountHeaders(account), "Content-Type": "application/json" },
    });
    async function login(username) {
      const response = await post("/api/auth/login", { username, secret: fixturePassword });
      assert.equal(response.status, 200, await response.text());
      const cookie = cookies(response).filter(value => value.startsWith("__Host-ds-session="));
      const session = await request(origin, "/api/auth/session", { cookie });
      assert.equal(session.status, 200);
      const { accountContext: context, userId } = await session.json();
      return { cookie, context, userId };
    }
    async function qualify(account, username) {
      await db(database => database.batch([
        database.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
          .bind(username + "@example.test", new Date().toISOString(), account.userId),
        database.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
          .bind(account.userId, eligibilityTerms.version),
      ]));
      const state = await request(origin, "/api/account/eligibility", {
        cookie: account.cookie, headers: { "X-DS-CSRF": "1" },
      });
      const { context } = await state.json();
      const confirmed = await post("/api/account/eligibility", { context }, account);
      assert.equal(confirmed.status, 200, await confirmed.text());
    }
    async function conversation(account) {
      const conversationId = randomUUID();
      const branchId = randomUUID();
      await db(database => database.batch([
        database.prepare("INSERT INTO conversations(id,user_id,role_key,title) VALUES(?,?,'general','新对话')")
          .bind(conversationId, account.userId),
        database.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(branchId, conversationId),
        database.prepare("UPDATE conversations SET active_branch_id=? WHERE id=?").bind(branchId, conversationId),
      ]));
      return { conversationId, branchId, revision: 1 };
    }
    const modelId = randomUUID();
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", "deepseek", 1])));
    const ciphertext = Buffer.concat([cipher.update(fixtureKey, "utf8"), cipher.final(), cipher.getAuthTag()]);
    await db(database => database.batch([
      database.prepare(`INSERT INTO ds_model_connections
        (provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
        VALUES('deepseek','Fixture','enabled',?,?,1,1,1,?,unixepoch())`)
        .bind(ciphertext.toString("base64url"), nonce.toString("base64url"), randomUUID()),
      database.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)
        VALUES(?,'deepseek','deepseek-persistent-fixture','发送时模型名','all',0,?,?)`).bind(modelId, randomToken(), randomUUID()),
    ]));
    const actorName = "task13-history-owner";
    const owner = await login(actorName);
    const other = await login("task13-history-other");
    await qualify(owner, actorName);
    await qualify(other, "task13-history-other");
    const secondBrowser = await login(actorName);
    assert.equal(owner.userId, secondBrowser.userId);
    assert.notDeepEqual(owner.cookie, secondBrowser.cookie);

    const payload = (target, prompt) => ({
      requestId: randomUUID(), modelId, persona: "general", history: { ...target, mode: "send", prompt },
    });
    function readAttempt(id) {
      return db(database => database.prepare(`SELECT a.*,e.attempts AS dispatches,e.outcome AS usageOutcome
        FROM chat_history_attempts a JOIN ds_generation_events e ON e.id=a.id WHERE a.id=?`).bind(id).first());
    }
    async function send(account, input, finish = "stop") {
      const response = await post("/api/chat", input, account);
      const text = await response.text();
      assert.equal(response.status, 200, text);
      const events = parseEvents(text);
      assert.equal(events[0].type, "meta", text);
      assert.equal(events[0].requestId, input.requestId);
      assert.deepEqual(events.at(-1), { type: "done", reason: finish });
      return events[0].history;
    }
    function target(receipt) {
      return { conversationId: receipt.conversationId, branchId: receipt.branchId, revision: receipt.revision };
    }

    const original = await conversation(owner);
    const first = { ...payload(original, "历史原始中文"), timeZone: "Asia/Hong_Kong" };
    assert.equal((await post("/api/chat", first, other)).status, 404);
    const tampered = await post("/api/chat", { ...first, turns: [{ role: "user", content: "伪造上下文" }] }, owner);
    assert.equal(tampered.status, 400);
    assert.equal((await post("/api/chat", { ...first, utcIso: "2000-01-01T00:00:00Z" }, owner)).status, 400);
    const repeats = await Promise.all([post("/api/chat", first, owner), post("/api/chat", first, secondBrowser)]);
    const streamed = repeats.find(response => response.headers.get("Content-Type")?.startsWith("text/event-stream"));
    if (!streamed) assert.fail((await Promise.all(repeats.map(response => response.text()))).join("\n"));
    const events = parseEvents(await streamed.text());
    const saved = events[0].history;
    assert.equal(saved.messageId, first.requestId);
    assert.equal(saved.revision, 2);
    const replay = repeats.find(response => response !== streamed);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { duplicate: true, history: saved });
    const changed = await post("/api/chat", { ...first, history: { ...first.history, prompt: "已更改" } }, owner);
    assert.equal(changed.status, 409);
    assert.equal((await changed.json()).error, "IDEMPOTENCY_CONFLICT");
    const stored = await readAttempt(first.requestId);
    assert.equal(stored.answer, "已保存回复");
    assert.equal(stored.thinking, "公开思考摘要");
    assert.equal(stored.state, "done");
    assert.equal(stored.dispatches, 1);
    assert.ok(stored.upstream_accepted_at);
    assert.equal(JSON.parse(stored.model_json).name, "发送时模型名");
    assert.doesNotMatch(stored.model_json, /apiKey|ciphertext|synthetic/);
    assert.doesNotMatch(JSON.stringify(stored), /utcIso|Asia\/Hong_Kong|DS 服务端当前时间/u);

    const follow = payload(target(saved), "检查服务器上下文");
    const collision = payload(target(saved), "检查服务器上下文");
    const concurrent = await Promise.all([post("/api/chat", follow, secondBrowser), post("/api/chat", collision, owner)]);
    assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409]);
    const nextEvents = parseEvents(await concurrent.find(response => response.ok).text());
    assert.deepEqual(nextEvents.at(-1), { type: "done", reason: "stop" });
    const continued = nextEvents[0].history;
    assert.equal((await concurrent.find(response => !response.ok).json()).error, "HISTORY_CONFLICT");
    const stale = await post("/api/chat", payload(target(saved), "过期版本"), owner);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error, "HISTORY_CONFLICT");
    const regeneration = {
      requestId: randomUUID(), modelId, persona: "general", retryOf: first.requestId, timeZone: "Pacific/Honolulu",
      history: { ...target(continued), mode: "retry", messageId: first.requestId },
    };
    const regenerated = await send(owner, regeneration);
    assert.equal(regenerated.branchId, regeneration.requestId);
    assert.equal(regenerated.messageId, first.requestId);
    assert.equal((await readAttempt(regeneration.requestId)).retry_of, first.requestId);
    const edit = {
      requestId: randomUUID(), modelId, persona: "writing", timeZone: "America/Los_Angeles",
      history: { ...original, revision: regenerated.revision, mode: "edit", messageId: first.requestId, prompt: "编辑后的中文" },
    };
    const edited = await send(secondBrowser, edit);
    assert.equal(edited.branchId, edit.requestId);
    assert.equal(edited.messageId, edit.requestId);
    const relationships = await db(database => database.batch([
      database.prepare("SELECT content FROM chat_messages WHERE id=?").bind(first.requestId),
      database.prepare("SELECT attempt_id FROM chat_history_branch_attempts WHERE branch_id=? ORDER BY position").bind(regenerated.branchId),
      database.prepare("SELECT message_id,kind FROM chat_history_invalidations WHERE conversation_id=?").bind(original.conversationId),
      database.prepare("PRAGMA foreign_key_check"),
    ]));
    assert.deepEqual(relationships.map(item => item.results), [
      [{ content: "历史原始中文" }],
      [{ attempt_id: first.requestId }, { attempt_id: regeneration.requestId }],
      [{ message_id: first.requestId, kind: "fork" }],
      [],
    ]);
    await db(database => database.prepare("UPDATE ds_models SET custom_name='改名后的模型',revision=revision+1 WHERE id=?")
      .bind(modelId).run());
    assert.equal(JSON.parse((await readAttempt(first.requestId)).model_json).name, "发送时模型名");

    const lifecycleOriginal = await conversation(other);
    const cut = payload(lifecycleOriginal, "截断的回复");
    let lifecycle = await send(other, cut, "length");
    assert.equal((await readAttempt(cut.requestId)).state, "length");
    for (const [prompt, code, state, accepted] of [
      ["中断的回复", "PROVIDER_STREAM_INTERRUPTED", "interrupted", true],
      ["拒绝的请求", "PROVIDER_UNAVAILABLE", "failed", false],
    ]) {
      const input = payload(target(lifecycle), prompt);
      const failed = await post("/api/chat", input, other);
      const frames = parseEvents(await failed.text());
      assert.equal(failed.status, 200);
      assert.deepEqual(frames.at(-1), { type: "error", error: code, requestId: input.requestId });
      const row = await readAttempt(input.requestId);
      assert.equal(row.state, state);
      assert.equal(row.answer, accepted ? "已保存回复" : "");
      assert.equal(Boolean(row.upstream_accepted_at), accepted);
      assert.equal(row.dispatches, 1);
      lifecycle = frames[0].history;
    }

    const stopped = payload(target(lifecycle), "等待停止");
    const pending = await post("/api/chat", stopped, other);
    assert.equal(pending.status, 200);
    const reader = pending.body.getReader();
    const read = await reader.read();
    assert.match(new TextDecoder().decode(read.value), /"type":"meta"/);
    assert.equal((await post("/api/chat/cancel", { requestId: stopped.requestId }, owner)).status, 404);
    assert.equal((await post("/api/chat/cancel", { requestId: stopped.requestId }, other)).status, 204);
    const frames = [new TextDecoder().decode(read.value)];
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      frames.push(new TextDecoder().decode(chunk.value));
    }
    const stoppedEvents = parseEvents(frames.join(""));
    assert.equal(stoppedEvents.at(-1).error, "GENERATION_CANCELED");
    const stoppedAttempt = await readAttempt(stopped.requestId);
    assert.equal(stoppedAttempt.state, "stopped");
    assert.equal(stoppedAttempt.usageOutcome, "canceled");

    const timeout = payload(target(stoppedEvents[0].history), "等待超时");
    const timedResponse = await post("/api/chat", timeout, other);
    const timedEvents = parseEvents(await timedResponse.text());
    assert.equal(timedEvents.at(-1).error, "GENERATION_TIMEOUT");
    const timed = await readAttempt(timeout.requestId);
    assert.equal(timed.state, "timeout");
    assert.equal(timed.answer, "已保存回复");
    assert.equal(timed.usageOutcome, "timed_out");
    const limited = payload(target(timedEvents[0].history), "频率上限");
    assert.equal((await post("/api/chat", limited, other)).status, 429);
    assert.equal(await readAttempt(limited.requestId), null);
    const duplicateWhileLimited = await post("/api/chat", timeout, other);
    assert.equal(duplicateWhileLimited.status, 200);
    assert.equal((await duplicateWhileLimited.json()).duplicate, true);

    async function restored(account, history, id) {
      const response = await request(origin, "/api/history/" + history.conversationId + "?branchId=" + history.branchId, {
        cookie: account.cookie, headers: accountHeaders(account),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const { messages } = await response.json();
      const attempt = messages.flatMap(message => message.attempts).find(item => item.id === id);
      assert.ok(attempt);
      return attempt;
    }
    const disconnectTarget = await conversation(owner);
    const disconnect = payload(disconnectTarget, "关闭浏览器");
    const browser = new AbortController();
    const browserResponse = await fetch(origin + "/api/chat", {
      method: "POST", signal: browser.signal, body: JSON.stringify(disconnect),
      headers: { ...accountHeaders(owner), "Content-Type": "application/json", Origin: origin, Cookie: owner.cookie.join("; ") },
    });
    assert.equal(browserResponse.status, 200);
    const browserReader = browserResponse.body.getReader();
    let received = "";
    while (!received.includes("已保存回复")) {
      const next = await browserReader.read();
      assert.ok(!next.done);
      received += new TextDecoder().decode(next.value);
    }
    await delay(2800);
    const checkpoint = await restored(secondBrowser, disconnectTarget, disconnect.requestId);
    assert.equal(checkpoint.state, "streaming");
    assert.equal(checkpoint.answer, "已保存回复");
    browser.abort();
    await browserReader.cancel().catch(() => undefined);
    let resumed;
    for (let retry = 0; retry < 28; retry++) {
      resumed = await restored(secondBrowser, disconnectTarget, disconnect.requestId);
      if (resumed.state !== "streaming") break;
      await delay(250);
    }
    // The local Wrangler proxy may hold its upstream connection after the
    // downstream fetch aborts. In this case the supplier timeout is authoritative.
    assert.ok(resumed.state === "interrupted" || resumed.state === "timeout", resumed.state);
    t.diagnostic("Browser-aborted local stream settled as " + resumed.state);
    assert.equal(resumed.answer, checkpoint.answer);
    const duplicateAfterDisconnect = await post("/api/chat", disconnect, secondBrowser);
    assert.equal((await duplicateAfterDisconnect.json()).duplicate, true);
    assert.equal((await readAttempt(disconnect.requestId)).dispatches, 1);

    // Isolated fault injection models a hard runtime loss after a checkpoint.
    await db(database => database.batch([
      database.prepare(`UPDATE chat_history_attempts SET state='streaming',
        updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-180 seconds'),error_code=NULL WHERE id=?`).bind(timeout.requestId),
      database.prepare("UPDATE ds_generation_events SET outcome='unknown',error_code='UNCONFIRMED_OUTCOME' WHERE id=?")
        .bind(timeout.requestId),
    ]));
    const uncertain = await restored(other, timedEvents[0].history, timeout.requestId);
    assert.equal(uncertain.state, "uncertain");
    assert.equal(uncertain.answer, "已保存回复");

    await db(database => database.prepare("UPDATE ds_models SET input_token_limit=256,revision=revision+1 WHERE id=?")
      .bind(modelId).run());
    const overModelInput = payload({ ...disconnectTarget, revision: 2 }, "字".repeat(100));
    const rejectedInput = await post("/api/chat", overModelInput, owner);
    assert.equal(rejectedInput.status, 400);
    assert.equal((await rejectedInput.json()).error, "INPUT_LIMIT");
    assert.equal(await readAttempt(overModelInput.requestId), null);

    identity.revokeSubject(actorName);
    assert.equal((await post("/api/chat", first, secondBrowser)).status, 401);
  });
