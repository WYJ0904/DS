import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { withLocalDatabase } from "../db/local.mjs";
import { rows } from "../db/migrations.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";

const bundle = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: [
    'export { parseDeepSeekV3Session } from "./server/ds-history-import/deepseek-v3";',
    'export { importDeepSeekSession, inspectDeepSeekSession } from "./server/ds-history-import/persist";',
    'export { readDetail, searchConversations, mutateConversation, createConversation } from "./server/ds-history/store";',
    'export { exportConversation, exportConversationPage } from "./server/ds-history/export";',
    'export { historyTarget, prepareHistoryGeneration } from "./server/ds-chat/history";',
  ].join("\n") },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { parseDeepSeekV3Session: parse, importDeepSeekSession: persist, inspectDeepSeekSession: inspect,
  readDetail, searchConversations, mutateConversation, createConversation, exportConversation, exportConversationPage,
  historyTarget, prepareHistoryGeneration } =
  await import("data:text/javascript;base64," +
    Buffer.from(bundle.outputFiles[0].text + "\n//# sourceURL=task17-persistence-fixture.mjs\n").toString("base64"));

const early = "2026-01-03T07:01:00.012345Z";
const late = "2026-11-05T11:12:00.654321Z";
const issuer = "https://synthetic-aeris.example.test";
const opaque = () => randomBytes(32).toString("base64url");
const firstRequest = { type: "REQUEST", content: "原始用户 🐾\n\n| 列 |\n|---|\n| 文 |" };
const assistantBody = { type: "RESPONSE", content: "**当前可用**\n\n" + String.fromCharCode(96).repeat(3) + "\nconsole.log('好');\n" + String.fromCharCode(96).repeat(3) };
const file = { id: randomUUID(), file_name: "原始图片.png", file_size: 10,
  token_usage: null, is_image: true, inserted_at: late, export_path: null, width: null, height: null };
const extra = { type: "UNKNOWN_SOURCE_FRAGMENT", payload: { preserve: true, list: ["原样", 4] } };
function message(id, parent_id, role, fragments, inserted_at = late, status = "FINISHED") {
  return { id, parent_id, role, fragments, inserted_at, status, thinking_enabled: role === "ASSISTANT",
    search_enabled: false, accumulated_token_usage: id * 7 };
}
function fixture(id = "source-preservation", additions = []) {
  return {
    id, title: "原始来源对话", pinned: true, inserted_at: early, updated_at: late,
    current_message_id: additions.at(-1)?.id ?? 5,
    messages: [
      message(2, 1, "ASSISTANT", [{ type: "RESPONSE", content: "旧版旁支回复" }], early),
      message(6, null, "USER", [{ type: "REQUEST", content: "第二个根节点 🦉" }]),
      message(1, null, "USER", [firstRequest, { type: "FILE", files: [file] }]),
      message(3, 1, "ASSISTANT", [
        { type: "THINK", content: "已保存思考", elapsed_secs: null }, assistantBody,
        { type: "READ_LINK", results: [
          { url: "https://example.test/reference", title: "来源原文", signature: "private source signature" },
          { url: "javascript:0", title: "unsafe source", signature: "untrusted source signature" },
        ] }, extra,
      ], early),
      message(4, 3, "USER", [{ type: "REQUEST", content: "这条配对包含模板" }]),
      message(5, 4, "ASSISTANT", [{ type: "TEMPLATE_RESPONSE", content: "<script>source text</script>" }]),
      ...additions,
    ],
  };
}

async function actor(db, userId) {
  const tokenDigest = opaque();
  const grantId = opaque();
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO users(id,status) VALUES(?,'active')").bind(userId),
    db.prepare("INSERT OR IGNORE INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
    db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) " +
      "VALUES(?,?,?,?,?,unixepoch(),unixepoch()+3600)").bind(tokenDigest, userId, issuer, userId, grantId),
  ]);
  return { userId, tokenDigest, issuer, subject: userId, grantId };
}

async function job(db, user, id, sessionId, lease) {
  await db.batch([
    db.prepare("INSERT INTO ds_history_import_jobs(id,user_id,name,size,storage,format,phase,lease,lease_until,expires_at,retain_until) " +
      "VALUES(?,?,'fixture.json',100,'d1','json','importing',?,unixepoch()+600,unixepoch()+900,unixepoch()+1800)")
      .bind(id, user.userId, lease),
    db.prepare("INSERT INTO ds_history_import_items(job_id,source_session_id,ordinal,message_count,branch_count,missing_attachments,warnings,selected,status) " +
      "VALUES(?,?,0,6,3,1,'[]',1,'pending')").bind(id, sessionId),
  ]);
}

const detail = (db, owner, conversationId, branch = null) => readDetail(db, owner, conversationId, branch, null, null, null);
const generationEvents = db => db.prepare("SELECT count(*) AS n FROM ds_generation_events").first("n");
const sourceNodes = (db, sourceId) => rows(db, "SELECT n.source_message_id AS sourceId,n.parent_source_id AS parentId,n.fingerprint," +
  "n.native_attempt_id AS attemptId,n.native_message_id AS messageId FROM ds_deepseek_source_sessions s " +
  "JOIN ds_deepseek_source_messages n ON n.conversation_id=s.conversation_id WHERE s.conversation_id=? ORDER BY n.source_message_id", sourceId);

test("Task 17 D1 imports every path into native history, keeps its original data, and builds authorized continuation context",
  { timeout: 100_000 }, async t => {
    const statePath = await migratedState(await temporaryDirectory(t));
    await withLocalDatabase({ statePath }, async db => {
      const owner = await actor(db, "import-owner");
      const other = await actor(db, "import-other");
      const second = await actor(db, owner.userId);
      const originalNative = await createConversation(db, owner, randomUUID());
      const raw = fixture();
      const session = parse(raw);
      assert.deepEqual(await inspect(db, owner, session), { wouldSkip: false, conversationId: null, appendedMessages: 6, appendedBranches: 3 });
      assert.equal((await rows(db, "SELECT * FROM ds_deepseek_source_sessions")).length, 0);

      const results = await Promise.all([persist(db, owner, session), persist(db, second, session)]);
      assert.deepEqual(results.map(result => result.outcome).sort(), ["imported", "skipped"]);
      const receipt = results.find(result => result.outcome === "imported");
      const { conversationId } = receipt;
      assert.deepEqual(receipt, { conversationId, outcome: "imported", users: 3, assistants: 3, messages: 6, branches: 3 });
      assert.equal(results.find(result => result.outcome === "skipped").conversationId, conversationId);
      assert.equal(await generationEvents(db), 0);
      assert.equal((await detail(db, owner, originalNative.id)).conversation.revision, originalNative.revision);
      await assert.rejects(() => detail(db, other, conversationId), { code: "HISTORY_NOT_FOUND" });
      await assert.rejects(() => persist(db, { ...owner, tokenDigest: other.tokenDigest }, session), { code: "DEEPSEEK_IMPORT_LEASE_LOST" });

      const view = await detail(db, owner, conversationId);
      assert.equal(view.conversation.title, raw.title);
      assert.equal(view.conversation.pinned, true);
      assert.equal(view.conversation.createdAt, new Date(early).toISOString());
      assert.equal(view.conversation.updatedAt, new Date(late).toISOString());
      assert.equal(view.conversation.imported.sessionId, raw.id);
      assert.equal(view.messages[0].content, firstRequest.content);
      const selected = view.messages[0].attempts[0];
      assert.equal(selected.answer, assistantBody.content);
      assert.equal(selected.thinking, "已保存思考");
      assert.equal(selected.model, null);
      assert.equal(selected.persona, null);
      assert.equal(selected.thinkingSelection, null);
      assert.equal(selected.upstreamAcceptedAt, null);
      assert.equal(selected.imported.contextEligible, true);
      assert.deepEqual(selected.imported.sources, [{ url: "https://example.test/reference", title: "来源原文" }]);
      assert.deepEqual(view.messages[0].imported.attachments, [{ name: "原始图片.png", bytes: 10, status: "missing" }]);
      assert.equal(view.messages[1].attempts[0].imported.template, true);
      assert.equal(view.messages[1].attempts[0].imported.contextEligible, false);

      const allPaths = await Promise.all(view.branches.map(entry => detail(db, owner, conversationId, entry.id)));
      const restored = allPaths.map(path => path.messages.flatMap(turn => [turn.imported.messageId, ...turn.attempts.map(attempt =>
        attempt.imported.messageId)]).join(",")).sort();
      assert.deepEqual(restored, ["1,2", "1,3,4,5", "6"]);
      const mapping = await sourceNodes(db, conversationId);
      assert.deepEqual(mapping.map(node => [node.sourceId, node.parentId]), [[1,null], [2,1], [3,1], [4,3], [5,4], [6,null]]);
      assert.equal(new Set(mapping.map(node => node.attemptId ?? node.messageId)).size, 6);
      assert.ok(mapping.every(node => node.messageId.length === 36));

      const hit = await searchConversations(db, owner, "recent", "第二个根节点", null);
      assert.equal(hit.items[0].id, conversationId);
      assert.equal((await detail(db, owner, conversationId, hit.items[0].branchId)).messages[0].imported.messageId, 6);
      assert.deepEqual((await searchConversations(db, other, "recent", "第二个根节点", null)).items, []);

      const json = await (await exportConversation(db, owner, conversationId, "json")).json();
      assert.equal(json.conversation.imported.original.current_message_id, 5);
      assert.equal(json.conversation.imported.original.inserted_at, early);
      assert.equal(json.attempts.length, 3);
      const original = json.attempts.find(attempt => attempt.imported.messageId === 3).imported;
      assert.equal(original.sourceOrder, 3);
      assert.deepEqual(original.original.fragments.at(-1), extra);
      assert.equal(original.original.accumulated_token_usage, 21);
      assert.ok(original.original.fragments[2].results[0].signature);
      assert.equal(JSON.stringify(view).includes("private source signature"), false);
      const page = await exportConversationPage(db, owner, conversationId, "messages", null);
      assert.equal(page.items.find(item => item.imported.messageId === 1).imported.original.role, "USER");
      const markdown = await (await exportConversation(db, owner, conversationId, "markdown")).text();
      assert.match(markdown, /已保存思考/);
      assert.match(markdown, /原始状态 FINISHED/);
      assert.match(markdown, /历史来源 来源原文/);

      const model = { provider: "deepseek", externalId: "synthetic-task17", inputTokenLimit: null,
        contextWindow: null, snapshot: { id: "new-synthetic-model" } };
      const config = { outputTokenCap: 512, selection: { choice: "off", version: "test" } };
      const input = { mode: "send", requestId: randomUUID(), conversationId, branchId: view.branchId, revision: view.conversation.revision,
        persona: "general", prompt: "用户主动继续", attachmentIds: [] };
      const target = await historyTarget(db, owner, input);
      const continued = await prepareHistoryGeneration(db, owner, input, target, "fake-request-hash", "原生系统提示", model, config);
      assert.deepEqual(continued.messages, [
        { role: "system", content: "原生系统提示" }, { role: "user", content: firstRequest.content },
        { role: "assistant", content: assistantBody.content }, { role: "user", content: input.prompt },
      ]);
      assert.equal(continued.history.contextOmitted, 1);
      const retry = { ...input, mode: "retry", messageId: view.messages[0].id, retryOf: selected.id, prompt: undefined };
      const historicalRetry = await prepareHistoryGeneration(db, owner, retry, await historyTarget(db, owner, retry),
        "fake-retry-hash", "原生系统提示", model, config);
      assert.equal(historicalRetry.retryOf, undefined);
      assert.equal(await generationEvents(db), 0);

      const renamed = await mutateConversation(db, owner, conversationId, view.conversation.revision, { action: "rename", title: "DS 用户自己的标题" });
      const update = parse(fixture(raw.id, [
        message(7, 3, "USER", [{ type: "REQUEST", content: "重新导出新增的请求" }]),
        message(8, 7, "ASSISTANT", [{ type: "RESPONSE", content: "重新导出时保存的回复" }]),
      ]));
      assert.deepEqual(await inspect(db, owner, update), { wouldSkip: false, conversationId, appendedMessages: 2, appendedBranches: 1 });
      const appended = await persist(db, owner, update);
      assert.equal(appended.outcome, "updated");
      assert.equal(appended.conversationId, conversationId);
      assert.equal((await detail(db, owner, conversationId)).conversation.title, renamed.title);
      assert.equal((await detail(db, owner, conversationId)).branchId, view.branchId);
      assert.deepEqual((await sourceNodes(db, conversationId)).slice(0, 6), mapping);
      assert.equal((await persist(db, owner, update)).outcome, "skipped");

      raw.messages[0].fragments[0].content = "变更同一个来源消息";
      await assert.rejects(() => persist(db, owner, parse(raw)), { code: "DEEPSEEK_SOURCE_CONFLICT" });
      assert.equal((await sourceNodes(db, conversationId)).length, 8);

      const otherCopy = await persist(db, other, session);
      assert.equal(otherCopy.outcome, "imported");
      assert.notEqual(otherCopy.conversationId, conversationId);

      const current = (await detail(db, owner, conversationId)).conversation;
      const archived = await mutateConversation(db, owner, conversationId, current.revision, { action: "archive" });
      assert.equal((await searchConversations(db, owner, "archived", "第二个根节点", null)).items[0].id, conversationId);
      const deleted = await mutateConversation(db, owner, conversationId, archived.revision, { action: "delete" });
      await assert.rejects(() => detail(db, owner, conversationId), { code: "HISTORY_NOT_FOUND" });
      assert.equal((await persist(db, owner, update)).conversationId, null);
      const restoredConversation = await mutateConversation(db, owner, conversationId, deleted.revision, { action: "restore" });
      assert.equal((await detail(db, owner, conversationId)).branches.length, 4);
      const trash = await mutateConversation(db, owner, conversationId, restoredConversation.revision, { action: "delete" });
      await mutateConversation(db, owner, conversationId, trash.revision, { action: "purge" });
      assert.equal((await sourceNodes(db, conversationId)).length, 0);
      assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    });
  });

test("Task 17 D1 session and job checkpoint commit atomically alongside verified attachment references",
  { timeout: 100_000 }, async t => {
    const statePath = await migratedState(await temporaryDirectory(t));
    await withLocalDatabase({ statePath }, async db => {
      const owner = await actor(db, "checkpoint-owner");
      const other = await actor(db, "checkpoint-other");
      const id = randomUUID(), lease = randomUUID(), downloadId = randomUUID();
      const raw = fixture("atomic-source");
      raw.messages[2].fragments[1] = { type: "FILE", files: [{ ...file, export_path: "files/image.png" }] };
      const session = parse(raw);
      const options = { job: { id, lease }, attachments: new Map([["files/image.png", {
        name: file.file_name, bytes: file.file_size, status: "available", downloadId,
      }]]) };
      const attachmentWrite = mime => (conversationId, fence, usedIds) => {
        assert.deepEqual([...usedIds], [downloadId]);
        return [db.prepare("INSERT INTO ds_history_import_attachments(id,conversation_id,name,mime,payload) " +
          "SELECT ?3,?4,?5,?6,?7 WHERE " + fence.sql).bind(...fence.bindings, downloadId, conversationId, file.file_name, mime, "YWJj")];
      };
      await job(db, owner, id, session.id, lease);
      await assert.rejects(() => persist(db, other, session, options), { code: "DEEPSEEK_IMPORT_LEASE_LOST" });
      await assert.rejects(() => persist(db, owner, session, { ...options, job: { id, lease: "expired-claim" } }),
        { code: "DEEPSEEK_IMPORT_LEASE_LOST" });
      await assert.rejects(() => persist(db, owner, session, { ...options, attachWrites: attachmentWrite("application/unknown") }),
        /CHECK constraint failed/);
      assert.equal((await rows(db, "SELECT * FROM ds_deepseek_source_sessions")).length, 0);
      assert.equal((await rows(db, "SELECT * FROM chat_history_attempts")).length, 0);
      assert.deepEqual(await rows(db, "SELECT status,conversation_id FROM ds_history_import_items"), [{ status: "pending", conversation_id: null }]);

      const result = await persist(db, owner, session, { ...options, attachWrites: attachmentWrite("image/png") });
      const { conversationId } = result;
      assert.equal(result.outcome, "imported");
      assert.deepEqual(await rows(db, "SELECT status,conversation_id FROM ds_history_import_items"), [{ status: "imported", conversation_id: conversationId }]);
      assert.deepEqual((await detail(db, owner, conversationId)).messages[0].imported.attachments, [options.attachments.get("files/image.png")]);
      assert.deepEqual(await rows(db, "SELECT id,conversation_id FROM ds_history_import_attachments"), [{ id: downloadId, conversation_id: conversationId }]);

      await db.prepare("UPDATE ds_sessions SET revoked_at=unixepoch() WHERE token_digest=?").bind(owner.tokenDigest).run();
      await assert.rejects(() => persist(db, owner, session), { code: "DEEPSEEK_IMPORT_LEASE_LOST" });
      const resumed = await actor(db, owner.userId);
      const anotherId = randomUUID();
      await job(db, resumed, anotherId, session.id, lease);
      const deduplicated = await persist(db, resumed, session, { job: { id: anotherId, lease } });
      assert.equal(deduplicated.outcome, "skipped");
      assert.equal(deduplicated.conversationId, conversationId);
      assert.equal((await rows(db, "SELECT * FROM ds_deepseek_source_sessions")).length, 1);
      assert.equal(await generationEvents(db), 0);
      assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    });
  });
