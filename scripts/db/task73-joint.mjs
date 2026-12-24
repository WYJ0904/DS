import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { identity, user } from "./fixtures.mjs";
import { applyFixtureMigrations } from "./task27/schema.mjs";

test("lifecycle.v1 signs wallet split, freezes once, retries delivery, fences older restores",async t=>{
  const root=process.env.TASK73_AERIS;
  assert.ok(root);
  const imported=name=>import(pathToFileURL(join(root,"functions/_lib/"+name+".mjs")));
  const { accountErasureWalletStatus,prepareAccountErasureWallet,runAccountErasureOutbox }=await imported("ds-account-erasure");
  const { lifecycleOverview,runLifecycle,verifyRestoredSubjects }=await imported("task73-lifecycle");
  const bundle=await build({entryPoints:["server/ds-privacy/aeris-erasure-route.ts"],bundle:true,write:false,
    platform:"node",format:"esm",external:["cloudflare:workers"]});
  const routes=await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  const mf=new Miniflare(convertV4MiniflareOptions({compatibilityDate:"2026-11-18",d1Databases:{DB:randomUUID(),A:randomUUID()},
    modules:true,script:"export default {}",cf:false,r2Buckets:["STORE"],outboundService(){throw Error("offline");}}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("DB"),a=await mf.getD1Database("A");
  await applyFixtureMigrations(db);
  const dir=join(root,"cloudflare/migrations");
  for(const f of (await readdir(dir)).filter(x=>x.endsWith(".sql")).sort()){
    await a.exec((await readFile(join(dir,f),"utf8")).replace(/\r?\n/g," "));
  }
  const token=()=>randomBytes(32).toString("base64url");
  const issuer="http://localhost:8787",origin="http://localhost:8788",client="test73",secret=token(),sso=token();
  const subject="aeris-73",userId="ds-73",day=86400000;
  const ds={DB:db,DS_ENV:"local",DS_AUTH_ORIGIN:origin,AERIS_ISSUER:issuer,AERIS_CLIENT_ID:client,
    AERIS_CLIENT_SECRET:sso,DS_AERIS_SSO_ENABLED:"true",DS_ACCOUNT_ERASURE_SECRET:secret,DS_TASK73_LIFECYCLE:"1"};
  const env={WYJ_DB:a,WYJ_STORAGE:await mf.getR2Bucket("STORE"),WYJ_ENVIRONMENT:"development",TASK73_LIFECYCLE:"1",
    TASK30_PRIVACY_ENABLED:"true",CLOUD_FOUNDATION_ENABLED:"true",AERIS_DS_SSO_ISSUER:issuer,AERIS_DS_SSO_ORIGIN:origin,
    AERIS_DS_SSO_CLIENT_ID:client,AERIS_DS_SSO_CLIENT_SECRET:sso,DS_ACCOUNT_ERASURE_SECRET:secret};
  const original=globalThis.fetch;
  let lose=true,delivered=0,roleFenced=false;
  globalThis.fetch=async(url,init)=>{
    assert.equal(new URL(url).origin,origin);
    const req=new Request(url,init);
    if(url.includes("wallet-status"))return routes.aerisErasureWalletStatus(req,ds);
    if(url.includes("wallet-prepare")){
      const response=await routes.aerisErasureWalletPrepare(req,ds);
      if(response.ok){
        await assert.rejects(db.prepare("UPDATE ds_access_roles SET role='admin' WHERE user_id=?").bind(userId).run(),
          /LIFECYCLE_FROZEN/);
        roleFenced=true;
      }
      return response;
    }
    const res=await routes.aerisErasureRoute(req,ds,()=>{});
    delivered++;
    if(lose){lose=false;throw Error("lost receipt");}
    return res;
  };
  t.after(()=>{globalThis.fetch=original;});
  await db.batch([user(db,{id:userId,status:"active"}),identity(db,{issuer,subject,userId}),
    user(db,{id:"fixture-operator",status:"active"})]);
  const now=Date.now(),anchor=now-173*day;
  await a.prepare(`INSERT INTO task12_users(id,username,username_normalized,registered_at,created_at,updated_at)
    VALUES(?1,?1,?1,?2,?2,?2)`).bind(subject,new Date(anchor).toISOString()).run();
  await a.prepare(`INSERT INTO task27_security(user_id,password_age_start_at,verified_email,email_verified_at)
    VALUES(?,'2026-01-01','fixture@example.invalid','2026-01-01')`).bind(subject).run();
  await a.prepare(`INSERT INTO aeris_ds_sso_grants (grant_id, issuer, client_id, redirect_uri, user_id,
    session_digest, session_version, security_version, terms_version, privacy_version, security_policy_version, issued_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 'fixture', 1, 1, 'fixture', 'fixture', 'fixture', 1, 2)`).bind(token(),issuer,client,origin,subject).run();
  await a.exec("UPDATE task25_feature_flags SET enabled=1,kill_switch=0 WHERE flag_key='task30_privacy_v1'");
  assert.equal((await runLifecycle(env)).disabled,true);
  Object.assign(env,{TASK73_SCAN:'1',TASK73_REMINDERS:'1',TASK73_AUTOMATIC:'1'});
  await a.exec("UPDATE task73_control SET enabled=1");
  assert.equal((await lifecycleOverview(env,subject)).days,180);
  async function post(id,amount,gift) {
    return db.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
      evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros)
      VALUES(?,?,'adjustment','wallet_adjustments','prepaid_liability',?,?,?, ?,?,'fixture-operator','fixture',?)`)
      .bind(id,userId,amount,id.repeat(64),now,id,id,gift).run();
  }
  await post("a",1200000,0);
  const frozen="unknown-owner";
  await db.batch([user(db,{id:frozen,status:"active"}),identity(db,{issuer,subject:"unknown",userId:frozen}),
    db.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,evidence_digest,created_at,
      operation_key,business_ref,actor_id,reason,gift_micros) VALUES('u',?,'adjustment','wallet_adjustments',
      'prepaid_liability',800000,?,?,'u','u','fixture-operator','fixture',0)`).bind(frozen,"c".repeat(64),now),
    db.prepare("INSERT INTO ds_wallet_spending_consent(user_id,revision,budget_micros,enabled,automatic,changed_at) VALUES(?,1,1000000,1,1,?)").bind(frozen,now)]);
  await a.prepare(`INSERT INTO task12_users(id,username,username_normalized,registered_at,created_at,updated_at)
    VALUES('unknown','unknown','unknown',?1,?1,?1)`).bind(new Date(anchor).toISOString()).run();
  await a.prepare(`INSERT INTO aeris_ds_sso_grants (grant_id, issuer, client_id, redirect_uri, user_id,
    session_digest, session_version, security_version, terms_version, privacy_version, security_policy_version, issued_at, expires_at)
    VALUES (?, ?, ?, ?, 'unknown','fixture-unknown', 1, 1, 'fixture', 'fixture', 'fixture',1,2)`).bind(token(),issuer,client,origin).run();
  for(const [id,n] of [["hold-a",150000],["hold-b",100000],["hold-c",80380]]){
    const sale={accountId:frozen,quotedAt:now,validUntil:now+60000,lines:[{synthetic:true}],maximum:{micros:n}};
    const quote={maximum:sale.maximum,supplierCall:{sale,authorizationId:"proof"+id,requestId:"req"+id,sourceId:"src"+id,
      provider:"deepseek",activity:"synthetic",consent:{giftEligible:true,automatic:false,revision:1}}};
    await db.batch([
      db.prepare(`INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,quote_json,
        maximum_micros,created_at,expires_at) VALUES(?,?,'supplier_call',?,?,?,?,?,?,?)`)
        .bind(id,frozen,"call"+id,"op"+id,"b".repeat(64),JSON.stringify(quote),n,now,now+60000),
      db.prepare(`INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,activity,funding,started_at,
        status,evidence_state,reservation_id) VALUES(?,?,?,?,'deepseek','synthetic','account_funded',?,'dispatched','pending',?)`)
        .bind("call"+id,frozen,"req"+id,"src"+id,now,id),
      db.prepare(`INSERT INTO ds_call_sales(call_id,quoted_at,valid_until,lines_json,maximum_json,state) VALUES(?,?,?,?,?,'pending')`)
        .bind("call"+id,now,now+60000,JSON.stringify(sale.lines),JSON.stringify(sale.maximum)),
      db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=? WHERE id=?").bind(now,id),
      db.prepare("UPDATE ds_wallet_holds SET state='unknown' WHERE id=?").bind(id)]);
  }
  const blocked=await accountErasureWalletStatus(a,env,"unknown");
  assert.equal(blocked.blocked,true);
  assert.equal(await prepareAccountErasureWallet(env,"unknown",blocked.walletRevision,false,true),null);
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_lifecycle_pins").first("n"),0);
  ds.DS_TASK73_AUTOMATIC="1";
  assert.equal(await prepareAccountErasureWallet(env,"unknown",blocked.walletRevision,false,true),"WALLET_CHANGED");
  const first=await accountErasureWalletStatus(a,env,subject);
  assert.equal(first.paid,"1200000");
  await post("b",420000,420000);
  assert.equal(await prepareAccountErasureWallet(env,subject,first.walletRevision,true),"WALLET_CHANGED");
  const current=await accountErasureWalletStatus(a,env,subject);
  assert.equal(current.gift,"420000");
  assert.equal(await prepareAccountErasureWallet(env,subject,current.walletRevision,false),"WALLET_ACK_REQUIRED");
  assert.equal(await accountErasureWalletStatus(a,{...env,DS_ACCOUNT_ERASURE_SECRET:token()},subject),null);
  await db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(userId).run();
  assert.equal((await lifecycleOverview(env,subject)).state,"exempt");
  await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?").bind(userId).run();
  let count=0;
  const send=async(_,options)=>{assert.equal(options.to,"fixture@example.invalid");count++;return {ok:true,delivery_status:"delivered"};};
  assert.equal((await runLifecycle(env,{now:now-1,send})).checked,0);
  const concurrent=await Promise.all([runLifecycle(env,{now,send}),runLifecycle(env,{now,send})]);
  assert.equal(concurrent.filter(x=>x.notified===1).length,1);
  assert.equal(count,1);
  const sent=await a.prepare("SELECT sent FROM task73_notices").first("sent");
  assert.ok(sent>0);
  const deadline=sent+7*day;
  assert.equal((await runLifecycle(env,{now:deadline-1,send})).revoked,0);
  const result=await runLifecycle(env,{now:deadline,send});
  assert.equal(result.revoked,1,JSON.stringify(result));
  assert.equal(delivered,1);
  assert.equal(roleFenced,true);
  assert.equal(await a.prepare("SELECT deleted FROM task12_users WHERE id='aeris-73'").first("deleted"),1);
  assert.equal(await a.prepare("SELECT count(*) n FROM task73_closures").first("n"),1);
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_lifecycle_pins").first("n"),1);
  const manifest=(await a.prepare("SELECT * FROM task73_tombstones").all()).results;
  await assert.rejects(verifyRestoredSubjects(a,manifest));
  await assert.rejects(a.exec("UPDATE task12_users SET deleted=0 WHERE id='aeris-73'"));
  await a.exec("UPDATE aeris_ds_erasure_events SET next_attempt_at=0");
  assert.equal((await runAccountErasureOutbox(env,subject)).acknowledged,1);
  assert.equal(await verifyRestoredSubjects(a,manifest),true);
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_account_erasures WHERE completed_at IS NOT NULL").first("n"),1);
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_lifecycle_pins WHERE sealed_at IS NOT NULL").first("n"),1);
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_wallet_postings").first("n"),3);
  assert.deepEqual(await db.prepare("SELECT count(*) n,sum(maximum_micros) AS amount FROM ds_wallet_holds WHERE state='unknown'").first(),
    {n:3,amount:330380});
  assert.equal((await runLifecycle(env,{now:deadline+day,send})).checked,0);
  assert.equal(count,1);
});
