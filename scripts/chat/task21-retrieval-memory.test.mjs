import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { fixture } from "./task21-history-retrieval-fixture.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const digest = (value, encoding = "hex") => createHash("sha256").update(value).digest(encoding);

test("authorized profile, role, branch memory and current summary are retrieved from live sources", async t => {
  const { db, owner, peer, call, attemptedProviderCalls } = await fixture(t);
  const { outputFiles } = await build({
    entryPoints: [root + "server/ds-history-retrieval/search.ts"],
    bundle: true, write: false, format: "esm", platform: "neutral", mainFields: ["module", "main"],
  });
  const { searchVerifiedHistory } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const actor = {
    userId: owner.userId,
    tokenDigest: digest(owner.cookie[0].slice("__Host-ds-session=".length), "base64url"),
  };
  const peerActor = {
    userId: peer.userId,
    tokenDigest: digest(peer.cookie[0].slice("__Host-ds-session=".length), "base64url"),
  };
  const [conversationId, branchId, siblingId, messageId, profileId, roleId, otherRoleId, memoryId, siblingMemoryId] =
    Array.from({ length: 9 }, randomUUID);
  const earlier = "2021-06-12T10:30:00.000Z";
  const profile = "银杏画像锚点";
  const role = "HarbourRoleAnchor";
  const incompatibleRole = "HarbourRoleAnchor another role scope";
  const conversation = "石榴会话锚点";
  const sibling = "昙花分支锚点";
  const summaryText = "京都保存锚点被记录";
  const statement = (sql, ...values) => db.prepare(sql).bind(...values);
  const roleMemory = (id, roleRef, content) => statement(
    "INSERT INTO ds_role_memories(id,user_id,role_ref,category,content,content_fingerprint,event_at,source_type,created_at,updated_at)"
      + " VALUES(?,?,?,'fact',?,?,?,'manual',?,?)", id, owner.userId, roleRef, content, digest(content), earlier, earlier, earlier);
  const conversationMemory = (id, branch, content) => statement(
    "INSERT INTO ds_conversation_memories(id,user_id,conversation_id,branch_id,category,content,event_at,source_type,source_history_revision,created_at,updated_at)"
      + " VALUES(?,?,?,?,'fact',?,?,'manual',1,?,?)", id, owner.userId, conversationId, branch, content, earlier, earlier, earlier);
  await db.batch([
    statement("INSERT INTO conversations(id,user_id,role_key,title) VALUES(?,?,'general','Layered history fixture')", conversationId, owner.userId),
    statement("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)", branchId, conversationId),
    statement("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)", siblingId, conversationId),
    statement("UPDATE conversations SET active_branch_id=? WHERE id=?", branchId, conversationId),
    statement("INSERT INTO chat_messages(id,conversation_id,role,content,created_at) VALUES(?,?,'user',?,?)",
      messageId, conversationId, summaryText, earlier),
    statement("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)",
      branchId, conversationId, messageId),
    statement("INSERT INTO ds_profile_memory_settings(user_id,enabled) VALUES(?,1)", owner.userId),
    statement("INSERT INTO ds_profile_memories(id,user_id,content,content_fingerprint,category,source_type,role_ref,confidence,"
      + "user_confirmed,authorized,sensitive,visibility,revision,created_at,updated_at)"
      + " VALUES(?,?,?,?,'background','manual','writing','user_stated',1,1,0,'shared',1,?,?)",
    profileId, owner.userId, profile, digest(profile), earlier, earlier),
    statement("INSERT INTO ds_role_memory_settings(user_id,role_ref,enabled) VALUES(?,'general',1),(?,'writing',1)", owner.userId, owner.userId),
    roleMemory(roleId, "general", role),
    roleMemory(otherRoleId, "writing", incompatibleRole),
    statement("INSERT INTO ds_conversation_memory_settings(conversation_id,user_id,enabled) VALUES(?,?,1)", conversationId, owner.userId),
    conversationMemory(memoryId, branchId, conversation),
    conversationMemory(siblingMemoryId, siblingId, sibling),
    statement("INSERT INTO ds_history_retrieval_settings(user_id,role_ref,mode,revision) VALUES(?,'general','conversation',1)", owner.userId),
  ]);
  const rebuilt = await call(owner, "/api/conversation-memory", { method: "POST",
    data: { action: "rebuild", conversationId, branchId, historyRevision: 1 } });
  assert.equal(rebuilt.payload.summary.state, "current");
  assert.equal(rebuilt.payload.summary.coverage.messageId, messageId);
  await call(owner, "/api/history/retrieval/index", { method: "POST", data: {} });

  const scope = { roleRef: "general", mode: "conversation", conversationId, branchId, revision: 1,
    beforePosition: 2, beforeTimestamp: null,
    layers: { profile: true, role: true, conversation: true, summary: true } };
  const search = (text, selected = scope, account = actor) => searchVerifiedHistory(db, account, text, selected);
  const foundProfile = (await search(profile)).items;
  assert.ok(foundProfile.some(hit => hit.id === "profile:" + profileId && hit.source.status === "confirmed"));
  const foundRole = (await search(role)).items;
  assert.ok(foundRole.some(hit => hit.id === "role:" + roleId && hit.source.timestamp === earlier));
  assert.ok(foundRole.every(hit => hit.id !== "role:" + otherRoleId));
  const dated = (await search("２０２１／０６／１２")).items;
  assert.ok(dated.some(hit => hit.id === "role:" + roleId && hit.source.timestamp === earlier && hit.snippet === role));
  assert.ok(dated.every(hit => hit.id !== "role:" + otherRoleId));
  const foundConversation = (await search(conversation)).items;
  assert.ok(foundConversation.some(hit => hit.id === "conversation:" + memoryId && hit.source.conversationId === conversationId));
  const foundSummary = (await search(summaryText)).items;
  assert.ok(foundSummary.some(hit => hit.id === "summary:" + branchId && hit.source.messageId === messageId
    && hit.source.branchId === branchId && hit.source.status === "derived"));
  assert.deepEqual((await search(sibling)).items, []);
  assert.deepEqual((await search(profile, scope, peerActor)).items, []);

  await statement("UPDATE ds_profile_memories SET visibility='private',revision=revision+1 WHERE id=?", profileId).run();
  assert.deepEqual((await search(profile)).items, []);
  assert.deepEqual((await search(summaryText)).items, []);
  await statement("UPDATE ds_profile_memories SET visibility='shared',revision=revision+1 WHERE id=?", profileId).run();
  await call(owner, "/api/history/retrieval/index", { method: "POST", data: {} });
  assert.ok((await search(profile)).items.some(hit => hit.id === "profile:" + profileId));
  assert.deepEqual((await statement("SELECT scope,scope_key AS key FROM ds_history_retrieval_boundaries WHERE user_id=? ORDER BY scope",
    owner.userId).all()).results, [{ scope: "profile", key: "" }]);

  // Withdraw recall while retaining the owner-visible index row. Authority must reject it.
  await statement("UPDATE ds_profile_memory_settings SET enabled=0 WHERE user_id=?", owner.userId).run();
  assert.equal(await statement("SELECT count(*) AS n FROM ds_history_index_documents WHERE kind='profile' AND source_id=?", profileId)
    .first("n"), 1);
  assert.deepEqual((await search(profile)).items, []);
  assert.ok((await search(profile, { roleRef: "general", scope: "active" })).items.some(hit => hit.id === "profile:" + profileId));
  assert.deepEqual((await search(summaryText)).items, []);
  const oldSource = (await search(summaryText, { roleRef: "general", scope: "active" })).items;
  assert.ok(oldSource.some(hit => hit.source.kind === "message" && hit.source.messageId === messageId));
  assert.ok(oldSource.every(hit => hit.source.kind !== "summary"));
  const privateRebuild = await call(owner, "/api/conversation-memory", { method: "POST",
    data: { action: "rebuild", conversationId, branchId, historyRevision: 1 } });
  assert.equal(privateRebuild.payload.summary.content, "");
  assert.equal(privateRebuild.payload.summary.coverage, null);

  await statement("UPDATE conversations SET archived_at=? WHERE id=?", "2026-11-25T00:00:00.000Z", conversationId).run();
  assert.deepEqual((await search(summaryText)).items, []);
  assert.deepEqual((await search(conversation)).items, []);
  assert.equal(attemptedProviderCalls.length, 0);
});
