import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { fundedWalletMigration } from "./migrations.mjs";
import { applyFixtureMigrations } from "./task27/schema.mjs";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../../server/ds-wallet/orders.ts", import.meta.url))],
  bundle: true, format: "esm", platform: "neutral", write: false,
});
const { createWalletOrder, readWalletOrder, reviewWalletOrder } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64")
);

test("wallet order and receiving-credit reconciliation on isolated D1", async t => {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() },
    script: "export default { fetch() { return new Response(null, { status: 404 }); } };",
    outboundService() { throw Error("Synthetic order acceptance forbids external payment I/O"); },
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  await applyFixtureMigrations(db, fundedWalletMigration);
  async function actor(status = "active") {
    const userId = randomUUID(), tokenDigest = randomBytes(32).toString("base64url"), issuer = "https://aeris.example.test";
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,?)").bind(userId, status),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
        + " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)").bind(tokenDigest, userId, issuer, userId, randomBytes(32).toString("base64url")),
    ]);
    return { userId, tokenDigest };
  }
  const [alice, bob, reviewer, plainAdmin, legacyOwner] = await Promise.all(Array.from({length: 5}, actor));
  // A real upgrade must preserve the synthetic old-format receipt, including its original seconds and missing reviewer.
  await db.prepare(`INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,
    transaction_digest,verification_digest,amount_micros,received_at,verified_at)
    VALUES('legacy-receipt',?,'legacy-order','alipay',?,?,?,10000,1600000000,1600000001)`)
    .bind(legacyOwner.userId, "1".repeat(64), createHash("sha256").update("legacy-tx").digest("hex"), "3".repeat(64)).run();
  await applyFixtureMigrations(db);
  await db.batch([
    db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)").bind(reviewer.userId),
    db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_adjust) VALUES(?,'admin',1)").bind(plainAdmin.userId),
  ]);
  const money = { currency: "CNY", minorUnits: 1 };
  const input = (key, provider = "wechat_pay") => ({ provider, amount: money, idempotencyKey: key });
  const confirmed = (order, tx) => ({ status: "confirmed", orderId: order.id, transactionReference: tx });
  function statement(order, tx, overrides = {}) {
    return { source: "receiving_account_statement", direction: "credit", state: "settled", provider: order.provider,
      matchedOrderId: order.id, receivedAmount: order.amount, transactionReference: tx, receivedAt: new Date().toISOString(),
      receivingAccountDigest: "e".repeat(64), verificationDigest: randomBytes(32).toString("hex"), ...overrides };
  }
  const count = async (table, userId) => (await db.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id=?`)
    .bind(userId).first("n"));

  await t.test("upgrading 0053 preserves the original receipt, posting and order attribution", async () => {
    assert.deepEqual(await readWalletOrder(db, legacyOwner, "legacy-order"),
      { id: "legacy-order", provider: "alipay", amount: money, reviewStatus: "confirmed" });
    assert.equal(await readWalletOrder(db, bob, "legacy-order"), null);
    assert.equal(await db.prepare("SELECT created_at FROM ds_wallet_order_history WHERE id='legacy-order'").first("created_at"), 1_600_000_000_000);
    assert.equal(await db.prepare("SELECT received_at FROM ds_wallet_funding_receipts WHERE id='legacy-receipt'").first("received_at"), 1_600_000_000);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_order_reviews").first("n"), 0);
    assert.equal(await count("ds_wallet_postings", legacyOwner.userId), 1);
    const duplicate = await createWalletOrder(db, bob, input("legacy-duplicate", "alipay"));
    assert.equal(await reviewWalletOrder(db, reviewer, confirmed(duplicate, "legacy-tx"), async () =>
      statement(duplicate, "legacy-tx", { receivingAccountDigest: "1".repeat(64) })), null);
    assert.equal(await count("ds_wallet_postings", bob.userId), 0);
  });

  await t.test("concurrent order retries share one server ID and compare immutable terms", async () => {
    const orders = await Promise.all(Array.from({length: 8}, () => createWalletOrder(db, alice, input("repeat"))));
    assert.equal(orders[0].reviewStatus, "pending_review");
    assert.ok(orders.every(order => order.id === orders[0].id));
    assert.equal(await createWalletOrder(db, alice, input("repeat", "alipay")), null);
    assert.equal(await createWalletOrder(db, alice, { ...input("repeat"), amount: { ...money, minorUnits: 2 } }), null);
    for (const amount of [{ ...money, minorUnits: 0 }, { ...money, minorUnits: 1.5 }, { ...money, minorUnits: 100_000_000_001 },
      { ...money, currency: "USD" }]) assert.equal(await createWalletOrder(db, alice, { ...input("invalid"), amount }), null);
    assert.equal(await createWalletOrder(db, { userId: alice.userId, tokenDigest: bob.tokenDigest }, input("forged")), null);
    assert.equal(await createWalletOrder(db, alice, input("bad", "card")), null);
    assert.equal(await readWalletOrder(db, bob, orders[0].id), null);
    assert.equal(await count("ds_wallet_orders", alice.userId), 1);
    assert.equal(await count("ds_wallet_postings", alice.userId), 0);
  });
  const order = await createWalletOrder(db, alice, input("repeat"));
  const tx = "test-credit-1", request = confirmed(order, tx), credit = statement(order, tx);
  await t.test("only independently matched settled incoming funds with a current reconcile permission can credit the owner", async () => {
    for (const who of [alice, bob, plainAdmin, { userId: reviewer.userId, tokenDigest: bob.tokenDigest }]) {
      assert.equal(await reviewWalletOrder(db, who, request, () => assert.fail("Unauthorized lookup")), null);
    }
    assert.equal(await reviewWalletOrder(db, reviewer, { ...request, receipt: credit }), null);
    for (const changed of [null, { source: "user_screenshot" }, { state: "pending" }, { direction: "debit" },
      { provider: "alipay" }, { matchedOrderId: "different" }, { receivedAmount: { ...money, minorUnits: 2 } },
      { transactionReference: "different" }, { receivedAt: "2000-01-01T00:00:00Z" }, { verificationDigest: "unverified" }]) {
      assert.equal(await reviewWalletOrder(db, reviewer, request, async () => changed && { ...credit, ...changed }), null);
    }
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=0 WHERE user_id=?").bind(reviewer.userId).run();
    assert.equal(await reviewWalletOrder(db, reviewer, request, () => assert.fail("Revoked permission")), null);
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=1 WHERE user_id=?").bind(reviewer.userId).run();
    assert.equal(await reviewWalletOrder(db, reviewer, request, async () => {
      await db.prepare("UPDATE ds_access_roles SET billing_reconcile=0 WHERE user_id=?").bind(reviewer.userId).run();
      return credit;
    }), null, "Revocation during the statement lookup fences the financial write");
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=1 WHERE user_id=?").bind(reviewer.userId).run();
    assert.equal(await count("ds_wallet_funding_receipts", alice.userId), 0);
    assert.equal(await count("ds_wallet_postings", alice.userId), 0);
    assert.equal((await readWalletOrder(db, alice, order.id)).reviewStatus, "pending_review");
  });

  await t.test("eight simultaneous confirmations produce one review, one cash receipt and one CNY prepaid liability credit", async () => {
    const decisions = await Promise.all(Array.from({length: 8}, () => reviewWalletOrder(db, reviewer, request, async () => credit)));
    assert.deepEqual(decisions[0], { orderId: order.id, reviewerUserId: reviewer.userId, status: "confirmed", reviewedAt: decisions[0].reviewedAt });
    assert.ok(decisions.every(decision => decision.reviewedAt === decisions[0].reviewedAt));
    assert.equal((await readWalletOrder(db, alice, order.id)).reviewStatus, "confirmed");
    assert.equal((await createWalletOrder(db, alice, input("repeat"))).reviewStatus, "confirmed");
    assert.equal(await count("ds_wallet_postings", alice.userId), 1);
    assert.deepEqual(await reviewWalletOrder(db, reviewer, request, () => assert.fail("Already credited")), decisions[0]);
    assert.deepEqual(await reviewWalletOrder(db, reviewer, request), decisions[0]);
    assert.equal(await reviewWalletOrder(db, reviewer, { ...request, amount: { ...money, minorUnits: 2 } }), null);
    assert.equal(await reviewWalletOrder(db, reviewer, confirmed(order, "changed-tx"), () => assert.fail("Already reviewed")), null);
    assert.deepEqual(await db.prepare(`SELECT p.debit_account,p.credit_account,p.amount_micros FROM ds_wallet_postings p
      JOIN ds_wallet_funding_receipts r ON r.id=p.funding_receipt_id WHERE r.order_id=?`).bind(order.id).first(),
      { debit_account: "cash", credit_account: "prepaid_liability", amount_micros: 10000 });
    assert.equal(await reviewWalletOrder(db, reviewer, { orderId: order.id, status: "rejected", reason: "different" }), null);
    const forged = await createWalletOrder(db, bob, input("repeat"));
    const replay = confirmed(forged, tx);
    assert.equal(await reviewWalletOrder(db, reviewer, replay, async () => statement(forged, tx)), null);
    const diffTx = confirmed(forged, "another-ref");
    assert.equal(await reviewWalletOrder(db, reviewer, diffTx, async () => ({
      ...statement(forged, diffTx.transactionReference), verificationDigest: credit.verificationDigest,
    })), null);
    assert.equal(await count("ds_wallet_postings", bob.userId), 0);
    assert.equal((await readWalletOrder(db, bob, forged.id)).reviewStatus, "pending_review");
    const rejected = { orderId: forged.id, status: "rejected", reason: "Unmatched receiving statement" };
    assert.deepEqual(await reviewWalletOrder(db, reviewer, rejected), await reviewWalletOrder(db, reviewer, rejected));
    assert.equal((await readWalletOrder(db, bob, forged.id)).reviewStatus, "rejected");
    assert.equal(await reviewWalletOrder(db, reviewer, diffTx, async () => statement(forged, diffTx.transactionReference)), null);
  });

  await t.test("concurrent distinct orders competing for the same statement cannot both credit; failed postings roll back reviews", async () => {
    const [a,b] = await Promise.all([createWalletOrder(db, alice, input("race","alipay")), createWalletOrder(db, bob, input("race","alipay"))]);
    const raceTx = "both-claim", aProof = statement(a, raceTx), bProof = { ...aProof, matchedOrderId: b.id };
    const decisions = await Promise.all([reviewWalletOrder(db, reviewer, confirmed(a, raceTx), async () => aProof),
      reviewWalletOrder(db, reviewer, confirmed(b, raceTx), async () => bProof)]);
    assert.equal(decisions.filter(Boolean).length, 1);
    const pending = decisions[0] ? b : a, payer = decisions[0] ? bob : alice;
    const entryCount = await count("ds_wallet_postings", payer.userId);
    await db.prepare("CREATE TRIGGER synthetic_fail_posting BEFORE INSERT ON ds_wallet_postings BEGIN SELECT RAISE(ABORT,'INJECTED_POSTING_FAILURE'); END").run();
    await assert.rejects(reviewWalletOrder(db, reviewer, confirmed(pending, "different"), async () => statement(pending, "different")), /INJECTED_POSTING_FAILURE/u);
    await db.prepare("DROP TRIGGER synthetic_fail_posting").run();
    assert.equal((await readWalletOrder(db, payer, pending.id)).reviewStatus, "pending_review");
    assert.equal(await count("ds_wallet_postings", payer.userId), entryCount);
  });

  await t.test("review and receipt cannot be replaced, modified or inserted without a receiving record", async () => {
    await assert.rejects(db.prepare("INSERT OR REPLACE INTO ds_wallet_funding_receipts SELECT * FROM ds_wallet_funding_receipts WHERE id='legacy-receipt'")
      .run(), /DS_WALLET_RECEIPT_REPLAY/u);
    await assert.rejects(db.prepare("INSERT OR REPLACE INTO ds_wallet_order_reviews SELECT * FROM ds_wallet_order_reviews WHERE order_id=?")
      .bind(order.id).run(), /DS_WALLET_ORDER_REVIEWED/u);
    await assert.rejects(db.prepare("UPDATE ds_wallet_order_reviews SET reviewer_user_id=? WHERE order_id=?")
      .bind(bob.userId, order.id).run(), /DS_WALLET_REVIEW_IMMUTABLE/u);
    await assert.rejects(db.prepare("DELETE FROM ds_wallet_orders WHERE id=?").bind(order.id).run(), /DS_WALLET_ORDER_IMMUTABLE/u);
    await assert.rejects(db.prepare(`INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,
      transaction_digest,verification_digest,amount_micros,received_at,verified_at) VALUES('orphan',?,'missing','alipay',?,?,?,10000,1,1)`)
      .bind(bob.userId, "1".repeat(64), "4".repeat(64), "5".repeat(64)).run(), /DS_WALLET_RECEIPT_REVIEW_REQUIRED/u);
  });

  await t.test("self-review, privileged targets and a deleted owner are blocked, while the payment trail survives", async () => {
    for (const target of [reviewer, plainAdmin]) {
      const privileged = await createWalletOrder(db, target, input("privileged"));
      assert.equal(await reviewWalletOrder(db, reviewer, confirmed(privileged, "self"), () => assert.fail("Privileged target lookup")), null);
      assert.equal(await reviewWalletOrder(db, reviewer, { orderId: privileged.id, status: "rejected", reason: "internal" }), null);
    }
    const pending = await createWalletOrder(db, alice, input("later-order"));
    const postedCount = await count("ds_wallet_postings", alice.userId);
    const receiptCount = await count("ds_wallet_funding_receipts", alice.userId);
    assert.equal(await reviewWalletOrder(db, reviewer, confirmed(pending, "during-deletion"), async () => {
      await db.prepare(`INSERT INTO ds_admin_events(id,actor_user_id,actor_role,user_id,action)
        VALUES(?,?,'admin',?,'delete')`).bind(randomUUID(), plainAdmin.userId, alice.userId).run();
      return statement(pending, "during-deletion");
    }), null);
    assert.equal(await readWalletOrder(db, alice, order.id), null);
    assert.equal(await createWalletOrder(db, alice, input("deleted-user")), null);
    assert.equal(await reviewWalletOrder(db, reviewer, request, () => assert.fail("Deleted target lookup")), null);
    assert.equal(await count("ds_wallet_postings", alice.userId), postedCount);
    assert.equal(await count("ds_wallet_funding_receipts", alice.userId), receiptCount);
  });

  await t.test("a pending native account needs DS qualification for a new order, but later qualification loss preserves its financial claim", async () => {
    const payer = await actor("pending"), finance = await actor("pending");
    await db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)").bind(finance.userId).run();
    const attempt = input("pending");
    assert.equal(await createWalletOrder(db, payer, attempt), null);
    const email = payer.userId + "@example.test";
    await db.batch([
      db.prepare("UPDATE users SET verified_email=?,email_verified_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
        .bind(email, payer.userId),
      db.prepare("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)")
        .bind(email, randomBytes(32).toString("base64url"), payer.userId, payer.userId),
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,'ds-terms-2026-11-v1')")
        .bind(payer.userId),
    ]);
    const issued = await createWalletOrder(db, payer, attempt);
    assert.equal(issued.reviewStatus, "pending_review");
    await db.prepare("UPDATE ds_age_attestation SET revoked_at=unixepoch() WHERE user_id=?").bind(payer.userId).run();
    assert.equal(await createWalletOrder(db, payer, input("after-revocation")), null);
    assert.deepEqual(await readWalletOrder(db, payer, issued.id), issued);
    const posted = await reviewWalletOrder(db, finance, confirmed(issued, "pending-receipt"), async () => statement(issued, "pending-receipt"));
    assert.equal(posted.reviewerUserId, finance.userId);
    assert.equal((await readWalletOrder(db, payer, issued.id)).reviewStatus, "confirmed");
    assert.equal(await count("ds_wallet_postings", payer.userId), 1);
  });
  await t.test("a confirmed ¥888 order atomically records one payment and one opt-in ¥112 promotional gift", async () => {
    const payer = await actor();
    const promotion = "fixed_888_recharge_bonus";
    const orderInput = { ...input("promo-order"), amount: { currency: "CNY", minorUnits: 88_800 } };
    assert.equal(await createWalletOrder(db, payer, input("invalid-promo"), promotion), null);
    const order = await createWalletOrder(db, payer, orderInput, promotion);
    assert.equal((await createWalletOrder(db, payer, orderInput, promotion)).id, order.id);
    assert.equal(await createWalletOrder(db, payer, orderInput), null);
    assert.equal(await count("ds_wallet_postings", payer.userId), 0);
    const tx = "promotional-order-credit";
    const proof = statement(order, tx);
    assert.equal(await reviewWalletOrder(db, reviewer, confirmed(order, tx), async () =>
      ({ ...proof, source: "user_screenshot" })), null);
    assert.equal(await count("ds_wallet_postings", payer.userId), 0);
    const results = await Promise.all(Array.from({ length: 5 }, () => reviewWalletOrder(db, reviewer, confirmed(order, tx),
      async () => proof)));
    assert.ok(results.every(item => item?.status === "confirmed" && item.reviewedAt === results[0].reviewedAt));
    assert.equal(await count("ds_wallet_funding_receipts", payer.userId), 1);
    assert.deepEqual((await db.prepare("SELECT kind,debit_account,amount_micros,gift_micros,gift_order_id FROM ds_wallet_postings"
      + " WHERE user_id=? ORDER BY gift_micros").bind(payer.userId).all()).results, [
      { kind: "funding", debit_account: "cash", amount_micros: 888_000_000, gift_micros: 0, gift_order_id: null },
      { kind: "adjustment", debit_account: "wallet_adjustments", amount_micros: 112_000_000,
        gift_micros: 112_000_000, gift_order_id: order.id },
    ]);
    assert.deepEqual(await db.prepare("SELECT paid_micros,gift_micros FROM ds_wallet_split_balances WHERE owner_id=?")
      .bind(payer.userId).first(), { paid_micros: 888_000_000, gift_micros: 112_000_000 });
  });
});
