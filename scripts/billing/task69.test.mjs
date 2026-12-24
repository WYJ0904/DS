import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { syntheticFxDocument } from "./ds-price-catalog-fixtures.mjs";

const bundle = await build({ stdin: { resolveDir: process.cwd(),
  contents: 'export * from "./server/ds-pricing/task69"; export * from "./server/ds-pricing/fx"' },
  bundle: true, write: false, platform: "node", format: "esm" });
const { peakResourceRate, parseUsdCnyFx } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const at = Date.parse("2026-11-29T16:00:02Z");
const fx = await parseUsdCnyFx(JSON.stringify(syntheticFxDocument()), at, "a".repeat(64));
const meter = { provider: "google", model: "test-model", service: "generate_content", meter: "uncached_input", unit: "token" };
const receipt = { sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing", retrievedAt: at - 10, snapshotSha256: "b".repeat(64) };
const rate = (id, numerator, basis = "list") => ({ id, basis, priceForUnits: "1000000",
  priceMinorUnits: { numerator, denominator: "1" }, receipt });
const v = { id: "v1", meter, currency: { code: "USD", minorUnitExponent: 2 }, reviewedAt: at - 9,
  effectiveFrom: at - 50, effectiveUntil: fx.validUntil + 1, review: "verified_complete",
  terms: { kind: "priced", rates: [rate("offpeak", "1"), rate("peak", "5"), rate("promo", "10", "promotion")] } };

test("Task69 exports the standard-equivalent peak supplier rate once with its fixing", () => {
  const lock = peakResourceRate([v], fx, { ...meter, meter: "cached_input" }, at);
  assert.equal(lock.rateId, "peak");
  assert.equal(lock.meter, "uncached_input");
  assert.equal(lock.microsPerUnit.numerator, "10000");
  assert.equal(lock.microsPerUnit.denominator, "200000");
  assert.equal(lock.fx.id, fx.id);
  assert.equal(lock.validUntil, fx.validUntil);
  assert.equal(lock.snapshotSha256, receipt.snapshotSha256);
  assert.equal(peakResourceRate([{ ...v, id: "v2" }], fx, meter, at).version, "v2");
  assert.equal(lock.version, "v1");
});

test("Task69 rejects stale, conflicting, unreviewed and unofficial rates", () => {
  for (const versions of [[], [v, { ...v, id: "v2" }], [{ ...v, review: "unverified" }],
    [{ ...v, terms: { kind: "priced", rates: [{ ...rate("fake", "1"), receipt: { ...receipt, sourceUrl: "https://example.org" } }] } }]]) {
    assert.throws(() => peakResourceRate(versions, fx, meter, at));
  }
  assert.throws(() => peakResourceRate([v], fx, meter, fx.validUntil), /FX_UNVERIFIED/);
  assert.throws(() => peakResourceRate([v], null, meter, at), /FX_UNVERIFIED/);
});
