import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "../db/task27/schema.mjs";
import { syntheticFxDocument } from "./ds-price-catalog-fixtures.mjs";

const { outputFiles } = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: `
    export * from "./server/ds-wallet/supplier-quote";
    export * from "./server/ds-wallet/supplier-call";
    export * from "./server/ds-wallet/orders";
    export { postWalletCorrection } from "./server/ds-wallet/ledger";
    export * from "./server/ds-wallet/store";
    export * from "./server/ds-wallet/spending";
    export * from "./server/ds-wallet/admin-reconciliation";
    export * from "./server/ds-wallet/audit";
    export { readCallReceipts, readUsageReceipts } from "./server/ds-tools/receipts";
    export * from "./server/ds-pricing/authorities";
    export * from "./server/ds-pricing/fx";
    export * from "./server/ds-pricing/store";
    export { readPublicPriceCatalog } from "./server/ds-pricing/routes";
    export * from "./server/ds-usage/calls";
    export * from "./server/ds-usage/model-usage";
  ` },
  bundle: true, format: "esm", platform: "neutral", write: false,
});
const rt = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const digest = value => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const tariff = (meter, priceForUnits) => ({
  meter, rates: [{ id: "fixture-list", basis: "list", priceForUnits, priceMinorUnits: { numerator: "100", denominator: "1" } }],
});
const search = rt.publicScopes.find(({ meter }) => meter.service === "standalone_search").meter;
const googleModel = "gemini-3.1-flash-lite";
const googleMeters = rt.publicScopes.filter(({ meter }) => meter.model === googleModel &&
  ["uncached_input", "output"].includes(meter.meter)).map(({ meter }) => meter);
const openAIModel = rt.publicScopes.find(({ meter }) => meter.provider === "openai" && meter.meter === "output").meter.model;
const openAIMeters = rt.publicScopes.filter(({ meter }) => meter.model === openAIModel &&
  ["uncached_input", "output"].includes(meter.meter)).map(({ meter }) => meter);

async function seedPriceBook(db, checkedAt) {
  const dayStart = rt.beijingPricingDay(checkedAt);
  const observation = { dayStart, checkedAt, state: "verified", snapshotSha256: digest("synthetic-review") };
  await rt.publishPriceObservation(db, { ...observation, tariffs: [tariff(search, "1000")] });
  for (const [provider, meters] of [["google", googleMeters], ["openai", openAIMeters]]) {
    const source = rt.catalogSources.find(item => item.id === provider+"_usd");
    await rt.publishPriceObservation(db, { ...observation, tariffs: meters.map(meter => tariff(meter, "1000000")) }, source);
  }
  const fixing = JSON.stringify(syntheticFxDocument(new Date(checkedAt).toISOString().slice(0, 10), "1.4", "0.2"));
  const fx = await rt.parseUsdCnyFx(fixing, checkedAt, digest(fixing));
  await db.prepare(`INSERT INTO ds_price_fx_checks(day_start_ms,checked_at_ms,state,source_url,snapshot_sha256,fx_json)
    VALUES(?,?,'verified',?,?,?)`).bind(dayStart, checkedAt, fx.sourceUrl, fx.snapshotSha256, JSON.stringify(fx)).run();
  return fx;
}

async function walletActor(db, userId) {
  const tokenDigest = token();
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
    db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES('https://aeris.example.invalid',?,?)")
      .bind(userId, userId),
    db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
      VALUES(?,?,'https://aeris.example.invalid',?,?,unixepoch(),unixepoch()+600)`).bind(tokenDigest, userId, userId, token()),
  ]);
  return { userId, tokenDigest };
}

async function fund(db, payer, staff) {
  const amount = { currency: "CNY", minorUnits: 100 };
  const order = await rt.createWalletOrder(db, payer, { provider: "alipay", amount, idempotencyKey: "synthetic-funding" });
  assert.ok(order);
  const transactionReference = "verified-isolated-bank-transfer";
  const credit = await rt.reviewWalletOrder(db, staff, { orderId: order.id, status: "confirmed", transactionReference },
    async (provider, reference) => ({
      source: "receiving_account_statement", state: "settled", direction: "credit", matchedOrderId: order.id,
      provider, transactionReference: reference, receivingAccountDigest: digest("isolated-receiver"),
      verificationDigest: digest("isolated-bank-proof"), receivedAmount: amount, receivedAt: new Date().toISOString(),
    }));
  assert.equal(credit?.status, "confirmed");
}

const authorization = (call, quote, id) => ({ purpose: "wallet_debit", id, accountId: call.accountId, callId: call.id,
  requestId: call.requestId, quoteDigest: quote.digest, quotedAt: quote.sale.quotedAt, expiresAt: Date.now()+60_000 });
const reservation = (call, receipt) => ({ accountId: call.accountId, usageEventId: call.id, reservationId: receipt.reservation.id });

test("Task 27 prices a physical wallet call with Task 25 evidence and Task 26 locks", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() }, script: "export default {fetch(){return new Response(null,{status:404})}}",
    outboundService() { throw new Error("Wallet acceptance uses only synthetic price, receipt and usage evidence"); },
  }));
  t.after(() => app.dispose());
  const db = await app.getD1Database("DB");
  await applyFixtureMigrations(db);
  const checkedAt = Date.now();
  const fx = await seedPriceBook(db, checkedAt);
  const payer = await walletActor(db, "wallet-call-payer");
  const scope = { id: "summary-1", requestId: "memory-job-1", sourceId: "memory-event-1",
    accountId: payer.userId, activity: "summarize", provider: "google", model: googleModel };
  const caps = googleMeters.map(meter => ({ meter, units: "10" }));
  assert.equal(await rt.quoteWalletSupplierCall(db, scope, caps, checkedAt-1), null);
  const quoted = await rt.quoteWalletSupplierCall(db, scope, caps, checkedAt);
  assert.ok(quoted);
  assert.equal(quoted.maximumMicros, "280");
  assert.ok(quoted.sale.lines.every(({ reference }) => reference.fxVersion === fx.id));
  const menu = (await rt.readPublicPriceCatalog(db, checkedAt)).rows.filter(row => row.model === googleModel);
  assert.ok(quoted.sale.lines.every(({ reference }) => menu.some(
    row => row.priceVersion === reference.priceVersion && row.fxVersion === reference.fxVersion)));
  assert.equal(await rt.quoteWalletSupplierCall(db, { ...scope, id: "legacy_source" }, caps, checkedAt), null);
  const changed = await rt.quoteWalletSupplierCall(db, { ...scope, requestId: "different-job" }, caps, checkedAt);
  assert.notEqual(quoted.digest, changed.digest);
  const approved = authorization(scope, quoted, "paid-consent-1");
  assert.deepEqual(await rt.reserveWalletSupplierCall(db, payer, scope, caps, { ...approved, purpose: "price_preview" }),
    { status: "authorization_required" });
  assert.deepEqual(await rt.reserveWalletSupplierCall(db, payer, scope, caps, { ...approved, quoteDigest: changed.digest }),
    { status: "authorization_required" });
  assert.deepEqual(await rt.reserveWalletSupplierCall(db, payer, scope, caps, approved), { status: "balance_insufficient" });
  assert.equal(rt.formatWalletDebitCeiling({ currency: { code: "CNY", minorUnitExponent: 2 },
    minorUnits: { numerator: "1", denominator: "20000" } }), "0.000001");
  const staff = await walletActor(db, "wallet-call-finance");
  const peer = await walletActor(db, "wallet-call-peer");
  await db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)").bind(staff.userId).run();
  await fund(db, payer, staff);

  await t.test("concurrent claim settles one hidden-task posting using precise CNY and preserves USD supplier cost", async () => {
    const attempts = await Promise.all(Array.from({ length: 8 }, () => rt.reserveWalletSupplierCall(db, payer, scope, caps, approved)));
    const [first] = attempts;
    assert.equal(first.status, "reserved");
    assert.ok(attempts.every(item => item.reservation.id === first.reservation.id));
    const replayScope = { ...scope, id: "summary-reused-consent" };
    const replayQuote = await rt.quoteWalletSupplierCall(db, replayScope, caps, checkedAt);
    assert.notEqual((await rt.reserveWalletSupplierCall(db, payer, replayScope, caps,
      authorization(replayScope, replayQuote, approved.id))).status, "reserved");
    const ref = reservation(scope, first);
    assert.equal(await rt.claimWalletSupplierCall(db, peer, ref), false);
    assert.deepEqual((await Promise.all([rt.claimWalletSupplierCall(db, payer, ref), rt.claimWalletSupplierCall(db, payer, ref)])).sort(),
      [false, true]);
    const pinned = await db.prepare("SELECT lines_json,maximum_json FROM ds_call_sales WHERE call_id=?").bind(scope.id).first();
    assert.deepEqual(JSON.parse(pinned.lines_json), quoted.sale.lines);
    assert.deepEqual(JSON.parse(pinned.maximum_json), quoted.sale.maximum);
    const rawUsage = { promptTokenCount: 2, candidatesTokenCount: 1, cachedContentTokenCount: 0, totalTokenCount: 3 };
    const usage = { status: "completed", requestId: "synthetic-usage-1", actualModel: googleModel, rawUsage,
      ...rt.normalizeModelUsage(scope.provider, rawUsage), supplierCost: { amount: "0.0000017", currency: "USD" } };
    assert.equal(await rt.finishWalletSupplierCall(db, { ...ref, accountId: peer.userId }, usage), null);
    const [posted, retried] = await Promise.all([
      rt.finishWalletSupplierCall(db, ref, usage), rt.finishWalletSupplierCall(db, ref, usage),
    ]);
    assert.deepEqual(posted, { id: "usage:"+ref.reservationId, chargedMicros: "42" });
    assert.deepEqual(retried, posted);
    assert.deepEqual(await rt.settleWalletSupplierCall(db, ref), posted);
    const booked = await db.prepare(`SELECT p.amount_micros,p.currency,p.exact_sale_json,c.cost_amount,c.currency AS supplier_currency,
      c.reservation_id,c.source_id FROM ds_wallet_postings p JOIN ds_supplier_calls c ON c.reservation_id=p.hold_id WHERE p.id=?`)
      .bind(posted.id).first();
    assert.deepEqual(booked, { amount_micros: 42, currency: "CNY",
      exact_sale_json: JSON.stringify({ currency: { code: "CNY", minorUnitExponent: 2 }, minorUnits: { numerator: "21", denominator: "5000" } }),
      cost_amount: "0.0000017", supplier_currency: "USD", reservation_id: ref.reservationId, source_id: scope.sourceId });
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_call_settlements WHERE posting_id=?").bind(posted.id).first("n"), 1);
    assert.deepEqual(await rt.readFundedWallet(db, payer), {
      currency: "CNY", balanceMicros: "999958", reservedMicros: "0", availableMicros: "999958",
    });
  });

  await t.test("a supplier pause between recording and the wallet claim denies transport", async () => {
    const call = { ...scope, id: "paused-between-writes", requestId: "paused-between-writes", sourceId: "paused-between-writes" };
    const quote = await rt.quoteWalletSupplierCall(db, call, caps);
    const held = await rt.reserveWalletSupplierCall(db, payer, call, caps, authorization(call, quote, "paused-authorization"));
    assert.equal(held.status, "reserved");
    const ref = reservation(call, held);
    await db.prepare("INSERT INTO ds_supplier_dispatch_policies(provider,enabled) VALUES('google',1)").run();
    try {
      const paused = {
        prepare: db.prepare.bind(db),
        async batch(writes) {
          const result = await db.batch(writes);
          assert.equal(await db.prepare("SELECT state FROM ds_wallet_holds WHERE id=?").bind(ref.reservationId).first("state"), "held");
          assert.equal(await db.prepare("SELECT status FROM ds_supplier_calls WHERE id=?").bind(call.id).first("status"), "dispatched");
          await db.prepare("UPDATE ds_supplier_dispatch_policies SET enabled=0 WHERE provider='google'").run();
          return result;
        },
      };
      assert.equal(await rt.claimWalletSupplierCall(paused, payer, ref), false);
      assert.equal(await rt.releaseWalletSupplierCall(db, ref, { proof: "not_dispatched" }), true);
      await rt.finishSupplierCall(db, call.id, { status: "canceled", incomplete: true, notDispatched: true });
      assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings WHERE hold_id=?").bind(ref.reservationId).first("n"), 0);
    } finally {
      await db.prepare("DELETE FROM ds_supplier_dispatch_policies WHERE provider='google'").run();
    }
  });

  await t.test("unverified sponsored history cannot be repriced or released as an unclaimed dispatch", async () => {
    const tool = { ...scope, id: "uncertain-search", activity: "search", provider: "deepseek", model: null };
    const toolCaps = [{ meter: search, units: "1" }];
    const quote = await rt.quoteWalletSupplierCall(db, tool, toolCaps);
    const legacy = { ...tool, id: "platform-call", funding: "platform_sponsored" };
    await rt.beginSupplierCall(db, legacy);
    const legacyQuote = await rt.quoteWalletSupplierCall(db, legacy, toolCaps);
    const blocked = await rt.reserveWalletSupplierCall(db, payer, legacy, toolCaps, authorization(legacy, legacyQuote, "bad-retroactive"));
    assert.notEqual(blocked.status, "reserved");

    const held = await rt.reserveWalletSupplierCall(db, payer, tool, toolCaps, authorization(tool, quote, "paid-consent-2"));
    const ref = reservation(tool, held);
    assert.equal(await rt.claimWalletSupplierCall(db, payer, ref), true);
    assert.equal(await rt.finishWalletSupplierCall(db, ref, { status: "completed", requestId: "incomplete-measurement",
      rawUsage: { http_status: 200 }, meters: [{ meter: "successful_requests", unit: "request", units: "1" }] }), null);
    assert.equal(await db.prepare("SELECT state FROM ds_wallet_holds WHERE id=?").bind(ref.reservationId).first("state"), "unknown");
    assert.equal(await rt.releaseWalletSupplierCall(db, ref, { proof: "not_dispatched" }), false);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings WHERE kind='usage'").first("n"), 1);
    assert.deepEqual(await rt.readFundedWallet(db, payer), {
      currency: "CNY", balanceMicros: "999958", reservedMicros: "2000", availableMicros: "997958",
    });
  });

  await t.test("a supplier response cannot post twice across two physical call records", async () => {
    const replay = { ...scope, id: "summary-duplicate-receipt", requestId: "memory-job-duplicate", sourceId: "memory-event-duplicate" };
    const quote = await rt.quoteWalletSupplierCall(db, replay, caps, checkedAt);
    const held = await rt.reserveWalletSupplierCall(db, payer, replay, caps, authorization(replay, quote, "paid-consent-3"));
    const ref = reservation(replay, held);
    assert.equal(await rt.claimWalletSupplierCall(db, payer, ref), true);
    const rawUsage = { promptTokenCount: 2, candidatesTokenCount: 1, cachedContentTokenCount: 0, totalTokenCount: 3 };
    assert.equal(await rt.finishWalletSupplierCall(db, ref, {
      status: "completed", requestId: "synthetic-usage-1", actualModel: googleModel,
      rawUsage, ...rt.normalizeModelUsage(replay.provider, rawUsage),
    }), null);
    assert.equal(await rt.releaseWalletSupplierCall(db, ref, {
      proof: "supplier_no_charge", evidenceDigest: digest("conflicts-with-positive-sale"),
    }), false);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_call_settlements").first("n"), 1);
  });

  await t.test("uncertain OpenAI tier or Gemini actual model and cache quantities keep their reservations", async () => {
    const geminiUsage = { promptTokenCount: 2, candidatesTokenCount: 1, cachedContentTokenCount: 0, totalTokenCount: 3 };
    const openAIUsage = { input_tokens: 2, output_tokens: 1, total_tokens: 3,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } };
    const samples = [
      { name: "wrong-gemini-model", provider: "google", model: googleModel, actualModel: "gemini-3.5-flash",
        meters: googleMeters, rawUsage: geminiUsage },
      { name: "gemini-cache-unknown", provider: "google", model: googleModel, actualModel: googleModel,
        meters: googleMeters, rawUsage: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } },
      { name: "gemini-terminal-uncached", provider: "google", model: googleModel, actualModel: googleModel,
        meters: googleMeters, terminalUsage: true, rawUsage: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } },
      { name: "openai-tier-unknown", provider: "openai", model: openAIModel, actualModel: openAIModel,
        meters: openAIMeters, rawUsage: openAIUsage },
      { name: "openai-tier-without-receipt", provider: "openai", model: openAIModel, actualModel: openAIModel,
        meters: openAIMeters, rawUsage: openAIUsage, standardTier: true },
      { name: "openai-verified-tier", provider: "openai", model: openAIModel, actualModel: openAIModel,
        meters: openAIMeters, rawUsage: openAIUsage, standardTier: true, serviceTier: "default" },
    ];
    for (const sample of samples) {
      const call = { ...scope, id: sample.name, requestId: "request-"+sample.name, sourceId: "source-"+sample.name,
        provider: sample.provider, model: sample.model, activity: "chat" };
      const limits = sample.meters.map(meter => ({ meter, units: "10" }));
      const quote = await rt.quoteWalletSupplierCall(db, call, limits, checkedAt);
      assert.ok(quote, sample.name);
      const held = await rt.reserveWalletSupplierCall(db, payer, call, limits, authorization(call, quote, "paid-"+sample.name));
      const ref = reservation(call, held);
      assert.equal(await rt.claimWalletSupplierCall(db, payer, ref), true);
      const measured = {
        status: "completed", requestId: "supplier-"+sample.name, actualModel: sample.actualModel,
        standardTier: sample.standardTier, serviceTier: sample.serviceTier, terminalUsage: sample.terminalUsage,
        rawUsage: sample.rawUsage, ...rt.normalizeModelUsage(sample.provider, sample.rawUsage),
      };
      const withoutDurableTier = sample.standardTier && !sample.serviceTier;
      if (withoutDurableTier) await rt.finishSupplierCall(db, call.id, measured);
      const posted = withoutDurableTier ? await rt.settleWalletSupplierCall(db, ref) : await rt.finishWalletSupplierCall(db, ref, measured);
      if (sample.terminalUsage) {
        assert.deepEqual(posted, { id: "usage:"+ref.reservationId, chargedMicros: "42" });
        assert.deepEqual(await rt.settleWalletSupplierCall(db, ref), posted);
        continue;
      }
      if (sample.serviceTier) {
        assert.deepEqual(posted, { id: "usage:"+ref.reservationId, chargedMicros: "42" });
        const proof = await db.prepare(`SELECT json_extract(evidence_json,'$.rawUsage.response_evidence.service_tier')
          AS tier FROM ds_wallet_call_settlements WHERE call_id=?`).bind(call.id).first("tier");
        assert.equal(proof, sample.serviceTier);
        continue;
      }
      assert.equal(posted, null, sample.name);
      assert.deepEqual(await db.prepare(`SELECT h.state AS hold,s.state AS sale,p.id AS posting FROM ds_wallet_holds h
        JOIN ds_call_sales s ON s.call_id=h.usage_event_id LEFT JOIN ds_wallet_postings p ON p.hold_id=h.id WHERE h.id=?`)
        .bind(ref.reservationId).first(), { hold: "unknown", sale: sample.standardTier ? "calculated" : "reconciliation_required", posting: null });
    }
  });

  await t.test("a prior free supplier receipt cannot be charged under a new request", async () => {
    const settledBefore = await db.prepare("SELECT count(*) AS n FROM ds_wallet_call_settlements").first("n");
    const original = { ...scope, id: "free-original", requestId: "free-request", sourceId: "free-source",
      provider: "deepseek", model: null, activity: "search" };
    const usage = { status: "completed", requestId: "supplied-while-free", rawUsage: { http_status: 200, produced: true },
      meters: [{ meter: "successful_requests", unit: "request", units: "1" }] };
    await rt.beginSupplierCall(db, { ...original, funding: "free" });
    await rt.finishSupplierCall(db, original.id, usage);
    const call = { ...original, id: "new-call-old-evidence", requestId: "new-request", sourceId: "new-source" };
    const limits = [{ meter: search, units: "1" }];
    const quote = await rt.quoteWalletSupplierCall(db, call, limits);
    const held = await rt.reserveWalletSupplierCall(db, payer, call, limits, authorization(call, quote, "paid-new-request"));
    const ref = reservation(call, held);
    assert.equal(await rt.claimWalletSupplierCall(db, payer, ref), true);
    assert.equal(await rt.finishWalletSupplierCall(db, ref, usage), null);
    assert.equal(await db.prepare("SELECT state FROM ds_wallet_holds WHERE id=?").bind(ref.reservationId).first("state"), "unknown");
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_call_settlements").first("n"), settledBefore);
  });

  await t.test("the single spending budget fences concurrent calls and honors verified partial usage after revocation", async () => {
    const customer = await walletActor(db, "approved-wallet-customer");
    const order = await rt.createWalletOrder(db, customer, {
      provider: "wechat_pay", amount: { currency: "CNY", minorUnits: 200 }, idempotencyKey: "approved-wallet-funding",
    });
    const creditReference = "verified-approved-wallet-credit";
    assert.equal((await rt.reviewWalletOrder(db, staff, { orderId: order.id, status: "confirmed", transactionReference: creditReference },
      async (provider, transactionReference) => ({
        source: "receiving_account_statement", state: "settled", direction: "credit", matchedOrderId: order.id,
        provider, transactionReference, receivedAmount: order.amount, receivedAt: new Date().toISOString(),
        receivingAccountDigest: digest("approved-wallet-receiver"), verificationDigest: digest("approved-wallet-credit"),
      })))?.status, "confirmed");
    assert.deepEqual(await rt.readWalletSpendingPolicy(db, customer), {
      revision: 0, budgetMicros: "0", committedMicros: "0", enabled: false, automatic: false,
    });
    await db.prepare(`INSERT INTO ds_wallet_spending_consent
      (user_id,revision,budget_micros,enabled,automatic,changed_at) VALUES(?,1,280,1,1,?)`)
      .bind(customer.userId, Date.now()).run();
    const policy = await rt.readWalletSpendingPolicy(db, customer);
    const makeCall = index => ({
      ...scope, accountId: customer.userId, id: "budget-call-"+index, requestId: "budget-request-"+index, sourceId: "budget-source-"+index,
    });
    const options = {
      policy, env: { DS_WALLET_CHARGING_ENABLED: "true", DS_WALLET_AUTOMATIC_CHARGING_ENABLED: "true" },
      signal: new AbortController().signal, automatic: true, giftEligible: true,
    };
    assert.deepEqual(await rt.beginAuthorizedWalletSupplierCall(db, customer, makeCall(0), caps, { ...options, env: {} }),
      { status: "authorization_required" });
    const results = await Promise.all([1, 2].map(index => rt.beginAuthorizedWalletSupplierCall(db, customer, makeCall(index), caps, options)));
    assert.deepEqual(results.map(item => item.status).sort(), ["budget_insufficient", "dispatched"]);
    assert.equal((await rt.readWalletSpendingPolicy(db, customer)).committedMicros, "280");
    await db.prepare("UPDATE ds_wallet_spending_consent SET revision=2,enabled=0,automatic=0 WHERE user_id=?")
      .bind(customer.userId).run();
    assert.deepEqual(await rt.beginAuthorizedWalletSupplierCall(db, customer, makeCall(3), caps, options),
      { status: "authorization_required" });
    const { reservation: pending } = results.find(item => item.status === "dispatched");
    const rawUsage = { promptTokenCount: 2, candidatesTokenCount: 1, cachedContentTokenCount: 0, totalTokenCount: 3 };
    const result = {
      status: "canceled", terminalUsage: true, requestId: "supplier-terminal-partial-budget", actualModel: googleModel,
      rawUsage, ...rt.normalizeModelUsage(scope.provider, rawUsage),
    };
    assert.deepEqual(await rt.finishWalletSupplierCall(db, pending, result),
      { id: "usage:"+pending.reservationId, chargedMicros: "42" });
    assert.equal((await rt.readWalletSpendingPolicy(db, customer)).committedMicros, "42");
    assert.equal((await rt.readFundedWallet(db, customer)).balanceMicros, "1999958");
    await db.prepare(`UPDATE ds_wallet_spending_consent SET revision=3,enabled=1,unlimited_budget=1
      WHERE user_id=?`).bind(customer.userId).run();
    const uncapped = await rt.readWalletSpendingPolicy(db, customer);
    assert.deepEqual(uncapped, { revision: 3, budgetMicros: "0", committedMicros: "42", enabled: true, automatic: false });
    const normal = { ...options, policy: uncapped, automatic: false };
    assert.deepEqual(await rt.beginAuthorizedWalletSupplierCall(db, customer, makeCall(4), caps, { ...normal, automatic: true }),
      { status: "authorization_required" });
    const manual = await rt.beginAuthorizedWalletSupplierCall(db, customer, makeCall(4), caps, normal);
    assert.equal(manual.status, "dispatched");
    assert.equal((await rt.readWalletSpendingPolicy(db, customer)).committedMicros, "322");
    const overBalance = caps.map(cap => ({ ...cap, units: "9999999" }));
    assert.deepEqual(await rt.beginAuthorizedWalletSupplierCall(db, customer, makeCall(5), overBalance, normal),
      { status: "balance_insufficient" });
  });
  await t.test("gift and paid reservations stay isolated and refunds preserve the measured debit sources", async () => {
    const customer = await walletActor(db, "split-wallet-customer");
    await db.prepare("UPDATE ds_access_roles SET billing_adjust=1 WHERE user_id=?").bind(staff.userId).run();
    await db.prepare("INSERT INTO ds_wallet_spending_consent(user_id,revision,budget_micros,enabled,automatic,changed_at)"
      + " VALUES(?,1,2000,1,0,?)").bind(customer.userId, Date.now()).run();
    const policy = await rt.readWalletSpendingPolicy(db, customer);
    const call = (key, thinking) => ({ ...scope, accountId: customer.userId, activity: "chat", thinking,
      id: "split-call-" + key, requestId: "split-request-" + key, sourceId: "split-source-" + key });
    const start = async (key, giftEligible, limits = caps) => {
      const request = call(key, giftEligible ? "low" : "high");
      await db.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,"
        + "purpose,started_at,lease_until,attempts,thinking_config_json)"
        + " VALUES(?,?,?,'google',1,1,'chat',unixepoch(),unixepoch()+60,1,?)")
        .bind(request.sourceId, request.accountId, request.model, JSON.stringify({ walletPaid: true })).run();
      return rt.beginAuthorizedWalletSupplierCall(db, customer, request, limits, {
        policy, env: { DS_WALLET_CHARGING_ENABLED: "true" }, signal: new AbortController().signal, giftEligible,
      });
    };
    const balance = () => db.prepare("SELECT paid_micros,gift_micros,paid_reserved_micros,gift_reserved_micros"
      + " FROM ds_wallet_split_balances WHERE owner_id=?").bind(customer.userId).first();
    const correction = (key, fields, actor = staff) => rt.postWalletCorrection(db, actor, {
      ownerId: customer.userId, operationKey: "split:" + key, businessRef: "audit:" + key,
      evidenceDigest: digest("split:gifts:" + key), reason: "Isolated source allocation evidence", ...fields,
    });
    const gift = (key, direction, amountMicros, actor) => correction(key, { kind: "gift", direction, amountMicros }, actor);

    assert.equal((await gift("unauthorized", "credit", "280", peer)).status, "denied_or_conflicting");
    const issued = await gift("gift", "credit", "280");
    assert.equal(issued.status, "posted");
    assert.deepEqual(await gift("gift", "credit", "280"), issued);
    assert.equal((await correction("gift", { kind: "adjustment", direction: "credit", amountMicros: "280" })).status,
      "denied_or_conflicting");
    assert.deepEqual(await start("high-gift-only", false), { status: "balance_insufficient" });
    const oldApproval = call("legacy-only", null);
    const quote = await rt.quoteWalletSupplierCall(db, oldApproval, caps);
    assert.deepEqual(await rt.reserveWalletSupplierCall(db, customer, oldApproval, caps,
      authorization(oldApproval, quote, "without-gift-consent")), { status: "balance_insufficient" });
    assert.equal((await gift("withdraw-unspent", "debit", "250")).status, "posted");
    assert.equal((await correction("verified-paid-correction", { kind: "adjustment", direction: "credit", amountMicros: "350" })).status,
      "posted");

    const [paidOnly, mixed] = await Promise.all([start("high", false),
      start("low", true, caps.map(cap => ({ ...cap, units: "3" })))]);
    assert.equal(paidOnly.status, "dispatched");
    assert.equal(mixed.status, "dispatched");
    assert.deepEqual(await balance(), { paid_micros: 350, gift_micros: 30, paid_reserved_micros: 334, gift_reserved_micros: 30 });
    assert.equal((await gift("withdraw-reserved", "debit", "1")).status, "insufficient_balance");
    assert.equal((await correction("debit-reserved", { kind: "adjustment", direction: "debit", amountMicros: "17" })).status,
      "insufficient_balance");

    const rawUsage = { promptTokenCount: 2, candidatesTokenCount: 1, cachedContentTokenCount: 0, totalTokenCount: 3 };
    const measured = { status: "completed", requestId: "verified-split-metering-receipt", actualModel: googleModel,
      rawUsage, ...rt.normalizeModelUsage(scope.provider, rawUsage) };
    const settled = await rt.finishWalletSupplierCall(db, mixed.reservation, measured);
    assert.equal(settled.chargedMicros, "42");
    assert.deepEqual(await rt.finishWalletSupplierCall(db, mixed.reservation, measured), settled);
    assert.deepEqual(await balance(), { paid_micros: 338, gift_micros: 0, paid_reserved_micros: 280, gift_reserved_micros: 0 });

    const refund = (key, amountMicros) => correction(key, { kind: "refund", sourcePostingId: settled.id, amountMicros });
    const first = await refund("refund-paid", "8");
    const second = await refund("refund-mixed", "25");
    assert.deepEqual([first.paidMicros, first.giftMicros], ["8", "0"]);
    assert.deepEqual([second.paidMicros, second.giftMicros], ["4", "21"]);
    assert.deepEqual(await refund("refund-mixed", "25"), second);
    assert.equal((await refund("refund-too-much", "10")).status, "source_conflict");
    assert.deepEqual(await balance(), { paid_micros: 350, gift_micros: 21, paid_reserved_micros: 280, gift_reserved_micros: 0 });
    const undo = await correction("reverse-refund", { kind: "reversal", sourcePostingId: second.postingId });
    assert.deepEqual([undo.paidMicros, undo.giftMicros], ["4", "21"]);
    const rest = await refund("refund-remainder", "34");
    assert.deepEqual([rest.paidMicros, rest.giftMicros], ["4", "30"]);
    assert.deepEqual(await balance(), { paid_micros: 350, gift_micros: 30, paid_reserved_micros: 280, gift_reserved_micros: 0 });
  });

  await t.test("standalone web settles a verified local receipt once even without an upstream ID", async () => {
    for (const mode of ["legacy", "unmatched", "verified"]) {
      const sourceId = "web-receipt-" + mode;
      const call = { id: "tool_" + sourceId, requestId: "web-attempt-" + mode, sourceId, accountId: payer.userId,
        provider: "deepseek", model: null, activity: "search" };
      const caps = [{ meter: search, units: "1" }];
      const quote = await rt.quoteWalletSupplierCall(db, call, caps);
      const held = await rt.reserveWalletSupplierCall(db, payer, call, caps, authorization(call, quote, "web-consent-" + mode));
      assert.equal(held.status, "reserved");
      const ref = reservation(call, held);
      assert.equal(await rt.claimWalletSupplierCall(db, payer, ref), true);
      await db.prepare(`INSERT INTO ds_tool_charge_events(id,account_id,operation_key,operation,request_digest,state,
        authorization_id,quote_json,reservation_id,reservation_expires_at,created_at,updated_at,deadline_at)
        VALUES(?,?,?,'search',?,'dispatched','web-fixture',?,'fixture-reservation',?,?,?,?)`)
        .bind(sourceId, mode === "unmatched" ? peer.userId : payer.userId, sourceId, digest(sourceId),
          '{"fundingMode":"account_funded"}', Date.now()+60_000, Date.now(), Date.now(), Date.now()+60_000).run();
      const evidence = { status: "completed", rawUsage: { http_status: 200, result_count: 10,
        ...(mode === "legacy" ? {} : { customer_sale_basis: "standalone_web_v1" }) },
      meters: [{ meter: "successful_requests", unit: "request", units: "1" }] };
      const expected = mode === "verified" ? { id: "usage:" + ref.reservationId, chargedMicros: "2000" } : null;
      assert.deepEqual(await rt.finishWalletSupplierCall(db, ref, evidence), expected);
      assert.deepEqual(await rt.settleWalletSupplierCall(db, ref), expected);
      assert.deepEqual(await db.prepare(`SELECT h.state,(SELECT count(*) FROM ds_wallet_postings p WHERE p.hold_id=h.id) AS postings
        FROM ds_wallet_holds h WHERE h.id=?`).bind(ref.reservationId).first(),
      expected ? { state: "settled", postings: 1 } : { state: "unknown", postings: 0 });
    }
  });

  await t.test("failed foreground reserves close with exact, audited evidence and no second debit", async () => {
    const start = async (key, httpStatus) => {
      const requestId = "failed-wallet-" + key;
      const call = { ...scope, id: "generation:" + requestId + ":1", accountId: payer.userId,
        requestId, sourceId: requestId, activity: "chat" };
      await db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,
        started_at,lease_until,attempts) VALUES(?,?,?,'google',1,1,'chat',unixepoch(),unixepoch()+60,1)`)
        .bind(requestId, payer.userId, googleModel).run();
      const quote = await rt.quoteWalletSupplierCall(db, call, caps);
      const held = await rt.reserveWalletSupplierCall(db, payer, call, caps, authorization(call, quote, "review-" + key));
      assert.equal(held.status, "reserved");
      const ref = reservation(call, held);
      assert.equal(await rt.claimWalletSupplierCall(db, payer, ref), true);
      await rt.finishWalletSupplierCall(db, ref, { status: "failed", incomplete: true });
      await db.prepare(`UPDATE ds_generation_events SET finished_at=unixepoch(),outcome='failed',
        error_code=?,upstream_status=? WHERE id=?`)
        .bind(httpStatus === 404 ? "PROVIDER_MODEL_UNAVAILABLE" : "PROVIDER_UNAVAILABLE", httpStatus, requestId).run();
      return { holdId: ref.reservationId, callId: call.id, operationId: randomUUID(), caseReference: "fixture-" + key };
    };
    const review = (actor, ownerId, body) => rt.reconcileFailedWalletCall(new Request("https://ds.example.invalid/api/admin", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }), db, actor, ownerId);

    const waiver = { ...await start("reject", 404), resolution: "customer_waiver" };
    const ambiguous = { ...await start("ambiguous", 503), resolution: "customer_waiver" };
    const evidence = { ...await start("verified-external", 503), resolution: "supplier_no_charge",
      supplierEvidenceSha256: digest("synthetic exact upstream support confirmation") };
    await db.prepare("UPDATE ds_sessions SET created_at=unixepoch()-301 WHERE token_digest=?").bind(staff.tokenDigest).run();
    let result = await review(staff, payer.userId, waiver);
    assert.equal(result.status, 403);
    assert.equal((await result.json()).error, "RECENT_AUTHENTICATION_REQUIRED");
    await db.prepare("UPDATE ds_sessions SET created_at=unixepoch() WHERE token_digest=?").bind(staff.tokenDigest).run();
    assert.equal((await review(peer, payer.userId, waiver)).status, 403);
    assert.equal((await review(staff, peer.userId, waiver)).status, 409);
    assert.equal((await review(staff, payer.userId, ambiguous)).status, 409);
    assert.equal((await review(staff, payer.userId, { ...evidence, supplierEvidenceSha256: "0".repeat(64) })).status, 400);

    const list = await rt.readWalletAudit(db, { ...staff, role: "admin" }, payer.userId, 1);
    assert.equal(list.failedCalls.find(row => row.callId === waiver.callId).canWaive, true);
    assert.equal(list.failedCalls.find(row => row.callId === ambiguous.callId).canWaive, false);
    const starting = await rt.readFundedWallet(db, payer);
    const resolutions = await Promise.all([review(staff, payer.userId, waiver), review(staff, payer.userId, waiver)]);
    assert.deepEqual(resolutions.map(x => x.status), [200, 200]);
    const [owedNothing, replay] = await Promise.all(resolutions.map(x => x.json()));
    assert.deepEqual(owedNothing, replay);
    assert.equal(owedNothing.releasedMicros, "280");
    assert.equal((await review(staff, payer.userId, { ...waiver, operationId: randomUUID() })).status, 409);
    assert.equal((await review(staff, payer.userId, { ...waiver, caseReference: "different-case" })).status, 409);

    const readback = () => db.prepare(`SELECT h.state,p.amount_micros AS customerCharge,s.state AS sale,
      c.status AS supplierStatus,c.cost_amount AS supplierCost,
      (SELECT count(*) FROM ds_supplier_call_reviews WHERE call_id=c.id) AS reviews,
      (SELECT count(*) FROM ds_wallet_failed_call_decisions WHERE hold_id=h.id) AS decisions
      FROM ds_wallet_holds h JOIN ds_supplier_calls c ON c.id=h.usage_event_id
      JOIN ds_call_sales s ON s.call_id=c.id LEFT JOIN ds_wallet_postings p ON p.hold_id=h.id WHERE h.id=?`);
    assert.deepEqual(await readback().bind(waiver.holdId).first(), { state: "settled", customerCharge: 0,
      sale: "reconciliation_required", supplierStatus: "failed", supplierCost: null, reviews: 0, decisions: 1 });
    const callReceipt = (await rt.readCallReceipts(db, payer)).records.find(row => row.id === waiver.callId);
    const businessReceipt = (await rt.readUsageReceipts(db, payer)).records.find(row => row.id === "failed-wallet-reject");
    assert.equal(callReceipt.billing.state, "customer_waiver");
    assert.equal(callReceipt.billing.chargedAmount.minorUnits.numerator, "0");
    assert.deepEqual(businessReceipt.billing, callReceipt.billing);
    assert.deepEqual((await rt.readFundedWallet(db, payer)), {
      ...starting, availableMicros: String(BigInt(starting.availableMicros)+280n), reservedMicros: String(BigInt(starting.reservedMicros)-280n),
    });

    result = await review(staff, payer.userId, evidence);
    assert.equal(result.status, 200);
    assert.deepEqual(await readback().bind(evidence.holdId).first(), { state: "released", customerCharge: null,
      sale: "reconciliation_required", supplierStatus: "failed", supplierCost: null, reviews: 1, decisions: 1 });
    assert.equal(await db.prepare("SELECT amount FROM ds_supplier_call_reviews WHERE call_id=?").bind(evidence.callId).first("amount"), "0");
    assert.equal(await db.prepare("SELECT state FROM ds_wallet_holds WHERE id=?").bind(ambiguous.holdId).first("state"), "unknown");
  });
});
