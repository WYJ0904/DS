import assert from "node:assert/strict";
import { test } from "node:test";
import "./task26-foreign-sources.test.mjs";
import "./task26-manual.test.mjs";
import "./task26-quote-fx.test.mjs";
import "./task26-storage.test.mjs";
import "./task26-usage-meters.test.mjs";
import "./task26-sales.test.mjs";
import "./task69.test.mjs";
import "./task69-openai-prices.test.mjs";
import "./task69-google-prices.test.mjs";
import { calculateGrossMargin, calculateQuotedSale, quoteDsMeter } from "../../server/contracts/ds-pricing.ts";

const usd = { code: "USD", minorUnitExponent: 2 };
const cny = { code: "CNY", minorUnitExponent: 2 };
const meter = { provider: "deepseek", service: "chat_completions", model: "synthetic-model", meter: "uncached_input", unit: "token" };
const otherModel = { ...meter, model: "synthetic-other" };
const voiceMeter = { provider: "deepseek", service: "voice", model: null, meter: "tts", unit: "character" };
const receipt = { sourceUrl: "https://api-docs.deepseek.com/quick_start/pricing/", retrievedAt: 80, snapshotSha256: "a".repeat(64) };
const amount = (numerator, denominator = "1", currency = usd) => ({ currency, minorUnits: { numerator, denominator } });
const official = (id, numerator, denominator = "1", priceForUnits = "1000000", basis = "list") => ({
  id, basis, priceForUnits, priceMinorUnits: { numerator, denominator }, receipt: { ...receipt },
});
const version = (overrides = {}) => ({
  id: "reviewed-a", meter: { ...meter }, currency: { ...usd }, reviewedAt: 90, effectiveFrom: 100, effectiveUntil: 200,
  review: "verified_complete", terms: { kind: "priced", rates: [official("synthetic-list", "21", "4")] },
  ...overrides,
});

function quote(book, selected = meter, currency = usd, at = 150, authorities) {
  const result = quoteDsMeter(book, selected, currency, at, authorities);
  assert.equal(result.status, "quoted", JSON.stringify(result));
  return result.quote;
}

test("DS doubles the greatest current official rate of the exact provider, model, meter and unit", () => {
  const book = [
    version({ terms: { kind: "priced", rates: [
      official("synthetic-lower", "7", "3"),
      official("synthetic-higher", "7", "6", "100000"),
      official("synthetic-promotion", "1", "1", "1000000", "promotion"),
      official("synthetic-subscription", "1", "1", "1000000", "subscription"),
      official("synthetic-credit", "0", "1", "1", "credit"),
      official("synthetic-batch-discount", "1", "1", "1000000", "batch_discount"),
    ] } }),
    version({ id: "wrong-model", meter: otherModel, terms: { kind: "priced", rates: [official("unrelated", "999999")] } }),
    version({ id: "wrong-meter", meter: voiceMeter, terms: { kind: "priced", rates: [official("unrelated", "999999")] } }),
    version({ id: "wrong-unit", meter: { ...meter, unit: "page" }, terms: { kind: "priced", rates: [official("unrelated", "999999")] } }),
  ];
  const actual = quote(book);
  assert.equal(actual.officialRateId, "synthetic-higher");
  assert.deepEqual(actual.officialMinorUnitsPerUnit, { numerator: "7", denominator: "600000" });
  assert.deepEqual(actual.dsMinorUnitsPerUnit, { numerator: "7", denominator: "300000" });
  assert.deepEqual(calculateQuotedSale(actual, "9007199254740993"), amount("21016798261062317", "100000"));
  assert.equal(calculateQuotedSale(actual, "0.1"), null);
  assert.equal(calculateQuotedSale(actual, 1), null);
  assert.equal(calculateQuotedSale(actual, "-1"), null);
});

test("DS refuses stale, unverifiable, discounted-only, ambiguous and cross-currency prices", () => {
  const point = (book, selected = meter, currency = usd, at = 150) => quoteDsMeter(book, selected, currency, at);
  const price = official("valid", "16");
  const untrusted = { ...price, receipt: { ...price.receipt, sourceUrl: "https://api-docs.deepseek.com.invalid/pricing" } };
  const badHash = { ...price, receipt: { ...price.receipt, snapshotSha256: "pending" } };
  const postdated = { ...price, receipt: { ...price.receipt, retrievedAt: 151 } };
  for (const rates of [[untrusted], [badHash], [postdated], [price, price], [{ ...price, priceForUnits: "0" }]]) {
    assert.equal(point([version({ terms: { kind: "priced", rates } })]).reason, "PRICE_UNVERIFIED");
  }
  for (const review of ["unverified", "revoked"]) {
    assert.equal(point([version({ review })]).reason, "PRICE_UNVERIFIED");
  }
  assert.equal(point([version({ terms: { kind: "priced", rates: [{ ...price, basis: "batch_discount" }] } })]).reason,
    "NO_CURRENT_OFFICIAL_RATE");
  assert.equal(point([version()], meter, usd, 99).reason, "NO_CURRENT_OFFICIAL_RATE");
  assert.equal(point([version()], meter, usd, 200).reason, "NO_CURRENT_OFFICIAL_RATE");
  assert.equal(point([version()], meter, cny).reason, "NO_CURRENT_OFFICIAL_RATE");
  assert.equal(point([version()], meter, { code: "USD", minorUnitExponent: 3 }).reason, "PRICE_SCOPE_INVALID");
  assert.equal(point([version(), version({ id: "reviewed-overlap" })]).reason, "PRICE_VERSION_CONFLICT");
  assert.equal(point([version(), version({ effectiveFrom: 200, effectiveUntil: 300 })], meter, usd, 225).reason,
    "PRICE_VERSION_CONFLICT");
  assert.equal(point([version()], { ...meter, meter: "unknown_paid_capability" }).reason, "NO_CURRENT_OFFICIAL_RATE");
});

test("saved quote remains reproducible after a rate change without floating-point rounding", () => {
  const first = version();
  const next = version({ id: "reviewed-b", effectiveFrom: 200, effectiveUntil: 300,
    terms: { kind: "priced", rates: [official("new-list", "29", "8")] } });
  const historical = JSON.parse(JSON.stringify(quote([first, next])));
  const later = quote([first, next], meter, usd, 200);
  first.terms.rates[0].receipt.sourceUrl = "https://invalid.example/pricing";
  assert.equal(historical.receipt.sourceUrl, receipt.sourceUrl);
  assert.equal(historical.validUntil, 200);
  assert.equal(historical.versionId, "reviewed-a");
  assert.deepEqual(calculateQuotedSale(historical, "1000000"), amount("21", "2"));
  assert.deepEqual(calculateQuotedSale(later, "1000000"), amount("29", "4"));
  assert.equal(calculateQuotedSale({ ...later, dsMinorUnitsPerUnit: { numerator: "0", denominator: "1" } }, "1000000"), null);
});

test("a bundled tool carries its governing meter version and never adds a separate fee", () => {
  const searchMeter = { ...meter, meter: "web_search_native", unit: "request" };
  const bundled = version({ id: "bundled-search", meter: searchMeter, effectiveUntil: 220,
    terms: { kind: "included", billedInMeter: meter, receipt } });
  assert.equal(quoteDsMeter([bundled], searchMeter, usd, 150).reason, "NO_CURRENT_OFFICIAL_RATE");
  const actual = quote([version(), bundled], searchMeter);
  assert.equal(actual.kind, "included");
  assert.equal(actual.billedPriceVersionId, "reviewed-a");
  assert.equal(actual.validUntil, 200);
  assert.deepEqual(calculateQuotedSale(actual, "5000"), amount("0"));
  assert.equal(quoteDsMeter([bundled, version({ terms: { kind: "included", billedInMeter: searchMeter, receipt } })],
    searchMeter, usd, 150).reason, "NO_CURRENT_OFFICIAL_RATE");
});

test("future providers can use their reviewed origin without inheriting another provider's rates", () => {
  const futureMeter = { ...voiceMeter, provider: "future-supplier" };
  const future = version({ meter: futureMeter, terms: { kind: "priced", rates: [
    { ...official("future-list", "50", "3", "100"), receipt: { ...receipt, sourceUrl: "https://billing.example.test/pricing" } },
  ] } });
  assert.equal(quoteDsMeter([future], futureMeter, usd, 150).reason, "PRICE_UNVERIFIED");
  const actual = quote([future], futureMeter, usd, 150, [{ provider: "future-supplier", origins: ["https://billing.example.test"] }]);
  assert.deepEqual(actual.dsMinorUnitsPerUnit, { numerator: "1", denominator: "3" });
});

test("supplier cost evidence stays separate from quoted price and credit offsets", () => {
  const cost = { status: "confirmed", supplierRequestId: "synthetic-provider-request", receiptId: "synthetic-owner-receipt",
    actualCost: amount("31", "2") };
  assert.deepEqual(calculateGrossMargin(amount("21", "2"), cost), amount("-5"));
  assert.deepEqual(calculateGrossMargin(amount("-1"), cost), amount("-33", "2"));
  assert.deepEqual(calculateGrossMargin(amount("25", "2"), { ...cost, actualCost: amount("31", "5") }), amount("63", "10"));
  assert.equal(calculateGrossMargin(amount("21", "2", cny), cost), null);
  assert.equal(calculateGrossMargin(amount("0"), { ...cost, receiptId: "" }), null);
  assert.equal(calculateGrossMargin(amount("0"), { status: "unconfirmed", supplierRequestId: null }), null);
  assert.equal(calculateGrossMargin(null, cost), null);
});
