import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { migrateLocal, projectMigrations, withLocalDatabase } from "./local.mjs";
import { migrationNames, roleMemoryMigration, rows } from "./migrations.mjs";
import { migrationProject, temporaryDirectory } from "./test-database.mjs";

const issuer = "https://aeris.example.invalid";
const owner = { userId: "task19-owner", tokenDigest: "S".repeat(43) };
const outsider = { userId: "task19-outsider", tokenDigest: "T".repeat(43) };
const secondary = { ...owner, tokenDigest: "U".repeat(43) };
const fields = { name: "同名角色", description: "", personality: "", background: "", languageStyle: "", behavior: "", greeting: "" };
const error = code => value => value?.code === code;

async function loadStore(path) {
  const source = fileURLToPath(new URL(path, import.meta.url));
  const bundle = await build({ entryPoints: [source], bundle: true, write: false, format: "esm", platform: "node" });
  return import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
}

function session(db, actor) {
  return db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
    + " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)").bind(actor.tokenDigest, actor.userId, issuer, actor.userId, actor.tokenDigest);
}

async function conversation(db, actor, roleRef, messageRole = "user") {
  const conversationId = randomUUID(), branchId = randomUUID(), messageId = randomUUID();
  await db.batch([
    db.prepare("INSERT INTO conversations(id,user_id,role_key,role_ref,title) VALUES(?,?,'general',?,'Source chat')")
      .bind(conversationId, actor.userId, roleRef),
    db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(branchId, conversationId),
    db.prepare("UPDATE conversations SET active_branch_id=? WHERE id=?").bind(branchId, conversationId),
    db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,?,'Synthetic source statement')")
      .bind(messageId, conversationId, messageRole),
    db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)")
      .bind(branchId, conversationId, messageId),
  ]);
  return { conversationId, branchId, messageId };
}

async function completeMerge(db, from, keep) {
  const plan = "P".repeat(43), sandbox = "B".repeat(43), job = "J".repeat(43), key = "K".repeat(43), version = "V".repeat(43);
  await db.batch([
    db.prepare("INSERT INTO ds_account_merge_sandbox VALUES(?)").bind(sandbox),
    db.prepare("INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,"
      + "source_keys,proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,created_at,changed_at,expires_at)"
      + " VALUES(?,?,?,?,?,?,json_array(?),json_array(?),'current','current',?,'ds_merge_preview_v1',0,unixepoch(),unixepoch(),unixepoch()+600)")
      .bind(plan, from.userId, from.tokenDigest, from.tokenDigest, issuer, from.userId, key, key, version),
    db.prepare("INSERT INTO ds_account_merges(id,preview_id,version,sandbox_id,client_key,actor_user_id,issuer,actor_subject,"
      + "keep_user_id,config_user_id) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(job, plan, version, sandbox, key, from.userId, issuer, from.userId, keep.userId, keep.userId),
    ...[from, keep].map(actor => db.prepare("INSERT INTO ds_account_merge_members(merge_id,issuer,subject,user_id,label,verified_email,"
      + "email_verified_at,session_version,security_version) VALUES(?,?,?,?,'Fixture',?,datetime('now'),1,1)")
      .bind(job, issuer, actor.userId, actor.userId, actor.userId + "@example.invalid")),
    db.prepare("UPDATE ds_account_merges SET state='AUTHORIZATION_VERIFIED' WHERE id=?").bind(job),
    db.prepare("UPDATE ds_account_merges SET state='APPLYING',archive_summary=json_object('roleArchiveVersion',1) WHERE id=?").bind(job),
    db.prepare("UPDATE ds_account_merges SET state='VERIFYING' WHERE id=?").bind(job),
    db.prepare("UPDATE ds_account_merges SET state='COMMITTED',aeris_receipt='{}' WHERE id=?").bind(job),
  ]);
  return job;
}

test("0039 preserves 0038 and binds D1 role memory to verified source, role, owner and revision",
  { timeout: 180_000 }, async t => {
    const directory = await temporaryDirectory(t);
    const names = await migrationNames(projectMigrations);
    const roleVersion = names.indexOf(roleMemoryMigration);
    assert.ok(roleVersion > 0);
    const project = await migrationProject(directory, names.slice(0, roleVersion));
    const { statePath, configPath, migrations } = project;
    const makeDb = action => withLocalDatabase({ statePath, configPath }, action);
    const [memory, roles, before] = await Promise.all([
      loadStore("../../server/ds-role-memory/store.ts"),
      loadStore("../../server/ds-roles/store.ts"),
      migrateLocal(project),
    ]);
    const a = await makeDb(async db => {
      await db.batch([
        db.prepare("INSERT INTO users(id) VALUES(?),(?)").bind(owner.userId, outsider.userId),
        db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?),(?,?,?)")
          .bind(issuer, owner.userId, owner.userId, issuer, outsider.userId, outsider.userId),
        session(db, owner), session(db, outsider), session(db, secondary),
        db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(outsider.userId),
      ]);
      const first = await roles.createRole(db, owner, randomUUID(), { kind: "create", fields });
      await db.batch([
        db.prepare("INSERT INTO memory_entries(id,user_id,scope,role_key,content) VALUES('legacy-role',?,'role',?,'Legacy role text')")
          .bind(owner.userId, first.id),
        db.prepare("INSERT INTO ds_profile_memories(id,user_id,content,content_fingerprint,category,source_type,role_ref,confidence,"
          + "user_confirmed,authorized,sensitive,visibility,revision) VALUES(?,?,'Private profile',?,'other','manual',?,"
          + "'user_stated',1,1,0,'private',1)").bind(randomUUID(), owner.userId, "f".repeat(64), first.id),
      ]);
      return first;
    });
    await cp(join(projectMigrations, roleMemoryMigration), join(migrations, roleMemoryMigration));
    const after = await migrateLocal(project);
    assert.deepEqual(after.before, before.after);
    assert.equal(after.after.at(-1).name, roleMemoryMigration);

    await makeDb(async db => {
      const {
        clearRoleMemories, createRoleMemory, deleteRoleMemory, listRoleMemories, loadRoleMemoryContext,
        prepareRoleMemoryClear, setRoleMemorySettings, updateRoleMemory,
      } = memory;
      const list = (ref, filter) => listRoleMemories(db, owner, ref, filter);
      const optIn = async (actor, ref) => setRoleMemorySettings(db, actor, ref, true, (await listRoleMemories(db, actor, ref)).settings.revision);
      const recall = (ref, actor = owner) => loadRoleMemoryContext(db, actor, ref);
      const asRecall = ({ content, eventAt }) => ({ content, eventAt });
      const b = await roles.createRole(db, owner, randomUUID(), { kind: "create", fields });
      const foreign = await roles.createRole(db, outsider, randomUUID(), { kind: "create", fields });
      assert.deepEqual(await list(a.id), { roleStatus: "active", settings: { enabled: false, revision: 0 }, memories: [] });
      assert.equal((await rows(db, "SELECT content FROM ds_profile_memories"))[0].content, "Private profile");
      assert.equal((await rows(db, "SELECT content FROM memory_entries"))[0].content, "Legacy role text");
      const native = await conversation(db, owner, a.id);
      const secondNative = await conversation(db, owner, a.id);
      const wrongRole = await conversation(db, owner, b.id);
      const alien = await conversation(db, outsider, foreign.id);
      const assistant = await conversation(db, owner, a.id, "assistant");
      const imported = await conversation(db, owner, a.id);
      await db.prepare("INSERT INTO ds_deepseek_source_sessions(conversation_id,user_id,source_session_id,original_json)"
        + " VALUES(?,?,?,'{}')").bind(imported.conversationId, owner.userId, "import-fixture").run();
      await db.prepare("INSERT INTO ds_deepseek_source_messages(conversation_id,source_message_id,source_order,native_message_id,"
        + "fingerprint,original_json,display_json,context_eligible) VALUES(?,1,1,?,?,'{}','{}',1)")
        .bind(imported.conversationId, imported.messageId, "I".repeat(43)).run();
      for (const source of [wrongRole,alien,assistant,imported, { ...imported, messageId: null }, { ...native, branchId: secondNative.branchId },
        { ...native, messageId: secondNative.messageId }]) {
        await assert.rejects(createRoleMemory(db, owner, a.id, { content: "Untrusted provenance", source }, "explicit"),
          error("MEMORY_SOURCE_UNAVAILABLE"));
      }
      const appendedNativeMessage = randomUUID();
      await db.batch([
        db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user','Native follow-up')")
          .bind(appendedNativeMessage, imported.conversationId),
        db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,2)")
          .bind(imported.branchId, imported.conversationId, appendedNativeMessage),
      ]);
      const nativeFollowup = { ...imported, messageId: appendedNativeMessage };
      const appendedMemory = await createRoleMemory(db, owner, a.id, { content: "Approved native follow-up", source: nativeFollowup }, "explicit");
      assert.deepEqual(appendedMemory.source, nativeFollowup);
      await deleteRoleMemory(db, owner, a.id, appendedMemory.id, appendedMemory.revision);
      await assert.rejects(createRoleMemory(db, owner, a.id, { content: "界".repeat(171) }), /CHECK constraint failed/u);
      await assert.rejects(createRoleMemory(db, owner, a.id, { content: "Bad date", eventAt: "2024-02-31" }), error("INVALID_REQUEST"));
      await assert.rejects(createRoleMemory(db, outsider, a.id, { content: "Cross-account write" }), error("ROLE_NOT_FOUND"));
      await assert.rejects(listRoleMemories(db, outsider, a.id), error("ROLE_NOT_FOUND"));
      const entry = await createRoleMemory(db, owner, a.id,
        { content: "每周完成一次 100% 核对", category: "agreement", eventAt: "2026-11-25", source: native }, "explicit");
      assert.equal(entry.sourceType, "explicit");
      assert.deepEqual(entry.source, native);
      assert.equal(entry.roleVersion, 1);
      assert.equal(entry.eventAt, "2026-11-25T00:00:00.000Z");
      await assert.rejects(db.prepare("UPDATE ds_role_memories SET user_confirmed=0 WHERE id=?").bind(entry.id).run(),
        /CHECK constraint failed/u);
      assert.deepEqual(await recall(a.id), []);
      await optIn(owner, a.id);
      await optIn(owner, b.id);
      assert.deepEqual(await recall(a.id), [asRecall(entry)]);
      assert.deepEqual(await recall(b.id), []);
      assert.deepEqual(await recall(a.id, outsider), []);
      assert.deepEqual((await list(a.id, { q: "100%", category: "agreement" })).memories.map(item => item.id), [entry.id]);
      await assert.rejects(updateRoleMemory(db, owner, b.id, entry.id, { revision: 1, content: "Wrong role" }),
        error("MEMORY_NOT_FOUND"));
      await assert.rejects(createRoleMemory(db, owner, a.id, { content: "每周完成一次 １００％ 核对" }), error("MEMORY_DUPLICATE"));

      const changed = await roles.mutateRole(db, owner, a.id, a.revision, { kind: "edit", fields: { name: "修改后的角色" } });
      assert.equal(changed.version, 2);
      assert.equal((await list(a.id)).memories[0].roleVersion, 1);
      assert.deepEqual(await recall(a.id), [asRecall(entry)]);
      const copied = await roles.createRole(db, owner, randomUUID(), { kind: "copy", sourceId: a.id });
      assert.deepEqual(await list(copied.id), { roleStatus: "active", settings: { enabled: false, revision: 0 }, memories: [] });
      const archived = await roles.mutateRole(db, owner, a.id, changed.revision, { kind: "archive" });
      assert.equal((await list(a.id)).roleStatus, "archived");
      await assert.rejects(list(a.id, { forChat: true }), error("ROLE_INACTIVE"));
      assert.deepEqual(await recall(a.id), []);
      await assert.rejects(createRoleMemory(db, owner, a.id, { content: "Archived entry" }), error("ROLE_INACTIVE"));
      await assert.rejects(updateRoleMemory(db, owner, a.id, entry.id, { revision: 1, authorized: false }), error("ROLE_INACTIVE"));
      const restored = await roles.mutateRole(db, owner, a.id, archived.revision, { kind: "restore" });
      assert.deepEqual(await recall(a.id), [asRecall(entry)]);

      const edits = await Promise.allSettled([
        updateRoleMemory(db, owner, a.id, entry.id, { revision: 1, content: "每月一次" }),
        updateRoleMemory(db, secondary, a.id, entry.id, { revision: 1, content: "每两周一次" }),
      ]);
      const winners = edits.filter(result => result.status === "fulfilled");
      const losers = edits.filter(result => result.status === "rejected");
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 1);
      assert.equal(losers[0].reason?.code, "MEMORY_REVISION_CONFLICT");
      assert.deepEqual(winners[0].value.source, native);
      const current = winners[0].value;
      const revoked = await updateRoleMemory(db, owner, a.id, current.id, { revision: current.revision, authorized: false });
      assert.equal(revoked.authorized, false);
      assert.deepEqual(await recall(a.id), []);
      const renewed = await updateRoleMemory(db, owner, a.id, current.id, { revision: revoked.revision, authorized: true });
      assert.deepEqual(await recall(a.id), [asRecall(renewed)]);

      const fork = randomUUID();
      await db.batch([
        db.prepare("INSERT INTO chat_history_branches(id,conversation_id,parent_branch_id,fork_message_id) VALUES(?,?,?,?)")
          .bind(fork,native.conversationId,native.branchId,native.messageId),
        db.prepare("UPDATE conversations SET active_branch_id=? WHERE id=?").bind(fork,native.conversationId),
      ]);
      assert.deepEqual(await recall(a.id), []);
      assert.deepEqual((await list(a.id, { forChat: true })).memories, []);
      assert.equal((await list(a.id)).memories[0].id, entry.id);
      await assert.rejects(createRoleMemory(db, owner, a.id, { content: "Abandoned branch", source: native }), error("MEMORY_SOURCE_UNAVAILABLE"));
      await db.prepare("UPDATE conversations SET active_branch_id=? WHERE id=?").bind(native.branchId,native.conversationId).run();
      assert.deepEqual(await recall(a.id), [asRecall(renewed)]);
      await db.prepare("UPDATE conversations SET deleted_at=datetime('now') WHERE id=?").bind(native.conversationId).run();
      assert.deepEqual(await recall(a.id), []);
      await db.prepare("UPDATE conversations SET deleted_at=NULL WHERE id=?").bind(native.conversationId).run();
      assert.deepEqual(await recall(a.id), [asRecall(renewed)]);
      await db.prepare("INSERT INTO chat_history_invalidations(user_id,conversation_id,message_id,kind) VALUES(?,?,?,'fork')")
        .bind(owner.userId,native.conversationId,native.messageId).run();
      assert.deepEqual(await recall(a.id), []);
      assert.deepEqual((await list(a.id)).memories, []);
      const purgeSource = await createRoleMemory(db, owner, a.id, { content: "Purge source entry", source: secondNative });
      await db.prepare("DELETE FROM chat_history_branch_messages WHERE branch_id=? AND message_id=?")
        .bind(secondNative.branchId,secondNative.messageId).run();
      assert.deepEqual(await rows(db, "SELECT id FROM ds_role_memories WHERE id=?", purgeSource.id), []);

      const removable = await createRoleMemory(db, owner, a.id, { content: "Scrub this entry" });
      const firstClear = await prepareRoleMemoryClear(db, owner, a.id);
      assert.equal(firstClear.count, 1);
      await assert.rejects(clearRoleMemories(db, secondary, a.id, firstClear.confirmationToken), error("MEMORY_CONFIRMATION_EXPIRED"));
      assert.deepEqual(await deleteRoleMemory(db, owner, a.id, removable.id, removable.revision), { deleted: true });
      assert.deepEqual(await recall(a.id), []);
      assert.deepEqual(await rows(db, "SELECT content,content_fingerprint,authorized,deleted_at IS NOT NULL AS deleted"
        + " FROM ds_role_memories WHERE id=?", removable.id), [{ content: null, content_fingerprint: null, authorized: 0, deleted: 1 }]);
      await assert.rejects(clearRoleMemories(db, owner, a.id, firstClear.confirmationToken), error("MEMORY_CONFIRMATION_EXPIRED"));
      await createRoleMemory(db, owner, a.id, { content: "Clear scoped entry" });
      await createRoleMemory(db, owner, b.id, { content: "Keep other role entry" });
      const secondClear = await prepareRoleMemoryClear(db, owner, a.id);
      assert.deepEqual(await clearRoleMemories(db, owner, a.id, secondClear.confirmationToken), { cleared: true, count: 1 });
      assert.deepEqual(await recall(b.id), [{ content: "Keep other role entry", eventAt: null }]);
      assert.deepEqual(await rows(db, "SELECT id FROM ds_role_memories WHERE role_ref=?", a.id), []);

      await createRoleMemory(db, owner, a.id, { content: "Remove role entry" });
      await roles.mutateRole(db, owner, a.id, restored.revision, { kind: "delete" });
      await assert.rejects(list(a.id), error("ROLE_NOT_FOUND"));
      assert.deepEqual(await rows(db, "SELECT id FROM ds_role_memories WHERE role_ref=?", a.id), []);
      assert.deepEqual(await rows(db, "SELECT role_ref FROM ds_role_memory_settings WHERE role_ref=?", a.id), []);
      assert.deepEqual(await recall(b.id), [{ content: "Keep other role entry", eventAt: null }]);

      await optIn(outsider, "general");
      await createRoleMemory(db, outsider, "general", { content: "Independent keep account memory" });
      const mergeToken = await prepareRoleMemoryClear(db, owner, b.id);
      assert.equal(mergeToken.count, 1);
      await completeMerge(db, owner, outsider);
      assert.deepEqual(await recall(b.id), []);
      assert.deepEqual(await recall("general", outsider), [{ content: "Independent keep account memory", eventAt: null }]);
      assert.deepEqual(await rows(db, "SELECT user_id,role_ref,authorized FROM ds_role_memories WHERE role_ref=?", b.id),
        [{ user_id: owner.userId, role_ref: b.id, authorized: 0 }]);
      assert.deepEqual(await rows(db, "SELECT user_id FROM ds_role_memory_clear_tokens WHERE user_id=?", owner.userId), []);
      assert.deepEqual(await rows(db, "SELECT role_ref,enabled FROM ds_role_memory_settings WHERE user_id=?", owner.userId),
        [{ role_ref: b.id, enabled: 0 }]);

      const admin = db.prepare("INSERT INTO ds_admin_events(id,actor_user_id,actor_role,user_id,action) VALUES(?,?,'admin',?,?)");
      await admin.bind(randomUUID(), outsider.userId, owner.userId, "delete").run();
      for (const table of ["ds_role_memories", "ds_role_memory_clear_tokens", "ds_role_memory_settings"]) {
        assert.deepEqual(await rows(db, "SELECT user_id FROM " + table + " WHERE user_id=?", owner.userId), []);
      }
      assert.deepEqual(await recall("general", outsider), [{ content: "Independent keep account memory", eventAt: null }]);
      assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    });
  });
