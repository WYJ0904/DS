import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { unstable_splitSqlQuery } from "wrangler";
import { fixture } from "./task21-history-retrieval-fixture.mjs";

const { outputFiles } = await build({
  stdin: { contents: [
    'export { prepareBatchedInheritance } from "./server/ds-role-inheritance/batches.ts";',
    'export { readInheritanceBatch } from "./server/ds-role-inheritance/sources.ts";',
    'export { parseInheritanceSuggestions } from "./server/ds-role-inheritance/suggestions.ts";',
    'export { enqueueContextCompression, prioritizeContextCompression } from "./server/ds-context/jobs.ts";',
    'export { writeContextCompressionSettings } from "./server/ds-context/settings.ts";',
  ].join("\n"), resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts" },
  platform: "neutral", format: "esm", mainFields: ["module", "main"], bundle: true, write: false,
});
const workflow = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));

async function applyMigration(db, name) {
  const text = await readFile(new URL("../../migrations/" + name, import.meta.url), "utf8");
  await db.batch(unstable_splitSqlQuery(text).map(sql => db.prepare(sql)));
}

async function sessionActor(db, userId) {
  return { userId, tokenDigest: await db.prepare("SELECT token_digest FROM ds_sessions WHERE user_id=? AND revoked_at IS NULL")
    .bind(userId).first("token_digest") };
}

test("Task 38 preserves earlier inheritance records and batches the whole selected imported branch", { timeout: 120_000 }, async t => {
  const names = ["first", "second", "third", "fourth"].map(name => "task38-" + name);
  const early = "我平时喜欢在朝雾公园散步，首选松树小径。";
  const anchors = Array.from({ length: 35 }, (_, index) => "我长期喜欢收集明信片，编号为 " + String(index + 2) + "。");
  const long = "我们以前一起在湖边写诗。" + "长记录里留存了许多寻常交流。".repeat(1000) + "最后的特殊约定是每周日交换一封信。";
  const extraRecords = names.map((key, index) => ({ key, text: index ? "我平时喜欢读纪实文章。" : early,
    imported: true, extraMessages: index ? [] : [long, ...anchors] }));
  const app = await fixture(t, { through: 84, extraRecords: [...extraRecords,
    { key: "task38-peer", text: "这是另一个账户的导入。", account: "peer", imported: true }] });
  const { db, owner, peer, seeded } = app;
  const source = seeded.locations.get(names[0]);
  const actor = await sessionActor(db, owner.userId);
  const peerActor = await sessionActor(db, peer.userId);
  const legacy = randomUUID();
  await db.batch([
    db.prepare(`INSERT INTO ds_role_inheritance_runs(id,user_id,session_digest,selection_digest,source_count,status,created_at,updated_at,expires_at)
      VALUES(?,?,?,?,1,'review',unixepoch(),unixepoch(),unixepoch()+3600)`)
      .bind(legacy, owner.userId, actor.tokenDigest, createHash("sha256").update(legacy).digest("base64url")),
    db.prepare("INSERT INTO ds_role_inheritance_sources(run_id,conversation_id,branch_id,import_revision) SELECT ?,conversation_id,?,revision FROM ds_deepseek_source_sessions WHERE conversation_id=?")
      .bind(legacy, source.branchId, source.id),
  ]);
  await db.prepare(`INSERT INTO ds_deepseek_source_messages(conversation_id,source_message_id,source_order,native_message_id,
    fingerprint,original_json,display_json,context_eligible)
    SELECT conversation_id,position,position,message_id,printf('%043d',position),'{}','{}',1
    FROM chat_history_branch_messages WHERE branch_id=? AND position>1`).bind(source.branchId).run();

  await applyMigration(db, "0085_ds_role_inheritance_batches.sql");
  await applyMigration(db, "0086_ds_context_compression_jobs.sql");
  assert.equal(await db.prepare("SELECT status FROM ds_role_inheritance_runs WHERE id=?").bind(legacy).first("status"), "review");
  assert.equal(await db.prepare("SELECT branch_id FROM ds_role_inheritance_sources WHERE run_id=?").bind(legacy).first("branch_id"), source.branchId);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);

  const selection = names.map(key => seeded.locations.get(key).id);
  const key = randomUUID();
  const prepared = await workflow.prepareBatchedInheritance(db, actor, selection, null, key);
  assert.equal(prepared.sourceCount, 4);
  assert.equal((await workflow.prepareBatchedInheritance(db, actor, selection.toReversed(), null, key)).id, prepared.id);
  await assert.rejects(workflow.prepareBatchedInheritance(db, actor, selection.slice(1), null, key),
    { code: "INHERITANCE_RUN_CONFLICT" });
  await assert.rejects(workflow.prepareBatchedInheritance(db, peerActor, selection, null, randomUUID()),
    { code: "INHERITANCE_SOURCE_UNAVAILABLE" });
  const all = await workflow.prepareBatchedInheritance(db, actor, null, null, randomUUID());
  assert.ok(all.sourceCount >= 4);
  assert.equal(await db.prepare("SELECT 1 FROM ds_role_inheritance_sources WHERE run_id=? AND conversation_id=?")
    .bind(all.id, seeded.locations.get("task38-peer").id).first(), null);

  const scope = { conversationId: source.id, branchId: source.branchId, throughPosition: anchors.length + 2,
    title: "", updatedAt: "", importRevision: 0 };
  let cursor = { position: 0, kind: 0, offset: 0 };
  const excerpts = [];
  for (let round = 0; round < 30; round++) {
    const page = await workflow.readInheritanceBatch(db, actor, { ...scope, ...cursor });
    excerpts.push(...page.excerpts);
    cursor = page.cursor;
    if (page.finished) break;
  }
  assert.equal(excerpts[0].text, early);
  assert.equal(excerpts.at(-1).text, anchors.at(-1));
  assert.equal(excerpts.filter(item => item.position === 2).map(item => item.text).join(""), long);
  const first = excerpts.find(item => item.quoteId && item.position === 1);
  const response = { suggestions: Array.from({ length: 13 }, (_, index) => ({
    kind: "roleMemory", nature: "preference", source: first.quoteId, evidence: first.text, content: "交流偏好 " + index,
  })) };
  assert.equal(workflow.parseInheritanceSuggestions(response, [first], true).length, 13);

  await workflow.writeContextCompressionSettings(db, actor, {
    revision: 0, enabled: true, authorized: true, modelMode: "current", modelId: null, allowCrossProvider: false,
  });
  const compression = { conversationId: source.id, branchId: source.branchId, revision: source.revision };
  await Promise.all([5, 15, 26].map(beforePosition => workflow.enqueueContextCompression(db, actor, { ...compression, beforePosition })));
  await workflow.prioritizeContextCompression(db, actor, source.id, source.branchId);
  assert.deepEqual(await db.prepare("SELECT count(*) AS n,max(before_position) AS target,max(priority_at)>0 AS prioritized FROM ds_context_compression_jobs")
    .first(), { n: 1, target: 26, prioritized: 1 });
  assert.equal(await db.prepare("SELECT count(*) FROM chat_history_branch_messages WHERE branch_id=?")
    .bind(source.branchId).first("count(*)"), anchors.length + 2);
});
