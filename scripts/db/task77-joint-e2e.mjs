import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";

const token = () => randomBytes(32).toString("base64url");

test("Task77 dual-D1 cross-repo E2E: DS sender, Aeris receiver, revocation, Task72, failures, lost receipt, recovery & reconciliation", async t => {
  const aerisRoot = process.env.TASK77_AERIS;
  assert.ok(aerisRoot, "Set TASK77_AERIS to the Aeris worktree path");

  const importAeris = rel => import(pathToFileURL(join(aerisRoot, rel)).href);
  const { inviteAction, inviteSummary, inviteHistory, settleInvites, readInviteOperations } = await importAeris("functions/_lib/task77-invites.mjs");
  const { inviteEventRequest } = await importAeris("functions/_lib/task77-event-api.mjs");
  const { purchase } = await importAeris("functions/_lib/task67-commerce.mjs");
  const { walletV1 } = await importAeris("functions/_lib/task68-wallet.mjs");
  const { membershipForBilling } = await importAeris("functions/_lib/task67-entitlements.mjs");
  const { limits } = await importAeris("functions/_lib/task70-ai.mjs");
  const { storageV1 } = await importAeris("functions/_lib/task71-storage.mjs");
  const { readOperations } = await importAeris("functions/_lib/task74-operations.mjs");
  const { isoNow } = await importAeris("functions/_lib/task13-model.mjs");
  const { unstable_splitSqlQuery } = await import(pathToFileURL(join(aerisRoot, "node_modules/wrangler/wrangler-dist/cli.js")).href).catch(() => ({ unstable_splitSqlQuery: null }));

  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "ts",
      contents: `
        export { sharedWalletRoute } from "./server/ds-wallet/shared";
        export { deliverInviteRefunds, readInviteRefundDeliveries, inviteRefundsAdminRoute } from "./server/ds-wallet/invite-refunds";
        export { default as billingWorker } from "./cloudflare/ds-billing-worker";
        export { dsPricingCron } from "./server/ds-pricing/sync";
      `,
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
    outboundService() { throw Error("offline"); },
  }));
  t.after(() => mf.dispose());

  const dsDb = await mf.getD1Database("DS");
  const aerisDb = await mf.getD1Database("WYJ");

  await applyFixtureMigrations(dsDb);
  const migDir = join(aerisRoot, "cloudflare/migrations");
  for (const f of (await readdir(migDir)).filter(name => name.endsWith(".sql")).sort()) {
    const sql = await readFile(join(migDir, f), "utf8");
    if (f.startsWith("0077") && typeof unstable_splitSqlQuery === "function") {
      await aerisDb.batch(unstable_splitSqlQuery(sql).map(q => aerisDb.prepare(q)));
    } else if (f.startsWith("0077")) {
      const cleaned = sql.replace(/\/\*[\s\S]*?\*\//g, "");
      const stmts = [];
      let buf = "", inTrigger = false;
      for (const line of cleaned.split(/\r?\n/)) {
        buf += line + "\n";
        if (/\bCREATE\s+TRIGGER\b/i.test(line)) inTrigger = true;
        if (inTrigger ? /\bEND\s*;/i.test(line) : /;\s*$/.test(line.trim())) {
          if (buf.trim()) stmts.push(buf.trim());
          buf = ""; inTrigger = false;
        }
      }
      if (buf.trim()) stmts.push(buf.trim());
      await aerisDb.batch(stmts.map(q => aerisDb.prepare(q)));
    } else {
      await aerisDb.exec(sql.replace(/^\s*--.*$/gm, "").replace(/\r?\n/g, " "));
    }
  }
  await aerisDb.prepare("UPDATE task71_control SET enabled=1 WHERE id=1").run();

  const issuer = "http://127.0.0.1:8788";
  const dsOrigin = "http://127.0.0.1:8789";
  const clientId = "ds-dev-task77-joint";
  const clientSecret = token();
  const walletSecret = token();
  const storageSecret = token();
  const erasureSecret = token();
  const opsSecret = token();
  const inviteSecret = token();

  const dsEnv = {
    DB: dsDb,
    DS_ENV: "local",
    DS_AUTH_ORIGIN: dsOrigin,
    AERIS_ISSUER: issuer,
    AERIS_CLIENT_ID: clientId,
    AERIS_CLIENT_SECRET: clientSecret,
    DS_AERIS_SSO_ENABLED: "true",
    DS_SHARED_WALLET_ENABLED: "true",
    DS_WALLET_CHARGING_ENABLED: "true",
    DS_SHARED_WALLET_SECRET: walletSecret,
    DS_SHARED_STORAGE_SECRET: storageSecret,
    DS_ACCOUNT_ERASURE_SECRET: erasureSecret,
    DS_OPERATIONS_SECRET: opsSecret,
    DS_INVITE_EVENTS_ENABLED: "true",
    DS_INVITE_EVENTS_SECRET: inviteSecret,
  };

  const aerisEnv = {
    WYJ_DB: aerisDb,
    WYJ_ENVIRONMENT: "development",
    TASK77_INVITES: "1",
    TASK72_STORAGE: "1",
    TASK27_SECURITY_ENABLED: "true",
    TASK67_WALLET_ENABLED: "true",
    DS_SHARED_WALLET_ENABLED: "true",
    DS_OPERATIONS_ENABLED: "false",
    AERIS_DS_SSO_ENABLED: "true",
    AERIS_DS_SSO_CLIENT_ID: clientId,
    AERIS_DS_SSO_CLIENT_SECRET: clientSecret,
    AERIS_DS_SSO_ISSUER: issuer,
    AERIS_DS_SSO_ORIGIN: dsOrigin,
    DS_SHARED_WALLET_SECRET: walletSecret,
    DS_SHARED_STORAGE_SECRET: storageSecret,
    DS_ACCOUNT_ERASURE_SECRET: erasureSecret,
    DS_OPERATIONS_SECRET: opsSecret,
    DS_INVITE_EVENTS_SECRET: inviteSecret,
  };

  // Transport fault-injection hooks for realistic cross-repo failure testing.
  const background = [];
  const waitUntil = p => { background.push(p); };
  const flushBg = async () => {
    while (background.length) {
      const batch = background.splice(0, background.length);
      await Promise.all(batch);
    }
  };
  let inviteTransport = "ok"; // "ok" | "drop_after_commit" | "redirect" | "503"
  const inviteCalls = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === dsOrigin + "/api/internal/aeris-wallet/v1") {
      return dsMod.sharedWalletRoute(new Request(href, init), dsEnv, waitUntil);
    }
    if (href === issuer + "/api/internal/ds-invites/v1") {
      const req = new Request(href, init);
      inviteCalls.push({ url: href, nonce: req.headers.get("X-DS-Nonce"), body: await req.clone().text() });
      if (inviteTransport === "redirect") return Response.redirect("https://redirect.invalid/evil", 307);
      if (inviteTransport === "503") return Response.json({ ok: false, error: "UNAVAILABLE" }, { status: 503 });
      const res = await inviteEventRequest({ request: req, env: aerisEnv });
      if (inviteTransport === "drop_after_commit") {
        assert.equal(res.status, 200);
        throw new Error("Simulated network drop after Aeris committed revocation");
      }
      return res;
    }
    throw new Error("Unexpected outbound fetch: " + href);
  };

  const signDsWallet = async payload => {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ ...payload, issuer });
    const msg = ["ds-shared-wallet-v1", issuer, dsOrigin, clientId, ts, body].join("\n");
    const proof = createHmac("sha256", walletSecret).update(msg).digest("base64url");
    return dsMod.sharedWalletRoute(new Request(dsOrigin + "/api/internal/aeris-wallet/v1", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-DS-Client": clientId, "X-DS-Time": ts, "X-DS-Proof": proof },
      body,
    }), dsEnv, waitUntil);
  };

  const signInvite = async (payload, { secret = inviteSecret, ts = String(Math.floor(Date.now() / 1000)), nonce = token(), extraHeaders = {}, query = "", origin = dsOrigin } = {}) => {
    const body = JSON.stringify(payload);
    const msg = ["ds-native-v1", issuer, origin, clientId, ts, nonce, body].join("\n");
    const proof = createHmac("sha256", secret).update(msg).digest("base64url");
    return {
      nonce,
      request: new Request(issuer + "/api/internal/ds-invites/v1" + query, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-DS-Client": clientId, "X-DS-Time": ts, "X-DS-Nonce": nonce, "X-DS-Proof": proof, ...extraHeaders },
        body,
      }),
    };
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const seedUser = async (id, { role = "user", fundPaid = 0, fundGift = 0, reconcile = 0 } = {}) => {
    await aerisDb.prepare(`INSERT INTO task12_users(id,username,username_normalized,password_hash,password_scheme,password_iterations,role,registered_at,created_at,updated_at,source_updated_at)
      VALUES(?1,?1,?1,'','reset_required',0,?2,?3,?3,?3,?3)`).bind(id, role, isoNow()).run();
    await dsDb.batch([
      dsDb.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(id),
      dsDb.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, id, id),
    ]);
    if (fundPaid > 0) {
      await dsDb.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros)
        VALUES(?1,?2,'adjustment','wallet_adjustments','prepaid_liability',?3,lower(hex(randomblob(32))),?4,?1,?1,'staff-admin','synthetic paid',0)`)
        .bind("fund-p-" + id, id, fundPaid, Date.now()).run();
    }
    if (fundGift > 0) {
      await dsDb.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros)
        VALUES(?1,?2,'adjustment','wallet_adjustments','prepaid_liability',?3,lower(hex(randomblob(32))),?4,?1,?1,'staff-admin','synthetic gift',?3)`)
        .bind("fund-g-" + id, id, fundGift, Date.now()).run();
    }
    if (reconcile) {
      const tokenDigest = token();
      await dsDb.batch([
        dsDb.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
          .bind(tokenDigest, id, issuer, id, token(), nowSec, nowSec + 3600),
        dsDb.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)").bind(id),
      ]);
      return { id, userId: id, tokenDigest, role: "admin", is_admin: true, issuer, subject: id, grantId: "g", issuedAt: nowSec, expiresAt: nowSec + 3600 };
    }
    return { id, role, is_admin: role === "super_admin", banned: 0, deleted: 0 };
  };

  const admin = await seedUser("staff-admin", { role: "super_admin", reconcile: 1 });
  const inviter = await seedUser("acct-inviter", { fundPaid: 50_000_000 });
  const buyer1 = await seedUser("acct-buyer1", { fundPaid: 30_000_000, fundGift: 5_000_000 });
  const buyer2 = await seedUser("acct-buyer2", { fundPaid: 30_000_000 });
  const buyer3 = await seedUser("acct-buyer3", { fundPaid: 30_000_000 });
  const buyer4 = await seedUser("acct-buyer4", { fundPaid: 30_000_000 });
  const buyer5 = await seedUser("acct-buyer5", { fundPaid: 30_000_000 });
  const uninvited = await seedUser("acct-uninvited", { fundPaid: 30_000_000 });

  const dsBalance = id => dsDb.prepare("SELECT paid_micros,gift_micros,reserved_micros,available_micros FROM ds_wallet_split_balances WHERE owner_id=?").bind(id).first();
  const journalSnapshot = async () => (await dsDb.prepare("SELECT product,kind,debit_account,credit_account,amount_micros,gift_micros,operation_id FROM ds_wallet_journal ORDER BY operation_id,id").all()).results;
  const callDsAdmin = (path, { method = "GET", body } = {}) => dsMod.inviteRefundsAdminRoute(
    new Request(dsOrigin + path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }),
    dsDb, dsEnv, admin, new URL(dsOrigin + path).pathname,
  );

  // Permanent all_access_lifetime inviter receives no cashback and stays permanent.
  await aerisDb.prepare(`INSERT INTO task13_user_memberships(id,user_id,plan_code,starts_at,expires_at,status,source,source_ref,is_lifetime,created_at,updated_at)
    VALUES('life-joint',?1,'all_access_lifetime','2025-01-01T00:00:00Z','2099-12-31T23:59:59Z','active','legacy','legacy:joint',1,?2,?2)`)
    .bind(inviter.id, isoNow()).run();
  const code = (await inviteAction(aerisDb, inviter, aerisEnv, { action: "issue" })).invitation.code;

  // Non-triggering: registration + recharge + non-membership usage refund do NOT emit invite rewards or deliveries.
  assert.equal((await inviteSummary(aerisDb, buyer1, aerisEnv)).days, 0);
  const usageOp = "usage-op-" + randomUUID().slice(0, 8);
  await signDsWallet({ action: "reserve", subject: buyer1.id, operationId: usageOp, orderId: usageOp, business: "resource", quoteId: "q:" + usageOp, amountMicros: 1_000_000, expiresAt: Date.now() + 60_000 });
  await signDsWallet({ action: "dispatch", subject: buyer1.id, operationId: usageOp });
  await signDsWallet({ action: "settle", subject: buyer1.id, operationId: usageOp, amountMicros: 1_000_000 });
  await signDsWallet({ action: "refund", subject: buyer1.id, operationId: usageOp });
  await flushBg();
  assert.equal(inviteCalls.length, 0);

  // 1. Happy path: Aeris purchase -> real DS sharedWalletRoute -> both get 3 days all-access, specialty kept, 20GB & AI=15.
  await inviteAction(aerisDb, buyer1, aerisEnv, { action: "link", code });
  const balBefore1 = await dsBalance(buyer1.id);
  const op1 = (await purchase(aerisDb, aerisEnv, buyer1, { key: "buy-key-joint-0001", plan: "finance_monthly" }, walletV1)).operation_id;
  await settleInvites(aerisEnv);
  const balAfterBuy1 = await dsBalance(buyer1.id);
  assert.equal(balAfterBuy1.paid_micros, balBefore1.paid_micros - 8_000_000);
  assert.equal(balAfterBuy1.gift_micros, 5_000_000); // gift untouched by membership purchase
  assert.equal((await inviteSummary(aerisDb, buyer1, aerisEnv)).days, 3);
  assert.equal((await inviteSummary(aerisDb, inviter, aerisEnv)).days, 3);
  const b1Billing = await membershipForBilling(aerisDb, buyer1.id);
  assert.equal(b1Billing.allAccess, true);
  assert.equal(limits(b1Billing, false).monthly, 15);
  assert.equal((await storageV1(aerisDb, buyer1.id)).capacityBytes, 20e9);
  assert.equal((await aerisDb.prepare("SELECT count(*) n FROM task13_user_memberships WHERE user_id=? AND plan_code='finance_monthly' AND status='active'").bind(buyer1.id).first("n")), 1);

  // 2. Security negative checks directly against Aeris receiver.
  const baseEvt = { version: "invites.v1", action: "wallet_refund", eventId: "wallet-refund:" + op1, operationId: op1, subject: buyer1.id, state: "refunded", confirmed: true, originalMicros: 8_000_000, refundMicros: 8_000_000, refundedAt: isoNow() };
  assert.equal((await inviteEventRequest({ request: (await signInvite(baseEvt, { secret: token() })).request, env: aerisEnv })).status, 403);
  assert.equal((await inviteEventRequest({ request: (await signInvite(baseEvt, { ts: String(nowSec - 120) })).request, env: aerisEnv })).status, 403);
  assert.equal((await inviteEventRequest({ request: (await signInvite(baseEvt, { extraHeaders: { Origin: dsOrigin } })).request, env: aerisEnv })).status, 403);
  assert.equal((await inviteEventRequest({ request: (await signInvite(baseEvt, { extraHeaders: { Cookie: "a=1" } })).request, env: aerisEnv })).status, 403);
  assert.equal((await inviteEventRequest({ request: (await signInvite(baseEvt, { query: "?x=1" })).request, env: aerisEnv })).status, 403);
  assert.equal((await inviteEventRequest({ request: (await signInvite({ ...baseEvt, subject: buyer2.id })).request, env: aerisEnv })).status, 409);
  assert.equal((await inviteEventRequest({ request: (await signInvite(baseEvt, { secret: walletSecret })).request, env: { ...aerisEnv, DS_INVITE_EVENTS_SECRET: walletSecret } })).status, 403);

  // Partial & unconfirmed receipts never revoke rewards.
  assert.equal((await (await inviteEventRequest({ request: (await signInvite({ ...baseEvt, eventId: "evt_joint_unconf_0001", state: "pending", confirmed: false, refundMicros: 0 })).request, env: aerisEnv })).json()).outcome, "ignored_unconfirmed");
  assert.equal((await (await inviteEventRequest({ request: (await signInvite({ ...baseEvt, eventId: "evt_joint_partial_001", refundMicros: 3_000_000 })).request, env: aerisEnv })).json()).outcome, "partial_refund_review");
  assert.equal((await inviteSummary(aerisDb, buyer1, aerisEnv)).days, 3);

  // Nonce replay rejected 409 REPLAY.
  const replayTest = await signInvite({ ...baseEvt, eventId: "evt_joint_replay_0001", state: "unknown", confirmed: false, refundMicros: 0 });
  assert.equal((await inviteEventRequest({ request: replayTest.request.clone(), env: aerisEnv })).status, 200);
  assert.equal((await inviteEventRequest({ request: replayTest.request, env: aerisEnv })).status, 409);

  // 3. Unused-only revocation + Task72 protection + lost-receipt recovery + DS wallet conservation!
  await aerisDb.prepare("INSERT INTO task71_remote(operation_id,subject,domain,bytes,state,updated_at) VALUES('joint-over-q',?1,'library',3000000000,'stored',unixepoch())").bind(buyer1.id).run();
  const oneDayAgo = isoNow(new Date(Date.now() - 86_400_000));
  const twoDaysLater = isoNow(new Date(Date.now() + 2 * 86_400_000));
  await aerisDb.prepare("UPDATE task13_user_memberships SET starts_at=?2,expires_at=?3 WHERE user_id=?1 AND source='invitation'").bind(buyer1.id, oneDayAgo, twoDaysLater).run();

  inviteTransport = "drop_after_commit";
  const refund1Res = await (await signDsWallet({ action: "refund", subject: buyer1.id, operationId: op1 })).json();
  assert.equal(refund1Res.state, "refunded");
  await flushBg();
  // Aeris already committed revocation even though DS saw a dropped receipt!
  assert.equal((await inviteSummary(aerisDb, buyer1, aerisEnv)).days, 0);
  assert.equal(await dsDb.prepare("SELECT outcome FROM ds_wallet_invite_deliveries WHERE operation_id=?").bind(op1).first("outcome"), "retry");
  const journalAfterRefund1 = await journalSnapshot();
  assert.equal((await dsBalance(buyer1.id)).paid_micros, balBefore1.paid_micros); // full paid refund conserved
  assert.equal((await dsBalance(buyer1.id)).gift_micros, 5_000_000);

  // Replay with fresh nonce after transport recovers -> Aeris returns idempotent: true, DS marks revoked, zero wallet drift!
  inviteTransport = "ok";
  const replay1 = await (await callDsAdmin("/api/admin/wallet/invite-refunds/replay", { method: "POST", body: { operationId: op1, forceRetry: true } })).json();
  assert.equal(replay1.revoked, 1);
  assert.deepEqual(await journalSnapshot(), journalAfterRefund1);
  // Consumed period preserved; Task72 protection triggered without deleting 3GB object.
  const revRow1 = await aerisDb.prepare("SELECT status,starts_at,expires_at FROM task13_user_memberships WHERE user_id=? AND source='invitation'").bind(buyer1.id).first();
  assert.equal(revRow1.status, "cancelled");
  assert.equal(revRow1.starts_at, oneDayAgo);
  assert.ok(Date.parse(revRow1.expires_at) > Date.parse(oneDayAgo) && Date.parse(revRow1.expires_at) < Date.parse(twoDaysLater));
  const prot1 = await aerisDb.prepare("SELECT deadline FROM task72_protection WHERE subject=?").bind(buyer1.id).first("deadline");
  assert.ok(prot1 > Date.now());
  assert.equal(await aerisDb.prepare("SELECT bytes FROM task71_remote WHERE operation_id='joint-over-q'").first("bytes"), 3_000_000_000);
  assert.equal((await membershipForBilling(aerisDb, inviter.id)).allAccess, true); // permanent untouched

  // Repurchase by refunded buyer1 never grants a second reward.
  await purchase(aerisDb, aerisEnv, buyer1, { key: "buy-key-joint-repurchase", plan: "finance_monthly" }, walletV1);
  await settleInvites(aerisEnv);
  assert.equal((await inviteSummary(aerisDb, buyer1, aerisEnv)).days, 0);
  assert.equal((await inviteSummary(aerisDb, inviter, aerisEnv)).days, 0);

  // 4. Queued future reward + Redirect & pending-lease 503 + concurrent delivery race recovery (buyer2).
  await inviteAction(aerisDb, buyer2, aerisEnv, { action: "link", code });
  const op2 = (await purchase(aerisDb, aerisEnv, buyer2, { key: "buy-key-joint-0002", plan: "finance_monthly" }, walletV1)).operation_id;
  await settleInvites(aerisEnv);
  const twoDaysOut = isoNow(new Date(Date.now() + 2 * 86_400_000));
  const fiveDaysOut = isoNow(new Date(Date.now() + 5 * 86_400_000));
  await aerisDb.prepare("UPDATE task13_user_memberships SET starts_at=?2,expires_at=?3 WHERE user_id=?1 AND source='invitation'").bind(buyer2.id, twoDaysOut, fiveDaysOut).run();
  inviteTransport = "redirect";
  await signDsWallet({ action: "refund", subject: buyer2.id, operationId: op2 });
  await flushBg();
  assert.equal(await dsDb.prepare("SELECT outcome FROM ds_wallet_invite_deliveries WHERE operation_id=?").bind(op2).first("outcome"), "retry");
  // Simulate Aeris pending Task67 lease blocking revocation -> 503 keeps DS in retry.
  inviteTransport = "ok";
  await aerisDb.prepare(`INSERT INTO task67_operations(id,user_id,request_key,kind,plan,language,amount,renew,state,lease,created,updated)
    VALUES('joint-lease-b2',?1,'joint-lease-b2','renewal','finance_monthly','',8000000,0,'pending','',?2,?2)`).bind(buyer2.id, isoNow()).run();
  const blockedReplay = await (await callDsAdmin("/api/admin/wallet/invite-refunds/replay", { method: "POST", body: { operationId: op2, forceRetry: true } })).json();
  assert.equal(blockedReplay.retry, 1);
  await aerisDb.prepare("UPDATE task67_operations SET state='declined' WHERE id='joint-lease-b2'").run();
  // Concurrent delivery race against the real Aeris receiver converges cleanly to one revoked outcome.
  const [race1, race2] = await Promise.all([
    dsMod.deliverInviteRefunds(dsDb, dsEnv, op2, { forceRetry: true }),
    dsMod.deliverInviteRefunds(dsDb, dsEnv, op2, { forceRetry: true }),
  ]);
  assert.equal(race1.revoked + race2.revoked, 2);
  assert.equal(await dsDb.prepare("SELECT outcome FROM ds_wallet_invite_deliveries WHERE operation_id=?").bind(op2).first("outcome"), "revoked");
  assert.equal((await inviteSummary(aerisDb, buyer2, aerisEnv)).days, 0);
  const queuedRow2 = await aerisDb.prepare("SELECT status,starts_at,expires_at FROM task13_user_memberships WHERE user_id=?1 AND source='invitation'").bind(buyer2.id).first();
  assert.equal(queuedRow2.status, "cancelled");
  assert.equal(queuedRow2.starts_at, twoDaysOut);
  assert.equal(queuedRow2.expires_at, fiveDaysOut);

  // 5. Already-used expired reward preserved + crash/restart recovery via billing worker scheduled() + uninvited user -> terminal review.
  await inviteAction(aerisDb, buyer3, aerisEnv, { action: "link", code });
  const op3 = (await purchase(aerisDb, aerisEnv, buyer3, { key: "buy-key-joint-0003", plan: "finance_monthly" }, walletV1)).operation_id;
  const opUninv = (await purchase(aerisDb, aerisEnv, uninvited, { key: "buy-key-joint-uninv", plan: "finance_monthly" }, walletV1)).operation_id;
  await settleInvites(aerisEnv);
  const fiveDaysAgo = isoNow(new Date(Date.now() - 5 * 86_400_000));
  const twoDaysAgo = isoNow(new Date(Date.now() - 2 * 86_400_000));
  await aerisDb.prepare("UPDATE task13_user_memberships SET starts_at=?2,expires_at=?3 WHERE user_id=?1 AND source='invitation'").bind(buyer3.id, fiveDaysAgo, twoDaysAgo).run();
  // Insert committed refunds directly in DS (simulating process crash immediately before waitUntil ran).
  await dsDb.prepare("INSERT INTO ds_wallet_actions(operation_id,state,amount,created_at) VALUES(?,'refunded',8000000,?)").bind(op3, Date.now()).run();
  await dsDb.prepare("INSERT INTO ds_wallet_actions(operation_id,state,amount,created_at) VALUES(?,'refunded',8000000,?)").bind(opUninv, Date.now()).run();
  const beforeWorker = await (await callDsAdmin("/api/admin/wallet/invite-refunds?status=pending")).json();
  assert.equal(beforeWorker.counts.pending, 2);
  await dsMod.billingWorker.scheduled({ cron: dsMod.dsPricingCron }, dsEnv, { waitUntil });
  await flushBg();
  assert.equal(await dsDb.prepare("SELECT outcome FROM ds_wallet_invite_deliveries WHERE operation_id=?").bind(op3).first("outcome"), "revoked");
  assert.equal(await dsDb.prepare("SELECT outcome FROM ds_wallet_invite_deliveries WHERE operation_id=?").bind(opUninv).first("outcome"), "review");
  // Expired reward on buyer3 stays untouched (not cancelled, zero clawback / debt).
  const usedRow3 = await aerisDb.prepare("SELECT status,starts_at,expires_at FROM task13_user_memberships WHERE user_id=?1 AND source='invitation'").bind(buyer3.id).first();
  assert.equal(usedRow3.status, "active");
  assert.equal(usedRow3.starts_at, fiveDaysAgo);
  assert.equal(usedRow3.expires_at, twoDaysAgo);

  // 6. Monthly 3-slot cap (4th invitee still gets 3 days), Beijing UTC+8 cross-month boundary & abuse flag.
  await inviteAction(aerisDb, buyer4, aerisEnv, { action: "link", code });
  await purchase(aerisDb, aerisEnv, buyer4, { key: "buy-key-joint-0004", plan: "finance_monthly" }, walletV1);
  await settleInvites(aerisEnv);
  const capped = await inviteSummary(aerisDb, inviter, aerisEnv);
  assert.equal(capped.slots, 3);
  assert.equal(capped.remaining, 0);
  assert.equal(capped.cap_reached, true);
  assert.equal((await inviteSummary(aerisDb, buyer4, aerisEnv)).days, 3);
  // Beijing midnight boundary check.
  const bjt = await aerisDb.prepare("SELECT strftime('%Y-%m','2026-12-31T15:59:59Z','+8 hours') prior, strftime('%Y-%m','2026-12-31T16:00:00Z','+8 hours') next").first();
  assert.deepEqual(bjt, { prior: "2026-12", next: "2027-01" });
  await aerisDb.prepare("UPDATE task77_sales SET month='2026-11' WHERE inviter=?").bind(inviter.id).run();
  await inviteAction(aerisDb, buyer5, aerisEnv, { action: "link", code });
  await purchase(aerisDb, aerisEnv, buyer5, { key: "buy-key-joint-0005", plan: "finance_monthly" }, walletV1);
  await settleInvites(aerisEnv);
  assert.equal((await inviteSummary(aerisDb, inviter, aerisEnv)).slots, 1);
  assert.equal((await inviteSummary(aerisDb, buyer5, aerisEnv)).days, 3);

  // 7. Full cross-site reconciliation & zero PII leakage.
  const dsAudit = await (await callDsAdmin("/api/admin/wallet/invite-refunds")).json();
  assert.deepEqual(dsAudit.counts, { pending: 0, retry: 0, review: 1, revoked: 3, alreadyReversed: 0 });
  assert.doesNotMatch(JSON.stringify(dsAudit), /acct-|staff-admin/);
  const aerisOps = await readInviteOperations(aerisDb, {});
  assert.equal(aerisOps.total_sales, 5);
  assert.equal(aerisOps.reversed, 3);
  assert.equal(aerisOps.applied, 2);
  assert.equal(aerisOps.partial_refund_reviews, 1);
  assert.equal(aerisOps.unconfirmed_refunds, 2);
  assert.ok(aerisOps.abuse_flags >= 1);
  assert.doesNotMatch(JSON.stringify(aerisOps), /acct-|staff-admin/);
  const fullOps = await readOperations(aerisEnv, admin, 30, "req-joint-e2e");
  assert.ok(fullOps.aeris.invites);
  const invHist = await inviteHistory(aerisDb, inviter, aerisEnv, new URLSearchParams());
  assert.equal(invHist.items.length, 5);
  assert.doesNotMatch(JSON.stringify(invHist), /acct-/);

  assert.deepEqual((await dsDb.prepare("PRAGMA foreign_key_check").all()).results, []);
  assert.deepEqual((await aerisDb.prepare("PRAGMA foreign_key_check").all()).results, []);
});
