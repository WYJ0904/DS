import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { syntheticFxDocument as document } from "./ds-price-catalog-fixtures.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  stdin: { resolveDir: root, contents: 'export * from "./server/ds-pricing/fx"; export * from "./server/ds-pricing/quote"' },
  bundle: true, write: false, platform: "node", format: "esm",
});
const pricing = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const day = 86_400_000;
const at = Date.parse("2026-11-29T16:00:02Z"); // Monday in Beijing, Friday fixing still fresh.
const nextMidnight = Date.parse("2026-11-30T16:00:00Z");
const cny = { code: "CNY", minorUnitExponent: 2 };
const usd = { code: "USD", minorUnitExponent: 2 };
const sha = "a".repeat(64);

const getFx = (doc = document(), time = at) => pricing.parseUsdCnyFx(JSON.stringify(doc), time, sha);
const meter = { provider: "google", model: "test-model", service: "generate_content", meter: "output", unit: "token" };
const receipt = { sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing", retrievedAt: at - 10, snapshotSha256: sha };

function priced(overrides = {}) {
  return { id: "v1", meter, currency: usd, reviewedAt: at - 9, effectiveFrom: at - day, effectiveUntil: nextMidnight + day,
    review: "verified_complete", terms: { kind: "priced", rates: [
      { id: "standard", basis: "list", priceForUnits: "1000000", priceMinorUnits: { numerator: "1", denominator: "3" }, receipt },
      { id: "higher", basis: "list", priceForUnits: "1000", priceMinorUnits: { numerator: "5", denominator: "8" }, receipt },
    ] }, ...overrides };
}

test("same-date Valet units and immutable fixing, daily re-verification, stale and malformed observations", async () => {
  const fx = await getFx();
  assert.deepEqual(fx.cnyPerUsd, { numerator: "20", denominator: "3" });
  assert.equal(fx.validUntil, nextMidnight);
  assert.equal(pricing.currentUsdCnyFx(fx, nextMidnight), false);
  const stable = await pricing.parseUsdCnyFx(JSON.stringify(document(undefined, "1.40"), null, 4), at + day, "b".repeat(64));
  assert.equal(stable.id, fx.id);
  assert.notEqual(stable.snapshotSha256, fx.snapshotSha256);
  assert.notEqual((await getFx(document(undefined, "1.41"))).id, fx.id);
  await assert.rejects(getFx(document("2026-11-23")), /FX_STALE/);
  await assert.rejects(getFx(document("2026-11-30")), /FX_STALE/);
  await assert.rejects(getFx(document("2026-02-30")), /FX_FORMAT_CHANGED/);
  for (const v of [null, 1.4, "", "NaN", "0.0000", "-1", "1e1", "01.3"]) {
    await assert.rejects(getFx(document(undefined, v)), /FX_FORMAT_CHANGED/);
  }
  const wrongUnit = document();
  wrongUnit.seriesDetail.FXCNYCAD.metadata.unit = "Chinese renminbi per Canadian dollar";
  await assert.rejects(getFx(wrongUnit), /FX_FORMAT_CHANGED/);
  const duplicate = document();
  duplicate.observations.push(duplicate.observations[0]);
  await assert.rejects(getFx(duplicate), /FX_FORMAT_CHANGED/);
});

test("fetches the fixed public FX endpoint, signs no request and retains raw digest on format and freshness failure", async () => {
  const text = JSON.stringify(document());
  const check = (body, status = 200, type = "application/json") => pricing.readUsdCnyFx(async (url, init) => {
    assert.equal(url, pricing.fxSourceUrl);
    assert.equal(init.redirect, "manual");
    assert.deepEqual(init.headers, { Accept: "application/json" });
    return new Response(body, { status, headers: { "content-type": type } });
  }, () => at);
  const ok = await check(text);
  assert.equal(ok.state, "verified");
  assert.equal(ok.snapshotSha256, createHash("sha256").update(text).digest("hex"));
  assert.equal((await check(text, 302)).state, "source_unavailable");
  assert.equal((await check(text, 200, "text/plain")).state, "source_unavailable");
  assert.equal((await check("x".repeat(16385))).state, "source_unavailable");
  for (const [body, state] of [["{}", "format_changed"], [JSON.stringify(document("2026-11-19")), "stale"]]) {
    const result = await check(body);
    assert.equal(result.state, state);
    assert.equal(result.fx, null);
    assert.equal(result.snapshotSha256, createHash("sha256").update(body).digest("hex"));
  }
});

test("exact quote covers differing tier units, tiny amounts, CNY priority, expiry and historical replay", async () => {
  const fx = await getFx();
  const before = priced();
  const tiny = pricing.quoteCnySale([before], fx, meter, "1", at);
  assert.equal(tiny.status, "quoted");
  assert.equal(tiny.lock.validUntil, nextMidnight);
  assert.deepEqual(tiny.amount, { currency: cny, minorUnits: { numerator: "1", denominator: "120" } });
  assert.equal(pricing.formatCnyAmount(tiny.amount), "1/12000");
  const reference = { meter, quotedAt: at, priceVersion: "v1", fxVersion: fx.id, billedPriceVersion: null };
  const after = priced({ id: "v2", effectiveFrom: nextMidnight });
  const renewal = await getFx(document("2026-11-30", "1.5"), nextMidnight);
  for (const [versions, rate, time, reason] of [
    [[before], null, at, "FX_UNVERIFIED"],
    [[before], fx, nextMidnight, "FX_UNVERIFIED"],
    [[before], fx, at - 1, "FX_UNVERIFIED"],
    [[before, after], renewal, nextMidnight, "PRICE_VERSION_CONFLICT"],
    [[{ ...before, effectiveUntil: at }], fx, at, "NO_CURRENT_OFFICIAL_RATE"],
  ]) assert.equal(pricing.quoteCnySale(versions, rate, meter, "1", time).reason, reason);
  for (const quantity of ["-1", "1.01", 0]) assert.equal(pricing.quoteCnySale([before], fx, meter, quantity, at).reason, "QUANTITY_INVALID");
  const replay = pricing.replayCnyVersions([before], fx, reference, "9007199254740993");
  assert.deepEqual(replay.amount, { currency: cny, minorUnits: { numerator: "3002399751580331", denominator: "40" } });
  assert.deepEqual(pricing.replayCnySale(tiny.lock, "9007199254740993"), replay.amount);
  assert.equal(pricing.replayCnyVersions([before], fx, { ...reference, priceVersion: "v2" }, "1").reason, "LOCKED_VERSION_MISMATCH");
  assert.equal(pricing.replayCnyVersions([before], fx, { ...reference, fxVersion: renewal.id }, "1").reason, "LOCKED_VERSION_MISMATCH");
  assert.equal(pricing.quoteCnySale([after], renewal, meter, "1", nextMidnight).lock.price.versionId, "v2");
  const native = priced({ id: "native", currency: cny });
  const direct = pricing.quoteCnySale([before, native], null, meter, "1", at);
  assert.equal(direct.lock.price.versionId, "native");
  assert.equal(direct.lock.fx, null);
  assert.equal(pricing.formatCnyAmount(direct.amount), "0.0000125");
  assert.equal(pricing.quoteCnySale([before, { ...native, review: "revoked" }], fx, meter, "1", at).reason, "PRICE_UNVERIFIED");
  const deepseek = { provider: "deepseek", service: "chat_completions", model: "deepseek-flash", meter: "output", unit: "token" };
  assert.equal(pricing.quoteCnySale([priced({ meter: deepseek })], fx, deepseek, "1", at).reason, "NO_CURRENT_OFFICIAL_RATE");
});

test("included work locks its governing price, FX and cutoff, and rounding applies once to a combined sale", async () => {
  const fx = await getFx();
  const reasoning = { ...meter, meter: "reasoning" };
  const included = priced({ id: "inc", meter: reasoning, terms: { kind: "included", billedInMeter: meter, receipt } });
  const governing = priced({ effectiveUntil: at + 2000 });
  assert.equal(pricing.quoteCnySale([included], fx, reasoning, "4", at).status, "blocked");
  const result = pricing.quoteCnySale([included, governing], fx, reasoning, "4", at);
  assert.equal(result.lock.price.billedPriceVersionId, "v1");
  assert.equal(result.lock.validUntil, at + 2000);
  assert.deepEqual(result.amount.minorUnits, { numerator: "0", denominator: "1" });
  assert.equal(pricing.replayCnyVersions([included, governing], fx,
    { meter: reasoning, priceVersion: "inc", billedPriceVersion: "different", fxVersion: fx.id, quotedAt: at }, "1").reason, "LOCKED_VERSION_MISMATCH");
  const quarter = { currency: cny, minorUnits: { numerator: "1", denominator: "4" } };
  assert.equal(pricing.roundCnyTotalToFen([quarter]), "0");
  assert.equal(pricing.roundCnyTotalToFen([quarter, quarter]), "1");
  assert.throws(() => pricing.roundCnyTotalToFen([{ ...quarter, currency: usd }]), /PRICE_CURRENCY_MISMATCH/);
  const invalid = { currency: cny, minorUnits: { numerator: "1", denominator: "0" } };
  assert.throws(() => pricing.formatCnyAmount(invalid), /SALE_AMOUNT_INVALID/);
  assert.throws(() => pricing.roundCnyTotalToFen([invalid]), /SALE_AMOUNT_INVALID/);
});
