import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { fixture, seedDatabase } from "./fixtures.mjs";
import { projectMigrations } from "./local.mjs";
import { largeChatFilesMigration, migrationLedger, migrationNames, rows } from "./migrations.mjs";
import { temporaryDirectory } from "./test-database.mjs";

const mib = 1024 * 1024;
const actors = [
  { userId: fixture.alice, tokenDigest: "A".repeat(43), subject: fixture.aliceSubject },
  { userId: fixture.bob, tokenDigest: "B".repeat(43), subject: fixture.bobSubject },
];
const hash = bytes => createHash("sha256").update(bytes).digest("base64url");
const tables = ["chat_history_files","chat_history_attempt_files","chat_history_file_text"];
const readOldRows = db => Promise.all(tables.map(table => rows(db, "SELECT * FROM " + table)));

async function stagingModule(directory) {
  const { outputFiles } = await build({
    stdin: { resolveDir:process.cwd(), loader:"ts", contents:
      'export * from "./server/ds-files/staging";\n'
      + 'export { maintainStaging } from "./cloudflare/ds-chat-file-staging-maintenance";' },
    bundle:true, write:false, format:"esm", platform:"node",
  });
  const bundle = join(directory,"test-staging-bundle.mjs");
  await writeFile(bundle,outputFiles[0].contents);
  return import(pathToFileURL(bundle).href);
}

async function seedOldAttachment(db, modelId) {
  const fileId = randomUUID(), attempt = randomUUID(), branch = randomUUID();
  await seedDatabase(db);
  await db.batch([
    ...actors.map(actor => db.prepare("INSERT INTO ds_sessions"
      + "(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,unixepoch(),unixepoch()+1800)")
      .bind(actor.tokenDigest,actor.userId,fixture.issuer,actor.subject,actor.tokenDigest)),
    ...actors.map(actor => db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(actor.userId)),
    db.prepare("INSERT INTO ds_model_connections"
      + "(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)"
      + " VALUES('deepseek','Synthetic','enabled',?,?,1,1,1,?,unixepoch())")
      .bind("c".repeat(43),"n".repeat(16),randomUUID()),
    db.prepare("INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)"
      + " VALUES(?,'deepseek','deepseek-flash','Synthetic','admins',0,?,?)")
      .bind(modelId,randomBytes(32).toString("base64url"),randomUUID()),
    db.prepare("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)").bind(branch,fixture.aliceConversation),
    db.prepare("INSERT INTO chat_history_files"
      + "(id,conversation_id,user_id,model_id,credential_revision,content_hash,name,kind,format,bytes,purpose,"
      + " created_at,dispatched_at,expires_at,adapter) VALUES(?,?,?,?,1,?,'legacy.docx','document','docx',320,'user_data',"
      + " unixepoch(),unixepoch(),unixepoch()+1200,'deepseek_pro_text')")
      .bind(fileId,fixture.aliceConversation,fixture.alice,modelId,hash("legacy data")),
    db.prepare("INSERT INTO chat_history_file_text(file_id,nonce,ciphertext,expires_at,parser_revision)"
      + " SELECT id,?,?,expires_at,2 FROM chat_history_files WHERE id=?")
      .bind(new Uint8Array(12).buffer,new Uint8Array(30).buffer,fileId),
    db.prepare("UPDATE chat_history_files SET state='ready',provider_id='local-staged-fixture' WHERE id=?").bind(fileId),
    db.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,"
      + " started_at,lease_until,external_model_id) VALUES(?,?,?,'deepseek',1,1,'chat',unixepoch(),unixepoch()+120,'deepseek-v4-pro')")
      .bind(attempt,fixture.alice,modelId),
    db.prepare("INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,persona,thinking_json)"
      + " VALUES(?,?,?,?,'test','{}','general','{}')").bind(attempt,fixture.aliceConversation,branch,fixture.message),
    db.prepare("INSERT INTO chat_history_attempt_files(attempt_id,file_id,position) VALUES(?,?,1)").bind(attempt,fileId),
  ]);
  return fileId;
}

test("0037 preserves attachment and attempt rows, and private staging safely resumes or cancels concurrent uploads",
  { timeout: 150_000 }, async t => {
    const names = await migrationNames(projectMigrations);
    const version = names.indexOf(largeChatFilesMigration);
    assert.ok(version > 0, "Missing the migration under test");
    const stage = await stagingModule(await temporaryDirectory(t));
    const modelId = randomUUID();
    const runtime = new Miniflare(convertV4MiniflareOptions({
      modules:true, script:"export default { fetch() { return new Response(null); } }",
      compatibilityDate:"2026-11-18", d1Databases:{DB:randomUUID()}, r2Buckets:["DS_CHAT_FILE_STAGING"], cf:false,
      outboundService() { assert.fail("Unexpected supplier call"); },
    }));
    t.after(() => runtime.dispose());
    const db = await runtime.getD1Database("DB");
    await db.prepare("CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE NOT NULL,"
      + "applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)").run();
    const migrate = async name => {
      const statements = unstable_splitSqlQuery(await readFile(join(projectMigrations,name),"utf8"));
      await db.batch([...statements.map(sql => db.prepare(sql)),
        db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name)]);
    };
    for (const name of names.slice(0,version)) await migrate(name);
    const prior = await migrationLedger(db,names);
    const legacyId = await seedOldAttachment(db,modelId);
    const oldRows = await readOldRows(db);
    await migrate(largeChatFilesMigration);
    const updated = await migrationLedger(db,names);
    assert.deepEqual(updated.slice(0,-1),prior);
    assert.equal(updated.at(-1).name,largeChatFilesMigration);

    const bucket = await runtime.getR2Bucket("DS_CHAT_FILE_STAGING");
    const env = {
      DS_CHAT_LARGE_FILES_ENABLED:"true", DS_CHAT_FILE_STAGING:bucket,
      DS_CHAT_FILE_STAGING_KEY:randomBytes(32).toString("base64url"),
    };
    const [owner, peer] = actors;
    const conversationId = fixture.aliceConversation;
    const request = (part, contentHash = hash(part)) => new Request("https://unit.test/part", {
      method:"PUT", headers:{ "Content-Type":"application/octet-stream","X-DS-Chunk-SHA256":contentHash }, body:part,
    });
    const begin = (db,id,bytes=2*mib+3,scope=env) => stage.openChatUpload(db,owner,scope,{
      id,conversationId,modelId,modelRevision:1,credentialRevision:1,name:"Synthetic.pdf",bytes,
    });

    assert.deepEqual(await readOldRows(db),oldRows);
    assert.deepEqual(await rows(db,"PRAGMA foreign_key_check"),[]);
    assert.equal((await rows(db,"SELECT file_id FROM chat_history_attempt_files"))[0].file_id,legacyId);
    const id = randomUUID();
    await assert.rejects(() => begin(db,id,2,{...env,DS_CHAT_LARGE_FILES_ENABLED:"false"}), /FILE_DISABLED/);
    const admitted = await begin(db,id);
    assert.equal(admitted.state,"uploading");
    assert.equal(admitted.chunkBytes,mib);
    assert.deepEqual(await begin(db,id),admitted);
    await assert.rejects(() => begin(db,id,mib), /IDEMPOTENCY_CONFLICT/);
    const sibling = await begin(db,randomUUID());
    assert.equal(sibling.state,"uploading");
    assert.equal((await stage.cancelChatUpload(db,owner,env,conversationId,sibling.id)).state,"canceled");
    await assert.rejects(() => stage.getChatUpload(db,peer,conversationId,id), /FILE_UNAVAILABLE/);
    const part = randomBytes(mib);
    const tail = Buffer.from([1,2,3]);
    const put = (partIndex,bytes,digest) =>
      stage.putChatUploadChunk(db,owner,env,conversationId,id,partIndex,request(bytes,digest));
    await assert.rejects(() => put(1,part), /FILE_UPLOAD_INCOMPLETE/);
    await assert.rejects(() => put(0,part,"a".repeat(43)), /FILE_CHUNK_CONFLICT/);
    assert.equal((await put(0,part)).nextChunk,1);
    assert.equal((await put(0,part)).nextChunk,1);
    await assert.rejects(() => put(0,Buffer.alloc(mib)), /FILE_CHUNK_CONFLICT/);
    await db.prepare("UPDATE ds_model_connections SET credential_revision=2 WHERE provider='deepseek'").run();
    await assert.rejects(() => put(1,part), /FILE_UPLOAD_BUSY/);
    await db.prepare("UPDATE ds_model_connections SET credential_revision=1 WHERE provider='deepseek'").run();
    await assert.rejects(() => stage.claimChatUpload(db,owner,env,conversationId,id), /FILE_UPLOAD_INCOMPLETE/);
    const listed = await bucket.list();
    assert.equal(listed.objects.length,1);
    assert.equal(listed.objects[0].size,mib+28);
    const savedPart=await bucket.get(listed.objects[0].key,{range:{offset:0,length:40}});
    assert.notDeepEqual(Buffer.from(await savedPart.arrayBuffer()),part.subarray(0,40));

    const oldOrphan=stage.chatFileStagingPrefix+randomUUID()+"/0/"+randomUUID();
    const freshOrphan=stage.chatFileStagingPrefix+randomUUID()+"/0/"+randomUUID();
    const outside="ds-history-import/v1/"+randomUUID();
    for (const name of [oldOrphan,freshOrphan,outside]) await bucket.put(name,"synthetic");
    const maintenanceId=randomUUID();
    await db.prepare("INSERT INTO chat_file_staging_maintenance_guard(id,environment,installation_id,enabled)"
      + " VALUES(1,'preview',?,1)").bind(maintenanceId).run();
    const maintenance = {
      DB:db, DS_ENV:"preview", DS_CHAT_FILE_STAGING_MAINTENANCE_ENABLED:"true",
      DS_CHAT_FILE_STAGING_MAINTENANCE_SCOPE_ID:maintenanceId,
      DS_CHAT_FILE_STAGING:{
        get:(...args) => bucket.get(...args),
        delete:(...args) => bucket.delete(...args),
        list:async options => {
          const page = await bucket.list(options);
          return { ...page, objects:page.objects.map(object => ({
            ...object, uploaded:object.key===freshOrphan ? new Date() : new Date(0),
          })) };
        },
      },
    };
    await assert.rejects(() => stage.maintainStaging(maintenance), /bucket scope mismatch/);
    assert.ok(await bucket.head(oldOrphan));
    const marker="ds-chat-file-control/v1/maintenance-scope";
    await bucket.put(marker,["preview",maintenanceId,"chat-file-staging"].join("\n"));
    await stage.maintainStaging(maintenance);
    assert.equal(await bucket.head(oldOrphan),null);
    for (const name of [freshOrphan,outside,listed.objects[0].key]) assert.ok(await bucket.head(name));
    await bucket.delete([freshOrphan,outside,marker]);

    assert.equal((await put(1,part)).nextChunk,2);
    assert.equal((await put(2,tail)).state,"uploading");
    const claim = await stage.claimChatUpload(db,owner,env,conversationId,id);
    assert.ok(claim);
    assert.equal((await stage.getChatUpload(db,owner,conversationId,id)).state,"processing");
    assert.equal(await stage.isChatUploadClaimCurrent(db,owner,claim.upload,claim.lease),true);
    assert.equal(await stage.claimChatUpload(db,owner,env,conversationId,id),null);
    assert.deepEqual(Buffer.from(await claim.source.read(2*mib-3,6)),Buffer.concat([part.subarray(-3),tail]));
    const streamed = createHash("sha256");
    for await (const chunk of claim.source.stream()) streamed.update(chunk);
    assert.equal(streamed.digest("base64url"),createHash("sha256").update(part).update(part).update(tail).digest("base64url"));
    assert.equal((await stage.cancelChatUpload(db,owner,env,conversationId,id)).state,"canceled");
    assert.equal(await stage.isChatUploadClaimCurrent(db,owner,claim.upload,claim.lease),false);
    await assert.rejects(() => claim.source.read(0,1), /FILE_UPLOAD_CANCELED/);
    assert.equal((await bucket.list()).objects.length,3);
    await stage.finishChatUpload(db,env,id,claim.lease,legacyId);
    const canceled = await stage.getChatUpload(db,owner,conversationId,id);
    assert.equal(canceled.state,"canceled");
    assert.equal(canceled.resultFileId,null);
    assert.equal((await bucket.list()).objects.length,0);

    const dedup = randomUUID();
    await begin(db,dedup,tail.length);
    await stage.putChatUploadChunk(db,owner,env,conversationId,dedup,0,request(tail));
    const retryClaim = await stage.claimChatUpload(db,owner,env,conversationId,dedup);
    assert.ok(retryClaim);
    await stage.releaseChatUpload(db,dedup,retryClaim.lease);
    assert.equal((await stage.getChatUpload(db,owner,conversationId,dedup)).state,"uploading");
    const next = await stage.claimChatUpload(db,owner,env,conversationId,dedup);
    assert.ok(next);
    const cleanupUnavailable={...env,DS_CHAT_FILE_STAGING:{delete:async () => { throw new Error("simulated R2 failure"); }}};
    await stage.finishChatUpload(db,cleanupUnavailable,dedup,next.lease,legacyId);
    const completed=await stage.getChatUpload(db,owner,conversationId,dedup);
    assert.equal(completed.state,"complete");
    assert.equal(completed.resultFileId,legacyId);
    assert.equal((await bucket.list()).objects.length,1);
    assert.equal((await rows(db,"SELECT reserved_bytes FROM chat_file_uploads WHERE id=?",dedup))[0].reserved_bytes,31);
    await stage.cleanupChatUploads(db,bucket,dedup);
    assert.equal((await bucket.list()).objects.length,0);
    assert.equal((await rows(db,"SELECT reserved_bytes FROM chat_file_uploads WHERE id=?",dedup))[0].reserved_bytes,0);

    const expired=randomUUID();
    await begin(db,expired,tail.length);
    await stage.putChatUploadChunk(db,owner,env,conversationId,expired,0,request(tail));
    await db.prepare("UPDATE chat_file_uploads SET created_at=unixepoch()-3600,expires_at=unixepoch()-1 WHERE id=?").bind(expired).run();
    await assert.rejects(() => stage.claimChatUpload(db,owner,env,conversationId,expired), /FILE_UPLOAD_EXPIRED/);
    await stage.cleanupChatUploads(db,bucket);
    assert.equal((await stage.getChatUpload(db,owner,conversationId,expired)).state,"expired");
    assert.equal((await bucket.list()).objects.length,0);

    for (let i=0;i<5;i++) {
      const attempt=randomUUID();
      await begin(db,attempt,1);
      await stage.cancelChatUpload(db,owner,env,conversationId,attempt);
    }
    assert.deepEqual(await rows(db,"SELECT sum(reserved_bytes) AS reserved FROM chat_file_uploads"),[{reserved:0}]);
    assert.deepEqual(await rows(db,"PRAGMA foreign_key_check"),[]);
  });
