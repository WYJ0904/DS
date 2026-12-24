import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "../db/task27/schema.mjs";

const localDatabase = "00000000-0000-4000-8000-000000000001";
const importPrefix = "ds-history-import/v1/";
const scopeKey = "ds-history-control/v1/maintenance-scope";
const maintenanceScript = fileURLToPath(new URL("../../cloudflare/ds-history-import-maintenance.ts", import.meta.url));

function encryptedChunk(label) {
  const bytes = Buffer.from("Synthetic history import chunk " + label);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", randomBytes(32), nonce);
  cipher.setAAD(Buffer.from("0"));
  return {
    size: bytes.length,
    hash: createHash("sha256").update(bytes).digest("base64url"),
    payload: Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]),
  };
}

test("Task 17 scheduled maintenance deletes expired staging and orphans while preserving active imports", { timeout: 100_000 }, async t => {
  let runtime;
  t.after(async () => { await runtime?.dispose(); });
  const bundle = await build({ bundle: true, write: false, format: "esm", platform: "browser", entryPoints: [maintenanceScript] });
  const outbound = [];
  const installation = randomUUID();
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: "2026-11-18",
    d1Databases: { DB: localDatabase },
    r2Buckets: { DS_HISTORY_IMPORT_BUCKET: "ds-task17-maintenance-test",
      DS_HISTORY_IMPORT_ORIGINAL_BUCKET: "ds-task17-original-maintenance-test" },
    bindings: { DS_ENV: "preview", DS_HISTORY_IMPORT_MAINTENANCE_ENABLED: "true",
      DS_HISTORY_IMPORT_MAINTENANCE_SCOPE_ID: installation },
    cf: false,
    outboundService: request => { outbound.push(request.url); return new Response(null, { status: 503 }); },
  }));
  const db = await runtime.getD1Database("DB");
  await applyFixtureMigrations(db);
  const bucket = await runtime.getR2Bucket("DS_HISTORY_IMPORT_BUCKET");
  const originals = await runtime.getR2Bucket("DS_HISTORY_IMPORT_ORIGINAL_BUCKET");
  const worker = await runtime.getWorker();
  const migrations = await db.prepare("SELECT name FROM d1_migrations WHERE name IN (?,?,?) ORDER BY id")
    .bind("0032_ds_history_import_maintenance.sql", "0033_ds_history_originals.sql", "0034_ds_history_import_maintenance_guard.sql").all();
  assert.deepEqual(migrations.results.map(row => row.name), [
    "0032_ds_history_import_maintenance.sql", "0033_ds_history_originals.sql", "0034_ds_history_import_maintenance_guard.sql",
  ]);

  const account = randomUUID();
  const jobId = () => randomUUID();
  const keyFor = (id, part = 0) => importPrefix + id + "/" + part + "/" + randomUUID();
  const job = id => db.prepare("SELECT phase FROM ds_history_import_jobs WHERE id=?").bind(id).first("phase");
  const chunk = id => db.prepare("SELECT ciphertext,object_key FROM ds_history_import_chunks WHERE job_id=?").bind(id).first();
  await db.prepare("INSERT INTO users(id) VALUES (?)").bind(account).run();

  async function seedJob(label, { expired, storage, link, retire = false, keyOverride }) {
    const id = jobId();
    const prepared = encryptedChunk(label);
    const key = storage === "r2" ? keyOverride ?? keyFor(id) : null;
    if (key) await bucket.put(key, prepared.payload);
    await db.prepare("INSERT INTO ds_history_import_jobs "
      + "(id,user_id,name,size,storage,format,phase,next_chunk,uploaded_bytes,expires_at,retain_until) "
      + "VALUES (?1,?2,?3,?4,?5,'zip','uploading',?6,?7,unixepoch()+?8,unixepoch()+?9)")
      .bind(id, account, label + ".zip", prepared.size, storage, Number(link), link ? prepared.size : 0,
        expired ? -60 : 600, retire ? -60 : 1200).run();
    if (link) {
      await db.prepare("INSERT INTO ds_history_import_chunks(job_id,part,hash,ciphertext,object_key) VALUES (?1,0,?2,?3,?4)")
        .bind(id, prepared.hash, key ? null : prepared.payload.toString("base64"), key).run();
    }
    return { id, key, payload: prepared.payload };
  }

  const expiredD1 = await seedJob("expired-d1", { expired: true, storage: "d1", link: true });
  const expiredLinked = await seedJob("expired-linked", { expired: true, storage: "r2", link: true, retire: true });
  const expiredOrphan = await seedJob("expired-orphan", { expired: true, storage: "r2", link: false });
  const activeLinked = await seedJob("active-linked", { expired: false, storage: "r2", link: true });
  const activeUpload = await seedJob("active-unlinked", { expired: false, storage: "r2", link: false });
  const activeD1 = await seedJob("active-d1", { expired: false, storage: "d1", link: true });
  const outsidePrefix = await seedJob("expired-foreign", {
    expired: true, storage: "r2", link: true, keyOverride: "task17-unrelated/unmodified",
  });
  const recentUnmatched = keyFor(jobId());
  const recentPayload = encryptedChunk("unmatched-in-grace").payload;
  await bucket.put(recentUnmatched, recentPayload);
  assert.equal((await bucket.list()).objects.length, 6);
  await db.prepare("INSERT INTO ds_history_import_maintenance_guard (id,environment,installation_id) VALUES (1,'preview',?)")
    .bind(installation).run();
  await bucket.put(scopeKey, ["preview", installation, "staging"].join("\n"));
  // An accidentally swapped bucket must remain protected even after arming the worker.
  await originals.put(scopeKey, ["preview", installation, "staging"].join("\n"));
  const permanentKey = "ds-history-original/v1/" + randomUUID();
  await originals.put(permanentKey, activeD1.payload);
  await db.prepare("INSERT INTO ds_history_original_deletions(object_key,bytes) VALUES (?,?)")
    .bind(permanentKey, activeD1.payload.length).run();
  const stamp = seconds => new Date(Date.now() - 30 * 86_400_000 + seconds * 1000).toISOString();
  const oldChat = randomUUID(), recentChat = randomUUID(), archivedChat = randomUUID(), blockedChat = randomUUID();
  const oldMessage = randomUUID(), oldBranch = randomUUID(), providerFile = randomUUID();
  const importedKey = "ds-history-original/v1/" + randomUUID();
  await originals.put(importedKey, activeD1.payload);
  await db.batch([
    ...[[oldChat, stamp(-60), null], [recentChat, stamp(120), null], [archivedChat, null, stamp(-60)], [blockedChat, stamp(-60), null]]
      .map(([id, deletedAt, archivedAt]) => db.prepare(
        "INSERT INTO conversations(id,user_id,role_key,title,deleted_at,archived_at) VALUES(?,?,'general','fixture',?,?)",
      ).bind(id, account, deletedAt, archivedAt)),
    db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user','synthetic private text')")
      .bind(oldMessage, oldChat),
    db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(oldBranch, oldChat),
    db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)")
      .bind(oldBranch, oldChat, oldMessage),
    db.prepare("INSERT INTO memory_entries(id,user_id,scope,conversation_id,content) VALUES(?,?,'conversation',?,'synthetic private memory')")
      .bind(randomUUID(), account, oldChat),
    db.prepare(`INSERT INTO ds_history_originals(id,user_id,source_session_id,source_file_id,conversation_id,name,mime,
      bytes,sha256,object_key,state,job_id,job_lease) VALUES(?,?,'source-chat','source-file',?,'fixture.png','image/png',
      ?,?,?,'ready','fixture','fixture')`).bind(randomUUID(), account, oldChat, activeD1.payload.length - 28,
      createHash("sha256").update("fixture").digest("hex"), importedKey),
    db.prepare(`INSERT INTO chat_history_files(id,conversation_id,user_id,model_id,credential_revision,content_hash,
      name,kind,format,bytes,purpose,state,created_at,dispatched_at,expires_at,expiry_unverified)
      VALUES(?,?,?,'fixture',1,?,'fixture.pdf','document','pdf',4,'user_data','delete_pending',
        unixepoch()-300,unixepoch()-300,unixepoch()-1,1)`)
      .bind(providerFile, blockedChat, account, createHash("sha256").update(activeD1.payload).digest("base64url")),
  ]);
  const conversation = id => db.prepare("SELECT id FROM conversations WHERE id=?").bind(id).first();
  const run = () => worker.scheduled({ cron: "*/15 * * * *" });

  assert.equal((await run()).outcome, "ok"); // D1 emergency stop is default-disabled.
  assert.ok(await chunk(expiredLinked.id));
  assert.ok(await conversation(oldChat));
  await db.prepare("UPDATE ds_history_import_maintenance_guard SET enabled=1 WHERE id=1").run();
  assert.notEqual((await run()).outcome, "ok");
  assert.ok(await chunk(expiredLinked.id));
  assert.ok(await originals.head(permanentKey));
  await originals.put(scopeKey, ["preview", installation, "originals"].join("\n"));
  const existingLease = randomUUID();
  await db.prepare("UPDATE ds_history_import_maintenance_guard SET lease_token=?,lease_until=unixepoch()+600 WHERE id=1")
    .bind(existingLease).run();
  assert.equal((await run()).outcome, "ok");
  assert.ok(await chunk(expiredLinked.id));
  assert.equal(await db.prepare("SELECT lease_token FROM ds_history_import_maintenance_guard WHERE id=1").first("lease_token"),
    existingLease);

  await db.prepare("UPDATE ds_history_import_maintenance_guard SET lease_until=unixepoch()-1 WHERE id=1").run();
  assert.equal((await run()).outcome, "ok");
  assert.equal(await conversation(oldChat), null);
  assert.equal(await originals.head(importedKey), null);
  for (const table of ["chat_messages", "chat_history_branches", "memory_entries", "ds_history_originals", "ds_history_index_dirty"]) {
    assert.equal(await db.prepare(`SELECT 1 FROM ${table} WHERE conversation_id=?`).bind(oldChat).first(), null);
  }
  for (const id of [recentChat, archivedChat, blockedChat]) assert.ok(await conversation(id));
  assert.equal(await db.prepare("SELECT kind FROM chat_history_invalidations WHERE conversation_id=?").bind(oldChat).first("kind"), "purge");
  assert.equal(await originals.head(permanentKey), null);
  assert.ok(await db.prepare("SELECT deleted_at FROM ds_history_original_deletions WHERE object_key=?").bind(permanentKey).first("deleted_at"));
  assert.deepEqual(await db.prepare("SELECT lease_token,lease_until FROM ds_history_import_maintenance_guard WHERE id=1").first(),
    { lease_token: null, lease_until: 0 });
  assert.equal(await chunk(expiredD1.id), null);
  assert.equal(await job(expiredD1.id), "uploading");
  assert.equal(await chunk(expiredLinked.id), null);
  assert.equal(await job(expiredLinked.id), null);
  assert.equal(await bucket.get(expiredLinked.key), null);
  assert.equal(await bucket.get(expiredOrphan.key), null);
  assert.equal(await job(expiredOrphan.id), "uploading");
  assert.equal(await job(activeD1.id), "uploading");
  assert.deepEqual(Buffer.from((await chunk(activeD1.id)).ciphertext, "base64"), activeD1.payload);
  assert.equal((await chunk(activeLinked.id)).object_key, activeLinked.key);
  assert.equal(await chunk(activeUpload.id), null);
  const preserved = [activeLinked, activeUpload, outsidePrefix, { key: recentUnmatched, payload: recentPayload }];
  for (const { key, payload } of preserved) {
    const object = await bucket.get(key);
    assert.ok(object);
    assert.deepEqual(Buffer.from(await object.arrayBuffer()), payload);
  }
  assert.equal((await chunk(outsidePrefix.id)).object_key, outsidePrefix.key);

  await db.prepare("UPDATE chat_history_files SET state='deleted' WHERE id=?").bind(providerFile).run();
  assert.equal((await worker.scheduled({ cron: "*/15 * * * *" })).outcome, "ok");
  assert.equal(await conversation(blockedChat), null);
  assert.equal(await db.prepare("SELECT count(*) AS count FROM chat_history_invalidations WHERE conversation_id=?")
    .bind(oldChat).first("count"), 1);
  assert.deepEqual((await bucket.list()).objects.map(object => object.key).sort(), [...preserved.map(item => item.key), scopeKey].sort());
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
  assert.deepEqual(outbound, []);
});

test("Task 38 migration preserves existing import rows and verifies the final encrypted R2 chunk and bulk cleanup",
  { timeout: 100_000 }, async t => {
    const user = randomUUID();
    const issuer = "https://task38-capacity.example.test";
    const tokenDigest = randomBytes(32).toString("base64url");
    const bundle = await build({
      stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: `
        import { createJob, findJob } from "./server/ds-history-import/job-store";
        import { chunkBytes, r2ArchiveLimit } from "./server/ds-history-import/limits";
        import { archiveLimit, archiveSource, archiveStorage, cleanupImportStaging, stageChunk } from "./server/ds-history-import/staging";
        export default {
          async fetch(request, env) {
            const auth = { db: env.DB, actor: { userId: env.FIXTURE_USER, tokenDigest: env.FIXTURE_TOKEN_DIGEST } };
            const [action, jobId] = new URL(request.url).pathname.slice(1).split("/");
            if (action === "create") {
              const limit = archiveLimit(env);
              const job = await createJob(auth, "full-archive.zip", limit, archiveStorage(env), "zip");
              return Response.json({ job, limit, chunkBytes });
            }
            const job = await findJob(auth, jobId);
            if (action === "write") {
              await stageChunk(auth, env, job, r2ArchiveLimit / chunkBytes - 1, request);
              return Response.json(await findJob(auth, jobId));
            }
            if (action === "read") {
              const source = await archiveSource(auth, env, job);
              return new Response(await source.read(job.size - 4, 4));
            }
            await cleanupImportStaging(env.DB, env.DS_HISTORY_IMPORT_BUCKET, jobId);
            return new Response(null, { status: 204 });
          }
        };
      ` }, bundle: true, write: false, format: "esm", platform: "browser",
    });
    const runtime = new Miniflare(convertV4MiniflareOptions({
      script: bundle.outputFiles[0].text, modules: true,
      d1Databases: { DB: localDatabase }, r2Buckets: { DS_HISTORY_IMPORT_BUCKET: "task38-capacity-test" },
      bindings: { FIXTURE_USER: user, FIXTURE_TOKEN_DIGEST: tokenDigest, DS_HISTORY_IMPORT_LARGE_ENABLED: "true",
        DS_HISTORY_IMPORT_KEY: randomBytes(32).toString("base64url") },
      compatibilityDate: "2026-11-18",
    }));
    t.after(() => runtime.dispose());
    const db = await runtime.getD1Database("DB");
    const bucket = await runtime.getR2Bucket("DS_HISTORY_IMPORT_BUCKET");
    await applyFixtureMigrations(db, "0090_ds_wallet_test_credit.sql");
    const oldJob = randomUUID();
    const plaintext = encryptedChunk("legacy-import-checkpoint");
    await db.batch([
      db.prepare("INSERT INTO users(id) VALUES (?),(?)").bind(user, "legacy-capacity-actor"),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES (?,?,?)").bind(issuer, user, user),
      db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
        VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)`).bind(tokenDigest, user, issuer, user, randomBytes(32).toString("base64url")),
      db.prepare(`INSERT INTO ds_history_import_jobs(rowid,id,user_id,name,size,storage,format,phase,next_chunk,
        uploaded_bytes,expires_at,retain_until)
        VALUES(50,?,'legacy-capacity-actor','prior.json',?,'d1','json','ready',1,?,unixepoch()+600,unixepoch()+1200)`)
        .bind(oldJob, plaintext.size, plaintext.size),
      db.prepare("INSERT INTO ds_history_import_chunks(rowid,job_id,part,hash,ciphertext) VALUES(61,?,0,?,?)")
        .bind(oldJob, plaintext.hash, plaintext.payload.toString("base64")),
      db.prepare(`INSERT INTO ds_history_import_items(rowid,job_id,source_session_id,ordinal,message_count,
        branch_count,missing_attachments,warnings,status,recoverable_attachments)
        VALUES(73,?,'legacy-session',0,10,2,1,'[]','ready',9)`).bind(oldJob),
    ]);
    const legacyRows = () => Promise.all([
      db.prepare("SELECT rowid,* FROM ds_history_import_jobs WHERE id=?").bind(oldJob).first(),
      db.prepare("SELECT rowid,* FROM ds_history_import_chunks WHERE job_id=?").bind(oldJob).first(),
      db.prepare("SELECT rowid,* FROM ds_history_import_items WHERE job_id=?").bind(oldJob).first(),
    ]);
    const before = await legacyRows();
    await applyFixtureMigrations(db);
    assert.deepEqual(await legacyRows(), before);
    assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);

    const call = (path, options) => runtime.dispatchFetch(issuer + path, options);
    const opened = await call("/create", { method: "POST" });
    assert.equal(opened.status, 200);
    const { job, limit, chunkBytes } = await opened.json();
    assert.equal(limit, 1024 * 1024 * 1024);
    const lastPart = limit / chunkBytes - 1;
    await db.prepare("UPDATE ds_history_import_jobs SET next_chunk=?,uploaded_bytes=? WHERE id=?")
      .bind(lastPart, lastPart * chunkBytes, job.id).run();
    const written = await call("/write/" + job.id, {
      method: "PUT", body: new Uint8Array(chunkBytes).fill(9), headers: { "Content-Type": "application/octet-stream" },
    });
    assert.equal(written.status, 200);
    const ready = await written.json();
    assert.equal(ready.phase, "scanning");
    assert.equal(ready.uploaded_bytes, limit);
    const read = await call("/read/" + job.id);
    assert.equal(read.status, 200);
    assert.deepEqual(new Uint8Array(await read.arrayBuffer()), Uint8Array.of(9, 9, 9, 9));
    const key = await db.prepare("SELECT object_key FROM ds_history_import_chunks WHERE job_id=? AND part=?")
      .bind(job.id, lastPart).first("object_key");
    await db.prepare(`WITH RECURSIVE earlier(part) AS (
      SELECT 0 UNION ALL SELECT part+1 FROM earlier WHERE part<?1-1
    )
    INSERT INTO ds_history_import_chunks(job_id,part,hash,object_key)
    SELECT ?2,part,?3,'ds-history-import/v1/'||?2||'/'||part||'/00000000-0000-4000-8000-000000000000' FROM earlier`)
      .bind(lastPart, job.id, plaintext.hash).run();
    assert.equal(await db.prepare("SELECT count(*) AS count FROM ds_history_import_chunks WHERE job_id=?")
      .bind(job.id).first("count"), 1024);
    await db.prepare("UPDATE ds_history_import_jobs SET phase='cancelled' WHERE id=?").bind(job.id).run();
    await bucket.put("unrelated-protected-fixture", "keep");
    assert.equal((await call("/cleanup/" + job.id, { method: "POST" })).status, 204);
    assert.equal(await bucket.head(key), null);
    assert.ok(await bucket.head("unrelated-protected-fixture"));
    assert.equal(await db.prepare("SELECT count(*) AS count FROM ds_history_import_chunks WHERE job_id=?")
      .bind(job.id).first("count"), 0);
    assert.deepEqual(await legacyRows(), before);
  });
