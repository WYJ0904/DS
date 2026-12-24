import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const compiled = await build({
  entryPoints: ["server/ds-pricing/gemini-prices.ts"], bundle: true, platform: "node", format: "esm", write: false,
});
const { googleSources } = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].contents).toString("base64"));
const source = id => googleSources.find(entry => entry.id === id);
const today = Date.UTC(2026, 11, 20);
const parse = (text, at = today) => source("google_usd").parse(text, at);
const cache = (text, at = today) => source("google_cache").parse(text, at);

// Structural fixtures, not price receipts. Official MD reviewed on 2026-12-20:
// pricing.md c0866e9257fed36f8dbc1bfbaaefbd4a81c46d0194304b92fe1843b653d5dde8
// caching.md 8cbed79fa0a91b30ddc60b8d30f0be1661a29a6290326c5af6a56ccb51b0859a
const file = "gemini-3.1-flash-lite";
const feature = ["Feature", "Free Tier", "Paid Tier, per 1M tokens in USD"];
const input = ["Input price", "Free of charge", "$1.23 (text / image / video)    \n$99 (audio)"];
const output = ["Output price (including thinking tokens)", "Free of charge", "$5"];
const storage = ["Context caching price", "Not available", "$0.08 (text / image / video) $19 (audio) $6 / 1,000,000 tokens per hour (storage price)"];
const grounding = ["Grounding with Google Search*", "Not available", "$800 per query"];
const url = ["[URL context](/docs/url-context#limitations)", "Free of charge", "Charged as input tokens per model pricing."];
const row = (cells, tag) => ["<tr>", ...cells.map(cell => "<" + tag + ">\n\n" + cell + "\n\n</" + tag + ">"), "</tr>"].join("\n");
const table = rows => ["<table>", "<thead>", row(feature, "th"), "</thead>", "<tbody>",
  ...rows.map((cells, i) => row(cells, i ? "td" : "th")), "</tbody>", "</table>"].join("\n");
const model = (id, rows) => ["## Model {#" + id + "}", "*[`" + id + "`](/docs/models/" + id + ")*",
  "Standard", table(rows), "Batch", table([["Input price", "Free of charge", "$199"]])].join("\n\n");
const doc = ["# Gemini Developer API pricing", model(file, [input, output, storage, grounding]),
  "## Pricing for tools {#pricing-for-tools}", table([grounding, url]),
  "## Notes {#notes}", "Tokens for the `DOCUMENT` modality (for example, PDFs) are billed at the image token rate."].join("\n\n");

test("Google HTML Standard table keeps paid USD, audio exclusions and file parents separate", () => {
  const rates = parse(doc.replaceAll("\n", "\r\n"));
  assert.equal(rates.length, 10);
  assert.ok(rates.every(r => r.meter.model === file));
  const field = name => rates.find(r => r.meter.meter === name);
  assert.equal(field("uncached_input").rates[0].priceMinorUnits.numerator, "123");
  assert.equal(field("output").rates[0].priceMinorUnits.numerator, "500");
  assert.equal(field("cached_input").rates[0].priceMinorUnits.numerator, "8");
  assert.equal(field("cache_storage").rates[0].priceMinorUnits.numerator, "600");
  assert.equal(field("cache_storage").meter.unit, "token_hour");
  assert.equal(field("url_context").billedInMeter.meter, "uncached_input");
  assert.equal(field("document_input_cached_input").billedInMeter.meter, "cached_input");
  const tools = table([grounding, url]);
  for (const change of [doc.replace("model pricing.", "request."), doc.replace(tools, tools.replace("1M", "1k")),
    doc.replace(tools, table([grounding, url, url]))]) {
    assert.ok(!parse(change).some(r => r.meter.meter === "url_context"));
  }
});

test("Google HTML refuses ambiguous tier, model, unit, markup and unknown business fields", () => {
  for (const change of [doc.replace("Standard", "Priority"), doc.replace("Standard", "Standard\nStandard"),
    doc.replace("Standard", "Standard\n" + table([input])), doc.replace("per 1M", "per 1k"),
    doc.replace("USD", "CNY"), doc.replace("Free Tier", "Paid Tier"), doc.replace("/docs/models/", "/other/"),
    doc.replace("$1.23", "<b>$1.23</b>"), doc.replace("<td>", "<td colspan='2'>"),
    doc.replace("Input price", "Input price (audio)"), doc + "\n" + model(file, [input]),
    doc + '\n## Old {% id="' + file + '" %}']) assert.deepEqual(parse(change), []);
  const duplicate = doc.replace(row(input, "th"), row(input, "th") + "\n" + row(input, "td"));
  assert.ok(!parse(duplicate).some(r => r.meter.meter === "uncached_input"));
  assert.ok(parse(duplicate).some(r => r.meter.meter === "output"));
});

test("Google HTML keeps prompt length and Beijing effective-day boundaries", () => {
  const head = "# Gemini Developer API pricing\n";
  const pro = model("gemini-3.1-pro-preview", [["Input price", "Not available", "$1, prompts <= 200k tokens $2, prompts > 200k"]]);
  assert.deepEqual(parse(head + pro)[0].rates.map(r => r.id), ["standard_le200k", "standard_gt200k"]);
  const dated = head + model("gemini-3.8-flash", [["Input price", "Free of charge", "$1 through December 31, 2026. $3 starting January 1, 2027."]]);
  const boundary = Date.UTC(2026, 11, 30, 16);
  assert.equal(parse(dated, boundary - 1)[0].rates[0].priceMinorUnits.numerator, "100");
  assert.deepEqual(parse(dated, boundary), []);
  assert.deepEqual(parse(dated, boundary + 2 * 86400000 - 1), []);
  assert.equal(parse(dated, boundary + 2 * 86400000)[0].rates[0].priceMinorUnits.numerator, "300");
});

const enabled = "Implicit caching is enabled by default on all Gemini 2.5 and newer models.";
const old = enabled + " You pay no storage fees and no cache-write surcharges.";
const notice = "Starting January 12, 2027, cache writes on all Gemini 4 models cost 1.25x your service tier's base input rate";
const current = ["# Context caching", "> " + notice + ".", "## Implicit caching {#implicit-caching}",
  enabled + " You pay no storage fees. Cache writes have no surcharge today. " + notice + " (see details).",
  "| Gemini Neon (`gemini-4-neon`) | 4,096 | 95% (all tiers) | None |",
  "## Upcoming Gemini 4 caching and pricing changes {#gemini-4-caching-pricing-changes}",
  "Starting January 12, 2027, prompt caching behavior and pricing will update for all Gemini 4 models on the Gemini API.",
  "* Gemini 3 and earlier models: Caching behavior and pricing do not change for Gemini 3 or earlier models."].join("\n\n");

test("Google cache writes stop inheriting base price for Gemini 4 for the entire first ambiguous day, even on source rollback", () => {
  const cutoff = Date.UTC(2027, 0, 10, 16);
  const fourth = row => row.meter.model.startsWith("gemini-4-");
  assert.deepEqual(cache(current).filter(fourth).map(r => r.meter.model), ["gemini-4-neon"]);
  for (const sourceText of [current, old]) {
    assert.ok(cache(sourceText, cutoff - 1).some(fourth));
    for (const at of [cutoff, cutoff + 86400000 - 1, Date.UTC(2027, 0, 15)]) {
      const rates = cache(sourceText, at);
      assert.ok(!rates.some(fourth));
      assert.equal(rates.find(r => r.meter.model === file).billedInMeter.meter, "uncached_input");
    }
  }
  for (const changed of [current.replace("January 12", "January 10"), current.replace("no surcharge", "a surcharge"),
    current.replace("do not change", "change"), current.replace(enabled, ""), current + "\n## Again {#implicit-caching}"]) {
    assert.deepEqual(cache(changed), []);
  }
});
