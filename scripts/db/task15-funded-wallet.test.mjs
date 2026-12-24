import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { projectMigrations } from "./local.mjs";
import { migrationNames } from "./migrations.mjs";
import { syntheticWalletFunding } from "./task27/funding-fixture.mjs";

const { outputFiles } = await build({
  stdin: { contents: `export * from "./server/ds-wallet/store"; export * from "./server/ds-wallet/orders"; export * from "./server/ds-wallet/tool-port";
    export * from "./server/ds-wallet/chat"; export * from "./server/ds-pricing/deepseek"; export * from "./server/ds-pricing/store";
    export * from "./server/ds-tools/charging"; export { readUsageReceipts } from "./server/ds-tools/receipts";`,
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts" },
  bundle: true, format: "esm", platform: "neutral", write: false,
});
const m = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
const currency = { code: "CNY", minorUnitExponent: 2 };
const cash = micros => ({ currency, minorUnits: { numerator: String(micros), denominator: "10000" } });
const digest = value => value.repeat(64);

test("isolated D1 wallet preserves real-money invariants without any real receipt or supplier request", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() },
    script: 'export default { fetch() { return new Response(null, {status: 404}); } };',
    outboundService() { throw Error("Wallet acceptance never calls an external payment or supplier endpoint"); },
  }));
  t.after(() => app.dispose());
  const db = await app.getD1Database("DB");
  for (const name of await migrationNames(projectMigrations)) {
    const sql = await readFile(join(projectMigrations, name), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  async function actor() {
    const userId = randomUUID(), tokenDigest = randomBytes(32).toString("base64url");
    const issuer = "https://identity.example.test";
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
        + " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)").bind(tokenDigest, userId, issuer, userId, randomBytes(32).toString("base64url")),
    ]);
    return { userId, tokenDigest };
  }
  const [alice, bob, carol] = await Promise.all([actor(), actor(), actor()]);
  const view = async (owner, balance, held) => assert.deepEqual(await m.readFundedWallet(db, owner), {
    currency: "CNY", balanceMicros: String(balance), reservedMicros: String(held), availableMicros: String(balance - held),
  });
  const quote = (usageEventId, micros, activity = "chat") => ({
    activity, usageEventId, operationKey: activity + ":" + usageEventId, quoteDigest: digest("a"), maximum: cash(micros),
    expiresAt: Date.now() + 90_000, priceVersionIds: ["synthetic-reviewed-version"],
  });
  const funding = await syntheticWalletFunding(db, m);
  const generation = (owner, usageEventId) => db.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,"
    + " model_revision,credential_revision,purpose,started_at,lease_until)"
    + " VALUES(?,?,'deepseek-fixture','deepseek',1,1,'chat',unixepoch(),unixepoch()+600)").bind(usageEventId, owner.userId).run();
  const objectScope = (owner, usageEventId, activity, reservationId) => ({ accountId: owner.userId, usageEventId, activity, reservationId });
  const walletRow = (usageEventId, activity = "chat") => db.prepare("SELECT * FROM ds_wallet_holds WHERE activity=? AND usage_event_id=?")
    .bind(activity, usageEventId).first();
  const toolEvent = (owner, usageEventId) => db.prepare("INSERT INTO ds_tool_charge_events(id,account_id,operation_key,operation,request_digest,state,"
    + " authorization_id,quote_json,created_at,deadline_at,updated_at)"
    + " VALUES(?,?,?,'search',?,'reserving','fixture-auth','{}',?,?,?)")
    .bind(usageEventId, owner.userId, "tool:" + usageEventId, digest("d"), Date.now(), Date.now() + 90_000, Date.now()).run();

  await t.test("unfunded users stay zero and balance provenance cannot be forged by an orphan or replayed posting", async () => {
    assert.equal(await m.walletSchemaReady(db), true);
    await view(alice, 0, 0);
    await view(bob, 0, 0);
    assert.deepEqual(await m.reserveFundedUsage(db, alice, quote("unfunded", 1)), { status: "balance_insufficient" });
    assert.equal(await m.readFundedWallet(db, { ...alice, tokenDigest: bob.tokenDigest }), null);
    const price = { ...cash(100), currency: { code: "USD", minorUnitExponent: 2 } };
    assert.equal(m.fundedAmountMicros(price), null);
    assert.deepEqual(await m.reserveFundedUsage(db, alice, { ...quote("usd-without-fx", 100), maximum: price }),
      { status: "authorization_required" });
    assert.equal(m.fundedAmountMicros({ currency, minorUnits: { numerator: "1", denominator: "20000" } }), 1);
    await assert.rejects(() => db.prepare("INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,"
      + "amount_micros,funding_receipt_id,evidence_digest,created_at)"
      + " VALUES('misplaced-credit',?,'funding','cash','prepaid_liability',10000,'no-proof',?,1)")
      .bind(alice.userId, digest("f")).run(), /DS_WALLET_FUNDING_PROOF/u);
    // Independently reconciled receipt shape exercised only in the isolated fixture.
    assert.ok(await funding(alice, "b", 3, "wechat_pay"));
    assert.equal(await funding(bob, "b", 3, "wechat_pay"), null);
    await assert.rejects(() => db.prepare("UPDATE ds_wallet_funding_receipts SET amount_micros=90000").run(), /DS_WALLET_FUNDING_IMMUTABLE/u);
    await assert.rejects(() => db.prepare("DELETE FROM ds_wallet_postings").run(), /DS_WALLET_POSTING_IMMUTABLE/u);
    await view(alice, 30_000, 0);
    await view(bob, 0, 0);
  });

  await t.test("concurrent holds serialize, only one provider claim is valid, and exact settlement is immutable and idempotent", async () => {
    const quotes = ["race-chat-1", "race-chat-2", "race-chat-3"].map(id => quote(id, 20_000));
    const holds = await Promise.all(quotes.map(input => m.reserveFundedUsage(db, alice, input)));
    assert.equal(holds.filter(item => item.status === "reserved").length, 1);
    assert.equal(holds.filter(item => item.status === "balance_insufficient").length, 2);
    const index = holds.findIndex(item => item.status === "reserved");
    const item = quotes[index], usageEventId = item.usageEventId, id = holds[index].reservation.id;
    const scope = objectScope(alice, usageEventId, "chat", id);
    await view(alice, 30_000, 20_000);
    assert.deepEqual(await m.reserveFundedUsage(db, alice, item), holds[index]);
    assert.deepEqual(await m.reserveFundedUsage(db, alice, { ...item, maximum: cash(20_001) }), { status: "idempotency_conflict" });
    assert.equal(await m.claimFundedDispatch(db, alice, scope), false, "Require real pending generation attribution");
    await generation(alice, usageEventId);
    assert.equal(await m.claimFundedDispatch(db, bob, scope), false);
    assert.deepEqual((await Promise.all([m.claimFundedDispatch(db, alice, scope), m.claimFundedDispatch(db, alice, scope)]))
      .sort(), [false, true]);
    assert.equal(await m.releaseFundedUsage(db, { ...scope, proof: "not_dispatched" }), false);
    assert.equal(await m.retainFundedUsage(db, scope), true);
    assert.equal((await walletRow(usageEventId)).state, "unknown");
    assert.deepEqual(await m.reserveFundedUsage(db, alice, quote("cannot-reuse-unknown-hold", 11_000)), { status: "balance_insufficient" });
    const proof = { ...scope, actual: cash(7_100), evidenceDigest: digest("c") };
    assert.equal(await m.settleFundedUsage(db, { ...proof, accountId: bob.userId }), null);
    assert.equal(await m.settleFundedUsage(db, { ...proof, actual: cash(20_001) }), null);
    // Settlement of already incurred usage remains valid after the browser session closes.
    await db.prepare("UPDATE ds_sessions SET revoked_at=unixepoch() WHERE token_digest=?").bind(alice.tokenDigest).run();
    const [paid, replay] = await Promise.all([m.settleFundedUsage(db, proof), m.settleFundedUsage(db, proof)]);
    assert.deepEqual(paid, { id: "usage:" + id, chargedMicros: "7100" });
    assert.deepEqual(replay, paid);
    assert.equal(await m.settleFundedUsage(db, { ...proof, evidenceDigest: digest("b") }), null);
    assert.equal((await walletRow(usageEventId)).state, "settled");
    await assert.rejects(() => db.prepare("INSERT OR REPLACE INTO ds_wallet_holds("
      + "id,user_id,activity,usage_event_id,operation_key,quote_digest,quote_json,maximum_micros,created_at,expires_at)"
      + " VALUES(?,?,'chat','replacement','chat:replacement',?,'{}',1,1,2)")
      .bind(id, alice.userId, digest("e")).run(), /DS_WALLET_HOLD_IMMUTABLE/u);
    await assert.rejects(() => db.prepare("INSERT OR REPLACE INTO ds_wallet_postings("
      + "id,user_id,kind,debit_account,credit_account,amount_micros,hold_id,evidence_digest,created_at)"
      + " VALUES(?,?,'usage','prepaid_liability','usage_revenue',0,?, ?, 10)")
      .bind(paid.id, alice.userId, id, digest("c")).run(), /DS_WALLET_POSTING_IMMUTABLE/u);
    const posted = await db.prepare("SELECT debit_account,credit_account,amount_micros FROM ds_wallet_postings WHERE hold_id=?").bind(id).first();
    assert.deepEqual(posted, { debit_account: "prepaid_liability", credit_account: "usage_revenue", amount_micros: 7100 });
    assert.equal(await m.readFundedWallet(db, alice), null);
  });

  await t.test("the tool adapter releases a confirmed unclaimed hold and records measured usage once", async () => {
    assert.ok(await funding(carol, "4", 5, "wechat_pay"));
    const wallet = m.createFundedToolWallet(db, carol);
    const price = { validUntil: Date.now() + 60_000, maximumSale: cash(10_000), meters: [{ quote: { versionId: "fixture-tool-tariff" } }] };
    const admission = id => ({ accountId: carol.userId, usageEventId: id, operation: "search", authorizationId: "fixture-auth",
      authorizationExpiresAt: price.validUntil, idempotencyKey: id + ":reserve", price });
    const state = (id, value, walletReservation, reason = null, usage = null) => db.prepare("UPDATE ds_tool_charge_events SET"
      + " state=?,reservation_id=?,reservation_expires_at=?,reason=?,measured_json=? WHERE id=?")
      .bind(value, walletReservation, price.validUntil, reason, usage ? JSON.stringify(usage) : null, id).run();
    const reserveTool = async id => {
      await toolEvent(carol, id);
      const held = await wallet.reserve(admission(id));
      assert.equal(held.status, "reserved");
      await state(id, "reserved", held.reservation.id);
      assert.equal(await wallet.verifyReservation({ ...admission(id), reservationId: held.reservation.id }), true);
      return { ...admission(id), reservationId: held.reservation.id };
    };
    const unclaimed = await reserveTool("tool-aborted-before-network");
    assert.equal(await wallet.claimDispatch(unclaimed), false);
    await state(unclaimed.usageEventId, "dispatched", unclaimed.reservationId);
    await view(carol, 50_000, 10_000);
    await state(unclaimed.usageEventId, "release_pending", unclaimed.reservationId, "authorization_required");
    const release = { ...unclaimed, reserveIdempotencyKey: unclaimed.idempotencyKey, idempotencyKey: unclaimed.usageEventId + ":release" };
    await wallet.release(release);
    await wallet.release(release);
    await view(carol, 50_000, 0);

    const paid = await reserveTool("tool-known-usage");
    await state(paid.usageEventId, "dispatched", paid.reservationId);
    assert.equal(await wallet.claimDispatch(paid), true);
    assert.equal(await wallet.claimDispatch(paid), false);
    assert.equal(await wallet.retainDispatch(paid), true);
    const usage = { sale: cash(3_500), supplierCost: { status: "unconfirmed", supplierRequestId: "fixture-upstream" }, meters: [] };
    const debit = { ...paid, usage, idempotencyKey: paid.usageEventId + ":settle" };
    assert.equal(await wallet.settle(debit), null, "Supplier outcome is not authoritative without stored metering");
    await state(paid.usageEventId, "settlement_pending", paid.reservationId, "settlement_pending", usage);
    assert.equal(await wallet.settle({ ...debit, usage: { ...usage, sale: cash(3_500_000) } }), null);
    const units = await wallet.settle(debit);
    assert.deepEqual(await wallet.settle(debit), units);
    assert.equal(units.chargedMicros, "3500");
    await view(carol, 46_500, 0);

    const noCharge = await reserveTool("tool-known-no-charge");
    await state(noCharge.usageEventId, "dispatched", noCharge.reservationId);
    assert.equal(await wallet.claimDispatch(noCharge), true);
    await state(noCharge.usageEventId, "release_pending", noCharge.reservationId, "supplier_no_charge");
    await wallet.release({ ...noCharge, reserveIdempotencyKey: noCharge.idempotencyKey, idempotencyKey: noCharge.usageEventId + ":release" });
    assert.equal((await walletRow(noCharge.usageEventId, "tool")).release_proof, "supplier_no_charge");
    await view(carol, 46_500, 0);
  });

  await t.test("verified CNY quotes charge the payer separately for tool and final-model usage", async () => {
    const payer = await actor();
    const at = Date.now(), expiresAt = at + 60_000;
    const search = m.deepSeekToolMeter("search");
    const price = (meter, units, cents) => ({ meter, rates: [{ id: "fixture-rate", basis: "list", priceForUnits: units,
      priceMinorUnits: { numerator: String(cents), denominator: "1" } }] });
    await m.publishPriceObservation(db, { dayStart: m.beijingPricingDay(at), checkedAt: at, snapshotSha256: digest("1"), state: "verified",
      tariffs: [price(search, "1000", 100),
        ...m.deepSeekChatMeters.map((name, index) => price(m.deepSeekChatPriceMeter("deepseek-flash", name), "1000000", 100 * (index + 1)))],
    });
    const caps = [{ meter: search, maxUnits: "1" }];
    const tool = key => ({ accountId: payer.userId, inputDigest: digest("a"), operation: "search", key });
    let maximumSaleMicros = 1800, vendorDispatches = 0;
    const runtime = m.createAccountFundedToolRuntime(db, payer, async () => ({ id: "fixture-consent", expiresAt, maximumSaleMicros }));
    const supplier = async () => {
      vendorDispatches++;
      return { status: "measured", value: "synthetic", usage: [{ meter: search, units: "1" }],
        supplierCost: { status: "unconfirmed", supplierRequestId: "fixture-search-id" } };
    };
    assert.deepEqual(await m.runMeteredTool(db, tool("over-consent"), runtime, caps, supplier),
      { status: "blocked", reason: "budget_insufficient" });
    maximumSaleMicros = 2_000;
    assert.deepEqual(await m.runMeteredTool(db, tool("unfunded-search"), runtime, caps, supplier),
      { status: "blocked", reason: "balance_insufficient" });
    assert.equal(vendorDispatches, 0);
    assert.ok(await funding(payer, "9", 3, "wechat_pay"));
    const searchResult = await m.runMeteredTool(db, tool("funded-search"), runtime, caps, supplier);
    assert.equal(searchResult.status, "complete");
    assert.equal((await m.runMeteredTool(db, tool("funded-search"), runtime, caps, supplier)).status, "duplicate");
    assert.equal(vendorDispatches, 1);
    await view(payer, 28_000, 0);

    const requestId = "fixture-paid-final-chat";
    await generation(payer, requestId);
    const input = { requestId, provider: "deepseek", model: "deepseek-flash", maxInput: 100, maxOutput: 100,
      approvedMaximumMicros: 1_000, expiresAt };
    assert.equal((await m.reserveFundedChat(db, payer, { ...input, provider: "openai" })).status, "price_unverified");
    const held = await m.reserveFundedChat(db, payer, input);
    assert.equal(held.status, "reserved");
    await view(payer, 28_000, 1_000);
    const reference = objectScope(payer, requestId, "chat", held.reservation.id);
    assert.equal(await m.claimFundedDispatch(db, payer, reference), false, "Do not spend on a different or unclaimed model");
    await db.prepare("UPDATE ds_generation_events SET external_model_id='deepseek-flash',attempts=1 WHERE id=?").bind(requestId).run();
    assert.equal(await m.claimFundedDispatch(db, payer, reference), true);
    assert.equal(await m.claimFundedDispatch(db, payer, reference), false);
    await db.prepare("UPDATE ds_generation_events SET outcome='canceled',finished_at=unixepoch(),upstream_id='fixture-final-id',"
      + "input_tokens=10,cached_input_tokens=4,output_tokens=8,thinking_tokens=2 WHERE id=?").bind(requestId).run();
    const paid = await m.settleFundedChat(db, reference);
    assert.deepEqual(await m.settleFundedChat(db, reference), paid);
    assert.equal(paid.chargedMicros, "80", "Reasoning tokens are included in output");
    await view(payer, 27_920, 0);

    const receipts = await m.readUsageReceipts(db, payer);
    const charged = receipts.records.filter(item => item.billing.state === "wallet_settled");
    assert.deepEqual(charged.map(item => [item.activity, item.billing.chargedAmount.minorUnits]).sort(),
      [["chat", { numerator: "80", denominator: "10000" }], ["search", { numerator: "2000", denominator: "10000" }]]);
    assert.equal((await m.readUsageReceipts(db, bob)).records.some(item => item.billing.state === "wallet_settled"), false);
  });
});
