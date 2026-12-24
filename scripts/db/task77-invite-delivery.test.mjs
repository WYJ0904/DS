import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";

test("Task77 signed delivery follows immutable membership refunds and never changes the wallet", async t => {
  const issuer = "http://127.0.0.1:8381", origin = "http://127.0.0.1:8380", client = "wallet-test";
  const secret = randomBytes(32).toString("base64url");
  const bundle = await build({ stdin:{resolveDir:process.cwd(),contents:`
    import { deliverInviteRefunds } from "./server/ds-wallet/invite-refunds";
    export default {async fetch(request,env){
      const mode = new URL(request.url).pathname;
      const cfg = {...env, DS_INVITE_EVENTS_ENABLED:mode==="/off"?"false":"true"};
      if(mode==="/reused") cfg.DS_OPERATIONS_SECRET=cfg.DS_INVITE_EVENTS_SECRET;
      try { await deliverInviteRefunds(env.DB,cfg);return new Response(null,{status:204}); }
      catch {return new Response(null,{status:503});}
    }}
  `},bundle:true,write:false,platform:"neutral",format:"esm",mainFields:["module","main"] });
  const calls = [];
  let mode = "redirect";
  const app = new Miniflare(convertV4MiniflareOptions({
    modules:true,cf:false,script:bundle.outputFiles[0].text,compatibilityDate:"2026-11-18",
    d1Databases:{DB:randomUUID()},bindings:{DS_ENV:"local",DS_AUTH_ORIGIN:origin,AERIS_ISSUER:issuer,
      AERIS_CLIENT_ID:client,AERIS_CLIENT_SECRET:randomBytes(32).toString("base64url"),
      DS_AERIS_SSO_ENABLED:"true",DS_INVITE_EVENTS_SECRET:secret},
    async outboundService(req) {
      const body = await req.text(), event = JSON.parse(body);
      const nonce = req.headers.get("X-DS-Nonce");
      const proof = createHmac("sha256",secret).update(["ds-native-v1",issuer,origin,client,
        req.headers.get("X-DS-Time"),nonce,body].join("\n")).digest("base64url");
      calls.push({body,nonce,url:req.url,valid:req.headers.get("X-DS-Proof")===proof});
      if (mode==="redirect") return Response.redirect("https://redirect.invalid/private",307);
      return Response.json({ok:true,eventId:mode==="bad"?"other":event.eventId,version:"invites.v1",
        state:"reversed",outcome:"revoked",saleSeq:1});
    },
  }));
  t.after(()=>app.dispose());
  const db=await app.getD1Database("DB");
  await applyFixtureMigrations(db);
  const run=async (route="/")=>(await app.dispatchFetch("http://localhost"+route)).status;
  await db.exec("INSERT INTO users(id,status) VALUES('owner','active'),('staff','active')");
  await db.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
    evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros)
    VALUES('fund','owner','adjustment','wallet_adjustments','prepaid_liability',20000000,
    lower(hex(randomblob(32))),?,'fund','fund','staff','synthetic',0)`).bind(Date.now()).run();
  const op=randomUUID();
  await db.prepare(`INSERT INTO ds_wallet_operations(id,user_id,issuer,subject,order_id,business,quote_id,request_json,
    maximum,gift,credit,created_at,expires_at) VALUES(?1,'owner',?2,'member',?1,'membership','membership.v1:'||?1,
    '{}',8000000,0,0,?3,NULL)`).bind(op,issuer,Date.now()).run();
  assert.equal(await run(),204);
  assert.equal(calls.length,0);
  const at=Date.now();
  await db.prepare("INSERT INTO ds_wallet_actions(operation_id,state,amount,created_at) VALUES(?,'refunded',8000000,?)")
    .bind(op,at).run();
  const journal=async()=> (await db.prepare("SELECT * FROM ds_wallet_journal ORDER BY id").all()).results;
  const before=await journal();
  assert.equal(await run("/off"),204);
  assert.equal(await run("/reused"),503);
  assert.equal(calls.length,0);
  const outcome=()=>db.prepare("SELECT outcome FROM ds_wallet_invite_deliveries WHERE operation_id=?").bind(op).first("outcome");
  assert.equal(await run(),204);
  assert.equal(await outcome(),"retry");
  assert.equal(calls.length,1);
  assert.equal(await run(),204);
  assert.equal(calls.length,1);
  for(mode of ["bad","success"]){
    await db.exec("UPDATE ds_wallet_invite_deliveries SET retry_at=1,attempts=attempts+1 WHERE outcome='retry'");
    assert.equal(await run(),204);
    assert.equal(await outcome(),mode==="bad"?"retry":"revoked");
  }
  assert.equal(await run(),204);
  assert.equal(calls.length,3);
  assert.ok(calls.every(c=>c.valid && c.url===issuer+"/api/internal/ds-invites/v1" && c.body===calls[0].body));
  assert.equal(new Set(calls.map(c=>c.nonce)).size,3);
  assert.deepEqual(JSON.parse(calls[0].body),{version:"invites.v1",action:"wallet_refund",eventId:"wallet-refund:"+op,
    subject:"member",operationId:op,state:"refunded",confirmed:true,originalMicros:8000000,refundMicros:8000000,
    refundedAt:new Date(at).toISOString()});
  await assert.rejects(db.prepare("DELETE FROM ds_wallet_invite_deliveries").run(),/DS_INVITE_RECEIPT_IMMUTABLE/);
  await assert.rejects(db.prepare("UPDATE ds_wallet_invite_deliveries SET attempts=attempts+1").run(),/DS_INVITE_RECEIPT_CONFLICT/);
  assert.deepEqual(await journal(),before);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results,[]);
});

test("Task77 query, RBAC replay, malformed origin, review outcomes and concurrent delivery", async t => {
  const issuer = "http://127.0.0.1:8383", origin = "http://127.0.0.1:8382", client = "wallet-admin-test";
  const secret = randomBytes(32).toString("base64url");
  const bundle = await build({ stdin:{resolveDir:process.cwd(),contents:`
    import { deliverInviteRefunds, readInviteRefundDeliveries, inviteRefundsAdminRoute } from "./server/ds-wallet/invite-refunds";
    export default {async fetch(request,env){
      const url = new URL(request.url);
      if (url.pathname === "/bad-origin") {
        try { await deliverInviteRefunds(env.DB, { ...env, DS_AUTH_ORIGIN: "not-a-url" }); return new Response(null, { status: 204 }); }
        catch { return new Response(null, { status: 503 }); }
      }
      if (url.pathname === "/deliver") {
        const forceRetry = url.searchParams.get("force") === "1";
        const op = url.searchParams.get("op") || undefined;
        return Response.json(await deliverInviteRefunds(env.DB, env, op, { forceRetry }));
      }
      if (url.pathname === "/read") {
        return Response.json(await readInviteRefundDeliveries(env.DB, env, { status: url.searchParams.get("status") || "all" }));
      }
      if (url.pathname.startsWith("/api/admin/wallet/invite-refunds")) {
        const actor = JSON.parse(request.headers.get("X-Test-Actor"));
        const cfg = request.headers.get("X-Test-Disabled") === "1" ? { ...env, DS_INVITE_EVENTS_ENABLED: "false" } : env;
        return inviteRefundsAdminRoute(request, env.DB, cfg, actor, url.pathname);
      }
      return new Response(null, { status: 404 });
    }}
  `},bundle:true,write:false,platform:"neutral",format:"esm",mainFields:["module","main"] });
  const responses = new Map();
  let calls = 0;
  const app = new Miniflare(convertV4MiniflareOptions({
    modules:true,cf:false,script:bundle.outputFiles[0].text,compatibilityDate:"2026-11-18",
    d1Databases:{DB:randomUUID()},bindings:{DS_ENV:"local",DS_AUTH_ORIGIN:origin,AERIS_ISSUER:issuer,
      AERIS_CLIENT_ID:client,AERIS_CLIENT_SECRET:randomBytes(32).toString("base64url"),
      DS_AERIS_SSO_ENABLED:"true",DS_INVITE_EVENTS_ENABLED:"true",DS_INVITE_EVENTS_SECRET:secret},
    async outboundService(req) {
      calls++;
      const event = JSON.parse(await req.text());
      const behavior = responses.get(event.operationId) ?? "success";
      if (behavior === "partial") return Response.json({ok:true,version:"invites.v1",eventId:event.eventId,outcome:"partial_refund_review",reconcileRequired:true});
      if (behavior === "not_found") return Response.json({ok:true,version:"invites.v1",eventId:event.eventId,outcome:"not_found",reconcileRequired:true});
      if (behavior === "retry") return Response.json({ok:false,error:"UNAVAILABLE"},{status:503});
      return Response.json({ok:true,version:"invites.v1",eventId:event.eventId,state:"reversed",outcome:"revoked",saleSeq:1});
    },
  }));
  t.after(()=>app.dispose());
  const db = await app.getD1Database("DB");
  await applyFixtureMigrations(db);
  const nowSec = Math.floor(Date.now() / 1000);
  const makeStaff = async (id, role, { adjust = 0, reconcile = 0, createdAt = nowSec } = {}) => {
    const tokenDigest = randomBytes(32).toString("base64url");
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(id),
      db.prepare("INSERT INTO aeris_identities VALUES(?,?,?)").bind(issuer, id, id),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
        .bind(tokenDigest, id, issuer, id, randomBytes(32).toString("base64url"), createdAt, nowSec + 3600),
      db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_adjust,billing_reconcile) VALUES(?,?,?,?)")
        .bind(id, role, adjust, reconcile),
    ]);
    return { userId: id, tokenDigest, role, issuer, subject: id, grantId: "g", issuedAt: createdAt, expiresAt: nowSec + 3600 };
  };
  const plainAdmin = await makeStaff("staff-plain", "admin");
  const auditAdmin = await makeStaff("staff-audit", "admin", { adjust: 1 });
  const staleFinance = await makeStaff("staff-stale", "admin", { reconcile: 1, createdAt: nowSec - 7200 });
  const financeAdmin = await makeStaff("staff-finance", "admin", { reconcile: 1 });
  await db.exec("INSERT INTO users(id,status) VALUES('member-user','active')");
  await db.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
    evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros)
    VALUES('fund-q','member-user','adjustment','wallet_adjustments','prepaid_liability',50000000,
    lower(hex(randomblob(32))),?,'fund-q','fund-q','staff-finance','synthetic',0)`).bind(Date.now()).run();
  const seedRefund = async (label, amt = 8000000) => {
    const id = `op-${label}-${randomUUID().slice(0,8)}`;
    const at = Date.now();
    await db.prepare(`INSERT INTO ds_wallet_operations(id,user_id,issuer,subject,order_id,business,quote_id,request_json,
      maximum,gift,credit,created_at,expires_at) VALUES(?1,'member-user',?2,'secret-subject',?1,'membership','membership.v1:'||?1,
      '{}',?3,0,0,?4,NULL)`).bind(id, issuer, amt, at).run();
    await db.prepare("INSERT INTO ds_wallet_actions(operation_id,state,amount,created_at) VALUES(?,'refunded',?,?)").bind(id, amt, at + 1).run();
    return id;
  };
  const opPending = await seedRefund("pending");
  const opPartial = await seedRefund("partial");
  const opNotFound = await seedRefund("notfound");
  const opRace = await seedRefund("race");
  responses.set(opPending, "retry");
  responses.set(opPartial, "partial");
  responses.set(opNotFound, "not_found");
  responses.set(opRace, "success");

  // Malformed DS_AUTH_ORIGIN fails closed.
  assert.equal((await app.dispatchFetch("http://localhost/bad-origin")).status, 503);

  // Initial read shows 4 pending and zero PII.
  const initial = await (await app.dispatchFetch("http://localhost/read")).json();
  assert.deepEqual(initial.counts, { pending: 4, retry: 0, review: 0, revoked: 0, alreadyReversed: 0 });
  assert.ok(!JSON.stringify(initial).includes("secret-subject") && !JSON.stringify(initial).includes("member-user"));

  // Deliver partial + not_found + retry + concurrent race.
  await app.dispatchFetch("http://localhost/deliver?op=" + opPartial);
  await app.dispatchFetch("http://localhost/deliver?op=" + opNotFound);
  await app.dispatchFetch("http://localhost/deliver?op=" + opPending);
  const [raceA, raceB] = await Promise.all([
    app.dispatchFetch("http://localhost/deliver?op=" + opRace).then(r => r.json()),
    app.dispatchFetch("http://localhost/deliver?op=" + opRace).then(r => r.json()),
  ]);
  assert.equal(raceA.revoked + raceB.revoked, 2);
  const mid = await (await app.dispatchFetch("http://localhost/read")).json();
  assert.deepEqual(mid.counts, { pending: 0, retry: 1, review: 2, revoked: 1, alreadyReversed: 0 });
  assert.equal(mid.items.filter(i => i.outcome === "review").length, 2);
  assert.equal(mid.items.filter(i => i.outcome === "retry")[0].operationId, opPending);

  // RBAC checks on admin routes.
  const callAdmin = (path, actor, { method = "GET", body, disabled = false } = {}) => app.dispatchFetch("http://localhost" + path, {
    method,
    headers: { "Content-Type": "application/json", "X-Test-Actor": JSON.stringify(actor), ...(disabled ? { "X-Test-Disabled": "1" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal((await callAdmin("/api/admin/wallet/invite-refunds", plainAdmin)).status, 403);
  assert.equal((await callAdmin("/api/admin/wallet/invite-refunds?status=bad", auditAdmin)).status, 400);
  const auditRes = await callAdmin("/api/admin/wallet/invite-refunds?status=retry", auditAdmin);
  assert.equal(auditRes.status, 200);
  assert.equal((await auditRes.json()).items.length, 1);
  assert.equal((await callAdmin("/api/admin/wallet/invite-refunds/replay", auditAdmin, { method: "POST", body: {} })).status, 403);
  assert.equal((await callAdmin("/api/admin/wallet/invite-refunds/replay", staleFinance, { method: "POST", body: {} })).status, 403);
  assert.equal((await callAdmin("/api/admin/wallet/invite-refunds/replay", financeAdmin, { method: "POST", body: { extra: 1 } })).status, 400);
  assert.equal((await callAdmin("/api/admin/wallet/invite-refunds/replay", financeAdmin, { method: "POST", body: {}, disabled: true })).status, 503);

  const beforeInvalid = calls;
  for (const body of [{ forceRetry: null }, { forceRetry: "false" }, { operationId: null }]) {
    const response = await callAdmin("/api/admin/wallet/invite-refunds/replay", financeAdmin, { method: "POST", body });
    assert.equal(response.status, 400);
  }
  assert.equal(calls, beforeInvalid);

  // Without forceRetry, backoff skips opPending. With forceRetry, it replays and transitions to revoked; terminal rows are never resent.
  const callsBefore = calls;
  const skipped = await (await callAdmin("/api/admin/wallet/invite-refunds/replay", financeAdmin, { method: "POST", body: { operationId: opPending, forceRetry: false } })).json();
  assert.equal(skipped.attempted, 0);
  assert.equal(calls, callsBefore);
  responses.set(opPending, "success");
  const replayed = await (await callAdmin("/api/admin/wallet/invite-refunds/replay", financeAdmin, { method: "POST", body: { operationId: opPending, forceRetry: true } })).json();
  assert.equal(replayed.attempted, 1);
  assert.equal(replayed.revoked, 1);
  assert.deepEqual(replayed.counts, { pending: 0, retry: 0, review: 2, revoked: 2, alreadyReversed: 0 });
  const callsAfter = calls;
  const noop = await (await callAdmin("/api/admin/wallet/invite-refunds/replay", financeAdmin, { method: "POST", body: { forceRetry: true } })).json();
  assert.equal(noop.attempted, 0);
  assert.equal(calls, callsAfter);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
});
