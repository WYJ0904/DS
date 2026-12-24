import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations, usageBaseline } from "./task27/schema.mjs";

const { outputFiles } = await build({
  stdin: { contents: `export * from "./server/ds-wallet/store"; export * from "./server/ds-wallet/ledger";
    export { adminRoute } from "./server/ds-admin/routes"; export { adminContext } from "./server/ds-admin/actor";`,
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts" },
  bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], write: false,
});
const wallet = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
const digest = value => createHash("sha256").update(value).digest("hex");
const cash = (numerator, denominator = 10000) => ({
  currency: { code: "CNY", minorUnitExponent: 2 }, minorUnits: { numerator: String(numerator), denominator: String(denominator) },
});

test("Task 27 wallet migration and operations on synthetic isolated D1", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() }, script: "export default {fetch(){return new Response(null,{status:404})}}",
    outboundService() { throw Error("Isolated wallet tests may not make external requests"); },
  }));
  t.after(() => app.dispose());
  const db = await app.getD1Database("DB");
  await applyFixtureMigrations(db, usageBaseline);
  async function actor(label) {
    const userId = "synthetic-" + label, token = randomBytes(32).toString("base64url");
    const tokenDigest = createHash("sha256").update(token).digest("base64url"), grantId = randomBytes(32).toString("base64url");
    const issuedAt = Math.floor(Date.now() / 1000), expiresAt = issuedAt + 600;
    const issuer = "https://identity.example.invalid";
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
      db.prepare("INSERT INTO aeris_identities VALUES(?,?,?)").bind(issuer, userId, userId),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
        + " VALUES(?,?,?,?,?,?,?)").bind(tokenDigest, userId, issuer, userId, grantId, issuedAt, expiresAt),
    ]);
    return { userId, tokenDigest, token, grantId, issuer, issuedAt, expiresAt };
  }
  const [owner, other, finance, admin] = await Promise.all(["owner", "other", "finance", "admin"].map(actor));
  const receipt = "synthetic-historical-transfer";
  await db.prepare(`INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,transaction_digest,
    verification_digest,amount_micros,received_at,verified_at) VALUES(?,?,'synthetic-order','alipay',?,?,?,50000,10,11)`)
    .bind(receipt, owner.userId, digest("receiving"), digest("transfer"), digest("verified")).run();
  await db.batch([
    db.prepare(`INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,transaction_digest,
      verification_digest,amount_micros,received_at,verified_at)
      VALUES('expiry-receipt',?,'expiry-order','alipay',?,?,?,10000,10,11)`)
      .bind(other.userId, digest("receiving"), digest("expiry-transfer"), digest("expiry-verified")),
    ...[["unclaimed", 7000], ["unsettled", 2000], ["unknown", 1000]].map(([id, maximum]) =>
      db.prepare(`INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,
        quote_json,maximum_micros,created_at,expires_at) VALUES(?,?,'chat',?,?,?,'{}',?,1000,2000)`)
        .bind(id, other.userId, id, id, digest(id), maximum)),
    db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=1500 WHERE id IN ('unsettled','unknown')"),
    db.prepare("UPDATE ds_wallet_holds SET state='unknown' WHERE id='unknown'"),
  ]);

  async function reserve(usageEventId, maximum) {
    return wallet.reserveFundedUsage(db, owner, { activity: "chat", usageEventId, operationKey: "chat:" + usageEventId,
      maximum: cash(maximum), quoteDigest: digest(usageEventId), priceVersionIds: ["synthetic-price"], expiresAt: Date.now() + 60_000 });
  }
  async function dispatch(usageEventId, maximum) {
    const hold = await reserve(usageEventId, maximum);
    assert.equal(hold.status, "reserved");
    const scope = { activity: "chat", usageEventId, reservationId: hold.reservation.id, accountId: owner.userId };
    await db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,
      purpose,started_at,lease_until) VALUES(?,?,'synthetic-model','deepseek',1,1,'chat',unixepoch(),unixepoch()+60)`)
      .bind(usageEventId, owner.userId).run();
    assert.equal(await wallet.claimFundedDispatch(db, owner, scope), true);
    return scope;
  }
  const booked = await dispatch("historical-usage", 12_000);
  const usage = await wallet.settleFundedUsage(db, { ...booked, actual: cash(10_000), evidenceDigest: digest("usage-evidence") });
  const frozen = await dispatch("unresolved", 3_000);
  assert.equal(await wallet.retainFundedUsage(db, frozen), true);
  const oldProjection = "SELECT id,user_id,kind,amount_micros,debit_account,credit_account,hold_id,funding_receipt_id,evidence_digest,created_at"
    + " FROM ds_wallet_postings ORDER BY id";
  const previous = (await db.prepare(oldProjection).all()).results;
  await applyFixtureMigrations(db);
  await db.batch([
    db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_adjust) VALUES(?,'admin',1)").bind(finance.userId),
    db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)").bind(admin.userId),
  ]);
  const post = (input, staff = finance) => wallet.postWalletCorrection(db, staff, input);
  const audit = (businessRef, details) => ({ operationKey: "op:" + businessRef, businessRef,
    evidenceDigest: digest("synthetic:" + businessRef), ownerId: owner.userId, reason: "Isolated correction fixture", ...details });
  const adjust = (name, direction, amount) => audit(name, { kind: "adjustment", direction, amountMicros: String(amount) });
  const refund = (name, amount) => audit(name, { kind: "refund", amountMicros: String(amount), sourcePostingId: usage.id });
  const reverse = (name, id) => audit(name, { kind: "reversal", sourcePostingId: id });
  const balance = () => db.prepare("SELECT * FROM ds_wallet_balances WHERE owner_id=?").bind(owner.userId).first();

  await t.test("migration preserves the original rows, foreign keys and frozen reservations", async () => {
    assert.deepEqual((await db.prepare(oldProjection).all()).results, previous);
    assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
    assert.deepEqual(await balance(), { owner_id: owner.userId, balance_micros: 40_000, available_micros: 37_000,
      reserved_micros: 3_000, frozen_micros: 3_000, usage_micros: 10_000, funding_micros: 50_000 });
    assert.equal(await wallet.releaseFundedUsage(db, { ...frozen, proof: "not_dispatched" }), false);
    assert.equal((await post(adjust("exceeds-available", "debit", 37_001))).status, "insufficient_balance");
  });

  await t.test("expiry frees only unclaimed funds and a late claim cannot consume them", async () => {
    assert.deepEqual(await wallet.readFundedWallet(db, other), {
      currency: "CNY", balanceMicros: "10000", reservedMicros: "3000", availableMicros: "7000",
    });
    assert.deepEqual((await db.prepare("SELECT id FROM ds_wallet_effective_holds WHERE user_id=? ORDER BY id")
      .bind(other.userId).all()).results, [{ id: "unknown" }, { id: "unsettled" }]);
    const scope = { activity: "chat", usageEventId: "unclaimed", reservationId: "unclaimed", accountId: other.userId };
    await db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,
      purpose,started_at,lease_until) VALUES('unclaimed',?,'synthetic-model','deepseek',1,1,'chat',unixepoch(),unixepoch()+60)`)
      .bind(other.userId).run();
    assert.equal(await wallet.verifyFundedHold(db, other, scope), false);
    assert.equal(await wallet.claimFundedDispatch(db, other, scope), false);
    await assert.rejects(db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=1500 WHERE id='unclaimed'")
      .run(), /DS_WALLET_HOLD_EXPIRED/u);
    const reserved = await wallet.reserveFundedUsage(db, other, { activity: "chat", usageEventId: "replacement",
      operationKey: "replacement", maximum: cash(7000), quoteDigest: digest("replacement"), expiresAt: Date.now()+60_000 });
    assert.equal(reserved.status, "reserved");
    assert.equal((await wallet.readFundedWallet(db, other)).availableMicros, "0");
    assert.equal(await db.prepare("SELECT state FROM ds_wallet_holds WHERE id='unclaimed'").first("state"), "held");
  });

  await t.test("only an active independent DS financial reviewer can correct a wallet", async () => {
    const decision = adjust("staff-only", "credit", 100);
    for (const actor of [owner, other, admin, { userId: finance.userId, tokenDigest: admin.tokenDigest }]) {
      assert.equal((await post(decision, actor)).status, "denied_or_conflicting");
    }
    assert.equal((await post({ ...decision, ownerId: finance.userId })).status, "denied_or_conflicting");
    await db.prepare("UPDATE users SET status='suspended' WHERE id=?").bind(other.userId).run();
    assert.equal((await post({ ...decision, ownerId: other.userId })).status, "denied_or_conflicting");
    assert.equal((await post(refund("reconcile-only-refund", 1), admin)).status, "denied_or_conflicting");
    assert.equal((await post({ ...decision, ownerId: admin.userId })).status, "denied_or_conflicting");
    await db.prepare("UPDATE ds_access_roles SET role='super_admin' WHERE user_id=?").bind(admin.userId).run();
    assert.equal((await post({ ...decision, ownerId: admin.userId })).status, "denied_or_conflicting");
    assert.equal((await post({ ...decision, amountMicros: "0.1" })).status, "invalid");
    assert.equal((await post({ ...decision, reason: " " })).status, "invalid");
    assert.equal((await post({ ...decision, evidenceDigest: "screenshot" })).status, "invalid");
    await db.prepare("UPDATE users SET status='active' WHERE id=?").bind(other.userId).run();
    assert.equal((await post({ ...refund("cross-account", 1), ownerId: other.userId })).status, "denied_or_conflicting");
  });

  await t.test("the usage correction API is closed by default and only corrects evidenced wallet postings", async ct => {
    const origin = "https://wallet.example.invalid";
    const path = "/api/admin/users/" + owner.userId + "/wallet/usage-corrections";
    const env = { DB: db, DS_ENV: "preview", DS_AUTH_ORIGIN: origin, DS_AERIS_SSO_ENABLED: "true",
      AERIS_ISSUER: finance.issuer, AERIS_CLIENT_ID: "synthetic-wallet", AERIS_CLIENT_SECRET: randomBytes(32).toString("base64url"),
      DS_WALLET_CHARGING_ENABLED: "true" };
    const fetch = globalThis.fetch;
    ct.mock.method(globalThis, "fetch", (url, options) => {
      if (["127.0.0.1", "localhost"].includes(new URL(url).hostname)) return fetch(url, options);
      assert.equal(url, finance.issuer + "/api/internal/ds-identity/v1");
      const body = JSON.parse(options.body);
      assert.equal(body.op, "introspect");
      const subject = [finance, admin, owner].find(actor => actor.grantId === body.grant);
      assert.ok(subject);
      return Response.json({ active: true, iss: subject.issuer, aud: env.AERIS_CLIENT_ID, sub: subject.userId,
        grant_id: subject.grantId, iat: subject.issuedAt, exp: subject.expiresAt });
    });
    const charge = { kind: "refund", amountMicros: "1000", sourcePostingId: usage.id, reason: "incorrect_debit",
      operationId: randomUUID(), caseReference: "synthetic-usage-case" };
    async function correct(input, { actor = finance, config = env, target = path } = {}) {
      const response = await wallet.adminRoute(new Request(origin + target, { method: "POST",
        headers: { Origin: origin, "X-DS-CSRF": "1", "Content-Type": "application/json", "X-DS-Admin-Context": await wallet.adminContext(actor),
          Cookie: "__Host-ds-session=" + actor.token }, body: JSON.stringify(input) }), config, target);
      return [response.status, await response.json()];
    }
    assert.equal((await correct(charge, { config: { ...env, DS_WALLET_CHARGING_ENABLED: "false" } }))[0], 404);
    assert.equal((await correct(charge, { actor: owner }))[0], 403);
    assert.equal((await correct(charge, { actor: admin }))[0], 403);
    assert.equal((await correct({ ...charge, reason: "voluntary_refund" }))[0], 400);
    assert.equal((await correct({ ...charge, kind: "adjustment" }))[0], 400);
    assert.equal((await correct(charge, { target: path.replace(owner.userId, other.userId) }))[0], 403);
    assert.equal((await correct({ kind: "reversal", reason: "correction_error", sourcePostingId: "funding:" + receipt,
      operationId: randomUUID(), caseReference: "synthetic-funding-case" }))[0], 403);
    await db.prepare("UPDATE ds_sessions SET created_at=unixepoch()-301 WHERE token_digest=?").bind(finance.tokenDigest).run();
    assert.deepEqual(await correct(charge), [403, { error: "RECENT_AUTHENTICATION_REQUIRED" }]);
    await db.prepare("UPDATE ds_sessions SET created_at=? WHERE token_digest=?").bind(finance.issuedAt, finance.tokenDigest).run();
    const oldBalance = await balance();
    const [posted, refunded] = await correct(charge);
    assert.equal(posted, 200);
    assert.deepEqual(await correct(charge), [200, refunded]);
    assert.equal(refunded.paidMicros, "1000");
    assert.equal(refunded.giftMicros, "0");
    assert.equal((await balance()).balance_micros, oldBalance.balance_micros + 1000);
    assert.equal((await correct({ ...charge, operationId: randomUUID() }))[0], 403);
    const undo = { kind: "reversal", sourcePostingId: refunded.postingId, reason: "correction_error",
      operationId: randomUUID(), caseReference: "synthetic-usage-case-undo" };
    const [reversed, restored] = await correct(undo);
    assert.equal(reversed, 200);
    assert.deepEqual(await correct(undo), [200, restored]);
    assert.deepEqual(await balance(), oldBalance);
  });

  await t.test("partial refunds race against one original, replay once, and reverse at most once", async () => {
    const requests = ["refund-a", "refund-b"].map(name => refund(name, 8_000));
    const receipts = await Promise.all(requests.map(req => post(req)));
    assert.deepEqual(receipts.map(row => row.status).sort(), ["posted", "source_conflict"]);
    const winner = receipts.findIndex(row => row.status === "posted"), request = requests[winner], result = receipts[winner];
    assert.deepEqual(await post(request), result);
    assert.equal((await post({ ...request, amountMicros: "7999" })).status, "denied_or_conflicting");
    assert.equal((await post({ ...refund("same-evidence", 1000), evidenceDigest: request.evidenceDigest })).status, "denied_or_conflicting");
    assert.equal((await post(reverse("cannot-reverse-partly-refunded", usage.id))).status, "source_conflict");
    assert.equal((await balance()).available_micros, 45_000);
    const undo = reverse("refund-correction", result.postingId);
    const [a, b] = await Promise.all([post(undo), post(undo)]);
    assert.equal(a.status, "posted");
    assert.deepEqual(b, a);
    assert.equal(await db.prepare(`SELECT r.created_at>s.created_at AS follows_original
      FROM ds_wallet_postings r JOIN ds_wallet_postings s ON r.source_posting_id=s.id WHERE r.id=?`)
      .bind(a.postingId).first("follows_original"), 1);
    assert.equal((await post(reverse("repeat-reversal", result.postingId))).status, "source_conflict");
    assert.equal((await post(reverse("original-correction", usage.id))).status, "posted");
    assert.equal((await post(refund("already-reversed", 1))).status, "source_conflict");
    assert.equal((await balance()).available_micros, 47_000);
  });

  await t.test("concurrent reservations and staff debits share one available balance", async () => {
    const deb = adjust("debit", "debit", 30_000);
    const [booked, reserved] = await Promise.all([post(deb), reserve("contended", 30_000)]);
    const beforeRelease = await balance();
    assert.equal(beforeRelease.available_micros, 17_000);
    if (booked.status === "posted") {
      assert.equal(reserved.status, "balance_insufficient");
      assert.deepEqual(await post(deb), booked);
      assert.equal((await post(reverse("undo-debit", booked.postingId))).status, "posted");
    } else {
      assert.equal(booked.status, "insufficient_balance");
      assert.equal(reserved.status, "reserved");
      const release = { accountId: owner.userId, activity: "chat", usageEventId: "contended",
        reservationId: reserved.reservation.id, proof: "not_dispatched" };
      assert.equal(await wallet.releaseFundedUsage(db, release), true);
      assert.equal(await wallet.releaseFundedUsage(db, release), true);
    }
    const credit = adjust("manual-credit", "credit", 123);
    const results = await Promise.all(Array.from({ length: 12 }, () => post(credit)));
    assert.equal(results[0].status, "posted");
    assert.ok(results.every(row => row.postingId === results[0].postingId));
    const row = await db.prepare("SELECT * FROM ds_wallet_postings WHERE id=?").bind(results[0].postingId).first();
    assert.deepEqual([row.user_id,row.actor_id,row.business_ref,row.evidence_digest,row.reason,row.currency,row.debit_account,row.credit_account],
      [owner.userId,finance.userId,credit.businessRef,credit.evidenceDigest,credit.reason,"CNY","wallet_adjustments","prepaid_liability"]);
    assert.ok(row.created_at > 0);
    assert.equal((await balance()).available_micros, 47_123);
    assert.equal((await post(reverse("cash-reversal-with-frozen", "funding:" + receipt))).status, "insufficient_balance");
  });

  await t.test("a sub-micro sale uses exact locked amounts and one rounding for the entire settlement", async () => {
    assert.equal(wallet.fundedAmountMicros(cash(1, 1)), 10_000);
    assert.equal(wallet.fundedAmountMicros(cash(100, 1)), 1_000_000);
    const scope = await dispatch("sub-micro", 1);
    const synthetic = { ...scope, actual: cash(1, 20000), evidenceDigest: digest("sub-micro") };
    const paid = await wallet.settleFundedUsage(db, synthetic);
    assert.equal(paid.chargedMicros, "1");
    assert.deepEqual(await wallet.settleFundedUsage(db, { ...synthetic, actual: cash(2, 40000) }), paid);
    assert.equal(await wallet.settleFundedUsage(db, { ...synthetic, actual: cash(1, 30000) }), null);
    assert.equal((await balance()).available_micros, 47_122);
  });

  await t.test("pending registered users need current DS terms and sole verified email ownership to reserve", async () => {
    const member = await actor("pending");
    const decision = { ...adjust("new-pending-wallet", "credit", 123), ownerId: member.userId };
    assert.equal((await post(decision)).status, "posted");
    const email = "qualified@example.invalid";
    const reservePending = () => wallet.reserveFundedUsage(db, member, { activity: "chat", usageEventId: "pending-chat",
      operationKey: "pending-chat", maximum: cash(42), quoteDigest: digest("pending-chat"), expiresAt: Date.now()+60_000 });
    await db.prepare("UPDATE users SET status='pending',verified_email=?,email_verified_at=datetime('now') WHERE id=?")
      .bind(email, member.userId).run();
    assert.equal((await wallet.readFundedWallet(db, member)).availableMicros, "123");
    assert.equal((await reservePending()).status, "authorization_required");
    await db.prepare("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)")
      .bind(email, randomBytes(32).toString("base64url"), member.userId, member.userId).run();
    assert.equal((await reservePending()).status, "authorization_required");
    await db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,'ds-terms-2026-11-v1')")
      .bind(member.userId).run();
    await db.prepare("UPDATE users SET verified_email=?,email_verified_at=datetime('now') WHERE id=?").bind(email, other.userId).run();
    assert.equal((await reservePending()).status, "authorization_required");
    await db.prepare("UPDATE users SET verified_email=NULL,email_verified_at=NULL WHERE id=?").bind(other.userId).run();
    const reservation = await reservePending();
    assert.equal(reservation.status, "reserved");
    const scope = { accountId: member.userId, activity: "chat", usageEventId: "pending-chat", reservationId: reservation.reservation.id };
    assert.equal(await wallet.verifyFundedHold(db, member, scope), true);
    await db.prepare("UPDATE ds_age_attestation SET revoked_at=unixepoch() WHERE user_id=?").bind(member.userId).run();
    assert.equal(await wallet.verifyFundedHold(db, member, scope), false);
    assert.equal(await wallet.releaseFundedUsage(db, { ...scope, proof: "not_dispatched" }), true);
  });

  await t.test("free chat evidence arriving before or after a quote cannot become a monetary debit", async () => {
    const freeGeneration = id => db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,
      credential_revision,purpose,started_at,lease_until,access_class,free_month,free_user_key,free_email_key,free_token_hold)
      VALUES(?,?,'synthetic-model','deepseek',1,1,'chat',unixepoch(),unixepoch()+60,'free','2026-12',?, ?,100)`)
      .bind(id,owner.userId,"ds-user-v1:"+owner.userId,randomBytes(32).toString("base64url")).run();
    await freeGeneration("free-before");
    assert.equal((await reserve("free-before", 100)).status, "authorization_required");
    const held = await reserve("free-after", 100);
    assert.equal(held.status, "reserved");
    await freeGeneration("free-after");
    const scope = { activity: "chat", accountId: owner.userId, usageEventId: "free-after", reservationId: held.reservation.id };
    assert.equal(await wallet.claimFundedDispatch(db, owner, scope), false);
    assert.equal(await wallet.settleFundedUsage(db, { ...scope, actual: cash(1), evidenceDigest: digest("free") }), null);
    assert.equal(await wallet.releaseFundedUsage(db, { ...scope, proof: "not_dispatched" }), true);
  });

  await t.test("the authenticated administrator delete and restore routes preserve immutable funds and invalidate the old session", async ct => {
    const origin = "https://wallet.example.invalid";
    const path = "/api/admin/users/" + owner.userId;
    const env = { DB: db, DS_ENV: "preview", DS_AUTH_ORIGIN: origin, DS_AERIS_SSO_ENABLED: "true",
      AERIS_ISSUER: admin.issuer, AERIS_CLIENT_ID: "synthetic-wallet", AERIS_CLIENT_SECRET: randomBytes(32).toString("base64url") };
    const localFetch = globalThis.fetch;
    ct.mock.method(globalThis, "fetch", (url, options) => {
      if (new URL(url).hostname === "127.0.0.1" || new URL(url).hostname === "localhost") return localFetch(url, options);
      assert.equal(url, admin.issuer + "/api/internal/ds-identity/v1");
      const body = JSON.parse(options.body);
      if (body.op === "revoke" && body.grant === owner.grantId) return Response.json({ revoked: true });
      assert.equal(body.op, "introspect");
      assert.equal(body.grant, admin.grantId);
      return Response.json({ active: true, iss: admin.issuer, aud: env.AERIS_CLIENT_ID, sub: admin.userId,
        grant_id: admin.grantId, iat: admin.issuedAt, exp: admin.expiresAt });
    });
    const context = await wallet.adminContext(admin);
    async function change(action) {
      const request = new Request(origin + path, { method: "POST", headers: { Origin: origin, "X-DS-CSRF": "1",
        "Content-Type": "application/json", "X-DS-Admin-Context": context, Cookie: "__Host-ds-session=" + admin.token },
        body: JSON.stringify({ action }) });
      const response = await wallet.adminRoute(request, env, path);
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      return result.user;
    }
    const receipts = () => db.prepare("SELECT * FROM ds_wallet_funding_receipts ORDER BY id").all();
    const oldFunds = (await receipts()).results, oldPostings = (await db.prepare(oldProjection).all()).results, oldBalance = await balance();
    assert.equal((await change("delete")).deleted, 1);
    assert.equal(await wallet.readFundedWallet(db, owner), null);
    assert.equal((await reserve("while-deleted", 1)).status, "authorization_required");
    assert.equal((await post(adjust("while-deleted", "credit", 1))).status, "denied_or_conflicting");
    assert.equal((await change("restore")).deleted, 0);
    assert.equal(await wallet.readFundedWallet(db, owner), null);
    owner.tokenDigest = randomBytes(32).toString("base64url");
    await db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
      VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)`)
      .bind(owner.tokenDigest, owner.userId, owner.issuer, owner.userId, randomBytes(32).toString("base64url")).run();
    assert.deepEqual((await receipts()).results, oldFunds);
    assert.deepEqual((await db.prepare(oldProjection).all()).results, oldPostings);
    assert.deepEqual(await balance(), oldBalance);
    assert.equal((await wallet.readFundedWallet(db, owner)).availableMicros, String(oldBalance.available_micros));
  });

  await t.test("every immutable debit balances a credit and only the owner can read the wallet", async () => {
    const entries = (await db.prepare("SELECT * FROM ds_wallet_postings WHERE user_id=?").bind(owner.userId).all()).results;
    const accounts = new Map();
    for (const item of entries) {
      assert.notEqual(item.debit_account, item.credit_account);
      accounts.set(item.debit_account, (accounts.get(item.debit_account) ?? 0) - item.amount_micros);
      accounts.set(item.credit_account, (accounts.get(item.credit_account) ?? 0) + item.amount_micros);
    }
    assert.equal([...accounts.values()].reduce((total, item) => total + item, 0), 0);
    assert.equal((await balance()).balance_micros, accounts.get("prepaid_liability"));
    assert.equal(await wallet.readFundedWallet(db, { userId: owner.userId, tokenDigest: other.tokenDigest }), null);
    assert.equal((await wallet.readFundedWallet(db, owner)).availableMicros, "47122");
    const row = entries.find(item => item.kind === "adjustment");
    await assert.rejects(() => db.prepare("DELETE FROM ds_wallet_postings WHERE id=?").bind(row.id).run(), /IMMUTABLE/u);
    await assert.rejects(() => db.prepare("UPDATE ds_wallet_postings SET amount_micros=1 WHERE id=?").bind(row.id).run(), /IMMUTABLE/u);
    await assert.rejects(() => db.prepare("INSERT OR REPLACE INTO ds_wallet_postings SELECT * FROM ds_wallet_postings WHERE id=?")
      .bind(row.id).run(), /IMMUTABLE/u);
    await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?").bind(finance.userId).run();
    assert.equal((await post(adjust("manual-credit", "credit", 123))).status, "denied_or_conflicting");
  });
});
