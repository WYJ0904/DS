import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fixture, identity, user } from "../db/fixtures.mjs";
import { withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  stdin: { resolveDir: root, contents: [
    'export * from "./server/ds-pricing/authorities"; export * from "./server/ds-pricing/usage-sale";',
    'export * from "./server/ds-pricing/store"; export * from "./server/ds-usage/calls";',
    'export * from "./server/ds-pricing/routes";',
    'export { readCallReceipts } from "./server/ds-tools/receipts";',
  ].join("\n") }, bundle: true, write: false, platform: "node", format: "esm",
});
const app = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const day = Date.parse("2026-12-01T16:00:00Z");
const tomorrow = day + 86_400_000;
const cny = (n, d = "1") => ({ currency: { code: "CNY", minorUnitExponent: 2 }, minorUnits: { numerator: n, denominator: d } });
const search = app.publicScopes.find(({ meter }) => meter.service === "standalone_search").meter;
const asr = app.publicScopes.find(({ meter }) => meter.service === "standalone_asr").meter;
const saleCall = (id, activity = "search") => ({ id, sourceId: "source-" + id, accountId: fixture.alice, provider: "deepseek",
  model: null, requestId: "request-" + id, activity, funding: "unbilled" });
const result = { status: "completed", meters: [{ meter: "successful_requests", unit: "request", units: "1" }],
  rawUsage: { http_status: 200, produced: true } };

test("physical dispatch, estimate, cap, exact measurements and immutable historical prices share one owner, with zero wallet postings", async t => {
  const statePath = await migratedState(await temporaryDirectory(t));
  await withLocalDatabase({ statePath }, async db => {
    await db.batch([user(db, { status: "active" }), user(db, { id: fixture.bob, status: "active" })]);
    const publish = (date, cents) => app.publishPriceObservation(db, { dayStart: date, checkedAt: date + 1000, state: "verified",
      snapshotSha256: "b".repeat(64), tariffs: [search, asr].map(meter => ({ meter, rates: [
        { id: "synthetic_list", basis: "list", priceForUnits: "1000", priceMinorUnits: { numerator: cents, denominator: "1" } },
      ] })) });
    await publish(day, "100");
    const quote = await app.prepareCallSale(db, fixture.alice, [{ meter: search, units: "10", estimateUnits: "3" }], day + 1100);
    assert.deepEqual(quote.maximum, cny("2"));
    assert.deepEqual(quote.estimated, cny("3", "5"));
    const publicRow = (await app.readPublicPriceCatalog(db, day + 1100)).rows.find(row => row.service === search.service);
    assert.equal(publicRow.priceVersion, quote.lines[0].reference.priceVersion);
    assert.equal(publicRow.amount, "2");
    assert.equal(await app.prepareCallSale(db, fixture.alice, [{ meter: search, units: "2", estimateUnits: "3" }], day + 1100), null);
    const selectSale = id => db.prepare("SELECT * FROM ds_call_sales WHERE call_id=?").bind(id).first();
    const run = (call, time = day + 1200) => app.beginSupplierCall(db, call, () => time);
    for (const [call, time] of [[{ ...saleCall("wrong-owner"), accountId: fixture.bob }, day + 1200],
      [saleCall("wrong-service", "read"), day + 1200], [saleCall("expired"), tomorrow]]) {
      await assert.rejects(run({ ...call, sale: quote }, time), /CALL_SALE_QUOTE_MISMATCH/);
      assert.equal(await db.prepare("SELECT id FROM ds_supplier_calls WHERE id=?").bind(call.id).first(), null);
    }
    const call = { ...saleCall("search"), sale: quote };
    await run(call);
    await assert.rejects(run(call), /UNIQUE/);
    const before = await selectSale(call.id);
    assert.equal(before.state, "pending");
    assert.equal(before.calculated_json, null);
    assert.deepEqual(JSON.parse(before.estimated_json), cny("3", "5"));
    assert.deepEqual(JSON.parse(before.maximum_json), cny("2"));
    assert.equal(JSON.parse(before.lines_json)[0].reference.priceVersion, publicRow.priceVersion);
    await publish(tomorrow, "250");
    await Promise.all([app.finishSupplierCall(db, call.id, result), app.finishSupplierCall(db, call.id, result)]);
    const finished = await selectSale(call.id);
    assert.equal(finished.state, "calculated");
    assert.deepEqual(JSON.parse(finished.calculated_json), cny("1", "5"));
    assert.equal(JSON.parse(finished.measured_lines_json)[0].reference.priceVersion, publicRow.priceVersion);
    await app.finishSupplierCall(db, call.id, { status: "failed" });
    assert.deepEqual(await selectSale(call.id), finished);
    await assert.rejects(db.prepare("UPDATE ds_call_sales SET lines_json='[]' WHERE call_id=?").bind(call.id).run(), /CALL_SALE_/);

    const capped = await app.prepareCallSale(db, fixture.alice, [{ meter: asr, units: "1", estimateUnits: "1" }], day + 1100);
    await run({ ...saleCall("audio", "voice_asr"), sale: capped });
    await app.finishSupplierCall(db, "audio", { status: "completed", meters: [{ meter: "audio_duration", unit: "second", units: "2" }],
      rawUsage: { duration_ms: 1500 } });
    const exceeded = await selectSale("audio");
    assert.equal(exceeded.state, "reconciliation_required");
    assert.equal(exceeded.reason, "CAP_EXCEEDED");
    assert.deepEqual(JSON.parse(exceeded.calculated_json), cny("2", "5"));

    await run(saleCall("free"));
    await app.finishSupplierCall(db, "free", result);
    const unbilled = await selectSale("free");
    assert.equal(unbilled.estimated_json, null);
    assert.equal(unbilled.maximum_json, null);
    assert.deepEqual(JSON.parse(unbilled.calculated_json), cny("1", "5"));
    for (const [id, measured] of [["invalid", { status: "failed", incomplete: true }],
      ["mismatch", { ...result, meters: [{ meter: "pages", units: "5", unit: "page" }] }]]) {
      await run(saleCall(id));
      await app.finishSupplierCall(db, id, measured);
      const pending = await selectSale(id);
      assert.equal(pending.state, "reconciliation_required");
      assert.equal(pending.calculated_json, null);
    }
    await run({ ...saleCall("optional-estimate"), saleCaps: [{ meter: search, units: "5", estimateUnits: "1" }] });
    const estimateOnly = await selectSale("optional-estimate");
    assert.deepEqual(JSON.parse(estimateOnly.maximum_json), cny("1"));
    assert.deepEqual(JSON.parse(estimateOnly.estimated_json), cny("1", "5"));
    const noPriceRead = { prepare(sql) {
      if (sql.includes("ds_price_fx_checks")) throw new Error("synthetic price reader outage");
      return db.prepare(sql);
    }, batch: statements => db.batch(statements) };
    await app.beginSupplierCall(noPriceRead, saleCall("unpriced"), () => day + 1400);
    await app.finishSupplierCall(noPriceRead, "unpriced", result);
    assert.equal((await selectSale("unpriced")).reason, "NO_LOCKED_PRICE");
    await app.finishSupplierCall(noPriceRead, "optional-estimate", result);
    assert.equal((await selectSale("optional-estimate")).reason, "LOCKED_PRICE_UNVERIFIED");
    assert.equal(await db.prepare("SELECT evidence_state FROM ds_supplier_calls WHERE id='optional-estimate'").first("evidence_state"), "measured");
    await db.prepare("ALTER TABLE ds_call_sales RENAME TO isolated_sales_fixture").run();
    await run(saleCall("prior-schema"));
    await app.finishSupplierCall(db, "prior-schema", result);
    assert.equal(await db.prepare("SELECT status FROM ds_supplier_calls WHERE id='prior-schema'").first("status"), "completed");
    await assert.rejects(run({ ...saleCall("confirmed-prior-schema"), sale: quote }), /CALL_SALE_QUOTE_UNAVAILABLE/);
    await db.prepare("ALTER TABLE isolated_sales_fixture RENAME TO ds_call_sales").run();
    // A record that existed before the new dispatch hook can still close, without a retroactive sale.
    await db.prepare("INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,activity,funding,started_at,status,evidence_state) VALUES('pre26',?,'old','old','deepseek','search','unbilled',?,'dispatched','pending')")
      .bind(fixture.alice, day - 1).run();
    await app.finishSupplierCall(db, "pre26", result);
    assert.equal(await selectSale("pre26"), null);
    const token = "q".repeat(43);
    await db.batch([identity(db), db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
      + " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)").bind(token, fixture.alice, fixture.issuer, fixture.aliceSubject, "r".repeat(43))]);
    const owner = { tokenDigest: token, userId: fixture.alice };
    const detail = await app.readCallReceipts(db, owner);
    assert.ok(!detail.records.some(item => item.id === "pre26"));
    const record = detail.records.find(item => item.id === "search");
    assert.deepEqual(record.billing, { state: "no_charge", chargedAmount: null });
    assert.deepEqual(record.sale, { state: "calculated", estimated: "0.006", maximum: "0.02", calculated: "0.002",
      lines: [{ meter: "successful_requests", unit: "request", maximumUnits: "10", measuredUnits: "1", calculated: "0.002",
        priceVersion: publicRow.priceVersion, fxVersion: null, billedPriceVersion: null }] });
    assert.equal(detail.records.find(item => item.id === "invalid").sale.calculated, null);
    assert.equal(detail.records.find(item => item.id === "audio").sale.state, "reconciliation_required");
    assert.doesNotMatch(JSON.stringify(detail), /source_id|funding|supplier_request|actualCost|revenue|margin|cost_amount|snapshotSha256/i);
    assert.deepEqual(await app.readCallReceipts(db, { tokenDigest: token, userId: fixture.bob }), { records: [], nextCursor: null });
    await db.prepare("UPDATE ds_sessions SET revoked_at=unixepoch() WHERE token_digest=?").bind(token).run();
    assert.deepEqual(await app.readCallReceipts(db, owner), { records: [], nextCursor: null });
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings").first("n"), 0);
    assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
  });
});
