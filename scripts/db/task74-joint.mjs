import assert from "node:assert/strict";
import { randomBytes,randomUUID } from "node:crypto";
import { readFile,readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare,convertV4MiniflareOptions } from "miniflare";
import { test } from "node:test";
import { applyFixtureMigrations } from "./task27/schema.mjs";

test("operations.v1: signed read-only aggregates, distinct cohorts and audit",async t=>{
  const root=process.env.TASK74_AERIS;
  assert.ok(root, "Set TASK74_AERIS to the joint checkout");
  const {readOperations,validateSummary}=await import(pathToFileURL(join(root,"functions/_lib/task74-operations.mjs")));
  const bundle=await build({entryPoints:["server/ds-admin/operations.ts"],format:"esm",bundle:true,write:false});
  const {operationsRoute}=await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  const mf=new Miniflare(convertV4MiniflareOptions({
    modules:true,script:"export default {}",cf:false,compatibilityDate:"2026-11-18",
    d1Databases:{DB:randomUUID(),WYJ:randomUUID()},outboundService(){throw Error("offline");}
  }));
  t.after(()=>mf.dispose());
  const ds=await mf.getD1Database("DB"),a=await mf.getD1Database("WYJ");
  await applyFixtureMigrations(ds);
  const dir=join(root,"cloudflare/migrations");
  for(const f of (await readdir(dir)).filter(f=>f.endsWith(".sql")).sort()){
    await a.exec((await readFile(join(dir,f),"utf8")).replace(/\r?\n/g," "));
  }
  const token=()=>randomBytes(32).toString("base64url");
  const origin="http://localhost:8788",issuer="http://localhost:8787",secret=token(),client=token();
  const env={DS_ENV:"local",DS_AUTH_ORIGIN:origin,AERIS_ISSUER:issuer,AERIS_CLIENT_ID:"ops-test",DB:ds,
    AERIS_CLIENT_SECRET:client,DS_AERIS_SSO_ENABLED:"true",DS_OPERATIONS_SECRET:secret,DS_OPERATIONS_ENABLED:"true"};
  const service={WYJ_DB:a,WYJ_ENVIRONMENT:"development",AERIS_DS_SSO_ENABLED:"true",AERIS_DS_SSO_ISSUER:issuer,
    AERIS_DS_SSO_ORIGIN:origin,AERIS_DS_SSO_CLIENT_ID:"ops-test",AERIS_DS_SSO_CLIENT_SECRET:client,
    DS_OPERATIONS_ENABLED:"true",DS_OPERATIONS_SECRET:secret};
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  let last;
  globalThis.fetch=async(url,init)=>{
    assert.equal(url,origin+"/api/internal/aeris-operations/v1");
    last=new Request(url,init);
    return operationsRoute(last.clone(),env);
  };
  const day=86400000,end=Math.floor((Date.now()+8*3600000)/day)*day-8*3600000;
  const actor={id:"staff-test",username:"account-test",role:"admin",is_admin:true};
  await assert.rejects(()=>readOperations(service,{...actor,is_admin:false},7,"test"));
  await assert.rejects(()=>readOperations(service,{...actor,banned:true},7,"test"));
  await assert.rejects(()=>readOperations(service,actor,8,"test"));
  await ds.prepare("INSERT INTO users(id,status,created_at) VALUES('fixture-ds','active',?)").bind(new Date(end-day).toISOString()).run();
  await a.prepare("INSERT INTO task12_users(id,username,username_normalized,password_hash,password_scheme,password_iterations,role,registered_at,created_at,updated_at,source_updated_at) VALUES(?1,?1,?1,'','reset_required',0,'user',?2,?2,?2,?2)")
    .bind("fixture-aeris",new Date(end-day).toISOString()).run();
  await a.prepare("INSERT INTO task12_users(id,username,username_normalized,password_hash,password_scheme,password_iterations,role,registered_at,created_at,updated_at,source_updated_at) VALUES(?1,?1,?1,'','reset_required',0,'super_admin',?2,?2,?2,?2)")
    .bind(actor.id,new Date(end-500*day).toISOString()).run();
  for (const at of [end-8*day,end-7*day,end-1,end]){
    await a.prepare("INSERT INTO task70_ai(id,subject,business,model,created,cache_hit,waived,allowance,state) VALUES(?,'fixture-aeris','learning','example',?,0,1,0,'complete')").bind(randomUUID(),at).run();
    await ds.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,started_at,lease_until,finished_at,outcome) VALUES(?1,'fixture-ds','model','deepseek',1,1,'chat',?2,?2+90,?2+1,'completed')")
      .bind(randomUUID(),Math.floor(at/1000)).run();
  }
  await a.exec("INSERT INTO task69_policy(subject,product) VALUES('fixture-aeris','aeris')");
  for (const [key,cost] of [["x",10],["y",12]]){
    await a.prepare("INSERT INTO task69_usage(operation_id,subject,product,order_id,request_json,quote_json,state,maximum,result_json,expires_at,updated_at) VALUES(?1,'fixture-aeris','aeris',?1,'{}','{}','settled',30,?2,?3,?3)")
      .bind(key,JSON.stringify({costKind:"estimated",costMicros:cost}),end-day).run();
  }
  await a.prepare("INSERT INTO task69_supplier_bill VALUES('x',?,?)").bind(JSON.stringify({costKind:"actual",costMicros:11}),end-day).run();
  for (const [id,kind,state] of [["order1","wallet","applied"],["order2","wallet","declined"],["order3","renewal","applied"]]) {
    await a.prepare("INSERT INTO task67_operations(id,user_id,request_key,kind,plan,language,amount,renew,state,lease,created,updated) VALUES(?1,'fixture-aeris',?1,?2,'all_access_monthly','',30000000,0,?3,'',?4,?4)")
      .bind(id,kind,state,new Date(end-day).toISOString()).run();
  }
  const report=await readOperations(service,actor,7,"test");
  assert.ok(report.ds);
  for(const {periods:[now,previous,year]} of [report.aeris,report.ds]){
    assert.equal(now.active,1);assert.equal(now.cohort,1);assert.equal(now.retained,1);
    assert.equal(now.signups,1);assert.equal(previous.active,1);assert.equal(year.active,0);
  }
  assert.equal(report.ds.periods[0].generations,2);
  assert.equal(report.ds.snapshot.mismatches,0);
  assert.deepEqual(report.ds.daily,[{position:0,active:1},{position:6,active:1}]);
  assert.deepEqual(report.aeris.daily.map(r=>r.active),[1,1]);
  assert.equal(report.aeris.daily.at(-1).actual,11);
  assert.equal(report.aeris.daily.at(-1).estimated,12);
  assert.equal(report.aeris.periods[0].applicants,1);
  assert.equal(report.aeris.periods[0].buyers,1);
  assert.equal(report.aeris.periods[0].waived,2);
  assert.equal(report.aeris.periods[0].actual,11);
  assert.equal(report.aeris.periods[0].estimated,12);
  assert.equal(report.aeris.snapshot.used,null);
  assert.doesNotMatch(JSON.stringify(report),/fixture-|staff-test|account-test/);
  assert.doesNotMatch(await last.clone().text(),/fixture-|staff-test|account-test/);
  assert.equal((await operationsRoute(last.clone(),{...env,DS_OPERATIONS_SECRET:token()})).status,403);
  assert.equal((await operationsRoute(last.clone(),{...env,DS_OPERATIONS_ENABLED:"false"})).status,404);
  const bad=last.clone();bad.headers.set("Origin",issuer);
  assert.equal((await operationsRoute(bad,env)).status,403);
  assert.throws(()=>validateSummary({days:7,end},{...report.ds,days:7,end,periods:[]}));
  const longer=await readOperations(service,{...actor,role:"super_admin"},30,"test");
  assert.equal(longer.ds.periods[0].generations,3);assert.equal(longer.aeris.periods[0].retained,0);
  assert.equal((await readOperations({...service,DS_OPERATIONS_SECRET:client},actor,90,"test")).ds,null);
  assert.equal(await a.prepare("SELECT count(*) n FROM task18_admin_action_audit WHERE action='operations.read' AND success=1").first("n"),3);
  const manager={...actor,id:"fixture-aeris"};
  await a.prepare("INSERT INTO task18_admin_roles VALUES('fixture-aeris','admin',?1,'account-test',?2,?2)").bind(actor.id,new Date().toISOString()).run();
  const signed=globalThis.fetch;
  globalThis.fetch=async (...args)=>{
    await a.exec("DELETE FROM task18_admin_roles WHERE user_id='fixture-aeris'");
    return signed(...args);
  };
  await assert.rejects(()=>readOperations(service,manager,30,"revoked"),/Forbidden/);
  assert.equal(await a.prepare("SELECT success FROM task18_admin_action_audit WHERE request_id='revoked'").first("success"),0);
});
