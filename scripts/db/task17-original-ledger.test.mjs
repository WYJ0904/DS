import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { migrateLocal, projectMigrations, withLocalDatabase } from "../db/local.mjs";
import { migrationNames, rows } from "../db/migrations.mjs";
import { migratedState, migrationProject, temporaryDirectory } from "../db/test-database.mjs";

const bundled = await build({ stdin: {
  resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: [
    'export * from "./server/ds-history-import/attachment-ledger";',
    'export { importDeepSeekSession } from "./server/ds-history-import/persist";',
    'export { parseDeepSeekV3Session } from "./server/ds-history-import/deepseek-v3";',
    'export { mutateConversation, readConversation } from "./server/ds-history/store";',
  ].join("\n"),
}, bundle: true, write: false, format: "esm", platform: "node" });
const { maxOriginalBytes, reserveOriginal: reserve,
  finishOriginal: finish, rejectOriginal: reject, originalCapacity: capacity, readOwnedOriginal: read,
  loadOriginals: load, loadLegacyOriginals, originalAttachmentWrites, queueExpiredOriginals, queueOriginalOrphans, pendingOriginalDeletes,
  noteOriginalDeleteFailure, confirmOriginalDeleted, importDeepSeekSession: persist, parseDeepSeekV3Session: parse,
  mutateConversation, readConversation } = await import("data:text/javascript;base64," +
  Buffer.from(bundled.outputFiles[0].text + "\n//# sourceURL=task17-d1-originals-fixture.mjs\n").toString("base64"));

const issuer = "https://synthetic-aeris.test";
const sha256 = "d".repeat(64);
const clock = (db) => db.prepare("SELECT unixepoch() AS now").first("now");
const opaque = () => randomBytes(32).toString("base64url");
const MiB = 1024 * 1024;
const gib = 1024 * MiB;
const physical = bytes => bytes + Math.ceil(bytes / MiB) * 28;
const candidate = (sourceFileId, bytes) => ({ sourceFileId, name: "fixture.png", mime: "image/png", bytes });

async function actor(db, userId) {
  const tokenDigest = opaque();
  const grantId = opaque();
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO users(id,status) VALUES(?,'active')").bind(userId),
    db.prepare("INSERT OR IGNORE INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer,userId,userId),
    db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) " +
      "VALUES(?,?,?,?,?,unixepoch(),unixepoch()+3600)").bind(tokenDigest,userId,issuer,userId,grantId),
  ]);
  return { db, actor: { userId, tokenDigest, issuer, subject: userId, grantId } };
}

async function job(auth, sourceIds) {
  const id = randomUUID();
  const lease = randomUUID();
  await auth.db.batch([
    auth.db.prepare("INSERT INTO ds_history_import_jobs(id,user_id,name,size,storage,format,phase,lease,lease_until,expires_at,retain_until) " +
      "VALUES(?,?,'fixture.zip',100,'r2','zip','importing',?,unixepoch()+600,unixepoch()+900,unixepoch()+1800)")
      .bind(id,auth.actor.userId,lease),
    ...sourceIds.map((sourceId, ordinal) => auth.db.prepare("INSERT INTO ds_history_import_items(" +
      "job_id,source_session_id,ordinal,message_count,branch_count,missing_attachments,warnings,selected,status) " +
      "VALUES(?,?,?,1,1,0,'[]',1,'pending')").bind(id,sourceId,ordinal)),
  ]);
  return { id, lease, scope: (sessionId) => ({ id, lease, sessionId }) };
}

function session(id, sourceFileId, bytes) {
  const timestamp = "2026-06-10T12:00:00.012345Z";
  return parse({ id, title: "Isolated import fixture", pinned: false, inserted_at: timestamp, updated_at: timestamp,
    current_message_id: 1, messages: [{ id: 1, parent_id: null, role: "USER", status: "FINISHED", inserted_at: timestamp,
      accumulated_token_usage: 0, search_enabled: false, thinking_enabled: false, fragments: [
        { type: "REQUEST", content: "Synthetic original" },
        { type: "FILE", files: [{ id: sourceFileId, file_name: "fixture.png", file_size: bytes, token_usage: null, is_image: true,
          inserted_at: timestamp, export_path: "proof.png", width: null, height: null }] },
      ] }] });
}
const availableMap = (id, bytes) => new Map([["proof.png", { name: "fixture.png", bytes, status: "available", downloadId: id }]]);

test("Task 17 R2 reservations can exceed 1 GiB for one account and still enforce shared storage atomically across all originals",
  { timeout: 100_000 }, async t => {
    const statePath = await migratedState(await temporaryDirectory(t));
    await withLocalDatabase({ statePath }, async db => {
      const owner = await actor(db, "quota-owner");
      const other = await actor(db, "quota-other");
      const target = "synthetic-quota-source";
      const claim = await job(owner, [target]);
      const scope = claim.scope(target);
      const evidence = [];
      assert.equal(maxOriginalBytes, 100 * MiB);
      for (let i = 0; i < 10; i++) {
        const r = await reserve(owner, scope, candidate("synthetic-file-" + i, 100 * MiB), 3 * gib);
        assert.equal(r.write, true);
        evidence.push(r.original);
      }
      const expandedAccount = gib + 24 * MiB;
      const deploymentLimit = physical(expandedAccount);
      const concurrentBytes = expandedAccount - 1000 * MiB;
      const results = await Promise.all([reserve(owner, scope, candidate("parallel-a", concurrentBytes), deploymentLimit),
        reserve(owner, scope, candidate("parallel-b", concurrentBytes), deploymentLimit)]);
      assert.equal(results.filter(row => row.write).length, 1);
      assert.equal(results.filter(row => row.reason === "storage_limit").length, 1);
      assert.equal((await capacity(owner, deploymentLimit)).accountUsed, expandedAccount);
      assert.equal((await capacity(owner, deploymentLimit)).siteRemaining, 0);
      const reused = await reserve(owner, scope, candidate("synthetic-file-0", 100 * MiB), 3 * gib);
      assert.equal(reused.original.id, evidence[0].id);
      assert.equal(reused.original.objectKey, evidence[0].objectKey);
      assert.equal((await reserve(owner, scope, candidate("synthetic-file-0", 99 * MiB), 3 * gib)).reason, "source_conflict");
      assert.equal((await reserve(owner, scope, candidate("too-large", 100 * MiB + 1), 3 * gib)).reason, "storage_limit");
      assert.deepEqual(await load(other, target), []);
      assert.equal((await reserve(other, scope, candidate("forged", 1), 3 * gib)).reason, "lease_lost");
      assert.equal(await finish(other, scope, evidence[0].id, evidence[0].objectKey, sha256), false);
      assert.equal((await capacity(other, 3 * gib)).accountUsed, 0);
      const otherScope = (await job(other, [target])).scope(target);
      assert.equal((await reserve(other, otherScope, candidate("site-denied", 1), gib)).reason, "storage_limit");
      for (let i = 0; i < 17; i++) assert.equal((await reserve(other, otherScope, candidate("original-" + i, 1), 2 * gib)).write, true);

      await db.prepare("UPDATE ds_history_import_jobs SET phase='cancelled' WHERE id=?").bind(claim.id).run();
      assert.equal((await load(owner, target)).every(record => record.state === "failed"), true);
      assert.equal((await capacity(owner, 3 * gib)).accountUsed, 0);
      assert.equal((await capacity(owner, 3 * gib)).siteUsed, physical(expandedAccount) + 17 * physical(1));
      const deletes = await pendingOriginalDeletes(db);
      assert.equal(deletes.length, 11);
      await Promise.all(deletes.map(({ objectKey }) => confirmOriginalDeleted(db, objectKey)));
      assert.equal((await capacity(owner, 3 * gib)).siteUsed, 17 * physical(1));
      assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    });
  });

test("Task 17 original activation stays atomic across checkout, retry, trash and purge while legacy bytes survive upgrade",
  { timeout: 125_000 }, async t => {
    const names = await migrationNames(projectMigrations);
    const migration = "0033_ds_history_originals.sql";
    const at = names.indexOf(migration);
    assert.ok(at >= 0);
    const project = await migrationProject(await temporaryDirectory(t), names.slice(0, at));
    await migrateLocal(project);
    const legacy = await withLocalDatabase(project, async db => {
      const owner = await actor(db, "legacy-owner");
      const oldDownload = randomUUID();
      const oldFile = randomUUID();
      const old = session("synthetic-legacy-session", oldFile, 5);
      const result = await persist(db, owner.actor, old, {
        attachments: availableMap(oldDownload, 5),
        attachWrites: (conversationId, fence) => [db.prepare("INSERT INTO ds_history_import_attachments(" +
          "id,conversation_id,name,mime,payload) SELECT ?3,?4,'fixture.png','image/png',?5 WHERE " + fence.sql)
          .bind(...fence.bindings,oldDownload,conversationId,"AQIDBAU=")],
      });
      return { owner: owner.actor, oldCid: result.conversationId, oldDownload, oldFile };
    });
    await cp(join(projectMigrations, migration), join(project.migrations, migration));
    await migrateLocal(project);
    await withLocalDatabase(project, async db => {
      const owner = { db, actor: legacy.owner };
      const other = await actor(db, "lifecycle-other");
      assert.equal(await db.prepare("SELECT payload FROM ds_history_import_attachments WHERE id=?").bind(legacy.oldDownload).first("payload"), "AQIDBAU=");
      assert.deepEqual(await loadLegacyOriginals(owner, "synthetic-legacy-session"), [{
        id: legacy.oldDownload, name: "fixture.png", mime: "image/png", bytes: 5, sourceFileId: legacy.oldFile,
      }]);
      assert.equal((await capacity(owner, gib)).accountUsed, 5);
      assert.equal((await capacity(other, gib)).accountUsed, 0);
      assert.equal((await capacity(other, gib)).siteUsed, 5);

      const sessionId = "synthetic-lifecycle-session";
      const fileId = randomUUID();
      const claim = await job(owner, [sessionId]);
      let scope = claim.scope(sessionId);
      const first = (await reserve(owner, scope, candidate(fileId, maxOriginalBytes), 2 * gib)).original;
      assert.equal(await read(owner, first.id), null);
      assert.equal(await reject(owner, scope, first.id, first.objectKey, "storage_unavailable", true), true);
      assert.equal((await capacity(owner, 2 * gib)).accountUsed, 5);
      assert.equal((await capacity(owner, 2 * gib)).siteUsed, 5 + physical(maxOriginalBytes));
      await noteOriginalDeleteFailure(db, first.objectKey);
      assert.deepEqual(await pendingOriginalDeletes(db), []);
      assert.equal(await db.prepare("SELECT deleted_at IS NULL AS pending FROM ds_history_original_deletions WHERE object_key=?")
        .bind(first.objectKey).first("pending"), 1);
      await confirmOriginalDeleted(db, first.objectKey);
      const second = (await reserve(owner, scope, candidate(fileId, maxOriginalBytes), 2 * gib)).original;
      assert.equal(second.id, first.id);
      assert.notEqual(second.objectKey, first.objectKey);
      assert.equal(second.attempts, 2);
      assert.equal(await finish(owner, scope, first.id, first.objectKey, sha256), false);
      assert.equal(await finish(owner, scope, second.id, second.objectKey, sha256), true);
      assert.equal(await read(owner, second.id), null);

      const replacementLease = randomUUID();
      await db.prepare("UPDATE ds_history_import_jobs SET lease=? WHERE id=?").bind(replacementLease,claim.id).run();
      scope = { ...scope, lease: replacementLease };
      const resumed = await reserve(owner, scope, candidate(fileId, maxOriginalBytes), 2 * gib);
      assert.equal(resumed.write, false);
      assert.equal(resumed.original.state, "staged");
      const imported = await persist(db, owner.actor, session(sessionId, fileId, maxOriginalBytes), {
        job: scope,
        attachments: availableMap(second.id, maxOriginalBytes),
        attachWrites: (conversationId, fence, ids) => originalAttachmentWrites(db, scope, conversationId, fence, ids),
      });
      const id = imported.conversationId;
      assert.deepEqual(await read(owner, second.id), {
        id: second.id, name: second.name, mime: second.mime, bytes: maxOriginalBytes, sha256, objectKey: second.objectKey,
      });
      assert.equal(await read(other, second.id), null);
      await db.prepare("UPDATE ds_history_import_jobs SET expires_at=? WHERE id=?").bind(await clock(db),claim.id).run();
      await queueExpiredOriginals(db);
      assert.ok(await read(owner, second.id));

      const replay = (await job(owner, [sessionId])).scope(sessionId);
      assert.equal((await reserve(owner, replay, candidate(fileId, maxOriginalBytes), 2 * gib)).write, false);
      assert.equal((await capacity(owner, 2 * gib)).accountUsed, maxOriginalBytes + 5);

      const live = await readConversation(db, owner.actor, id);
      const archived = await mutateConversation(db, owner.actor, id, live.revision, { action: "archive" });
      assert.ok(await read(owner, second.id));
      const trashed = await mutateConversation(db, owner.actor, id, archived.revision, { action: "delete" });
      assert.equal(await read(owner, second.id), null);
      assert.equal((await capacity(owner, 2 * gib)).accountUsed, maxOriginalBytes + 5);
      const restored = await mutateConversation(db, owner.actor, id, trashed.revision, { action: "restore" });
      assert.ok(await read(owner, second.id));
      const deleted = await mutateConversation(db, owner.actor, id, restored.revision, { action: "delete" });
      await mutateConversation(db, owner.actor, id, deleted.revision, { action: "purge" });
      assert.equal(await read(owner, second.id), null);
      assert.equal((await capacity(owner, 2 * gib)).accountUsed, 5);
      assert.equal((await capacity(owner, 2 * gib)).siteUsed, physical(maxOriginalBytes) + 5);
      assert.deepEqual(await pendingOriginalDeletes(db), [{ objectKey: second.objectKey }]);
      await confirmOriginalDeleted(db, second.objectKey);
      assert.equal((await capacity(owner, 2 * gib)).siteUsed, 5);
      // A stale uploader may materialize an old key after its earlier delete receipt.
      const uploadedAt = await clock(db) - 601;
      await queueOriginalOrphans(db, [{ objectKey: second.objectKey, bytes: physical(maxOriginalBytes), uploadedAt }]);
      assert.deepEqual(await pendingOriginalDeletes(db), [{ objectKey: second.objectKey }]);
      assert.equal((await capacity(owner, 2 * gib)).siteUsed, 5 + physical(maxOriginalBytes));
      await confirmOriginalDeleted(db, second.objectKey);
      assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    });
  });
