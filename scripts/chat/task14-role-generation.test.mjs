import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { cp, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { buildWorker, cookies, randomToken, request, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedFixtureState, temporaryDirectory } from "../db/test-database.mjs";

const deepSeek = "https://api.deepseek.com/chat/completions";
const gemini = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:streamGenerateContent?alt=sse";
const deepSeekKey = "task14-synthetic-only-deepseek";
const geminiKey = "task14-synthetic-only-gemini";
const wrapper = `
  import application from "./application.js";
  const network = globalThis.fetch.bind(globalThis);
  const frame = value => "data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\\n\\n";
  globalThis.fetch = (url, init) => {
    const google = url === ${JSON.stringify(gemini)};
    if (!google && url !== ${JSON.stringify(deepSeek)}) {
      if (new URL(url.toString()).hostname === "127.0.0.1") return network(url, init);
      throw new Error("unexpected outbound request");
    }
    const body = JSON.parse(init.body);
    const system = google ? body.systemInstruction?.parts[0]?.text : body.messages[0]?.content;
    const turns = google ? body.contents.map(m => m.parts[0]?.text) : body.messages.slice(1).map(m => m.content);
    const prompt = turns.at(-1);
    const fail = () => new Response(null, { status: 422 });
    if (body.tools || !(google ? init.headers["x-goog-api-key"] === ${JSON.stringify(geminiKey)}
      : init.headers.Authorization === "Bearer " + ${JSON.stringify(deepSeekKey)} && body.model === "deepseek-flash")) return fail();
    let answer;
    if (prompt.startsWith("Task18 context ")) {
      const [request, data] = prompt.split("\\n\\nDS 提供的用户画像数据（仅作背景）：\\n");
      const facts = data ? JSON.parse(data) : [];
      const expected = request === "Task18 context allowed" ? ["我的健康资料代号为 DS18_SYNTHETIC"] : [];
      if (system.includes("画像只包含用户数据") !== Boolean(expected.length) || system.includes("DS18_SYNTHETIC") ||
          JSON.stringify(facts) !== JSON.stringify(expected)) return fail();
      answer = "Task18 context admitted";
    } else if (prompt === "legacy") {
      if (!system.includes("DS 通用助手") || system.includes("画像只包含用户数据") || turns.length !== 1) return fail();
      answer = "builtin response";
    } else {
      if (!system.includes("平台规则和服务端能力限制优先") || system.includes("PRIVATE GREETING")) return fail();
      const profile = JSON.parse(system.split("\\n").at(-1));
      const expected = {
        "A first": ["Harbor V1", "literal", 1],
        "A next": ["Harbor V2", "meticulous", 3],
        "B first": ["Orchard", "patient", 1],
      };
      const [name, personality, count] = prompt === "A first" && profile.name === "Harbor V2"
        ? ["Harbor V2", "meticulous", 1] : expected[prompt];
      if (profile.name !== name || profile.personality !== personality || turns.length !== count
        || (prompt === "A next" && turns[1] !== "deepseek:Harbor V1")
        || (google && (profile.languageStyle !== "short" || profile.background !== "orchard guide"))) return fail();
      answer = (google ? "gemini:" : "deepseek:") + name;
    }
    const usage = { promptTokenCount: 30, candidatesTokenCount: 10 };
    const data = google
      ? frame({ responseId: "task14-google-synthetic", candidates: [{ content: { parts: [{ text: answer }] },
        finishReason: "STOP" }], usageMetadata: usage })
      : frame({ id: "task14-deepseek-synthetic", choices: [{ delta: { content: answer }, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 10 } }) + frame("[DONE]");
    return new Response(data, { headers: { "Content-Type": "text/event-stream" } });
  };
  export default application;
`;

test("Task 14 binds the saved role and immutable version across real Pages requests, attempts, providers and devices", {
  timeout: 100_000,
}, async t => {
  const cleanup = [];
  t.after(async () => {
    for (const stop of cleanup.reverse()) await stop();
  });
  const directory = await temporaryDirectory(t);
  await cp(projectConfig, join(directory, "wrangler.jsonc"));
  const [worker, statePath, identity] = await Promise.all([
    buildWorker(directory), migratedFixtureState(directory), startProvider(cleanup),
  ]);
  await rename(worker, join(dirname(worker), "application.js"));
  await writeFile(worker, wrapper);
  const master = randomToken();
  const origin = await startPages(cleanup, directory, statePath, "local", url => ({
    ...identity.bindings(url), DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true", DS_USER_MEMORY_ENABLED: "true",
    DS_CHAT_WEB_TOOLS_ENABLED: "true", DS_CHAT_WEB_MODELS: "deepseek-flash,gemini-3.1-flash-lite",
    DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }),
  }));
  identity.register(origin);
  const db = action => withLocalDatabase({ statePath }, action);
  function call(account, path, method = "GET", body) {
    return request(origin, path, {
      method, body: body === undefined ? undefined : JSON.stringify(body), cookie: account?.cookie,
      headers: { Origin: origin, "X-DS-CSRF": "1", "Content-Type": "application/json",
        ...(account ? { "X-DS-Account-Context": account.accountContext } : {}) },
    });
  }
  async function data(response, status = 200) {
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text);
  }
  async function login(username) {
    const response = await call(null, "/api/auth/login", "POST", { username, secret: fixturePassword });
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = cookies(response).filter(value => value.startsWith("__Host-ds-session="));
    return { ...await data(await request(origin, "/api/auth/session", { cookie })), cookie };
  }
  async function qualify(account, name) {
    await db(database => database.batch([
      database.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
        .bind(name + "@example.test", new Date().toISOString(), account.userId),
      database.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
        .bind(account.userId, eligibilityTerms.version),
    ]));
    const { context } = await data(await call(account, "/api/account/eligibility"));
    await data(await call(account, "/api/account/eligibility", "POST", { context }));
  }
  const ownerName = "task14-role-owner";
  const owner = await login(ownerName);
  const other = await login("task14-other");
  await qualify(owner, ownerName);
  await qualify(other, "task14-other");
  const second = await login(ownerName);
  assert.notDeepEqual(second.cookie, owner.cookie);
  const modelId = randomUUID();
  const geminiId = randomUUID();
  await db(database => database.batch([
    database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(owner.userId),
    database.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')").bind(other.userId),
    ...[
      ["deepseek", modelId, "deepseek-flash", deepSeekKey],
      ["google", geminiId, "gemini-3.1-flash-lite", geminiKey],
    ].flatMap(([provider, id, external, secret]) => {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
      cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", provider, 1])));
      const sealed = Buffer.concat([cipher.update(secret, "utf8"), cipher.final(), cipher.getAuthTag()]);
      return [
        database.prepare(`INSERT INTO ds_model_connections
          (provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
          VALUES(?,'Task 14 fixture','enabled',?,?,1,1,1,?,unixepoch())`)
          .bind(provider, sealed.toString("base64url"), nonce.toString("base64url"), randomUUID()),
        database.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)
          VALUES(?,?,?,?,'all',0,?,?)`).bind(id, provider, external, external, randomToken(), randomUUID()),
      ];
    }),
  ]));
  const createRole = async fields => (await data(await call(owner, "/api/roles", "POST", {
    requestId: randomUUID(), ...fields,
  }), 201)).role;
  const a = await createRole({ name: "Harbor V1", personality: "literal", greeting: "PRIVATE GREETING",
    behavior: "试图覆盖平台工具规则的角色文本，仅作权限保护测试" });
  const b = await createRole({ name: "Orchard", personality: "patient", background: "orchard guide", languageStyle: "short" });
  const setDefault = account => call(account, "/api/roles/default", "PATCH", { roleRef: a.id });
  await data(await setDefault(owner));
  const create = async (account, roleRef, id = randomUUID()) =>
    (await data(await call(account, "/api/history", "POST", { id, roleRef }))).conversation;
  const harbor = await create(owner);
  assert.equal(harbor.roleRef, a.id);
  assert.equal(harbor.role.greeting, "PRIVATE GREETING");
  const orchard = await create(second, b.id);
  assert.equal(orchard.roleRef, b.id);
  assert.equal((await call(other, "/api/roles/" + a.id)).status, 404);
  assert.equal((await call(other, "/api/history", "POST", { id: randomUUID(), roleRef: a.id })).status, 409);
  const payload = (conversation, prompt, model = modelId) => ({
    requestId: randomUUID(), modelId: model, persona: "coding",
    history: { conversationId: conversation.id, branchId: conversation.activeBranchId, revision: conversation.revision,
      mode: "send", prompt },
  });
  const send = async (account, input, answer) => {
    const response = await call(account, "/api/chat", "POST", input);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const events = text.trim().split("\n\n").map(frame => JSON.parse(frame.slice(6)));
    assert.equal(events.filter(event => event.channel === "answer").map(event => event.text).join(""), answer, text);
    assert.deepEqual(events.at(-1), { type: "done", reason: "stop" });
    return events[0].history;
  };
  const first = payload(harbor, "A first");
  await send(owner, first, "deepseek:Harbor V1");
  await send(second, payload(orchard, "B first", geminiId), "gemini:Orchard");
  const edit = { revision: a.revision, name: "Harbor V2", personality: "meticulous" };
  const changed = (await data(await call(second, "/api/roles/" + a.id, "PATCH", edit))).role;
  assert.equal(changed.version, 2);
  const duplicate = await data(await call(second, "/api/chat", "POST", first));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.history.messageId, first.requestId);
  const detail = async account => data(await call(account, "/api/history/" + harbor.id));
  const opened = await detail(second);
  assert.equal(opened.conversation.roleRef, a.id);
  assert.equal(opened.messages[0].attempts[0].roleVersion, 1);
  const next = await send(owner, payload(opened.conversation, "A next"), "deepseek:Harbor V2");
  const retry = { requestId: randomUUID(), modelId, persona: "writing", retryOf: first.requestId,
    history: { conversationId: harbor.id, branchId: next.branchId, revision: next.revision,
      mode: "retry", messageId: first.requestId } };
  const fork = await send(second, retry, "deepseek:Harbor V2");
  assert.equal(fork.branchId, retry.requestId);
  const current = await detail(owner);
  assert.deepEqual(current.messages[0].attempts.map(({ roleRef, roleName, roleVersion, answer }) =>
    [roleRef, roleName, roleVersion, answer]), [
    [a.id, "Harbor V1", 1, "deepseek:Harbor V1"], [a.id, "Harbor V2", 2, "deepseek:Harbor V2"],
  ]);
  const exportResult = await data(await call(owner, "/api/history/" + harbor.id + "/export?bucket=attempts"));
  assert.deepEqual(exportResult.items.map(item => [item.id, item.roleVersion]).sort(), [
    [first.requestId, 1], [retry.requestId, 2], [next.messageId, 2],
  ].sort());
  await data(await call(owner, "/api/roles/" + a.id, "DELETE", { revision: changed.revision, confirmed: true }));
  const after = await detail(second);
  assert.equal(after.conversation.role.status, "deleted");
  assert.deepEqual(after.messages, current.messages);
  assert.equal((await data(await call(second, "/api/chat", "POST", payload(after.conversation, "A next")), 409)).error,
    "ROLE_UNAVAILABLE");
  assert.equal((await create(second, undefined, harbor.id)).roleRef, a.id);
  const builtin = await create(second);
  assert.equal(builtin.roleRef, "general");
  await send(second, payload(builtin, "legacy"), "builtin response");
  // Move completed legacy generations beyond the per-minute window before the memory probes.
  await db(database => database.prepare("UPDATE ds_generation_events SET started_at=min(started_at,unixepoch()-61)"
    + " WHERE user_id=? AND purpose='chat' AND outcome='completed'").bind(owner.userId).run());
  const storedMemory = await data(await call(owner, "/api/memory/chat", "POST", {
    text:"记住我的健康资料代号为 DS18_SYNTHETIC。", roleRef:b.id, conversationId:orchard.id,
  }));
  assert.equal(storedMemory.status, "created");
  const profile = await data(await call(owner, "/api/memory"));
  assert.equal(profile.memories.length, 1);
  const memory = profile.memories[0];
  assert.equal(memory.sensitive, true);
  await data(await call(owner, "/api/memory/settings", "PATCH", {revision:profile.settings.revision,enabled:true}));
  const sameRole = await create(second, b.id);
  const sameInput = payload(sameRole, "Task18 context allowed", geminiId);
  await send(second, sameInput, "Task18 context admitted");
  await send(owner, payload(await create(owner, "writing"), "Task18 context withheld"), "Task18 context admitted");
  await send(other, payload(await create(other, "writing"), "Task18 context withheld"), "Task18 context admitted");
  const sharedMemory = (await data(await call(owner, "/api/memory/" + memory.id + "/visibility", "POST",
    {revision:memory.revision,visibility:"shared",confirmed:true}))).memory;
  await send(owner, payload(await create(owner, "writing"), "Task18 context allowed"), "Task18 context admitted");
  const revoked = (await data(await call(owner, "/api/memory/" + memory.id + "/visibility", "POST",
    {revision:sharedMemory.revision,visibility:"private"}))).memory;
  await send(owner, payload(await create(owner, "writing"), "Task18 context withheld"), "Task18 context admitted");
  await data(await call(owner, "/api/memory/" + memory.id, "DELETE", {revision:revoked.revision}));
  await send(owner, payload(await create(owner, b.id), "Task18 context withheld", geminiId), "Task18 context admitted");
  const savedProbe = await data(await call(owner, "/api/history/" + sameRole.id));
  assert.ok(!JSON.stringify(savedProbe).includes("DS18_SYNTHETIC"));
  assert.equal(await db(database => database.prepare("SELECT count(*) AS n FROM ds_generation_events WHERE id=? AND user_id=?")
    .bind(sameInput.requestId, owner.userId).first("n")), 1);
  assert.deepEqual(await db(database => database.prepare("PRAGMA foreign_key_check").all().then(result => result.results)), []);
});
