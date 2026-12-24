import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { fixture, user } from "../db/fixtures.mjs";
import { projectMigrations } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const model = { provider: "deepseek", externalId: "deepseek-flash", apiKey: "fixture-no-outbound",
  snapshot: { id: "fixture", name: "fixture" }, inputTokenLimit: null, outputTokenLimit: null, contextWindow: null };
const configuration = { selection: { choice: "off", version: "fixture" }, parameters: {}, outputTokenCap: 2048 };
const current = "TASK23_current_user_message 当前请求 日本語";
const instruction = "Keep the current full user request and cite supplied evidence.";

async function loadChatContext() {
  const { outputFiles } = await build({
    stdin: { resolveDir: root, loader: "ts", contents: [
      'export { prepareHistoryGeneration } from "./server/ds-chat/history.ts";',
      'export { chatContextBudget, fitProviderRequest } from "./server/ds-chat/context.ts";',
    ].join("\n") },
    bundle: true, platform: "node", format: "esm", write: false,
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

async function seedHistory(db, length) {
  const conversationId = "history-" + length;
  const branchId = "branch-" + length;
  await db.batch([
    db.prepare("INSERT INTO conversations(id,user_id,role_key,title) VALUES(?,?,'general','Synthetic long history')")
      .bind(conversationId, fixture.alice),
    db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(branchId, conversationId),
    db.prepare(`WITH RECURSIVE count(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM count WHERE n<?)
      INSERT INTO chat_messages(id,conversation_id,role,content)
      SELECT ?2||'u'||n,?2,'user',printf('user %d 心情 天気 %s',n,?3) FROM count
      UNION ALL SELECT ?2||'a'||n,?2,'assistant',printf('answer %d 事实 前回 %s',n,?3) FROM count`)
      .bind(length, conversationId, "English 中文 日本語 😀 sampled content ".repeat(16)),
    db.prepare(`WITH RECURSIVE count(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM count WHERE n<?)
      INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position)
      SELECT ?2,?3,?3||'u'||n,2*n-1 FROM count
      UNION ALL SELECT ?2,?3,?3||'a'||n,2*n FROM count`).bind(length, branchId, conversationId),
  ]);
  return { conversationId, branchId };
}

test("100, 500 and 1,000 stored rounds share the bounded provider-context path", { timeout: 90_000 }, async t => {
  const miniflare = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default { fetch() { return new Response(null); } }",
    d1Databases: { DB: randomUUID() },
  }));
  t.after(() => miniflare.dispose());
  const [db, library, migrations] = await Promise.all([
    miniflare.getD1Database("DB"), loadChatContext(), migrationNames(projectMigrations),
  ]);
  for (const file of migrations) {
    const sql = await readFile(join(projectMigrations, file), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  await db.batch([user(db)]);
  const { budget } = library.chatContextBudget(model, configuration, false);
  const actor = { userId: fixture.alice, tokenDigest: "synthetic" };
  for (const length of [100, 500, 1000]) {
    const scope = await seedHistory(db, length);
    const requestId = randomUUID();
    const input = { ...scope, requestId, revision: 1, mode: "send", persona: "general", attachmentIds: [] };
    const target = { ...scope, messageId: requestId, position: length * 2 + 1, prompt: current, persona: "general", copyThrough: null };
    let returnedRows = 0;
    let readRows = 0;
    const observed = { prepare(sql) {
      const statement = db.prepare(sql);
      if (!sql.includes("ORDER BY b.position DESC LIMIT")) return statement;
      return { bind(...args) {
        return { async all() {
          const response = await statement.bind(...args).all();
          returnedRows += response.results.length;
          readRows += response.meta.rows_read ?? 0;
          return response;
        } };
      } };
    } };
    const started = performance.now();
    const prepared = await library.prepareHistoryGeneration(observed, actor, input, target, "fixture-hash",
      instruction, model, configuration, [], 0, 0, budget);
    const { measurement } = library.fitProviderRequest(model, prepared.messages, budget, configuration);
    const durationMs = Number((performance.now() - started).toFixed(1));
    const rawPairs = (prepared.messages.length - 2) / 2;
    assert.equal(prepared.history.contextOmitted, length - rawPairs);
    assert.ok(rawPairs > 48 && rawPairs <= length);
    assert.ok(returnedRows <= length);
    assert.ok(measurement.fits, JSON.stringify(measurement));
    assert.deepEqual(prepared.messages[0], { role: "system", content: instruction });
    assert.deepEqual(prepared.messages.at(-1), { role: "user", content: current });
    assert.match(prepared.messages.at(-2).content, new RegExp("^answer " + length + " "));
    if (rawPairs === length) assert.match(prepared.messages[1].content, /^user 1 /);
    else assert.doesNotMatch(prepared.messages[1].content, /^user 1 /);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM chat_messages WHERE conversation_id=?")
      .bind(scope.conversationId).first("n"), length * 2);
    t.diagnostic(JSON.stringify({ length, rawPairs, returnedRows, readRows, preparationWrites: 0,
      inputBudget: budget.inputTokens, estimatedTokens: measurement.estimatedInputTokens,
      utilization: Number((measurement.estimatedInputTokens / budget.inputTokens).toFixed(3)), durationMs }));

    if (length === 1000) {
      const edit = { ...input, mode: "edit", messageId: scope.conversationId + "u500" };
      const fork = await library.prepareHistoryGeneration(db, actor, edit, { ...target, branchId: requestId,
        position: 999, copyThrough: 998 }, "fixture-edit", instruction, model, configuration, [], 0, 0, budget);
      assert.equal(fork.history.branchId, requestId);
      assert.match(fork.messages.at(-2).content, /^answer 499 /);
      assert.ok(fork.messages.slice(1, -1).every(message => Number(message.content.split(" ")[1]) < 500));
    }
  }
});
