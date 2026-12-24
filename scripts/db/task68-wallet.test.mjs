import { cp, readFile } from "node:fs/promises";
import { temporaryDirectory } from "./test-database.mjs";
import assert from "node:assert/strict";
import { createHmac, randomUUID, randomBytes } from "node:crypto";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";

async function reconcile(db) {
  const sql = await readFile(new URL("../../docs/task68/reconcile.sql", import.meta.url), "utf8");
  const results = await db.batch(sql.split(";").filter(s => s.trim()).map(s => db.prepare(s)));
  for (const check of results.slice(0, 5)) assert.deepEqual(Object.values(check.results[0]), [0], JSON.stringify(check.results));
}

const issuer = "http://127.0.0.1:8381", target = "http://127.0.0.1:8380", client = "wallet-test";
const url = target + "/api/internal/aeris-wallet/v1";
const secret = randomBytes(32).toString("base64url");
const subject = "aeris-owner", lifetime = 90 * 86400000;
const reserve = (operationId, amountMicros, business = "resource") => ({ action: "reserve", business,
  operationId, orderId: "order:" + operationId, amountMicros, quoteId: "quote:7", expiresAt: Date.now() + 60000 });
const membership = (operationId, amountMicros, credits = []) => ({ action: "membership", business: "membership",
  operationId, orderId: "order:" + operationId, amountMicros, quoteId: "plan:7", credits });

test("Task68 shared wallet on isolated D1", async t => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "ts", contents:
    'import {onRequest} from "./functions/api/[[path]].ts"; export default {fetch(request,env){return onRequest({request,env})}}' },
    bundle: true, write: false, platform: "neutral", format: "esm", mainFields: ["module", "main"] });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() }, bindings: {
      DS_ENV: "local", DS_AERIS_SSO_ENABLED: "true", DS_AUTH_ORIGIN: target, AERIS_ISSUER: issuer,
      AERIS_CLIENT_ID: client, AERIS_CLIENT_SECRET: randomBytes(32).toString("base64url"),
      DS_SHARED_WALLET_ENABLED: "true", DS_SHARED_WALLET_SECRET: secret, DS_WALLET_CHARGING_ENABLED: "true",
    }, outboundService() { throw Error("No external money I/O"); } }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  const query = (sql, ...args) => db.prepare(sql).bind(...args);
  await applyFixtureMigrations(db, "0092_ds_wallet_failed_call_decisions.sql");
  await db.batch([db.prepare("INSERT INTO users(id,status) VALUES('owner','active'),('staff','active'),('other','active')"),
    query("INSERT INTO aeris_identities VALUES(?,?,'owner'),(?,'another','other')", issuer, subject, issuer)]);
  const fund = (id, n, gift, at = Date.now()) => query(`INSERT INTO ds_wallet_postings
    (id,user_id,kind,debit_account,credit_account,amount_micros,evidence_digest,created_at,
     operation_key,business_ref,actor_id,reason,gift_micros)
    VALUES(?1,'owner','adjustment','wallet_adjustments','prepaid_liability',?2,lower(hex(randomblob(32))),?3,
      ?1,?1,'staff','synthetic',?4)`, id, n, at, gift ? n : 0).run();
  await fund("paid", 100, false);
  await fund("old", 30, true, Date.now() - 86400000);
  await query(`INSERT INTO ds_wallet_orders(id,user_id,provider,amount_micros,operation_key,created_at,gift_bonus_micros)
    VALUES('historic','owner','alipay',888000000,'recharge-b:historic',?,122000000)`, Date.now()).run();
  const cutover = Date.now();
  await applyFixtureMigrations(db);
  const send = async (input, key = secret) => {
    const body = JSON.stringify({ subject, ...input, issuer });
    const time = String(Math.floor(Date.now() / 1000));
    const proof = createHmac("sha256", key).update(["ds-shared-wallet-v1", issuer, target, client, time, body].join("\n")).digest("base64url");
    return mf.dispatchFetch(url, { method: "POST", body, headers: { "Content-Type": "application/json",
      "X-DS-Client": client, "X-DS-Time": time, "X-DS-Proof": proof } });
  };
  const call = async body => (await send(body)).json();
  const act = (action, operationId, amountMicros) => call({ action, operationId, amountMicros });
  const balance = () => act("balance");
  const statement = (filter = "all") => ({ action: "statement", filter, cursor: "", giftAfter: 0 });
  await t.test("signed statement enforces identity, gift expiries and no caller-selected owner", async () => {
    assert.equal((await send(statement(), "wrong")).status, 403);
    assert.equal((await call({ ...statement(), subject: "missing" })).error, "FORBIDDEN");
    const own = await call(statement());
    assert.equal(own.availableMicros, 130);
    assert.equal(own.giftLots.length, 1);
    assert.equal(own.giftLots[0].remainingMicros, 30);
    assert.ok(own.giftLots[0].expiresAt > Date.now());
    assert.ok(own.records.every(row => row.product === "ds"));
    const other = await call({ ...statement(), subject: "another", ownerId: "owner" });
    assert.equal(other.availableMicros, 0);
    assert.deepEqual(other.records, []);
    assert.deepEqual(other.giftLots, []);
  });
  await t.test("migration preserves legacy promise and resets only once", async () => {
    assert.equal(await db.prepare("SELECT gift_minor_units FROM ds_recharge_order_flow").first("gift_minor_units"), 12200);
    const expiry = await db.prepare("SELECT expires_at FROM ds_wallet_gift_lots").first("expires_at");
    assert.ok(expiry >= cutover + lifetime && expiry <= Date.now() + lifetime);
    await applyFixtureMigrations(db);
    assert.equal(await db.prepare("SELECT expires_at FROM ds_wallet_gift_lots").first("expires_at"), expiry);
    assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
    assert.equal((await send({ action: "balance" }, "invalid")).status, 403);
    assert.equal((await call({ action: "balance", subject: "missing" })).error, "FORBIDDEN");
    assert.deepEqual(await balance(), { ok: true, paidMicros: 100, giftMicros: 30, reservedMicros: 0,
      availableMicros: 130, paidAvailableMicros: 100, giftAvailableMicros: 30, nextGiftExpiry: expiry });
  });
  await t.test("expiration and FEFO, partial settlement, duplicate and lost responses", async () => {
    await fund("expired", 100, true, Date.now() - lifetime);
    await fund("sooner", 10, true, Date.now() - lifetime + 60000);
    assert.equal((await balance()).giftMicros, 40);
    const intent = reserve("A", 80, "expansion");
    const receipts = await Promise.all(Array.from({ length: 6 }, () => call(intent)));
    assert.equal(receipts[0].state, "reserved", JSON.stringify(receipts));
    assert.ok(receipts.every(r => r.giftMicros === 40 && r.paidMicros === 40));
    assert.deepEqual((await db.prepare("SELECT lot,amount FROM ds_wallet_lot_holds ORDER BY prior").all()).results,
      [{ lot: "grant:sooner", amount: 10 }, { lot: "legacy:owner", amount: 30 }]);
    assert.equal((await call({ ...intent, amountMicros: 79 })).error, "CONFLICT");
    assert.equal((await call({ ...intent, operationId: "another" })).error, "CONFLICT");
    assert.equal((await call({ action: "status", operationId: "A", subject: "another" })).error, "NOT_FOUND");
    assert.equal((await act("settle", "A", 20)).error, "CONFLICT");
    assert.equal((await act("dispatch", "A")).state, "dispatched");
    assert.equal((await act("settle", "A", 81)).error, "CONFLICT");
    await act("settle", "A", 15); // Simulate losing the first commit receipt.
    assert.deepEqual(await act("status", "A"), await act("settle", "A", 15));
    assert.equal((await act("settle", "A", 16)).error, "CONFLICT");
    assert.equal((await act("release", "A")).error, "CONFLICT");
    await reconcile(db);
    assert.equal((await balance()).giftMicros, 25);
    assert.equal((await balance()).paidMicros, 100);
    assert.equal((await act("refund", "A")).state, "refunded");
    assert.equal((await act("refund", "A")).state, "refunded");
    assert.equal((await balance()).giftMicros, 40);
    const refunded = await call(statement("refund"));
    assert.equal(refunded.records.length, 1);
    assert.equal(refunded.records[0].product, "aeris");
    assert.equal(refunded.records[0].business, "expansion");
  });
  await t.test("membership paid only, upgrade credit and compensation are atomic", async () => {
    assert.equal((await call(membership("too-much", 101))).error, "INSUFFICIENT_FUNDS");
    assert.equal((await call(membership("bad-wallet", 0, [{ sourceId: "wallet:none", amountMicros: 1 }]))).error, "CONFLICT");
    assert.equal((await call(membership("prior", 10))).state, "settled");
    const walletCredit = n => [{ sourceId: "wallet:prior", amountMicros: n }];
    assert.equal((await call(membership("over", 0, walletCredit(11)))).error, "CONFLICT");
    assert.equal((await call(membership("prorated", 0, walletCredit(5)))).state, "settled");
    assert.equal((await act("refund", "prior")).error, "CONFLICT");
    await act("refund", "prorated");
    await act("refund", "prior");
    const credits = [{ sourceId: "direct:prior", amountMicros: 11 }];
    assert.equal((await call(membership("failed", 115, credits))).error, "INSUFFICIENT_FUNDS");
    assert.equal((await balance()).paidMicros, 100);
    const order = membership("upgrade", 110, credits);
    const accepted = await call(order);
    assert.equal(accepted.creditMicros, 11);
    assert.deepEqual(await call(order), accepted);
    assert.equal((await balance()).paidMicros, 1);
    assert.equal((await call(membership("duplicate", 0, credits))).error, "CONFLICT");
    assert.equal((await act("refund", "upgrade")).state, "refunded");
    assert.equal((await balance()).paidMicros, 100);
    assert.equal((await call(membership("direct", 0, [{ sourceId: "direct:2", amountMicros: 9 }]))).state, "settled");
    assert.equal((await balance()).paidMicros, 109);
    await act("refund", "direct");
    assert.equal((await balance()).paidMicros, 100);
  });
  await t.test("paid-only models and DS native hold race for one balance", async () => {
    const model = { ...reserve("expensive", 70, "model"), modelId: "deepseek-pro", thinking: "high" };
    const [ds, aeris] = await Promise.all([query(`INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,
      operation_key,quote_digest,quote_json,maximum_micros,created_at,expires_at)
      VALUES('ds','owner','chat','use','ds',lower(hex(randomblob(32))),'{}',70,?,?)`, Date.now(), Date.now()+60000)
      .run().then(() => true, e => { assert.match(String(e), /BALANCE_INSUFFICIENT/); return false; }), call(model)]);
    assert.equal(Number(ds) + Number(aeris.ok), 1);
    assert.equal((await balance()).paidAvailableMicros, 30);
    if (ds) {
      assert.equal(aeris.error, "INSUFFICIENT_FUNDS");
      await db.prepare("UPDATE ds_wallet_holds SET state='released',release_proof='not_dispatched',finished_at=created_at WHERE id='ds'").run();
    } else assert.equal((await act("release", "expensive")).state, "released");
    assert.equal((await balance()).paidAvailableMicros, 100);
  });
  await t.test("timeout releases only undispatched funds, refunds do not refresh expired lots", async () => {
    await fund("short", 11, true, Date.now() - lifetime + 1800);
    const accepted = await call({ ...reserve("pending", 8), expiresAt: Date.now() + 1400 });
    assert.equal(accepted.giftMicros, 8);
    assert.equal((await act("dispatch", "pending")).state, "dispatched");
    assert.equal((await call({ ...reserve("idle", 2), expiresAt: Date.now() + 1400 })).state, "reserved");
    await new Promise(resolve => setTimeout(resolve, 1900));
    assert.equal((await act("status", "idle")).state, "expired");
    assert.equal((await act("dispatch", "idle")).error, "CONFLICT");
    assert.equal((await act("status", "pending")).state, "dispatched");
    assert.equal((await balance()).reservedMicros, 8);
    assert.equal((await act("settle", "pending", 7)).giftMicros, 7);
    assert.equal((await act("refund", "pending")).state, "refunded");
    assert.equal((await balance()).giftMicros, 40);
  });
  if (process.env.AERIS_WALLET_SOURCE) await t.test("real Aeris adapter to DS Pages", async () => {
    const { walletV1 } = await import(pathToFileURL(join(process.env.AERIS_WALLET_SOURCE, "functions/_lib/task68-wallet.mjs")));
    t.mock.method(globalThis, "fetch", (path, init) => { assert.equal(path, url); return mf.dispatchFetch(path, init); });
    const env = { WYJ_ENVIRONMENT: "development", AERIS_DS_SSO_ENABLED: "true", AERIS_DS_SSO_ISSUER: issuer,
      AERIS_DS_SSO_ORIGIN: target, AERIS_DS_SSO_CLIENT_ID: client, DS_SHARED_WALLET_ENABLED: "true", DS_SHARED_WALLET_SECRET: secret };
    const run = input => walletV1(env, { subject, ...input });
    assert.deepEqual(await run({ action: "balance" }), await balance());
    assert.equal((await run(membership("cross", 8))).paidMicros, 8);
    assert.equal((await run({ action: "refund", operationId: "cross" })).state, "refunded");
    t.mock.restoreAll();
  });
  assert.equal((await balance()).reservedMicros, 0);
  assert.equal(await db.prepare("SELECT sum(CASE credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END * amount_micros) total FROM ds_wallet_shared_postings").first("total"), 0);
  await reconcile(db);
  await assert.rejects(db.prepare("DELETE FROM ds_wallet_actions").run(), /IMMUTABLE/);
});

test("restore a closed 0092 wallet with an actual synthetic review and an unresolved gift hold", async t => {
  const directory = await temporaryDirectory(t);
  const id = randomUUID();
  const open = name => new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18", script: "export default {fetch(){return new Response(null)}}",
    d1Databases: { DB: id }, resourcePersistencePath: join(directory, name),
    outboundService() { throw Error("Restore is offline"); },
  }));
  const original = open("original");
  const select = "SELECT paid_micros,gift_micros,gift_reserved_micros,available_micros FROM ds_wallet_split_balances WHERE owner_id='old'";
  const snapshot = async db => [
    await db.prepare(select).first(),
    (await db.prepare("SELECT * FROM ds_wallet_postings ORDER BY id").all()).results,
    (await db.prepare("SELECT * FROM ds_recharge_order_flow").all()).results,
    (await db.prepare("SELECT * FROM ds_wallet_funding_receipts").all()).results,
  ];
  let before;
  try {
    const db = await original.getD1Database("DB");
    await applyFixtureMigrations(db, "0092_ds_wallet_failed_call_decisions.sql");
    const now = Date.now();
    const sale = { accountId: "old", quotedAt: now, validUntil: now+60000, lines: [{ synthetic: true }], maximum: { micros: 310380 } };
    const quote = { maximum: sale.maximum, supplierCall: { sale, authorizationId: "proof", requestId: "req", sourceId: "source",
      provider: "deepseek", activity: "synthetic", consent: { giftEligible: true, automatic: false, revision: 1 } } };
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES('old','active'),('reviewer','active')"),
      db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES('reviewer','admin',1)"),
      db.prepare(`INSERT INTO ds_wallet_orders(id,user_id,provider,amount_micros,operation_key,created_at,gift_bonus_micros)
        VALUES('receipt','old','wechat_pay',888000000,'recharge-b:old',?,122000000)`).bind(now-1000),
      db.prepare("UPDATE ds_recharge_order_flow SET matching_reported_at=? WHERE order_id='receipt'").bind(now),
      db.prepare(`INSERT INTO ds_wallet_order_reviews(order_id,reviewer_user_id,decision,receiving_account_digest,
        transaction_digest,verification_digest,received_at,reviewed_at)
        VALUES('receipt','reviewer','confirmed',lower(hex(randomblob(32))),lower(hex(randomblob(32))),lower(hex(randomblob(32))),?1,?1)`).bind(now),
      db.prepare(`INSERT INTO ds_wallet_spending_consent(user_id,revision,budget_micros,enabled,automatic,changed_at)
        VALUES('old',1,1000000,1,1,?1)`).bind(now),
      db.prepare(`INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,quote_json,
        maximum_micros,created_at,expires_at) VALUES('unknown','old','supplier_call','synthetic','reserve',lower(hex(randomblob(32))),
        ?,310380,?,?)`).bind(JSON.stringify(quote), now, now+60000),
      db.prepare(`INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,activity,funding,started_at,
        status,evidence_state,reservation_id) VALUES('synthetic','old','req','source','deepseek','synthetic',
        'account_funded',?,'dispatched','pending','unknown')`).bind(now),
      db.prepare(`INSERT INTO ds_call_sales(call_id,quoted_at,valid_until,lines_json,maximum_json,state)
        VALUES('synthetic',?,?,?,?,'pending')`).bind(now, sale.validUntil, JSON.stringify(sale.lines), JSON.stringify(sale.maximum)),
      db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=? WHERE id='unknown'").bind(now),
      db.prepare("UPDATE ds_wallet_holds SET state='unknown' WHERE id='unknown'"),
    ]);
    before = await snapshot(db);
    assert.deepEqual(before[0], { paid_micros: 888000000, gift_micros: 122000000, gift_reserved_micros: 310380, available_micros: 1009689620 });
  } finally {
    await original.dispose();
  }
  await cp(join(directory, "original"), join(directory, "restore"), { recursive: true });
  const restored = open("restore");
  try {
    const db = await restored.getD1Database("DB");
    assert.deepEqual(await snapshot(db), before);
    await applyFixtureMigrations(db);
    assert.deepEqual(await snapshot(db), before);
    assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
    await reconcile(db);
    assert.equal(await db.prepare("SELECT locked FROM ds_wallet_lot_funds").first("locked"), 310380);
    assert.equal(await db.prepare("SELECT state FROM ds_wallet_holds").first("state"), "unknown");
  } finally {
    await restored.dispose();
  }
});
