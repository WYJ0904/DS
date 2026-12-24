import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { cookies, randomToken } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectMigrations } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";
import { temporaryDirectory } from "../db/test-database.mjs";
import { largeImage, largePdf, MiB, receiveDeepSeekUpload } from "./task15-large-file-fixtures.mjs";

const origin = "http://127.0.0.1:9123";
const filePrefix = "/api/chat/files/uploads";
const fixtureKey = "synthetic-task15-files-only";
const external = "https://api.deepseek.com";
const expectedFile = "file-api-synthetic-";
const doneFrame = (value) => "data: "+JSON.stringify(value)+"\n\n";

test("Task 15 staged routes deliver exact 64 MiB image and 100 MiB document with isolated D1/R2 and fee fences",
  {timeout: 300_000}, async t => {
    const cleanup = [];
    t.after(async () => { for (const close of cleanup.reverse()) await close(); });
    const identity = await startProvider(cleanup);
    identity.register(origin);
    const env = identity.bindings(origin);
    const address = env.AERIS_ISSUER+"/api/internal/ds-identity/v1";
    const key = randomToken();
    const transfers = [];
    const generations = [];
    const fileNames = new Map();
    const {outputFiles} = await build({
      stdin:{resolveDir:fileURLToPath(new URL("../../",import.meta.url)),loader:"ts",contents:`
        import { onRequest } from "./functions/api/[[path]].ts";
        export default {fetch(request,env,ctx){return onRequest({request,env,waitUntil:ctx.waitUntil.bind(ctx)});}};
      `},
      bundle:true, write:false, platform:"neutral", format:"esm", mainFields:["module","main"],

    });
    const worker = new Miniflare(convertV4MiniflareOptions({
      modules:true, script:outputFiles[0].text, compatibilityDate:"2026-11-18",
      d1Databases:{DB:randomUUID()},r2Buckets:{DS_CHAT_FILE_STAGING:"task15-large-synthetic"},
      bindings:{
        ...env,DS_ENV:"local",DS_ELIGIBILITY_ENABLED:"true",DS_CHAT_HISTORY_ENABLED:"true",DS_CHAT_FILES_ENABLED:"true",
        DS_CHAT_FILE_MODELS:"deepseek-flash,deepseek-v4-pro,gemini-3.1-flash-lite",
        DS_CHAT_LARGE_FILES_ENABLED:"true",DS_CHAT_FILE_STAGING_KEY:randomToken(),DS_CHAT_FILE_PARSE_DAILY_MICROS:"450000",
        DS_MODEL_KEYS:JSON.stringify({current:1,keys:{1:key}}),
      },
      outboundService:async request => {
        if (request.url===address) return fetch(address,{method:"POST",headers:new Headers(request.headers),
          body:await request.text(),redirect:"manual"});
        assert.equal(request.headers.get("Authorization"),"Bearer "+fixtureKey);
        if (request.url===external+"/files" && request.method==="POST") {
          const transfer=await receiveDeepSeekUpload(request);
          const now=Math.floor(Date.now()/1000);
          transfers.push(transfer);
          if (transfer.bytes===5*MiB) return new Response(null,{status:503});
          return Response.json({id:expectedFile+transfer.id,object:"file",filename:"ds-"+transfer.id+"."+fileNames.get(transfer.id),
            bytes:transfer.bytes,purpose:transfer.purpose,created_at:now,expires_at:now+3600});
        }
        if (request.url.startsWith(external+"/files/") && request.method==="DELETE") {
          return Response.json({id:request.url.split("/").at(-1),object:"file",deleted:true});
        }
        assert.equal(request.url,external+"/chat/completions");
        const payload=await request.json();
        generations.push(payload);
        return new Response(doneFrame({choices:[{delta:{content:"合成附件文本回归"},finish_reason:null}]})
          +doneFrame({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:12,completion_tokens:6,total_tokens:18}})
          +"data: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
      },
    }));
    cleanup.push(()=>worker.dispose());
    const db=await worker.getD1Database("DB");
    const bucket=await worker.getR2Bucket("DS_CHAT_FILE_STAGING");
    await db.prepare("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, "
      + "applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)").run();
    for (const name of await migrationNames(projectMigrations)) {
      const statements=unstable_splitSqlQuery(await readFile(join(projectMigrations,name),"utf8"));
      await db.batch([...statements.map(sql=>db.prepare(sql)), db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name)]);
    }
    const call=(path,account,{method="GET",body,hash}={})=>{
      const binary=Buffer.isBuffer(body);
      return worker.dispatchFetch(origin+path,{method,redirect:"manual",headers:{
        "X-DS-CSRF":"1",...(method!=="GET"?{Origin:origin}:{}),
        ...(body===undefined?{}:{"Content-Type":binary?"application/octet-stream":"application/json"}),
        ...(hash?{"X-DS-Chunk-SHA256":hash}:{}),
        ...(account?{Cookie:account.cookie.join("; "),"X-DS-Account-Context":account.context}:{}),
      },body:binary?body:JSON.stringify(body)});
    };
    async function data(response, expected=200) {
      const reply=await response;
      const text=await reply.text();
      assert.equal(reply.status,expected,text);
      assert.ok(!text.includes(fixtureKey));
      return JSON.parse(text);
    }
    const post=(path,account,body)=>call(path,account,{method:"POST",body});
    async function login(username, role) {
      const signed=await post("/api/auth/login",null,{username,secret:fixturePassword});
      assert.equal(signed.status,200,await signed.clone().text());
      const account={cookie:cookies(signed).filter(value=>value.startsWith("__Host-ds-session="))};
      const session=await data(call("/api/auth/session",account));
      account.context=session.accountContext;
      await db.batch([
        db.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
          .bind(username+"@example.test",new Date().toISOString(),session.userId),
        db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
          .bind(session.userId,eligibilityTerms.version),
        ...role?[db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(session.userId,role)]:[],
      ]);
      const ready=await data(call("/api/account/eligibility",account));
      assert.equal((await data(post("/api/account/eligibility",account,{context:ready.context}))).status,"READY");
      return account;
    }
    const [admin,other,peer]=await Promise.all([login("task15-large-owner","super_admin"),login("task15-large-other","admin"),
      login("task15-large-peer",null)]);
    const idByExternal=new Map();
    for (const [provider,models] of [["deepseek",["deepseek-flash","deepseek-v4-pro"]],["google",["gemini-3.1-flash-lite"]]]) {
      const nonce=randomBytes(12);
      const cipher=createCipheriv("aes-256-gcm",Buffer.from(key,"base64url"),nonce);
      cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1",provider,1])));
      const ciphertext=Buffer.concat([cipher.update(fixtureKey),cipher.final(),cipher.getAuthTag()]);
      await db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,
        operation_id,discovered_at) VALUES(?,?,'enabled',?,?,1,1,1,?,unixepoch())`)
        .bind(provider,provider,ciphertext.toString("base64url"),nonce.toString("base64url"),randomUUID()).run();
      for (const model of models) {
        const id=randomUUID();
        idByExternal.set(model,id);
        await db.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)
          VALUES(?,?,?,?,'all',0,?,?)`).bind(id,provider,model,model,randomToken(),randomUUID()).run();
      }
    }

    const {models}=await data(call("/api/chat/models",admin));
    const [flash,pro,gemini]=["deepseek-flash","deepseek-v4-pro","gemini-3.1-flash-lite"].map(name=>models.find(model=>model.id===idByExternal.get(name)));
    assert.equal(flash.fileCapability.chunkBytes,MiB);
    assert.equal(flash.fileCapability.maxBytesByFormat.png,64*MiB);
    assert.equal(flash.fileCapability.maxBytesByFormat.pdf,100*MiB);
    assert.equal(flash.fileCapability.maxBytesByFormat.docx,100*MiB);
    assert.equal(flash.fileCapability.maxBytesByFormat.xlsx,32*MiB);
    assert.equal(flash.fileCapability.maxBytesByFormat.csv,8*MiB);
    assert.equal(pro.fileCapability.maxBytesByFormat.pdf,4*MiB);
    assert.equal(pro.fileCapability.maxBytesByFormat.png,undefined);
    assert.equal(pro.fileCapability.chunkBytes,undefined);
    assert.equal(gemini.fileCapability.maxBytesByFormat.pdf,50_000_000);
    assert.equal(gemini.fileCapability.maxBytesByFormat.docx,undefined);
    assert.ok((await data(call("/api/chat/models",peer))).models.every(model=>model.fileCapability.status==="unavailable"));

    async function conversation(account=admin) {
      return (await data(post("/api/history",account,{id:randomUUID(),roleKey:"general"}))).conversation;
    }
    const queryPath=(conv,suffix="")=>filePrefix+suffix+"?conversationId="+conv.id;
    function begin(conv,id,name,bytes,account=admin,modelId=flash.id) {
      fileNames.set(id,name.split(".").at(-1));
      return post(queryPath(conv),account,{id,modelId,name,bytes});
    }
    function part(conv,id,index,bytes,account=admin,hash=createHash("sha256").update(bytes).digest("base64url")) {
      return call(queryPath(conv,"/"+id+"/chunks/"+index),account,{method:"PUT",body:bytes,hash});
    }
    const commit=(conv,id)=>post(queryPath(conv,"/"+id+"/commit"),admin);
    const view=(conv,id,account=admin)=>call(queryPath(conv,"/"+id),account);
    const cancel=(conv,id)=>call(queryPath(conv,"/"+id),admin,{method:"DELETE"});
    const conv=await conversation();
    assert.equal((await data(begin(conv,randomUUID(),"oversize.png",64*MiB+1),413)).error,"FILE_LIMIT");
    assert.equal((await data(begin(conv,randomUUID(),"oversize.pdf",100*MiB+1),413)).error,"FILE_LIMIT");
    assert.equal((await data(begin(conv,randomUUID(),"gemini.pdf",50_000_001,admin,gemini.id),413)).error,"FILE_LIMIT");
    assert.equal((await data(begin(conv,randomUUID(),"pro.pdf",5*MiB,admin,pro.id),403)).error,"FILE_DISABLED");
    assert.equal((await data(begin(conv,randomUUID(),"unsafe.exe",32),415)).error,"FILE_FORMAT_UNSUPPORTED");
    assert.equal((await data(begin(await conversation(peer),randomUUID(),"peer.png",16,peer),403)).error,"FILE_DISABLED");

    const dir=await temporaryDirectory(t);
    const [png,pdf,small]=await Promise.all([largeImage(join(dir,"wide.png")),largePdf(join(dir,"large.pdf")),
      largePdf(join(dir,"uncertain.pdf"),5*MiB)]);
    async function stage(conv,fixture,id,name,replay=false) {
      const {upload}=await data(begin(conv,id,name,fixture.bytes),201);
      assert.equal(upload.nextChunk,0);
      if (replay) {
        assert.equal((await data(view(conv,id,other),404)).error,"FILE_UNAVAILABLE");
        assert.equal((await data(commit(conv,id),409)).error,"FILE_UPLOAD_INCOMPLETE");
      }
      const file=await open(fixture.path,"r");
      try {
        for (let offset=0,index=0;offset<fixture.bytes;index++) {
          const bytes=Buffer.alloc(Math.min(MiB,fixture.bytes-offset));
          assert.equal((await file.read(bytes,0,bytes.length,offset)).bytesRead,bytes.length);
          const {upload: saved}=await data(part(conv,id,index,bytes));
          assert.equal(saved.receivedBytes,offset+bytes.length);
          assert.equal(saved.nextChunk,index+1);
          if (replay && index===0) {
            assert.equal((await data(part(conv,id,index,bytes))).upload.nextChunk,1);
            const changed=Buffer.from(bytes);
            changed[0]^=1;
            assert.equal((await data(part(conv,id,index,changed),409)).error,"FILE_CHUNK_CONFLICT");
            assert.equal((await data(view(conv,id))).upload.nextChunk,1);
          }
          offset+=bytes.length;
        }
      } finally { await file.close(); }
    }
    const imageId=randomUUID(), documentId=randomUUID();
    await stage(conv,png,imageId,"wide.png",true);
    const image=await data(commit(conv,imageId));
    assert.equal(image.upload.state,"complete");
    assert.equal(image.file.status,"ready");
    assert.equal(image.file.bytes,png.bytes);
    assert.equal((await data(commit(conv,imageId))).file.id,imageId);
    await stage(conv,pdf,documentId,"large.pdf");
    const document=await data(commit(conv,documentId));
    assert.equal(document.file.status,"ready");
    assert.equal(document.file.bytes,pdf.bytes);
    assert.equal(document.file.billingStatus,"parse_usage_unconfirmed");
    assert.deepEqual(transfers.map(({bytes,hash,purpose})=>[bytes,hash,purpose]),
      [[png.bytes,png.hash,"user_data"],[pdf.bytes,pdf.hash,"text_recognition"]]);

    const ready=await data(call("/api/history/"+conv.id,admin));
    const active=ready.conversation;
    const chat=(model,requestId)=>post("/api/chat",admin,{
      requestId,modelId:model.id,persona:"general",
      history:{conversationId:conv.id,branchId:active.activeBranchId,revision:active.revision,mode:"send",prompt:"合成附件。"},
      attachmentIds:[imageId],
    });
    assert.equal((await data(chat(gemini,randomUUID()),409)).error,"FILE_UNAVAILABLE");
    const generation=await chat(flash,randomUUID());
    const frames=await generation.text();
    assert.equal(generation.status,200,frames);
    assert.match(frames,/合成附件文本回归/u);
    assert.equal(generations.length,1);
    assert.ok(JSON.stringify(generations[0]).includes(expectedFile+imageId));
    const linked=await db.prepare("SELECT file_id FROM chat_history_attempt_files WHERE file_id=?").bind(imageId).first();
    assert.equal(linked.file_id,imageId);

    const unknownConv=await conversation();
    const uncertainId=randomUUID();
    await stage(unknownConv,small,uncertainId,"uncertain.pdf");
    const uncertain=await data(commit(unknownConv,uncertainId),202);
    assert.equal(uncertain.file.status,"unknown");
    assert.equal(uncertain.file.billingStatus,"possible_charge");
    await data(view(unknownConv,uncertainId),202);
    assert.equal(transfers.length,3);
    const deniedId=randomUUID();
    const budgetConv=await conversation();
    await stage(budgetConv,small,deniedId,"budget.pdf");
    assert.equal((await data(commit(budgetConv,deniedId),429)).error,"FILE_PARSE_BUDGET");
    assert.equal(transfers.length,3);

    const cancelConv=await conversation();
    const canceledId=randomUUID();
    await data(begin(cancelConv,canceledId,"cancel.txt",2*MiB),201);
    await data(part(cancelConv,canceledId,0,Buffer.alloc(MiB,65)));
    assert.equal((await data(cancel(cancelConv,canceledId))).upload.state,"canceled");
    assert.equal((await data(view(cancelConv,canceledId))).upload.state,"canceled");
    const invalidId=randomUUID();
    await data(begin(cancelConv,invalidId,"invalid.pdf",12),201);
    await data(part(cancelConv,invalidId,0,Buffer.from("invalid-body")));
    assert.equal((await data(commit(cancelConv,invalidId),415)).error,"FILE_FORMAT_UNSUPPORTED");
    await data(cancel(cancelConv,invalidId));
    assert.equal((await bucket.list()).objects.length,0);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM pragma_foreign_key_check").first("n"),0);
  });
