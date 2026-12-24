import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { fixture, seedDatabase } from "./fixtures.mjs";
import { migrateLocal, projectMigrations, withLocalDatabase } from "./local.mjs";
import { chatWebMigration, migrationNames, rows } from "./migrations.mjs";
import { migrationProject, temporaryDirectory } from "./test-database.mjs";

const alice = { userId: fixture.alice, tokenDigest: "A".repeat(43) };
const secondBrowser = { userId: fixture.alice, tokenDigest: "B".repeat(43) };
const bob = { userId: fixture.bob, tokenDigest: "C".repeat(43) };
const model = {
  id: "synthetic-flash", provider: "deepseek", externalId: "deepseek-flash", apiKey: "synthetic-task15-key",
  credentialRevision: 1, snapshot: { name: "Flash Fixture", externalId: "deepseek-flash" },
};
const config = { selection: { choice: "off", version: "fixture" }, outputTokenCap: 512, webMode: "read" };
const answer = "武汉😊今天下雨\n\n```text\n业务数据\n```";
const privateReplay = JSON.stringify([{ index: 0, calls: [{
  index: 0, id: "synthetic-read", type: "deepseek_read_url", kind: "read_link",
  action: { type: "read_link", url: "https://fixture.example/weather" }, status: "completed",
  signature: "private-signature-evidence",
}] }]);
const web = {
  mode: "read", complete: true, anomalies: [],
  calls: [{ id: "synthetic-read", action: "read_link", tool: "read", state: "completed", error: null }],
  sources: [{ url: "https://fixture.example/weather", title: "[网页](javascript:bad) <img>",
    publishedAt: "2026-01-03", range: { start: 1, end: 5 } }],
  usage: { search: 0, fetch: 1, imageSearch: 0 },
  billing: { category: "deepseek_native", status: "included_in_tokens" },
};
const upstreamEvidence = {
  upstreamStatus: 200, upstreamId: "synthetic-history",
  inputTokens: 12, outputTokens: 22, cachedInputTokens: 0, thinkingTokens: 0,
  web, webReplay: privateReplay,
};

async function loadStorage() {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
      loader: "ts", contents: `
        export * from "./server/ds-chat/history.ts";
        export * from "./server/ds-history/store.ts";
        export * from "./server/ds-history/export.ts";
      `,
    },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

function session(db, actor, subject) {
  return db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) " +
    "VALUES (?,?,?,?,?,unixepoch(),unixepoch()+1800)")
    .bind(actor.tokenDigest, actor.userId, fixture.issuer, subject, actor.tokenDigest);
}

function generationEvent(db, actor, id) {
  return db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,
    purpose,started_at,lease_until,attempts) VALUES(?,?,?,'deepseek',1,1,'chat',unixepoch(),unixepoch()+120,1)`)
    .bind(id, actor.userId, model.id);
}

async function setupAttempt(store, db, actor, conversation, mode = "send", messageId, retryOf, webMode = "read") {
  const requestId = randomUUID();
  const input = {
    requestId, modelId: model.id, persona: "general", revision: conversation.revision,
    conversationId: conversation.conversationId, branchId: conversation.branchId, mode, messageId, retryOf,
    prompt: mode === "retry" ? undefined : "天气资料 https://fixture.example/weather", webMode, attachmentIds: [],
  };
  const hash = await store.historyRequestHash(input);
  const target = await store.historyTarget(db, actor, input);
  const prepared = await store.prepareHistoryGeneration(db, actor, input, target, hash, "Reply safely.", model,
    { ...config, webMode });
  await db.batch([generationEvent(db, actor, requestId), ...prepared.reservation.writes]);
  const stream = store.historyStream(db, actor, requestId, model);
  await stream.accepted();
  stream.append("answer", answer);
  return { requestId, input, prepared, stream, hash };
}

test("Task 15 upgrades 0020, atomically stores Attempt evidence, protects replay and purges both tables", async t => {
  const names = await migrationNames(projectMigrations);
  const directory = await temporaryDirectory(t);
  const project = await migrationProject(directory, names.slice(0, names.indexOf(chatWebMigration)));
  const prior = await migrateLocal(project);
  const store = await loadStorage();
  const conversationId = randomUUID();
  await withLocalDatabase(project, async db => {
    await seedDatabase(db);
    await db.batch([session(db, alice, fixture.aliceSubject), session(db, secondBrowser, fixture.aliceSubject),
      session(db, bob, fixture.bobSubject)]);
    const { revision } = await store.createConversation(db, alice, conversationId, "general");
    const legacy = await setupAttempt(store, db, alice, { conversationId, branchId: conversationId, revision },
      "send", undefined, undefined, "off");
    assert.equal(await store.hasWebHistory(db), false);
    const { web: _omittedWeb, webReplay: _omittedReplay, ...plainEvidence } = upstreamEvidence;
    assert.equal(await legacy.stream.finish("completed", null, plainEvidence, "stop"), "done");
    assert.equal((await (await store.exportConversation(db, alice, conversationId, "json")).json()).attempts[0].answer, answer);
  });
  await cp(join(projectMigrations, chatWebMigration), join(project.migrations, chatWebMigration));
  const upgraded = await migrateLocal(project);
  assert.deepEqual(upgraded.before, prior.after);
  assert.equal(upgraded.after.at(-1).name, chatWebMigration);

  await withLocalDatabase(project, async db => {
    assert.equal(await store.hasWebHistory(db), true);
    const initial = { conversationId, branchId: conversationId, revision: 2 };
    const first = await setupAttempt(store, db, alice, initial);
    const { requestId, stream } = first;
    const saved = () => db.prepare("SELECT public_json FROM chat_history_web_evidence WHERE attempt_id=?")
      .bind(requestId).first("public_json");
    const state = () => db.prepare("SELECT state FROM chat_history_attempts WHERE id=?").bind(requestId).first("state");
    assert.equal(await saved(), null);
    await assert.rejects(() => db.prepare("UPDATE chat_history_attempts SET state='done' WHERE id=?")
      .bind(requestId).run(), /tool evidence must be saved/);
    await assert.rejects(() => stream.finish("completed", null,
      { ...upstreamEvidence, web: { ...web, anomalies: ["x".repeat(262144)] } }, "stop"), /HISTORY_SAVE_FAILED/);
    assert.equal(await saved(), null);
    assert.equal(await state(), "streaming");
    assert.equal(await db.prepare("SELECT outcome FROM ds_generation_events WHERE id=?").bind(requestId).first("outcome"), "started");
    assert.equal(await stream.finish("completed", null, upstreamEvidence, "stop"), "done");
    assert.equal(await stream.finish("completed", null, upstreamEvidence, "stop"), "done");
    assert.deepEqual(JSON.parse(await saved()), web);
    const [privateRow] = await rows(db, "SELECT ciphertext,expires_at,unixepoch() AS now FROM chat_history_web_replay");
    assert.ok(privateRow.expires_at - privateRow.now > 86_300);
    assert.ok(!Buffer.from(privateRow.ciphertext).includes(Buffer.from("private-signature-evidence")));

    const detail = () => store.readDetail(db, secondBrowser, conversationId, null, null, null, null);
    const restored = (await detail()).messages.at(-1).attempts[0];
    assert.equal(restored.id, requestId);
    assert.equal(restored.answer, answer);
    assert.equal(restored.webMode, "read");
    assert.deepEqual(restored.web, web);
    assert.equal(Array.from(restored.answer).slice(web.sources[0].range.start, web.sources[0].range.end).join(""), "汉😊今天");
    await assert.rejects(() => store.exportConversation(db, bob, conversationId, "json"), /HISTORY_NOT_FOUND/);
    const turn = { ...first.input, requestId: randomUUID(), revision: 3, prompt: "继续" };
    const target = await store.historyTarget(db, secondBrowser, turn);
    const prepare = (actor, selected, configuration, providerFileIds) =>
      store.prepareHistoryGeneration(db, actor, turn, target, "test", "Reply safely.", selected, configuration, providerFileIds);
    const sameBranch = await prepare(secondBrowser, model, config);
    assert.deepEqual([...sameBranch.webReplay], [[4, privateReplay]]);
    assert.equal(sameBranch.history.webContextOmitted, undefined);
    const filtered = await prepare(secondBrowser, model, config, ["private-signature-evidence"]);
    assert.equal(filtered.webReplay, undefined);
    assert.equal(filtered.history.webContextOmitted, true);
    for (const [selected, configuration] of [
      [{ ...model, credentialRevision: 2 }, config],
      [{ ...model, apiKey: "changed-credential" }, config],
      [{ ...model, id: "another-model-record" }, config],
      [model, { ...config, webMode: "search" }],
    ]) {
      const textOnly = await prepare(secondBrowser, selected, configuration);
      assert.equal(textOnly.webReplay, undefined);
      assert.equal(textOnly.history.webContextOmitted, true);
      assert.equal(textOnly.messages[4].content, answer);
    }
    await db.prepare("UPDATE chat_history_web_replay SET expires_at=unixepoch()-1").run();
    const expired = await prepare(secondBrowser, model, config);
    assert.equal(expired.webReplay, undefined);
    assert.equal(expired.history.webContextOmitted, true);
    await assert.rejects(() => store.historyTarget(db, bob, turn), /HISTORY_NOT_FOUND/);

    const second = await setupAttempt(store, db, alice, { ...initial, revision: 3 });
    const duplicate = await store.historyReceipt(db, secondBrowser, second.requestId, second.hash);
    assert.equal(duplicate.history.webContextOmitted, true);
    await db.prepare("UPDATE ds_generation_events SET stop_requested_at=unixepoch() WHERE id=?")
      .bind(second.requestId).run();
    assert.equal(await second.stream.finish("completed", null, upstreamEvidence, "stop"), "stopped");
    const stopped = (await detail()).messages.at(-1).attempts[0];
    assert.deepEqual(stopped.web.sources, []);
    assert.deepEqual(stopped.web.calls, web.calls);
    assert.equal(stopped.web.complete, false);
    assert.deepEqual(await rows(db, "SELECT attempt_id FROM chat_history_web_replay"), [{ attempt_id: requestId }]);

    await db.prepare("UPDATE chat_history_web_replay SET expires_at=? WHERE attempt_id=?").bind(privateRow.expires_at, requestId).run();
    const edit = await setupAttempt(store, db, alice, { ...initial, revision: 4 }, "edit", second.requestId);
    assert.equal(edit.prepared.webReplay, undefined, "forming a fork must omit private context from its source");
    assert.equal(edit.prepared.history.webContextOmitted, true);
    assert.equal(edit.prepared.messages[4].content, answer);
    assert.equal(await edit.stream.finish("completed", null, upstreamEvidence, "stop"), "done");
    const fork = await detail();
    assert.equal(fork.branchId, edit.requestId);
    assert.equal(fork.messages.at(-1).attempts[0].id, edit.requestId);
    assert.deepEqual(fork.messages.find(row => row.id === requestId).attempts[0].web, web);
    const original = await store.readDetail(db, secondBrowser, conversationId, conversationId, null, null, null);
    assert.deepEqual(original.messages.find(row => row.id === requestId).attempts[0].web, web);
    const followUp = async (branchId, revision) => {
      const next = { ...turn, requestId: randomUUID(), branchId, revision };
      const current = await store.historyTarget(db, secondBrowser, next);
      return store.prepareHistoryGeneration(db, secondBrowser, next, current, "test", "Reply safely.", model, config);
    };
    const originalContext = await followUp(conversationId, 5);
    assert.deepEqual([...originalContext.webReplay], [[4, privateReplay]]);
    assert.equal(originalContext.history.webContextOmitted, undefined);
    const forkContext = await followUp(edit.requestId, 5);
    assert.deepEqual([...forkContext.webReplay], [[6, privateReplay]], "an inherited Attempt's public evidence does not authorize replay");
    assert.equal(forkContext.history.webContextOmitted, true);
    assert.equal(forkContext.messages[4].content, answer);

    const malformed = await setupAttempt(store, db, alice, { ...initial, branchId: edit.requestId, revision: 5 });
    const corruptedPayload = JSON.stringify([{ index: 0, calls: [{ signature: "malformed authenticated fixture" }] }]);
    assert.equal(await malformed.stream.finish("completed", null, { ...upstreamEvidence, webReplay: corruptedPayload }, "stop"), "done");
    assert.equal(await db.prepare("SELECT typeof(ciphertext) AS bodyType FROM chat_history_web_replay WHERE attempt_id=?")
      .bind(malformed.requestId).first("bodyType"), "blob");
    const afterMalformed = await followUp(edit.requestId, 6);
    assert.deepEqual([...afterMalformed.webReplay], [[6, privateReplay]], "a decrypted payload still has to pass the provider parser");
    assert.equal(afterMalformed.history.webContextOmitted, true);
    assert.equal(afterMalformed.messages[8].content, answer);
    const jsonText = await (await store.exportConversation(db, secondBrowser, conversationId, "json")).text();
    const markdown = await (await store.exportConversation(db, secondBrowser, conversationId, "markdown")).text();
    const exported = JSON.parse(jsonText);
    assert.equal(exported.schema_version, 1);
    assert.deepEqual(exported.attempts.find(row => row.id === requestId).web, web);
    assert.equal(exported.attempts.find(row => row.id === requestId).answer, answer);
    assert.ok(markdown.includes(requestId) && markdown.includes(web.sources[0].url) && markdown.includes("[1, 5)"));
    assert.ok(markdown.includes(answer));
    assert.ok(!markdown.includes("<img>"));
    assert.ok(!jsonText.includes("private-signature-evidence") && !markdown.includes("private-signature-evidence"));
    assert.deepEqual((await rows(db, "SELECT attempt_id FROM chat_history_web_replay ORDER BY attempt_id")).map(row => row.attempt_id),
      [requestId, edit.requestId, malformed.requestId].sort());
    const deleted = await store.mutateConversation(db, alice, conversationId, 6, { action: "delete" });
    assert.deepEqual(await rows(db, "SELECT attempt_id FROM chat_history_web_replay"), []);
    await assert.rejects(detail, /HISTORY_NOT_FOUND/);
    await store.mutateConversation(db, alice, conversationId, deleted.revision, { action: "purge" });
    assert.deepEqual(await rows(db, "SELECT attempt_id FROM chat_history_web_evidence"), []);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});
