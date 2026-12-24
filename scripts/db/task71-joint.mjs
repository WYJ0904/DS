import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { test } from "node:test";
import { identity, user } from "./fixtures.mjs";
import { projectMigrations } from "./local.mjs";
import { migrationNames } from "./migrations.mjs";

test("storage.v1 DS encrypted multipart uploads with Aeris capacity, lost receipts and expiry", async t => {
  const root = process.env.TASK71_AERIS;
  assert.ok(root, "Provide TASK71_AERIS pointing to the paired Aeris checkout");
  const { storageRequest } = await import(pathToFileURL(join(root, "functions/_lib/task71-api.mjs")));
  const { storageV1 } = await import(pathToFileURL(join(root, "functions/_lib/task71-storage.mjs")));
  const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
    export * from "./server/ds-files/library";
    export * from "./server/ds-files/shared-storage";
    export * from "./server/ds-files/storage-cleanup";
    export { libraryChunkBytes } from "./server/contracts/ds-library";
  ` }, bundle: true, write: false, platform: "node", format: "esm" });
  const lib = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  const mf = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID(), WYJ: randomUUID() }, r2Buckets: ["STAGING"],
    modules: true, script: "export default { fetch() { return new Response(null); } }", cf: false,
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  const aeris = await mf.getD1Database("WYJ");
  const bucket = await mf.getR2Bucket("STAGING");
  const dir = join(root, "cloudflare/migrations");
  for (const name of (await readdir(dir)).filter(n=>n.endsWith(".sql")).sort()) {
    await aeris.exec((await readFile(join(dir,name),"utf8")).replace(/\r?\n/g," "));
  }
  for (const name of await migrationNames(projectMigrations)) {
    await db.batch(unstable_splitSqlQuery(await readFile(join(projectMigrations, name), "utf8")).map(sql => db.prepare(sql)));
  }
  const issuer = "http://localhost:8787", origin = "http://localhost:8788";
  const token = () => randomBytes(32).toString("base64url");
  const secret = token(), clientSecret = token();
  const actor = { issuer, subject:"aeris-71-owner", userId:"ds-71-owner", tokenDigest:token() };
  const { userId, subject } = actor;
  const env = { DS_ENV:"local", DS_AUTH_ORIGIN:origin, AERIS_ISSUER:issuer, AERIS_CLIENT_ID:"storage-test",
    AERIS_CLIENT_SECRET:clientSecret, DS_AERIS_SSO_ENABLED:"true", DS_SHARED_STORAGE_SECRET:secret,
    DS_CHAT_FILE_STAGING:bucket, DS_CHAT_FILE_STAGING_KEY:token() };
  const service = { WYJ_DB:aeris, WYJ_ENVIRONMENT:"development", TASK27_SECURITY_ENABLED:"true", AERIS_DS_SSO_ENABLED:"true",
    AERIS_DS_SSO_ISSUER:issuer, AERIS_DS_SSO_ORIGIN:origin, AERIS_DS_SSO_CLIENT_ID:env.AERIS_CLIENT_ID,
    AERIS_DS_SSO_CLIENT_SECRET:clientSecret, DS_SHARED_STORAGE_SECRET:secret };
  await aeris.exec("UPDATE task71_control SET enabled=1");
  await aeris.prepare(`INSERT INTO task12_users(id,username,username_normalized,password_hash,password_scheme,password_iterations,role,
    registered_at,created_at,updated_at,source_updated_at) VALUES(?1,?1,?1,'','reset_required',0,'user','','','','')`).bind(subject).run();
  await db.batch([user(db,{id:userId,status:"active"}), identity(db,{issuer,subject,userId}),
    db.prepare("UPDATE ds_storage_control SET issuer=?,enabled=1").bind(issuer),
    db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
      VALUES(?,?,?,?,?,unixepoch(),unixepoch()+1800)`).bind(actor.tokenDigest,userId,issuer,subject,actor.tokenDigest)]);
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let lost = true;
  globalThis.fetch = async (url, init) => {
    if (url !== issuer + "/api/internal/ds-storage/v1") return real(url,init);
    const send = () => storageRequest({ request:new Request(url,init),env:service });
    const response = await send();
    if (lost && response.ok) {
      lost = false;
      assert.equal((await send()).status,409);
      throw new Error("lost acknowledgement");
    }
    return response;
  };
  const usage = () => storageV1(aeris,subject);
  const id = randomUUID();
  const data = randomBytes(lib.libraryChunkBytes + 17);
  const open = () => lib.openLibraryUpload(db,actor,id,"item.bin",data.length,false,env);
  await assert.rejects(open(), /LIBRARY_UNAVAILABLE/);
  assert.equal(lost,false);
  assert.equal((await usage()).reservedBytes,data.length);
  await open();
  await assert.rejects(lib.finishLibraryUpload(db,actor,id,env), /FILE_UPLOAD_INCOMPLETE/);
  for (const part of [1,0,0]) {
    const bytes = data.subarray(part*lib.libraryChunkBytes,(part+1)*lib.libraryChunkBytes);
    await lib.writeLibraryChunk(db,actor,env,id,part,new Request(origin,{method:"PUT",body:bytes}));
  }
  await lib.finishLibraryUpload(db,actor,id,env);
  assert.equal((await usage()).usedBytes,data.length);
  assert.equal((await lib.listLibrary(db,actor,"",null,env)).capacityBytes,1e9);
  await assert.rejects(lib.openLibraryUpload(db,actor,randomUUID(),"full",1e9,false,env), /LIBRARY_CAPACITY/);
  await db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(userId).run();
  assert.equal((await lib.listLibrary(db,actor,"",null,env)).capacityBytes,null);
  assert.equal((await usage()).capacityBytes,null);
  await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?").bind(userId).run();
  assert.equal((await lib.listLibrary(db,actor,"",null,env)).capacityBytes,1e9);
  await db.prepare("INSERT INTO ds_library_capacity_grants VALUES(?,?,1,1,2)").bind(randomUUID(),userId).run();
  await lib.maintainLibrary(db,bucket);
  const unavailable = await lib.listLibrary(db,actor,"",null,{ ...env, DS_SHARED_STORAGE_SECRET:token() });
  assert.equal(unavailable.capacityUnavailable,true);
  assert.equal(unavailable.files.length,1);
  service.TASK72_STORAGE = "1";
  const guarded = { ...env, DS_TASK72_STORAGE:"1" };
  await lib.requireStorageWrite(db,guarded,actor);
  assert.equal((await lib.listLibrary(db,actor,"",null,guarded)).metered,false);
  service.TASK72_METERING="1";
  service.TASK72_BILLING="1";
  await aeris.prepare("INSERT INTO task72_plans(subject,current_code,paid_until,updated_at) VALUES(?,'meter',?,?)")
    .bind(subject,Date.now()+600000,Date.now()).run();
  const metered = await lib.listLibrary(db,actor,"",null,guarded);
  assert.equal(metered.metered,true);
  assert.equal(metered.capacityBytes,1e9);
  assert.equal(await aeris.prepare("SELECT count(*) n FROM task69_usage").first("n"),0);
  await aeris.prepare("DELETE FROM task72_plans WHERE subject=?").bind(subject).run();
  service.TASK72_METERING="0";
  service.TASK72_BILLING="0";
  await aeris.prepare("INSERT INTO task71_remote VALUES(?,?,'legacy',1000000000,'stored',1)").bind("b".repeat(32),subject).run();
  await assert.rejects(lib.requireStorageWrite(db,guarded,actor), /LIBRARY_UNAVAILABLE/);
  await assert.rejects(lib.requireStorageWrite(db,{...guarded,DS_SHARED_STORAGE_SECRET:token()},actor), /LIBRARY_UNAVAILABLE/);
  const protectedPage = await lib.listLibrary(db,actor,"",null,guarded);
  assert.equal(protectedPage.overBytes,data.length);
  assert.equal(protectedPage.storageManagementUrl,issuer+"/transfer");
  const timer = await aeris.prepare("SELECT * FROM task72_protection WHERE subject=?").bind(subject).first();
  assert.equal(protectedPage.protectionDeadline, timer.observed_at + 30 * 86400000);
  assert.equal((await lib.listLibrary(db,actor,"",null,guarded)).protectionDeadline, timer.deadline);
  await aeris.prepare("INSERT INTO task71_grants VALUES('restore',?,?,0,?)").bind(subject,data.length,Date.now()+60000).run();
  await lib.requireStorageWrite(db,guarded,actor);
  assert.equal((await lib.listLibrary(db,actor,"",null,guarded)).protectionDeadline, undefined);
  await aeris.exec("DELETE FROM task71_grants WHERE grant_id='restore'");
  await assert.rejects(lib.requireStorageWrite(db,guarded,actor), /LIBRARY_UNAVAILABLE/);
  assert.notEqual(await aeris.prepare("SELECT generation FROM task72_protection WHERE subject=?").bind(subject).first("generation"),timer.generation);
  assert.equal(await aeris.prepare("SELECT count(*) n FROM task69_usage").first("n"),0);
  const source = await lib.openLibrarySource(db,actor,guarded,id);
  assert.deepEqual(Buffer.from(await new Response(source.source.stream()).arrayBuffer()),data);
  await assert.rejects(lib.openLibrarySource(db,{...actor,userId:"other"},env,id), /FILE_UNAVAILABLE/);
  await lib.deleteLibraryFile(db,actor,guarded,id);
  await aeris.prepare("UPDATE task71_remote SET state='released' WHERE operation_id=?").bind("b".repeat(32)).run();
  await lib.requireStorageWrite(db,guarded,actor);
  await lib.flushStorage(db,env);
  assert.equal((await usage()).usedBytes,0);
  assert.equal((await bucket.list()).objects.length,0);

  // Task72 maintenance only. Exercise persisted receipts across a lost R2 reply
  // and verify that no capacity is released until all physical copies are gone.
  const maintenance={ ...guarded,DS_TASK72_CLEANUP:"1",DS_HISTORY_IMPORT_ORIGINAL_BUCKET:bucket };
  const check=async()=>true;
  async function jobFor(domain,file) {
    const op=await db.prepare("SELECT operation_id AS item_id,bytes FROM ds_storage_operations WHERE domain=? AND item_id=?")
      .bind(domain,file).first();
    assert.ok(op);
    return { ...op,subject,domain,generation:randomUUID() };
  }
  // The largest item is a real encrypted, synthetic DS multipart file. Smaller
  // Aeris rows are metadata fixtures only and must survive a lost DS receipt.
  const { cleanupStep } = await import(pathToFileURL(join(root,"functions/_lib/task72-maintenance.mjs")));
  const { storageCleanupPorts } = await import(pathToFileURL(join(root,"functions/_lib/task72-objects.mjs")));
  const large = randomUUID();
  await lib.openLibraryUpload(db,actor,large,"large.bin",data.length,false,guarded);
  for (const part of [0,1]) {
    await lib.writeLibraryChunk(db,actor,guarded,large,part,new Request(origin,{method:"PUT",
      body:data.subarray(part*lib.libraryChunkBytes,(part+1)*lib.libraryChunkBytes)}));
  }
  await lib.finishLibraryUpload(db,actor,large,guarded);
  await lib.flushStorage(db,guarded);
  await aeris.prepare(`INSERT INTO task22_shares(id,owner_kind,owner_ref,state,created_at,updated_at,expires_at,access_scope,file_count,total_bytes)
    VALUES('preserved-fixture-72','user',?,'active','','','2090-01-01T00:00:00.000Z','private',125,1000000000)`).bind(subject).run();
  await aeris.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<125) INSERT INTO task22_share_files(share_id,file_id,relative_path,file_name,size_bytes,part_count,preview_policy,object_key) SELECT 'preserved-fixture-72','small-preserved-'||i,'part-'||i,'part-'||i,8000000,1,'download_only','' FROM n");
  const frozen = async target => target.subject === subject;
  const options = { db:aeris,env:{...service,TASK72_CLEANUP:"1"} };
  const adapters = storageCleanupPorts({ ...options,assertFrozen:frozen,
    dsRemove:async (target,authorize)=>{
      await lib.cleanupSharedObject(db,maintenance,target,authorize);
      throw new Error("lost DS receipt");
    },
    dsReceipt:target=>lib.sharedCleanupReceipt(db,maintenance,target,frozen) });
  const before = await lib.listLibrary(db,actor,"",null,guarded);
  assert.equal(before.overBytes,data.length);
  let clock = before.protectionDeadline-1;
  const step = () => cleanupStep({ ...options,now:()=>clock,withFrozenInventory:async (owner,run)=>run({
    ...adapters,verifyContinuity:async record=>record.deadline===before.protectionDeadline,
    inventory:async ()=>(await aeris.prepare("SELECT * FROM task71_inventory WHERE subject=?").bind(owner).all()).results
  }) },subject);
  assert.equal(await step(),"protected");
  clock++;
  await assert.rejects(step(),/lost DS receipt/);
  assert.equal(await step(),"complete");
  assert.equal(await step(),"protected");
  assert.equal((await usage()).usedBytes,1e9);
  assert.equal((await bucket.list()).objects.length,0);
  assert.equal(await aeris.prepare("SELECT count(*) n FROM task22_share_files WHERE share_id='preserved-fixture-72'").first("n"),125);
  await aeris.exec("UPDATE task22_shares SET state='deleted' WHERE id='preserved-fixture-72'");
  const small=randomUUID();
  await lib.openLibraryUpload(db,actor,small,"tiny.bin",32,false,env);
  await lib.writeLibraryChunk(db,actor,env,small,0,new Request(origin,{method:"PUT",body:randomBytes(32)}));
  await lib.finishLibraryUpload(db,actor,small,env);
  await lib.flushStorage(db,env);
  const derivative="ds-personal-library-results/v1/"+small+"/"+randomUUID();
  await bucket.put(derivative,randomBytes(128));
  await db.prepare("INSERT INTO ds_library_renditions VALUES(?,?,1,128)").bind(small,derivative).run();
  const job=await jobFor("library",small);
  await assert.rejects(lib.cleanupSharedObject(db,maintenance,job,async()=>false),/STORAGE_CLEANUP_REVIEW/);
  await assert.rejects(lib.cleanupSharedObject(db,maintenance,{...job,subject:"wrong"},check),/STORAGE_CLEANUP_REVIEW/);
  assert.equal((await bucket.list()).objects.length,2);
  assert.equal(await lib.sharedCleanupReceipt(db,maintenance,job,check),"cancelled");
  const unreliable={head:key=>bucket.head(key),delete:async key=>{await bucket.delete(key);throw Error("lost R2 acknowledgement");}};
  await assert.rejects(lib.cleanupSharedObject(db,{...maintenance,DS_CHAT_FILE_STAGING:unreliable},job,check),/lost R2 acknowledgement/);
  await lib.flushStorage(db,env);
  assert.equal((await usage()).usedBytes,32);
  await assert.rejects(lib.sharedCleanupReceipt(db,maintenance,job,async()=>false),/STORAGE_CLEANUP_REVIEW/);
  // A changed version at the same key is not part of the original manifest.
  const replaced={head:async key=>(await bucket.head(key)) ? {version:"replacement"} : null,
    delete:async()=>assert.fail("replacement must survive")};
  await assert.rejects(lib.sharedCleanupReceipt(db,{...maintenance,DS_CHAT_FILE_STAGING:replaced},job,check),/STORAGE_CLEANUP_REVIEW/);
  assert.ok(await bucket.head(derivative));
  assert.equal(await lib.sharedCleanupReceipt(db,maintenance,job,check),"complete");
  assert.equal((await lib.cleanupSharedObject(db,maintenance,job,check)).state,"complete");
  assert.equal((await usage()).usedBytes,0);
  assert.equal((await bucket.list()).objects.length,0);

  const conversation=randomUUID(),original=randomUUID(),legacy=randomUUID();
  const originalKey="ds-history-original/v1/"+randomUUID();
  await db.prepare("INSERT INTO conversations(id,user_id,role_key,title) VALUES(?,?,'fixture','fixture')").bind(conversation,userId).run();
  // Rehearse an already reconciled legacy snapshot before activating Task71.
  await db.exec("UPDATE ds_storage_control SET enabled=0");
  await db.prepare(`INSERT INTO ds_history_originals(id,user_id,source_session_id,source_file_id,conversation_id,
    name,mime,bytes,sha256,object_key,state,job_id,job_lease) VALUES(?,?,'s','f',?,'sample','image/png',10,?,?,'ready','j','l')`)
    .bind(original,userId,conversation,"a".repeat(64),originalKey).run();
  await bucket.put(originalKey,randomBytes(38));
  await db.prepare("INSERT INTO ds_history_import_attachments VALUES(?,?,'small','image/png','YWJj')").bind(legacy,conversation).run();
  await db.exec("UPDATE ds_storage_control SET enabled=1");
  for(const [domain,file,bytes] of [["original",original,10],["legacy",legacy,3]]){
    const operation=randomBytes(16).toString("hex");
    await db.prepare("INSERT INTO ds_storage_operations VALUES(?,?,?,?,?,?,'stored',1,0)")
      .bind(operation,userId,subject,domain,file,bytes).run();
    await aeris.prepare("INSERT INTO task71_remote VALUES(?,?,?,?,'stored',1)").bind(operation,subject,domain,bytes).run();
    const task=await jobFor(domain,file);
    assert.equal((await lib.cleanupSharedObject(db,maintenance,task,check)).state,"complete");
    assert.equal((await usage()).usedBytes,0);
  }
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_storage_evictions WHERE completed_at IS NOT NULL").first("n"),4);
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_history_import_attachments").first("n"),0);
  assert.equal((await bucket.list()).objects.length,0);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results,[]);
});
