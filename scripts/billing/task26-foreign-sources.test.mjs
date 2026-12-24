import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const compiled = await build({
  entryPoints: ["server/ds-pricing/foreign.ts"], bundle: true, platform: "node", format: "esm", write: false,
});
const { foreignPriceSources, foreignPublicScopes, foreignManualTerms } = await import("data:text/javascript;base64,"
  + Buffer.from(compiled.outputFiles[0].contents).toString("base64"));
const parse = (id, text, at = Date.UTC(2026, 11, 2)) => foreignPriceSources.find(source => source.id === id).parse(text, at);
const field = (tariffs, model, name) => tariffs.find(tariff => tariff.meter.model === model && tariff.meter.meter === name);
const google = "gemini-3.1-flash-lite";
const openai = "gpt-6.2-astra";

// Shape-only fixtures. Values differ deliberately from the live-source receipts.
const openAiHeader = ["Short", "Long"].flatMap(size =>
  ["input", "output", "cached input", "30m write", "12h write"].map(column => size + " context " + column));
const mainRow = ["$1", "$2", "$0.15", "$1.25", "$999", "$2", "$4", "$0.3", "$2.50", "$1998"];
const row = cells => "| " + cells.join(" | ") + " |";
function table(header, records) {
  return [row(header), row(header.map(() => "---")), ...records.map(row)].join("\n");
}
function openAiDoc(wide = [[openai, ...mainRow]], extra = []) {
  const current = table(["Model", ...openAiHeader], wide);
  const simple = table(["Model", "Input", "Output", "Cached input"], [["gpt-5.4-mini", "$2", "$3", "$0.0125"], ...extra]);
  return ["# Pricing", "Prices per 1M tokens.", "Standard", "### Standard pricing data", current, simple, "Batch",
    "### Batch pricing data", "Short context: ≤272K input tokens. Long context: >272K input tokens."].join("\n\n");
}
const gRows = [
  ["Input price", "Free of charge", "$1.25 (text / image / video) $17 (audio)"],
  ["Output price (including thinking tokens)", "Free of charge", "$2.25"],
  ["Context caching price", "Not available", "$0.0125 (text / image / video) $19 (audio) $3.5 / 1,000,000 tokens per hour (storage price)"],
];
function gModel(model, rows) {
  const tab = [["Feature", "Free Tier", "Paid Tier, per 1M tokens in USD"], ...rows]
    .map(record => record.map(cell => "  * " + cell).join("\n")).join("\n  ---\n");
  return ["## Example  {% id=\"" + model + "\" %}", "[`" + model + "`](/docs/models/" + model + ")",
    "{% tab title=\"Standard\" %}", "{% table %}", tab, "{% /table %}", "{% /tab %}"].join("\n");
}
const googleDoc = (...sections) => ["# Gemini Developer API pricing", ...sections,
  "## Pricing for tools  {% id=\"pricing-for-tools\" %}",
  "* [URL context](/docs/url-context#limitations)\n* Free of charge\n* Charged as input tokens per model pricing.",
  "## Notes  {% id=\"notes\" %}",
  "Tokens for the `DOCUMENT` modality (for example, PDFs) are billed at the image token rate."].join("\n");

test("OpenAI Standard authority keeps exact context tiers, 30m cache writes, and fractional cents", () => {
  const prices = parse("openai_usd", openAiDoc());
  assert.equal(prices.length, 7);
  assert.deepEqual(field(prices, openai, "cache_write").rates.map(rate => [rate.id, rate.priceMinorUnits]),
    [["standard_short", { numerator: "125", denominator: "1" }], ["standard_long", { numerator: "250", denominator: "1" }]]);
  assert.deepEqual(field(prices, "gpt-5.4-mini", "cached_input").rates[0].priceMinorUnits, { numerator: "125", denominator: "100" });
  assert.ok(prices.every(tariff => tariff.rates.every(rate => rate.priceForUnits === "1000000")));
});

test("OpenAI rejects ambiguous model rows, unknown units, missing tiers and a malformed exact meter", () => {
  const doc = openAiDoc();
  assert.deepEqual(parse("openai_usd", doc.replace("per 1M", "per 1k")), []);
  assert.deepEqual(parse("openai_usd", doc.replace("Long context input", "Audio input")), []);
  assert.deepEqual(parse("openai_usd", doc.replace("Short context: ≤272K", "Short context: ≤128K")), []);
  for (const extra of [openai, openai + " (new tier)"]) {
    assert.ok(parse("openai_usd", openAiDoc([[openai, ...mainRow], [extra, ...mainRow]])).every(x => x.meter.model !== openai));
  }
  const isolated = parse("openai_usd", doc.replace("$0.3 |", "- |"));
  assert.equal(field(isolated, openai, "cached_input"), undefined);
  assert.ok(field(isolated, openai, "output"));
  assert.ok(field(isolated, "gpt-5.4-mini", "cached_input"));
});

test("Gemini meters preserve DS text/image conditions, explicit storage dimensions, and verified inclusions", () => {
  const doc = googleDoc(gModel(google, gRows));
  const prices = parse("google_usd", doc);
  assert.equal(prices.length, 10);
  assert.equal(field(prices, google, "uncached_input").rates[0].priceMinorUnits.numerator, "125");
  assert.equal(field(prices, google, "cache_storage").meter.unit, "token_hour");
  assert.equal(field(prices, google, "cache_storage").rates[0].priceMinorUnits.numerator, "350");
  for (const detail of ["image_input", "document_input"]) {
    for (const parent of ["cached_input", "uncached_input"]) {
      assert.equal(field(prices, google, detail + "_" + parent).billedInMeter.meter, parent);
    }
  }
  assert.equal(field(prices, google, "url_context").billedInMeter.meter, "uncached_input");
  assert.equal(field(prices, google, "reasoning").billedInMeter.meter, "output");
  assert.equal(field(parse("google_usd", doc.replace("Charged as input tokens", "Charged by request")), google, "url_context"), undefined);
  const alteredPdf = parse("google_usd", doc.replace("are billed at the image", "are billed at the audio"));
  assert.equal(field(alteredPdf, google, "document_input_uncached_input"), undefined);
  assert.equal(field(alteredPdf, google, "document_input_cached_input"), undefined);
  const alteredCachePrice = parse("google_usd", doc.replace("$0.0125 (text / image / video)", "$0.0125 (text)"));
  assert.equal(field(alteredCachePrice, google, "image_input_cached_input"), undefined);
  assert.ok(field(alteredCachePrice, google, "image_input_uncached_input"));
  assert.deepEqual(parse("google_usd", doc, Date.UTC(2027, 4, 7)), []);
});

test("Gemini rejects the affected scope on source drift and never applies another model's tariff", () => {
  const other = "gemini-3.1-pro-preview";
  const context = [["Input price", "Not available", "$0.80, prompts <= 200k tokens $1.25, prompts > 200k tokens"]];
  const rows = parse("google_usd", googleDoc(gModel(google, [...gRows, gRows[0]]), gModel(other, context)));
  assert.equal(field(rows, google, "uncached_input"), undefined);
  assert.deepEqual(field(rows, other, "uncached_input").rates.map(x => x.id), ["standard_le200k", "standard_gt200k"]);
  const exactOnly = googleDoc(gModel("gemini-2.5-pro", gRows), gModel("gemini-3.7-flash", gRows));
  assert.deepEqual(parse("google_usd", exactOnly), []);
  const doc = googleDoc(gModel(google, gRows));
  for (const source of [doc.replace("per 1M tokens", "per 1k tokens"), doc.replace("in USD", "in CNY"),
    doc.replace('title="Standard"', 'title="Priority"'), googleDoc(gModel(google, gRows), gModel(google, gRows))]) {
    assert.deepEqual(parse("google_usd", source), []);
  }
});

test("Gemini dated tariff changes use only the effective rate and withhold quotes when the timezone is ambiguous", () => {
  const g38 = "gemini-3.8-flash";
  const dated = [["Input price", "Free of charge", "$1 through December 31, 2026. $3 starting January 1, 2027."]];
  const doc = googleDoc(gModel(g38, dated));
  const at = (...parts) => parse("google_usd", doc, Date.UTC(...parts));
  assert.equal(at(2026, 11, 30)[0].rates[0].priceMinorUnits.numerator, "100");
  assert.deepEqual(at(2026, 11, 31), []);
  assert.deepEqual(at(2027, 0, 1), []);
  assert.equal(at(2027, 0, 2)[0].rates[0].priceMinorUnits.numerator, "300");
  assert.deepEqual(parse("google_usd", doc.replace("January 1", "January 15")), []);
});

test("included cache writes and reasoning require their own reviewed source wording", () => {
  for (const id of ["openai_cache", "openai_reasoning", "google_cache"]) assert.deepEqual(parse(id, "# Source changed"), []);
  const g = parse("google_cache", "Implicit caching is enabled by default on all Gemini 2.5 and newer models. You pay no storage fees and no cache-write surcharges.");
  assert.equal(field(g, google, "cache_write").billedInMeter.meter, "uncached_input");
  assert.equal(field(g, "gemini-2.5-pro", "cache_write"), undefined);
  assert.equal(new Set(foreignPublicScopes.map(s => JSON.stringify(s.meter))).size, foreignPublicScopes.length);
});

test("manual review is restricted to the source's exact eligible meter and billing parent", () => {
  const known = (model, name) => foreignPublicScopes.find(scope => scope.meter.model === model && scope.meter.meter === name).meter;
  const at = Date.UTC(2026, 11, 2);
  const retirement = Date.UTC(2027, 4, 7);
  const cutoff = Date.UTC(2027, 0, 10, 16);
  const write = known("gemini-4-carbon", "cache_write");
  assert.deepEqual(foreignManualTerms("google_cache", write, cutoff - 1), known("gemini-4-carbon", "uncached_input"));
  assert.equal(foreignManualTerms("google_cache", write, cutoff), null);
  assert.equal(foreignManualTerms("google_cache", write, retirement), null);
  assert.equal(foreignManualTerms("openai_usd", known(openai, "cache_write"), at), "priced");
  assert.deepEqual(foreignManualTerms("openai_reasoning", known(openai, "reasoning"), at), known(openai, "output"));
  assert.equal(foreignManualTerms("openai_usd", known(openai, "reasoning"), at), null);
  assert.deepEqual(foreignManualTerms("openai_cache", known("gpt-5.5", "cache_write"), at), known("gpt-5.5", "uncached_input"));
  for (const detail of ["image_input", "document_input"]) {
    for (const parent of ["cached_input", "uncached_input"]) {
      assert.deepEqual(foreignManualTerms("google_usd", known(google, detail + "_" + parent), at), known(google, parent));
    }
  }
  assert.deepEqual(foreignManualTerms("google_usd", known(google, "url_context"), at), known(google, "uncached_input"));
  assert.equal(foreignManualTerms("google_usd", known(google, "cache_storage"), at), "priced");
  assert.equal(foreignManualTerms("google_usd", { ...known(google, "cache_storage"), unit: "token" }, at), null);
  assert.equal(foreignManualTerms("google_cache", known(google, "cache_write"), retirement), null);
  assert.equal(foreignManualTerms("google_usd", known(google, "uncached_input"), retirement), null);
  for (const model of ["gemini-3.7-flash", "gemini-2.5-flash", "gemini-2.5-pro", "gemma-4-26b-a4b-it", "gemma-4-31b-it"]) {
    assert.equal(foreignManualTerms("google_usd", known(model, "uncached_input"), at), null);
  }
});
