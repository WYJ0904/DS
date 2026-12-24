import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";
import { addTestReceipt, applyRechargeFixture } from "./task29/fixture.mjs";

const ownerPath = "/api/account/recharge", adminPath = "/api/admin/recharge", walletPath = "/api/account/wallet";
const origin = "http://127.0.0.1:8390", issuer = "http://127.0.0.1:8391";
const hash = value => createHash("sha256").update(value).digest("base64url");
const token = () => randomBytes(32).toString("base64url");
const configuredChannel = {
  provider: "wechat_pay", enabled: true, qrVariant: "a", instructions: "合成测试支付说明。",
  presets: [1010], customMin: 1200, customMax: 2500, validityMinutes: 30,
};

const { outputFiles } = await build({ stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
  contents: `import {onRequest} from "./functions/api/[[path]].ts";
    export default {fetch(request, env, ctx) {
      // Miniflare replaces Host with its loopback proxy address.
      if (env.DS_ENV === "production" && request.headers.get("Host")?.startsWith("127.0.0.1:")) {
        const headers = new Headers(request.headers);
        headers.set("Host", new URL(request.url).host);
        request = new Request(request, { headers });
      }
      return onRequest({request, env, waitUntil:ctx.waitUntil.bind(ctx)});
    }}`,
}, bundle: true, write: false, platform: "neutral", format: "esm", mainFields: ["module", "main"] });

async function rechargeFixture(t, bindings) {
  const grants = new Map();
  const formal = bindings.DS_ENV === "production";
  const appOrigin = formal ? "https://ds.thewyj.uk" : origin;
  const identityOrigin = formal ? "https://thewyj.uk" : issuer;
  const clientId = formal ? "ds-production-v1" : "task29-fixture";
  const runtime = new Miniflare(convertV4MiniflareOptions({ modules: true, script: outputFiles[0].text,
    compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() },
    r2Buckets: { DS_CHAT_FILE_STAGING: randomUUID() },
    bindings: { DS_ENV: "local", ...bindings, DS_AERIS_SSO_ENABLED: "true", DS_AUTH_ORIGIN: appOrigin,
      AERIS_ISSUER: identityOrigin, AERIS_CLIENT_ID: clientId, AERIS_CLIENT_SECRET: (formal ? "dsprod_v1_" : "") + token() },
    async outboundService(request) {
      assert.equal(request.url, identityOrigin + "/api/internal/ds-identity/v1");
      const body = await request.json();
      assert.equal(body.op, "introspect");
      return Response.json(grants.get(body.grant) ?? { active: false });
    },
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  await applyFixtureMigrations(db);
  await applyRechargeFixture(db);

  async function actor(role, reconcile = 0) {
    const id = randomUUID(), secret = token(), grant = token(), digest = hash(secret);
    const now = Math.floor(Date.now() / 1000);
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(id),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(identityOrigin, id, id),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
        .bind(digest, id, identityOrigin, id, grant, now, now + 900),
    ]);
    if (role) await db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,?,?)").bind(id, role, reconcile).run();
    grants.set(grant, { active: true, iss: identityOrigin, aud: clientId, sub: id, grant_id: grant, iat: now, exp: now + 900 });
    return { id, tokenDigest: digest, headers: { Origin: appOrigin, "X-DS-CSRF": "1", "X-DS-Account-Context": hash("ds-aeris-account-v1:" + digest),
      "X-DS-Admin-Context": hash("ds-admin-context-v1:" + digest), Cookie: "__Host-ds-session=" + secret } };
  }
  const [alice, bob, reviewer, otherReviewer, plainAdmin] = await Promise.all([
    actor(), actor(), actor("admin", 1), actor("admin", 1), actor("admin"),
  ]);
  return { runtime, db, alice, bob, reviewer, otherReviewer, plainAdmin };
}

test("production can open only the verified recharge channel", { timeout: 120000 }, async t => {
  const { runtime, alice } = await rechargeFixture(t, {
    DS_ENV: "production",
    DS_RECHARGE_COLLECTION_ENABLED: "true",
    DS_RECHARGE_ALIPAY_RECEIVER_SHA256: "a".repeat(64),
  });
  const bucket = await runtime.getR2Bucket("DS_CHAT_FILE_STAGING");
  const image = await readFile(new URL("../../public/ds-recharge-test/alipay-a.png", import.meta.url));
  const metadata = { httpMetadata: { contentType: "image/png" } };
  await bucket.put("recharge/collection/qr/alipay/100", image, metadata);
  await bucket.put("recharge/collection/qr/wechat", image, metadata);
  const endpoint = "https://ds.thewyj.uk" + ownerPath;
  const headers = alice.headers;
  const listing = await runtime.dispatchFetch(endpoint, { headers });
  assert.equal(listing.status, 200, listing.ok ? undefined : await listing.clone().text());
  const { channels } = await listing.json();
  assert.deepEqual(channels.map(channel => [channel.provider, channel.enabled]), [["wechat_pay", false], ["alipay", true]]);
  const create = provider => runtime.dispatchFetch(endpoint, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "create", provider, minorUnits: 100, operationKey: randomUUID() }),
  });
  const blocked = await create("wechat_pay");
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error, "RECHARGE_CHANNEL_UNAVAILABLE");
  const accepted = await create("alipay");
  assert.equal(accepted.status, 200, accepted.ok ? undefined : await accepted.clone().text());
  const { order } = await accepted.json();
  const qr = await runtime.dispatchFetch(endpoint + "?" + new URLSearchParams({ orderId: order.id, image: "qr" }),
    { headers });
  assert.equal(qr.status, 200);
  assert.deepEqual(Buffer.from(await qr.arrayBuffer()), image);
});

test("a production recharge pause is per channel and preserves verified payment review", { timeout: 120000 }, async t => {
  const { runtime, alice, reviewer } = await rechargeFixture(t, {
    DS_ENV: "production",
    DS_RECHARGE_COLLECTION_ENABLED: "true",
    DS_RECHARGE_PERSONAL_STATEMENT_ENABLED: "true",
    DS_RECHARGE_WECHAT_ENABLED: "false",
    DS_RECHARGE_WECHAT_RECEIVER_SHA256: "a".repeat(64),
    DS_RECHARGE_ALIPAY_RECEIVER_SHA256: "b".repeat(64),
  });
  const userResponse = await runtime.dispatchFetch("https://ds.thewyj.uk" + ownerPath, { headers: alice.headers });
  const adminResponse = await runtime.dispatchFetch("https://ds.thewyj.uk" + adminPath, { headers: reviewer.headers });
  assert.equal(userResponse.status, 200);
  assert.equal(adminResponse.status, 200);
  const user = await userResponse.json(), admin = await adminResponse.json();
  assert.deepEqual(user.channels, admin.channels);
  assert.deepEqual(user.channels.map(({ provider, enabled }) => [provider, enabled]), [["wechat_pay", false], ["alipay", true]]);
  assert.deepEqual(admin.personalStatementProviders, ["wechat_pay", "alipay"]);
  const blocked = await runtime.dispatchFetch("https://ds.thewyj.uk" + ownerPath, {
    method: "POST", headers: { ...alice.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "create", provider: "wechat_pay", minorUnits: 100, operationKey: randomUUID() }),
  });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error, "RECHARGE_CHANNEL_UNAVAILABLE");
});

test("personal statement review keeps the verified order and ledger guards in production mode", { timeout: 120000 }, async t => {
  const { runtime, db, alice, bob, reviewer, plainAdmin } = await rechargeFixture(t, {
    DS_ENV: "production",
    DS_RECHARGE_COLLECTION_ENABLED: "true",
    DS_RECHARGE_PERSONAL_STATEMENT_ENABLED: "true",
    DS_RECHARGE_WECHAT_RECEIVER_SHA256: "a".repeat(64),
    DS_RECHARGE_ALIPAY_RECEIVER_SHA256: "b".repeat(64),
  });
  const bucket = await runtime.getR2Bucket("DS_CHAT_FILE_STAGING");
  const image = await readFile(new URL("../../public/ds-recharge-test/alipay-a.png", import.meta.url));
  const metadata = { httpMetadata: { contentType: "image/png" } };
  await Promise.all(["wechat", "alipay/100"].map(name => bucket.put("recharge/collection/qr/" + name, image, metadata)));

  const send = async (actor, path, payload, expected = 200) => {
    const url = "https://ds.thewyj.uk" + path;
    const headers = { ...actor.headers };
    let body;
    if (payload instanceof FormData) {
      const encoded = new Request(url, { method: "POST", body: payload });
      headers["Content-Type"] = encoded.headers.get("Content-Type");
      body = await encoded.arrayBuffer();
    } else if (payload) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(payload);
    }
    const response = await runtime.dispatchFetch(url, { method: payload ? "POST" : "GET", headers, body });
    const reply = await response.json();
    assert.equal(response.status, expected, JSON.stringify(reply));
    return reply;
  };
  const create = async (actor, provider, minorUnits = 100) => (await send(actor, ownerPath,
    { action: "create", provider, minorUnits, operationKey: randomUUID() })).order;
  const report = (actor, orderId) => send(actor, ownerPath, { action: "report_matching_code", orderId, matchingCodeRecorded: true });
  const attestation = (order, transactionReference, statementPaymentMemo) => ({
    action: "confirm", orderId: order.id, transactionReference, confirmPersonalStatement: true,
    statementAmountFen: order.amount.minorUnits, statementReceivedAt: Date.now(), statementPaymentMemo,
  });
  const submit = async (actor, order, reference) => {
    const form = new FormData();
    form.set("orderId", order.id);
    form.set("transactionReference", reference);
    form.set("paidAt", String(Date.now()));
    form.set("evidence", new Blob([image], { type: "image/png" }), "payment.png");
    return send(actor, ownerPath, form);
  };
  const evidencePrefix = "recharge/collection/manual-receiving/";
  assert.deepEqual((await send(reviewer, adminPath)).personalStatementProviders, ["wechat_pay", "alipay"]);
  assert.equal((await send(alice, ownerPath)).personalStatementProviders, undefined);
  const first = await create(alice, "wechat_pay", 88800);
  const duplicate = await create(bob, "wechat_pay", 88800);
  await report(alice, first.id);
  await report(bob, duplicate.id);
  const transaction = "PERSONAL-STATEMENT-TEST";
  const correct = attestation(first, transaction, first.matchingCode);

  await t.test("a revoked or stale reviewer and a mismatched statement cannot persist evidence or credit", async () => {
    await send(plainAdmin, adminPath, correct, 403);
    await send(alice, adminPath, correct, 403);
    await send(alice, ownerPath, correct, 400);
    const date = Math.floor(Date.now() / 1000);
    const setReviewDate = timestamp => db.prepare("UPDATE ds_sessions SET created_at=? WHERE token_digest=?")
      .bind(timestamp, reviewer.tokenDigest).run();
    await setReviewDate(date - 301);
    const stale = await send(reviewer, adminPath, correct, 403);
    assert.equal(stale.error, "RECENT_AUTHENTICATION_REQUIRED");
    await setReviewDate(date);
    await send(reviewer, adminPath, { ...correct, statementAmountFen: 100 }, 409);
    await send(reviewer, adminPath, { ...correct, statementReceivedAt: Date.now() + 10_000 }, 400);
    await send(reviewer, adminPath, { ...correct, statementPaymentMemo: null }, 409);
    await send(reviewer, adminPath, { ...correct, confirmPersonalStatement: false }, 400);
    assert.equal((await bucket.list({ prefix: evidencePrefix })).objects.length, 0);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings").first("n"), 0);
  });

  await t.test("manual review records the attestation and cannot credit the same channel transaction twice", async () => {
    const confirmed = (await send(reviewer, adminPath, correct)).order;
    assert.equal(confirmed.status, "confirmed");
    const replay = (await send(reviewer, adminPath, correct)).order;
    assert.equal(replay.review.verificationDigest, confirmed.review.verificationDigest);
    const path = evidencePrefix + confirmed.review.verificationDigest + ".json";
    const evidence = await (await bucket.get(path)).json();
    assert.equal(evidence.source, "reviewer_attested_personal_statement");
    assert.equal(evidence.reviewerId, reviewer.id);
    assert.equal(evidence.receivingAccountDigest, "a".repeat(64));
    assert.equal(evidence.transactionDigest, createHash("sha256").update(transaction).digest("hex"));
    assert.equal((await bucket.list({ prefix: evidencePrefix })).objects.length, 1);
    await send(reviewer, adminPath, attestation(duplicate, transaction, duplicate.matchingCode), 409);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_funding_receipts").first("n"), 1);
    const credits = await db.prepare(`SELECT amount_micros AS amount,gift_micros AS gift FROM ds_wallet_postings
      WHERE funding_receipt_id IN (SELECT id FROM ds_wallet_funding_receipts WHERE order_id=?)
        OR gift_order_id=? ORDER BY gift`).bind(first.id, first.id).all();
    assert.deepEqual(credits.results, [{ amount: 888_000_000, gift: 0 }, { amount: 112_000_000, gift: 112_000_000 }]);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings WHERE user_id=?").bind(bob.id).first("n"), 0);
    const distinct = attestation(duplicate, "PERSONAL-STATEMENT-DISTINCT", duplicate.matchingCode);
    assert.equal((await send(reviewer, adminPath, distinct)).order.status, "confirmed");
  });

  await t.test("Alipay requires the submitted reference and a failed receipt does not block corrected evidence", async () => {
    const order = await create(alice, "alipay");
    await submit(alice, order, "PERSONAL-ALIPAY-ACTUAL");
    const receipt = attestation(order, "PERSONAL-ALIPAY-ACTUAL", null);
    await send(reviewer, adminPath, { ...receipt, transactionReference: "PERSONAL-ALIPAY-WRONG" }, 409);
    assert.equal((await send(reviewer, adminPath, receipt)).order.status, "confirmed");
  });

  await t.test("a manual statement cannot replace an already imported statement for the channel reference", async () => {
    const order = await create(alice, "alipay");
    const reference = "PERSONAL-CONFLICT-IMPORTED";
    await submit(alice, order, reference);
    const refDigest = createHash("sha256").update(reference).digest("hex");
    const key = "recharge/collection/receiving/alipay/" + refDigest + ".json";
    const existing = { source: "receiving_account_statement", direction: "credit", state: "settled", provider: "alipay",
      transactionReference: reference, receivingAccountDigest: "b".repeat(64), verificationDigest: refDigest,
      matchedOrderId: randomUUID(), minorUnits: 100, receivedAt: new Date().toISOString() };
    await bucket.put(key, JSON.stringify(existing));
    await send(reviewer, adminPath, attestation(order, reference, null), 409);
    assert.deepEqual(await (await bucket.get(key)).json(), existing);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_funding_receipts WHERE order_id=?").bind(order.id).first("n"), 0);
  });
});

test("recharge requests, authorized receiving-record review and wallet consistency on isolated D1", { timeout: 120000 }, async t => {
  const { runtime, db, alice, bob, reviewer, otherReviewer, plainAdmin } = await rechargeFixture(t, {
    DS_TASK29_RECHARGE_TEST: "true",
  });
  async function call(who, path, data, status = 200, overrides = {}) {
    const headers = { ...who.headers, ...overrides, ...(data ? { "Content-Type": "application/json" } : {}) };
    const result = await runtime.dispatchFetch(origin + path, { method: data ? "POST" : "GET",
      headers, body: data && JSON.stringify(data) });
    const body = await result.json();
    assert.equal(result.status, status, JSON.stringify(body));
    assert.equal(result.headers.get("Cache-Control"), "no-store");
    return body;
  }
  const post = (body, status = 200, who = alice) => call(who, ownerPath, body, status);
  const admin = (body, status = 200, who = reviewer) => call(who, adminPath, body, status);
  const create = (operationKey, minorUnits = 1010, provider = "wechat_pay") => ({ action: "create", operationKey, minorUnits, provider });
  const report = (order, transactionReference = "DSTEST-user-claim") => ({ action: "submit_payment",
    orderId: order.id, transactionReference, paidAt: Date.now() });
  const confirm = (order, transactionReference) => ({ action: "confirm", orderId: order.id, transactionReference });
  const count = (table, userId) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id=?`).bind(userId).first("n");

  await t.test("channels default closed and amounts/QR selection require current finance permission", async () => {
    assert.deepEqual((await call(alice, ownerPath)).channels, []);
    assert.ok((await admin()).channels.every(channel => channel.enabled === false));
    assert.equal((await post(create("closed"), 409)).error, "RECHARGE_CHANNEL_UNAVAILABLE");
    assert.equal(await count("ds_wallet_orders", alice.id), 0);
    assert.equal((await admin({ action: "save_channel", channel: configuredChannel }, 403, plainAdmin)).error, "BILLING_RECONCILE_REQUIRED");
    await admin({ action: "save_channel", channel: configuredChannel }, 403, alice);
    await admin({ action: "save_channel", channel: { ...configuredChannel, qrVariant: "https://pay.example.test" } }, 400);
    await admin({ action: "save_channel", channel: { ...configuredChannel, provider: "card" } }, 400);
    assert.deepEqual((await admin({ action: "save_channel", channel: configuredChannel })).channel, configuredChannel);
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=0 WHERE user_id=?").bind(otherReviewer.id).run();
    await call(otherReviewer, adminPath, null, 403);
    await admin({ action: "save_channel", channel: configuredChannel }, 403, otherReviewer);
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=1 WHERE user_id=?").bind(otherReviewer.id).run();
    await admin({ action: "save_channel", channel: { ...configuredChannel, provider: "alipay", customMin: null, customMax: null } });
    assert.equal((await post(create("too-low", 120), 409)).error, "RECHARGE_CHANNEL_UNAVAILABLE");
    await post(create("bad-currency", 1010, "card"), 400);
    await post(create("fraction", 1010.25), 400);
    await call(alice, ownerPath, create("wrong-origin"), 403, { Origin: "https://example.test" });
    await call(alice, ownerPath, create("wrong-context"), 409, { "X-DS-Account-Context": bob.headers["X-DS-Account-Context"] });
  });

  const created = await Promise.all(Array.from({ length: 6 }, () => post(create("same-request"))));
  const first = created[0].order;
  const sameAmount = (await post(create("same-priced"))).order;
  await t.test("server allocates one order per key, snapshots terms and keeps user requests out of the ledger", async () => {
    assert.ok(created.every(result => result.order.id === first.id));
    assert.notEqual(first.id, sameAmount.id);
    assert.equal(first.status, "pending_payment");
    assert.equal(first.qrVariant, "a");
    assert.equal(first.expiresAt - first.createdAt, 30 * 60_000);
    assert.equal(await count("ds_wallet_orders", alice.id), 2);
    assert.equal(await count("ds_wallet_postings", alice.id), 0);
    await post(create("same-request", 1200), 409);
    await admin({ action: "save_channel", channel: { ...configuredChannel, qrVariant: "b", enabled: false } });
    assert.equal((await post(create("same-request"))).order.qrVariant, null);
    await admin({ action: "save_channel", channel: { ...configuredChannel, qrVariant: "b" } });
    assert.equal((await post(create("same-request"))).order.qrVariant, "a");
    assert.deepEqual((await call(bob, ownerPath)).orders, []);
    await call(bob, ownerPath + "?accountId=" + alice.id, null, 400);
    await post(report(first), 404, bob);
    await call(reviewer, adminPath + "?orderId=" + first.id, null, 200, { "X-DS-Admin-Context": reviewer.headers["X-DS-Admin-Context"] });
    assert.equal((await call(alice, walletPath)).records.length, 0);
  });

  const submitted = report(first);
  await t.test("pending review filters; screenshots, forged/incorrect statements and concurrent replays", async () => {
    await post({ ...submitted, screenshot: "fabricated-payment" }, 400);
    assert.equal((await post(submitted)).order.status, "pending_review");
    assert.equal((await post(submitted)).order.status, "pending_review");
    assert.equal((await admin()).orders.length, 1);
    const filters = new URLSearchParams({ status: "pending_review", accountId: alice.id, orderId: first.id,
      minorUnits: "1010", provider: "wechat_pay", from: String(first.createdAt), to: String(first.createdAt) });
    assert.deepEqual((await call(reviewer, adminPath + "?" + filters)).orders.map(order => order.id), [first.id]);
    filters.set("accountId", bob.id);
    assert.deepEqual((await call(reviewer, adminPath + "?" + filters)).orders, []);
    assert.equal((await admin(confirm(first, submitted.transactionReference), 409)).error, "RECHARGE_RECEIPT_UNVERIFIED");
    await admin({ ...confirm(first, "DSTEST-valid"), receivedAt: Date.now() }, 400);
    const provider = "wechat_pay";
    await addTestReceipt(db, { provider, transactionReference: "DSTEST-amount-mismatch", matchedOrderId: first.id, minorUnits: 1011 });
    await addTestReceipt(db, { provider, transactionReference: "DSTEST-other-order", matchedOrderId: sameAmount.id, minorUnits: 1010 });
    await addTestReceipt(db, { provider, transactionReference: "DSTEST-before-order", matchedOrderId: first.id, minorUnits: 1010, receivedAt: first.createdAt - 2000 });
    await addTestReceipt(db, { provider, transactionReference: "DSTEST-invalid-proof", matchedOrderId: first.id, minorUnits: 1010, verificationDigest: "invalid" });
    for (const reference of ["DSTEST-amount-mismatch", "DSTEST-other-order", "DSTEST-before-order", "DSTEST-invalid-proof"]) {
      await admin(confirm(first, reference), 409);
    }
    assert.equal(await count("ds_wallet_postings", alice.id), 0);
    await addTestReceipt(db, { provider, transactionReference: "DSTEST-valid", matchedOrderId: first.id, minorUnits: 1010 });
    const receipt = await call(reviewer, adminPath + "?provider=wechat_pay&receiptRef=DSTEST-valid");
    assert.equal(receipt.receipt.matchedOrderId, first.id);
    assert.equal(receipt.receipt.verificationDigest, undefined);
    const responses = await Promise.all(Array.from({ length: 6 }, () => admin(confirm(first, "DSTEST-valid"))));
    assert.ok(responses.every(result => result.order.status === "confirmed" && result.order.review.verificationDigest));
    await admin(confirm(first, "DSTEST-valid"), 409, otherReviewer);
    await admin({ action: "reject", orderId: first.id, reason: "different decision" }, 409);
    await post(report(sameAmount));
    await admin(confirm(sameAmount, "DSTEST-valid"), 409);
    assert.equal(await count("ds_wallet_funding_receipts", alice.id), 1);
    assert.equal(await count("ds_wallet_postings", alice.id), 1);
    const wallet = await call(alice, walletPath);
    assert.equal(wallet.summary.balanceMicros, "10100000");
    assert.equal(wallet.summary.availableMicros, wallet.summary.balanceMicros);
    assert.equal(wallet.records[0].orderId, first.id);
    const postings = await db.prepare(`SELECT debit_account,credit_account,amount_micros FROM ds_wallet_postings WHERE user_id=?`)
      .bind(alice.id).all();
    assert.deepEqual(postings.results, [{ debit_account: "cash", credit_account: "prepaid_liability", amount_micros: 10100000 }]);
    assert.equal((await call(bob, walletPath)).summary.balanceMicros, "0");
  });

  await t.test("cancellation, timed-out payment and refund escalation stay linked without creating balance", async () => {
    const cancelled = (await post(create("cancel", 1200))).order;
    assert.equal((await post({ action: "cancel", orderId: cancelled.id })).order.status, "cancelled");
    await post(report(cancelled), 409);
    const expired = (await post(create("expire", 1010, "alipay"))).order;
    await db.prepare("UPDATE ds_recharge_order_flow SET expires_at=? WHERE order_id=?").bind(Date.now()-1, expired.id).run();
    assert.equal((await call(alice, ownerPath)).orders.find(order => order.id === expired.id).status, "expired");
    await post(report(expired), 409);
    await admin(confirm(expired, "DSTEST-late"), 409);
    const dispute = { action: "dispute", orderId: expired.id, reason: "late_payment", note: "超时后付款" };
    assert.equal((await post(dispute)).order.status, "disputed");
    assert.equal((await post(dispute)).order.credited, undefined);
    assert.equal((await post(dispute)).order.status, "disputed");
    await post({ ...dispute, note: "different note" }, 409);
    const resolution = { action: "resolve_dispute", orderId: expired.id, outcome: "refund_required", note: "待单独退款核验" };
    assert.equal((await admin(resolution)).order.resolution.outcome, "refund_required");
    await addTestReceipt(db, { provider: "alipay", transactionReference: "DSTEST-late", matchedOrderId: expired.id, minorUnits: 1010 });
    await admin(confirm(expired, "DSTEST-late"), 409);
    const rejected = await admin({ action: "reject", orderId: sameAmount.id, reason: "未找到相符到账记录" });
    assert.equal(rejected.order.status, "rejected");
    assert.equal((await call(alice, ownerPath)).orders.find(order => order.id === sameAmount.id).rejectionReason, "未找到相符到账记录");
    const duplicate = await post({ action: "dispute", orderId: first.id, reason: "duplicate_payment", note: "疑似另一次付款" });
    assert.equal(duplicate.order.status, "disputed");
    assert.equal(duplicate.order.credited, true);
    assert.equal((await admin({ action: "resolve_dispute", orderId: first.id, outcome: "resolved", note: "复核完毕" })).order.status, "confirmed");
    assert.equal(await count("ds_wallet_postings", alice.id), 1);
  });

  await t.test("concurrent confirm and reject persist exactly one decision and matching money movement", async () => {
    const order = (await post(create("review-race"))).order;
    await post(report(order));
    await addTestReceipt(db, { provider: "wechat_pay", transactionReference: "DSTEST-race", matchedOrderId: order.id, minorUnits: 1010 });
    const actions = [confirm(order, "DSTEST-race"), { action: "reject", orderId: order.id, reason: "未查到到账" }];
    const responses = await Promise.all(actions.map((data, index) => runtime.dispatchFetch(origin + adminPath, {
      method: "POST", headers: { ...[reviewer, otherReviewer][index].headers, "Content-Type": "application/json" },
      body: JSON.stringify(data),
    })));
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    const winner = await responses.find(response => response.ok).json();
    const trace = await db.prepare(`SELECT v.decision,p.id AS postingId FROM ds_wallet_order_reviews v
      LEFT JOIN ds_wallet_funding_receipts r ON r.order_id=v.order_id
      LEFT JOIN ds_wallet_postings p ON p.funding_receipt_id=r.id WHERE v.order_id=?`).bind(order.id).all();
    assert.equal(trace.results.length, 1);
    assert.equal(trace.results[0].decision, winner.order.status);
    assert.equal(Boolean(trace.results[0].postingId), winner.order.status === "confirmed");
  });

  await t.test("public Production and hosted Preview reject routes even if the local fixture flag is set", async () => {
    const gated = new Miniflare(convertV4MiniflareOptions({ modules: true, script: outputFiles[0].text,
      compatibilityDate: "2026-11-18", bindings: { DS_ENV: "production", DS_TASK29_RECHARGE_TEST: "true",
        DS_AUTH_ORIGIN: "https://ds.thewyj.uk" } }));
    try {
      for (const path of [ownerPath, adminPath]) {
        assert.equal((await gated.dispatchFetch("https://ds.thewyj.uk" + path)).status, 404);
      }
      await gated.setOptions(convertV4MiniflareOptions({ modules: true, script: outputFiles[0].text,
        compatibilityDate: "2026-11-18", bindings: { DS_ENV: "preview", DS_TASK29_RECHARGE_TEST: "true" } }));
      assert.equal((await gated.dispatchFetch("https://preview.example.test" + ownerPath)).status, 404);
      assert.equal((await gated.dispatchFetch("https://preview.example.test" + adminPath)).status, 404);
    } finally {
      await gated.dispose();
    }
  });
});

test("29B fixed tiers, private proof and atomic split credit on isolated D1 and R2", { timeout: 120000 }, async t => {
  const { runtime, db, alice, bob, reviewer, otherReviewer, plainAdmin } = await rechargeFixture(t, {
    DS_TASK29_RECHARGE_CANDIDATE: "true",
  });
  const demos = new URL("../../public/ds-recharge-test/", import.meta.url);
  const [wechatQr, alipayQrA, alipayQrB] = await Promise.all(
    ["wechat_pay-a.png", "alipay-a.png", "alipay-b.png"].map(name => readFile(new URL(name, demos))),
  );
  const bucket = await runtime.getR2Bucket("DS_CHAT_FILE_STAGING");
  const qr = "recharge/synthetic/qr/";
  const types = { httpMetadata: { contentType: "image/png" } };
  const tiers = [100, 600, 3000, 6800, 12800, 32800, 64800, 88800];
  await Promise.all([bucket.put(qr + "wechat", wechatQr, types), ...tiers.map((fen, index) =>
    bucket.put(qr + "alipay/" + fen, index % 2 ? alipayQrB : alipayQrA, types))]);

  const send = async (who, path, payload, expected = 200) => {
    const headers = { ...who.headers };
    let body;
    if (payload instanceof FormData) {
      const encoded = new Request(origin + path, { method: "POST", body: payload });
      headers["Content-Type"] = encoded.headers.get("Content-Type");
      body = await encoded.arrayBuffer();
    } else if (payload) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(payload);
    }
    const response = await runtime.dispatchFetch(origin + path, { method: payload ? "POST" : "GET", headers, body });
    assert.equal(response.status, expected, response.ok ? path : await response.clone().text());
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return response;
  };
  const order = async (minorUnits, provider, operationKey = randomUUID()) =>
    (await (await send(alice, ownerPath, { action: "create", minorUnits, provider, operationKey })).json()).order;
  const image = (who, path, orderId, kind, status) =>
    send(who, path + "?" + new URLSearchParams({ orderId, image: kind }), null, status);
  const lookup = async (provider, ref) => (await (await send(reviewer, adminPath,
    { action: "lookup_receipt", provider, transactionReference: ref })).json()).receipt;
  const claim = async (record, ref, status = 200, who = reviewer) => send(who, adminPath,
    { action: "confirm", orderId: record.id, transactionReference: ref }, status);
  const paidAt = new Date();

  await t.test("only eight server-priced tiers and each Alipay amount uses its private object", async () => {
    const page = await (await send(alice, ownerPath)).json();
    assert.equal(page.mode, "synthetic");
    assert.deepEqual(page.channels.map(channel => channel.presets), [tiers, tiers]);
    await send(alice, ownerPath, { action: "create", minorUnits: 1010, provider: "wechat_pay", operationKey: randomUUID() }, 400);
    await send(alice, ownerPath, { action: "create", minorUnits: 88800, giftMinorUnits: 20000,
      provider: "wechat_pay", operationKey: randomUUID() }, 400);
    const records = await Promise.all(tiers.map(fen => order(fen, "alipay")));
    for (const [index, record] of records.entries()) {
      assert.equal(record.amount.minorUnits, tiers[index]);
      assert.equal(record.expiresAt - record.createdAt, 86_400_000);
      assert.equal(record.giftMinorUnits, index === 7 ? 11200 : 0);
      assert.equal(record.matchingCode, null);
      const response = await image(alice, ownerPath, record.id, "qr", 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), index % 2 ? alipayQrB : alipayQrA);
      await image(bob, ownerPath, record.id, "qr", 404);
    }
  });

  const [wechat, sameAmount] = await Promise.all([order(88800, "wechat_pay"), order(88800, "wechat_pay")]);
  await t.test("WeChat short code stays stable and claims only queue human review", async () => {
    assert.match(wechat.matchingCode, /^\d{6}$/u);
    assert.notEqual(wechat.matchingCode, sameAmount.matchingCode);
    const page = await (await send(alice, ownerPath)).json();
    assert.equal(page.orders.find(item => item.id === wechat.id).matchingCode, wechat.matchingCode);
    const response = await image(alice, ownerPath, wechat.id, "qr", 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), wechatQr);
    const report = { action: "report_matching_code", orderId: wechat.id, matchingCodeRecorded: true };
    for (let i = 0; i < 2; i++) assert.equal((await (await send(alice, ownerPath, report)).json()).order.status, "pending_review");
    await image(alice, ownerPath, wechat.id, "qr", 404);
    await claim(wechat, "DSTEST-no-credit", 409);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_recharge_review_events WHERE order_id=?").bind(wechat.id).first("n"), 1);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_funding_receipts WHERE order_id=?").bind(wechat.id).first("n"), 0);
  });

  await t.test("review notices restrict recipients and retry confirmed non-delivery without changing balances", async () => {
    const { outputFiles: noticeBundle } = await build({ entryPoints: [fileURLToPath(new URL(
      "../../server/ds-recharge/notifications.ts", import.meta.url))], write: false, bundle: true, format: "esm" });
    const { dispatchRechargeReviewNotices } = await import("data:text/javascript;base64,"
      + Buffer.from(noticeBundle[0].contents).toString("base64"));
    const email = "recharge-reviewer@example.test";
    await db.batch([
      db.prepare("UPDATE users SET verified_email=?,email_verified_at=? WHERE id=?").bind(email, new Date().toISOString(), reviewer.id),
      db.prepare("UPDATE ds_access_roles SET billing_reconcile=0 WHERE user_id=?").bind(otherReviewer.id),
    ]);
    const emails = [], android = [];
    const notificationEnv = {
      DS_RECHARGE_NOTIFICATIONS_ENABLED: "true", DS_RECHARGE_REVIEW_EMAIL_RECIPIENTS: email, AERIS_ISSUER: issuer,
      DS_EMAIL_DELIVERY: { fetch: async (url, init) => {
        assert.equal(url, "https://ds-email.internal/recharge-review");
        emails.push(JSON.parse(init.body));
        return new Response(null, { status: emails.length === 1 ? 503 : 204 });
      } },
      DS_RECHARGE_REVIEW_AERIS: { fetch: async (url, init) => {
        assert.equal(url, "https://aeris-notifications.internal/ds/recharge-review/synthetic");
        android.push(JSON.parse(init.body));
        return new Response(null, { status: 204 });
      } },
    };
    const now = Date.now();
    await dispatchRechargeReviewNotices(db, { ...notificationEnv, DS_RECHARGE_NOTIFICATIONS_ENABLED: "false" }, "synthetic", now);
    assert.deepEqual(emails, []);
    assert.deepEqual(android, []);
    await Promise.all([now, now + 1].map(timestamp => dispatchRechargeReviewNotices(db, notificationEnv, "synthetic", timestamp)));
    const safeFields = { orderId: wechat.id, provider: "wechat_pay", paidFen: 88800, giftFen: 11200 };
    assert.deepEqual(emails, [{ email, ...safeFields }]);
    assert.deepEqual(android, [{ eventId: "ds-recharge-review:" + wechat.id,
      recipient: { issuer, subject: reviewer.id }, reviewPath: "/admin", ...safeFields }]);
    await dispatchRechargeReviewNotices(db, notificationEnv, "synthetic", now + 2);
    assert.equal(emails.length, 1);
    assert.equal(android.length, 1);
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=0 WHERE user_id=?").bind(reviewer.id).run();
    await dispatchRechargeReviewNotices(db, notificationEnv, "synthetic", now + 300_010);
    assert.equal(emails.length, 1);
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=1 WHERE user_id=?").bind(reviewer.id).run();
    await Promise.all([now + 300_011, now + 300_012].map(timestamp =>
      dispatchRechargeReviewNotices(db, notificationEnv, "synthetic", timestamp)));
    assert.deepEqual(emails, [{ email, ...safeFields }, { email, ...safeFields }]);
    assert.equal(android.length, 1);
    const states = await db.prepare("SELECT channel,state FROM ds_recharge_review_deliveries WHERE order_id=? ORDER BY channel")
      .bind(wechat.id).all();
    assert.deepEqual(states.results, [{ channel: "aeris", state: "accepted" }, { channel: "email", state: "accepted" }]);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_funding_receipts WHERE order_id=?").bind(wechat.id).first("n"), 0);
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=1 WHERE user_id=?").bind(otherReviewer.id).run();
  });

  await t.test("settled receipt must match the memo or fallback proof, then posts ¥888 and ¥112 once", async () => {
    const ref = "DSTEST-wechat-bonus";
    await addTestReceipt(db, { provider: "wechat_pay", transactionReference: "DSTEST-wechat-other-memo", matchedOrderId: wechat.id,
      minorUnits: 88800, paymentMemo: sameAmount.matchingCode });
    assert.equal(await lookup("wechat_pay", "DSTEST-wechat-other-memo"), null);
    await claim(wechat, "DSTEST-wechat-other-memo", 409);
    await addTestReceipt(db, { provider: "wechat_pay", transactionReference: ref, matchedOrderId: wechat.id,
      minorUnits: 88800, paymentMemo: wechat.matchingCode });
    assert.equal((await lookup("wechat_pay", ref)).matchedOrderId, wechat.id);
    await db.prepare("UPDATE ds_sessions SET created_at=unixepoch()-301 WHERE user_id=?").bind(otherReviewer.id).run();
    const gated = await claim(wechat, ref, 403, otherReviewer);
    assert.equal((await gated.json()).error, "RECENT_AUTHENTICATION_REQUIRED");
    const confirmations = await Promise.all([claim(wechat, ref), claim(wechat, ref)]);
    for (const response of confirmations) assert.equal((await response.json()).order.status, "confirmed");
    const result = await db.prepare(`SELECT amount_micros AS amount,gift_micros AS gift FROM ds_wallet_postings
      WHERE funding_receipt_id IN (SELECT id FROM ds_wallet_funding_receipts WHERE order_id=?)
        OR gift_order_id=? ORDER BY gift`).bind(wechat.id, wechat.id).all();
    assert.deepEqual(result.results, [{ amount: 888000000, gift: 0 }, { amount: 112000000, gift: 112000000 }]);
  });

  await t.test("Alipay insists on all three proof fields and isolates the image", async () => {
    const record = await order(600, "alipay");
    const ref = "DSTEST-alipay-evidence";
    const submittedAt = Math.max(paidAt.getTime(), record.createdAt);
    const fake = { action: "submit_payment", orderId: record.id, transactionReference: ref, paidAt: submittedAt };
    await send(alice, ownerPath, fake, 400);
    await send(alice, ownerPath, { action: "report_matching_code", orderId: record.id, matchingCodeRecorded: true }, 409);
    const proof = file => {
      const form = new FormData();
      form.set("orderId", record.id);
      form.set("transactionReference", ref);
      form.set("paidAt", String(submittedAt));
      form.set("evidence", new Blob([file], { type: "image/png" }), "receipt.png");
      return form;
    };
    await send(alice, ownerPath, proof("not a screenshot"), 400);
    const response = await send(alice, ownerPath, proof(alipayQrA));
    assert.equal((await response.json()).order.hasPaymentEvidence, true);
    await send(alice, ownerPath, proof(alipayQrA));
    assert.equal((await bucket.list({ prefix: "recharge/synthetic/evidence/" + record.id })).objects.length, 1);
    const evidence = await image(alice, ownerPath, record.id, "payment_evidence", 200);
    assert.deepEqual(Buffer.from(await evidence.arrayBuffer()), alipayQrA);
    assert.equal(evidence.headers.get("Cross-Origin-Resource-Policy"), "same-origin");
    await image(bob, ownerPath, record.id, "payment_evidence", 404);
    await image(plainAdmin, adminPath, record.id, "payment_evidence", 403);
    await image(reviewer, adminPath, record.id, "payment_evidence", 200);
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=0 WHERE user_id=?").bind(reviewer.id).run();
    await image(reviewer, adminPath, record.id, "payment_evidence", 403);
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=1 WHERE user_id=?").bind(reviewer.id).run();
    await claim(record, ref, 409);
    await addTestReceipt(db, { provider: "alipay", transactionReference: ref, matchedOrderId: record.id, minorUnits: 600 });
    await claim(record, ref);
  });

  await t.test("a reviewer can request fallback proof without changing an existing WeChat claim", async () => {
    await send(alice, ownerPath, { action: "report_matching_code", orderId: sameAmount.id, matchingCodeRecorded: true });
    const request = { action: "request_evidence", orderId: sameAmount.id };
    await send(plainAdmin, adminPath, request, 403);
    assert.equal((await (await send(reviewer, adminPath, request)).json()).order.requiresPaymentEvidence, true);
    const page = await (await send(alice, ownerPath)).json();
    const visible = page.orders.find(item => item.id === sameAmount.id);
    assert.equal(visible.requiresPaymentEvidence, true);
    assert.equal(visible.canSubmitPayment, true);

    const ref = "DSTEST-wechat-fallback-evidence";
    const submittedAt = Date.now();
    await db.prepare("UPDATE ds_recharge_order_flow SET expires_at=? WHERE order_id=?")
      .bind(submittedAt - 1, sameAmount.id).run();
    const proof = new FormData();
    proof.set("orderId", sameAmount.id);
    proof.set("transactionReference", ref);
    proof.set("paidAt", String(submittedAt));
    proof.set("evidence", new Blob([wechatQr], { type: "image/png" }), "receipt.png");
    const response = await send(alice, ownerPath, proof);
    const recorded = (await response.json()).order;
    assert.equal(recorded.requiresPaymentEvidence, false);
    assert.equal(recorded.hasPaymentEvidence, true);
    assert.equal(recorded.status, "pending_review");
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_recharge_review_events WHERE order_id=?").bind(sameAmount.id).first("n"), 1);
  });

  await t.test("private receiving-record adapter uses the configured recipient and actual order reference", async () => {
    const { outputFiles: adapter } = await build({ entryPoints: [fileURLToPath(new URL(
      "../../server/ds-recharge/objects.ts", import.meta.url))], write: false, bundle: true, format: "esm" });
    const { readCollectionCredit } = await import("data:text/javascript;base64," + Buffer.from(adapter[0].contents).toString("base64"));
    const record = await order(100, "wechat_pay");
    await send(alice, ownerPath, { action: "report_matching_code", orderId: record.id, matchingCodeRecorded: true });
    const reference = "DS-FIXTURE-statement";
    const receiver = createHash("sha256").update("synthetic receiver").digest("hex");
    const digest = createHash("sha256").update(reference).digest("hex");
    const file = "recharge/collection/receiving/wechat_pay/" + digest + ".json";
    const statement = { source: "receiving_account_statement", direction: "credit", state: "settled", provider: "wechat_pay",
      transactionReference: reference, matchedOrderId: record.id, minorUnits: 100, receivedAt: new Date().toISOString(),
      receivingAccountDigest: receiver, verificationDigest: digest, paymentMemo: record.matchingCode };
    const compare = (owner, expectedReceiver) => readCollectionCredit(db, { userId: owner.id, tokenDigest: owner.tokenDigest },
      bucket, expectedReceiver, "wechat_pay", reference);
    await bucket.put(file, JSON.stringify({ ...statement, paymentMemo: "invalid" }));
    assert.equal(await compare(reviewer, receiver), null);
    await bucket.put(file, JSON.stringify(statement));
    assert.equal(await compare(bob, receiver), null);
    assert.equal(await compare(reviewer, digest), null);
    assert.equal((await compare(reviewer, receiver)).matchedOrderId, record.id);
  });

  await t.test("expired QR is closed while a late-payment dispute remains available", async () => {
    const record = await order(100, "alipay");
    await db.prepare("UPDATE ds_recharge_order_flow SET expires_at=? WHERE order_id=?").bind(Date.now() - 1, record.id).run();
    await image(alice, ownerPath, record.id, "qr", 404);
    const response = await send(alice, ownerPath, { action: "dispute", orderId: record.id,
      reason: "late_payment", note: "合成超时付款需人工核查" });
    assert.equal((await response.json()).order.status, "disputed");
  });

  await t.test("an open dispute can correct a saved reference without replacing proof or approving stale evidence", async () => {
    const record = await order(600, "alipay");
    const typo = "DSTEST-dispute-typo";
    const corrected = "DSTEST-dispute-corrected";
    const paidAt = Date.now();
    const proof = new FormData();
    proof.set("orderId", record.id);
    proof.set("transactionReference", typo);
    proof.set("paidAt", String(paidAt));
    proof.set("evidence", new Blob([alipayQrA], { type: "image/png" }), "receipt.png");
    const submitted = await (await send(alice, ownerPath, proof)).json();
    assert.equal(submitted.order.canCorrectPaymentReference, false);
    const update = { action: "correct_payment_reference", orderId: record.id, transactionReference: corrected };
    await send(alice, ownerPath, update, 409);
    await send(alice, ownerPath, { action: "dispute", orderId: record.id, reason: "other", note: "填错流水号" });
    await send(bob, ownerPath, update, 404);
    await addTestReceipt(db, { provider: "alipay", transactionReference: typo, matchedOrderId: record.id, minorUnits: 600 });
    await addTestReceipt(db, { provider: "alipay", transactionReference: corrected, matchedOrderId: record.id, minorUnits: 600 });
    const { outputFiles: verification } = await build({ stdin: {
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
      contents: 'export { reviewRecharge, readTestReceivingCredit } from "./server/ds-recharge/store";',
    }, write: false, bundle: true, format: "esm" });
    const { reviewRecharge, readTestReceivingCredit } = await import(
      "data:text/javascript;base64," + Buffer.from(verification[0].contents).toString("base64"));
    const review = await reviewRecharge(db, { userId: reviewer.id, tokenDigest: reviewer.tokenDigest }, record.id, {
      action: "confirm", orderId: record.id, transactionReference: typo,
    }, async (provider, reference) => {
      const matched = await readTestReceivingCredit(db, { userId: reviewer.id, tokenDigest: reviewer.tokenDigest }, provider, reference, true);
      assert.ok(matched);
      const { order: current } = await (await send(alice, ownerPath, update)).json();
      assert.deepEqual(current.payment, { paidAt, transactionReference: corrected });
      assert.equal(current.canCorrectPaymentReference, true);
      return matched;
    });
    assert.equal(review, "unverified");
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_order_reviews WHERE order_id=?").bind(record.id).first("n"), 0);
    await send(alice, ownerPath, update);
    assert.deepEqual((await db.prepare("SELECT previous_reference FROM ds_recharge_reference_history WHERE order_id=?")
      .bind(record.id).all()).results, [{ previous_reference: typo }]);
    assert.equal((await bucket.list({ prefix: "recharge/synthetic/evidence/" + record.id })).objects.length, 1);
    const evidence = await image(reviewer, adminPath, record.id, "payment_evidence", 200);
    assert.deepEqual(Buffer.from(await evidence.arrayBuffer()), alipayQrA);
    assert.equal(await lookup("alipay", typo), null);
    assert.equal((await lookup("alipay", corrected)).matchedOrderId, record.id);
    assert.equal((await (await claim(record, corrected)).json()).order.canCorrectPaymentReference, false);
    await send(alice, ownerPath, { ...update, transactionReference: typo }, 409);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_funding_receipts WHERE order_id=?").bind(record.id).first("n"), 1);
  });

  await t.test("new and stale QR access exclude staff while existing obligations remain visible without write authority", async () => {
    const create = () => ({ action: "create", provider: "wechat_pay", minorUnits: 100, operationKey: randomUUID() });
    const staffPage = await (await send(plainAdmin, ownerPath)).json();
    assert.ok(staffPage.channels.every(channel => !channel.enabled));
    await send(plainAdmin, ownerPath, create(), 409);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_orders WHERE user_id=?").bind(plainAdmin.id).first("n"), 0);

    for (const [owner, restriction] of [[bob, "promotion"], [alice, "suspension"]]) {
      const { order: awaitingPayment } = await (await send(owner, ownerPath, create())).json();
      const { order: submitted } = await (await send(owner, ownerPath, create())).json();
      await image(owner, ownerPath, awaitingPayment.id, "qr", 200);
      await send(owner, ownerPath, { action: "report_matching_code", orderId: submitted.id, matchingCodeRecorded: true });
      const ref = "DSTEST-retained-" + restriction;
      await addTestReceipt(db, { provider: "wechat_pay", transactionReference: ref, matchedOrderId: submitted.id,
        minorUnits: 100, paymentMemo: submitted.matchingCode });
      if (restriction === "promotion") {
        await db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)").bind(owner.id).run();
        const { orders } = await (await send(owner, ownerPath)).json();
        const previous = orders.find(order => order.id === awaitingPayment.id);
        assert.equal(previous.hasPrivateQr, false);
        assert.equal(previous.matchingCode, null);
        await image(owner, ownerPath, awaitingPayment.id, "qr", 404);
        assert.deepEqual((await (await send(owner, adminPath + "?orderId=" + submitted.id)).json()).orders, []);
      } else {
        await db.prepare("UPDATE users SET status='suspended' WHERE id=?").bind(owner.id).run();
        await image(owner, ownerPath, awaitingPayment.id, "qr", 401);
      }

      const docket = adminPath + "?orderId=" + submitted.id;
      const { orders } = await (await send(reviewer, docket)).json();
      assert.equal(orders[0].id, submitted.id);
      assert.equal(orders[0].reviewAvailable, false);
      await send(plainAdmin, docket, null, 403);
      assert.equal((await lookup("wechat_pay", ref)).matchedOrderId, submitted.id);
      assert.equal((await (await claim(submitted, ref, 403)).json()).error, "RECHARGE_ORDER_REVIEW_HELD");
      assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_funding_receipts WHERE order_id=?").bind(submitted.id).first("n"), 0);
    }
  });
});
