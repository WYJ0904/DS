import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";

const secret = () => randomBytes(32).toString("base64url");

test("Task74 active price and protection terms with two isolated D1s", async t => {
  const aerisRoot = process.env.TASK74_AERIS;
  assert.ok(aerisRoot, "Set TASK74_AERIS to Aeris worktree path");

  const importAeris = rel => import(pathToFileURL(join(aerisRoot, rel)).href);
  const { handleTask74Request } = await importAeris("functions/_lib/task74-api.mjs");
  const { verifyTask74AuditChain } = await importAeris("functions/_lib/task74-common.mjs");
  const { sessionStorageKey, createSessionToken } = await importAeris("functions/_lib/task12-crypto.mjs");
  const { base64url } = await importAeris("functions/_lib/ds-native-crypto.mjs");
  const { unstable_splitSqlQuery } = await import(
    pathToFileURL(join(aerisRoot, "node_modules/wrangler/wrangler-dist/cli.js")).href,
  );

  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "ts",
      contents: `export { bonusQuote } from './server/ds-recharge/bonus'; export { createRecharge } from './server/ds-recharge/store'; export { aerisAdminControlRoute } from "./server/ds-admin/task74-control";`,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
  });
  const dsMod = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));

  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default {}",
    cf: false,
    compatibilityDate: "2026-11-18",
    d1Databases: { DS: randomUUID(), WYJ: randomUUID() },
    outboundService() { throw new Error("network blocked"); },
  }));
  t.after(() => mf.dispose());

  const dsDb = await mf.getD1Database("DS");
  const aerisDb = await mf.getD1Database("WYJ");
  await applyFixtureMigrations(dsDb);

  const migDir = join(aerisRoot, "cloudflare/migrations");
  for (const f of (await readdir(migDir)).filter(n => n.endsWith(".sql")).sort()) {
    const sql = await readFile(join(migDir, f), "utf8");
    const stmts = unstable_splitSqlQuery(sql).map(s => s.trim()).filter(Boolean);
    if (stmts.length) await aerisDb.batch(stmts.map(s => aerisDb.prepare(s)));
  }

  const sharedAdminSecret = secret();
  const aerisOrigin = "http://127.0.0.1:8788";
  const dsOrigin = "http://127.0.0.1:8789";
  const clientId = "ds-dual-e2e-task74";
  const ssoSecret = secret();

  const aerisEnv = {
    WYJ_DB: aerisDb,
    WYJ_ENVIRONMENT: "development",
    CLOUD_FOUNDATION_ENABLED: "true",
    TASK12_CLOUD_ACCOUNTS_ENABLED: "true",
    TASK27_SECURITY_ENABLED: "true",
    AERIS_DS_SSO_ENABLED: "true",
    AERIS_DS_SSO_ISSUER: aerisOrigin,
    AERIS_DS_SSO_ORIGIN: dsOrigin,
    AERIS_DS_SSO_CLIENT_ID: clientId,
    AERIS_DS_SSO_CLIENT_SECRET: ssoSecret,
    DS_SHARED_WALLET_SECRET: secret(),
    DS_SHARED_STORAGE_SECRET: secret(),
    DS_ACCOUNT_ERASURE_SECRET: secret(),
    DS_OPERATIONS_SECRET: secret(),
    DS_ADMIN_CONTROL_ENABLED: "true",
    DS_ADMIN_CONTROL_SECRET: sharedAdminSecret,
  };
  const dsEnv = {
    DB: dsDb,
    DS_ENV: "local",
    DS_AERIS_SSO_ENABLED: "true",
    DS_AUTH_ORIGIN: dsOrigin,
    AERIS_ISSUER: aerisOrigin,
    AERIS_CLIENT_ID: clientId,
    AERIS_CLIENT_SECRET: ssoSecret,
    DS_SHARED_WALLET_SECRET: aerisEnv.DS_SHARED_WALLET_SECRET,
    DS_SHARED_STORAGE_SECRET: aerisEnv.DS_SHARED_STORAGE_SECRET,
    DS_ACCOUNT_ERASURE_SECRET: aerisEnv.DS_ACCOUNT_ERASURE_SECRET,
    DS_OPERATIONS_SECRET: aerisEnv.DS_OPERATIONS_SECRET,
    DS_ADMIN_CONTROL_ENABLED: "true",
    DS_ADMIN_CONTROL_SECRET: sharedAdminSecret,
  };

  // Seed paired Aeris + DS synthetic accounts
  const now = new Date().toISOString();
  // The dashboard includes completed UTC+8 days only. Use the same prior-day instant on both sites.
  const activityMs = Date.parse(now) - 86_400_000;
  await aerisDb.batch([
    aerisDb.prepare(`INSERT INTO task12_users
      (id,username,username_normalized,password_hash,password_scheme,password_iterations,
       role,registered_at,last_login_at,created_at,updated_at,source_updated_at)
      VALUES('root-1','owner','owner','','reset_required',0,'super_admin',?1,?1,?1,?1,?1)`).bind(now),
    aerisDb.prepare(`INSERT INTO task12_users
      (id,username,username_normalized,password_hash,password_scheme,password_iterations,
       role,registered_at,last_login_at,created_at,updated_at,source_updated_at)
      VALUES('alice-1','alice','alice','','reset_required',0,'user',?1,?1,?1,?1,?1)`).bind(now),
    aerisDb.prepare("INSERT OR IGNORE INTO task27_security(user_id,version,password_age_start_at) VALUES('root-1',1,?1)").bind(now),
    aerisDb.prepare("INSERT INTO task70_ai(id,subject,business,model,created,cache_hit,waived,allowance,state) VALUES('ai1','alice-1','learning','m',?,0,0,0,'complete')").bind(activityMs),
  ]);
  const rootToken = createSessionToken();
  const rootDigest = await sessionStorageKey(rootToken);
  await aerisDb.prepare(`INSERT INTO task12_sessions
    (token_digest,user_id,session_version,created_at,last_seen_at,expires_at,revoked)
    VALUES(?1,'root-1',1,?2,?2,?3,0)`).bind(rootDigest, now, new Date(Date.now() + 86_400_000).toISOString()).run();

  await dsDb.batch([
    dsDb.prepare("INSERT INTO users(id,status) VALUES('ds-alice','active')"),
    dsDb.prepare("INSERT INTO aeris_identities VALUES(?1,'alice-1','ds-alice')").bind(aerisOrigin),
    dsDb.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,started_at,lease_until,finished_at,outcome) VALUES('g1','ds-alice','m','deepseek',1,1,'chat',?1,?1+60,?1+1,'completed')")
      .bind(Math.floor(activityMs / 1000)),
  ]);

  const issueGrant = async scope => {
    const raw = base64url(crypto.getRandomValues(new Uint8Array(32)));
    await aerisDb.prepare(`INSERT INTO task27_challenges
      (token_digest,user_id,kind,method,code_hash,session_digest,session_version,security_version,
       scope,context_json,created_at,expires_at)
      VALUES(?1,'root-1','grant','totp','',?2,1,1,?3,'{}',?4,?5)`).bind(
      await sessionStorageKey(raw), rootDigest, scope, now, new Date(Date.now() + 300_000).toISOString(),
    ).run();
    return raw;
  };

  // Wire REAL Aeris client fetch -> REAL DS handler over signed HMAC + nonce
  const liveTransport = async (url, init) => {
    const req = new Request(url, init);
    return dsMod.aerisAdminControlRoute(req, dsEnv);
  };
  const callAeris = (path, { method = "GET", body = null } = {}) => handleTask74Request({
    request: new Request(aerisOrigin + path, {
      method,
      headers: { Origin: aerisOrigin, "X-Session-Token": rootToken, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env: aerisEnv,
    data: { requestId: `e2e_${crypto.randomUUID().slice(0, 8)}` },
  }, { transport: liveTransport });

  // Route the wallet-only membership request to the actual Aeris handler.
  const {rechargeMembership}=await importAeris('functions/_lib/task74-recharge-membership.mjs');
  const {membershipForBilling}=await importAeris('functions/_lib/task67-entitlements.mjs');

  const actor={userId:'ds-alice',subject:'alice-1',issuer:aerisOrigin,tokenDigest:secret()};
  dsEnv.DS_SHARED_WALLET_ENABLED=aerisEnv.DS_SHARED_WALLET_ENABLED='true';
  const start=Math.floor(Date.now()/1000);
  await dsDb.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?, ?, ?, ?, ?, ?, ?)").bind(actor.tokenDigest,actor.userId,actor.issuer,actor.subject,secret(),start,start+900).run();
  const oldFetch=globalThis.fetch;
  let repeated;
  globalThis.fetch=async(url,init)=>{
    assert.equal(url,aerisOrigin+'/api/internal/ds-recharge-membership/v1');
    repeated=()=>rechargeMembership({request:new Request(url,init),env:aerisEnv});
    const response=await repeated();
    assert.equal(response.status,200,'signed intent');
    return response;
  };
  t.after(()=>{globalThis.fetch=oldFetch;});
  const offer=()=>dsMod.bonusQuote(dsDb,dsEnv,actor);
  const create=(key,expectedGiftFen)=>dsMod.createRecharge(dsDb,actor,{action:'create',minorUnits:88800,provider:'wechat_pay',operationKey:key,expectedGiftFen},'collection',dsEnv);
  const before=randomUUID();
  assert.equal((await create(before,11200)).giftMinorUnits,11200);
  const draft = await (await callAeris('/api/admin/v74/config/drafts',{method:'POST',body:{scope:'both',reason:'new recharge quote and protection terms',patch:{
    recharge:{standardBonus888Micros:115000000,memberBonus888Micros:126000000},
    storage:{protectionDays:36},retention:{freeDays:192,specialtyDays:252,fullMonthlyDays:377,warningDaysBeforeDeletion:12,backupGeneralDays:37,backupFinanceDays:193}
  }}})).json();
  assert.equal(draft.ok,true,draft.code);
  const preview=await (await callAeris('/api/admin/v74/config/drafts/'+draft.id+'/preview',{method:'POST',body:{}})).json();
  const grant=await issueGrant('config_publish:'+draft.id);
  const pub=await (await callAeris('/api/admin/v74/config/publish',{method:'POST',body:{draftId:draft.id,grant,confirm:true,confirmationToken:preview.confirmationToken,reason:'new quote and retention policy'}})).json();
  assert.equal(pub.dsSyncStatus,'synced',pub.code);
  const policy=await aerisDb.prepare('SELECT standard,specialty,full_month,notice_days FROM task73_policy ORDER BY revision DESC LIMIT 1').first();
  console.log('policy',policy);
  assert.deepEqual(policy,{standard:192,specialty:252,full_month:377,notice_days:12});
  const {observeProtection}=await importAeris('functions/_lib/task72-renewals.mjs');
  await aerisDb.exec('UPDATE task71_control SET enabled=1');
  await aerisDb.exec("INSERT INTO task71_remote VALUES('matrix','alice-1','library',35000000000,'stored',1)");
  const time=Date.now();
  const deadline=(await observeProtection(aerisDb,'alice-1',time)).deadline;
  assert.equal(deadline,time+36*86400000);
  assert.equal((await observeProtection(aerisDb,'alice-1',time+90000)).deadline,deadline);
  console.log('36 days protected, repeat stable');
  assert.equal((await offer()).micros,115000000);
  assert.equal((await repeated()).status,409);
  assert.equal((await create(before,11200)).giftMinorUnits,11200);
  const standardKey=randomUUID();
  const standard=await create(standardKey,11500);
  assert.equal(standard.giftMinorUnits,11500);
  await aerisDb.prepare("INSERT INTO task13_user_memberships(id,user_id,plan_code,status,is_lifetime,starts_at,expires_at,source,created_by,source_ref,metadata_json,created_at,updated_at) VALUES('paid-qa','alice-1','tools_monthly','active',0,?1,?2,'payment','root-1','isolated','{}',?1,?1)").bind(now,new Date(Date.now()+86400000).toISOString()).run();
  assert.equal((await membershipForBilling(aerisDb,'alice-1')).paidMember,true);
  assert.equal((await offer()).micros,126000000);
  assert.equal(await create(randomUUID(),11500),null);
  assert.equal((await create(standardKey,11500)).giftMinorUnits,11500);
  const member=await create(randomUUID(),12600);
  assert.equal(member.giftMinorUnits,12600);
  assert.equal(await dsDb.prepare('SELECT count(*) FROM ds_wallet_orders').first('count(*)'),3);
  assert.equal(await dsDb.prepare('SELECT count(*) FROM ds_wallet_funding_receipts').first('count(*)'),0);
  assert.equal((await verifyTask74AuditChain(aerisDb)).valid,true);
  assert.deepEqual((await dsDb.prepare('PRAGMA foreign_key_check').all()).results,[]);
  console.log('PASS signed membership, nonce replay rejected, baseline and original prices locked, stale choice rejected, no real payment');
});
