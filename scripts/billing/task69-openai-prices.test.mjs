import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const compiled = await build({
  entryPoints: ["server/ds-pricing/openai-prices.ts"], bundle: true, platform: "node", format: "esm", write: false,
});
const { openAiSources } = await import("data:text/javascript;base64," +
  Buffer.from(compiled.outputFiles[0].contents).toString("base64"));
const { parse } = openAiSources.find(s => s.id === "openai_usd");

// Layout from the 2026-12-20 public Markdown (SHA-256 989a130e835d578177551c3cad14b97d1294fa60763c2d98fb02d67d06ddac86).
// Deliberately synthetic rates distinguish columns, model allowlisting, and service tiers.
const wide = "| gpt-6.2-astra | $1 | $2 | $0.03 | $4 | $501 | $6 | $7 | $0.08 | $9 | $1001 |";
const text = `# Pricing

<a id="text-tokens"></a>

Flagship models

For models and service tiers with **Long** rates, use **Short** for requests with up to 272,000 input tokens, including cached input. Above 272,000 input tokens, Long rates apply to all input and output tokens in that request.

Speed

    Prices per 1M tokens.

Standard

### Standard pricing data

| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
${wide}
${wide.replace("6.2", "6.3")}

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-5.4-mini | $10 | $11 | $0.0125 |

<a id="background-completion-windows"></a>

For GPT‑6.3 Astra, GPT‑6.2 Astra, GPT‑6.2 Sol, GPT‑6.1 Terra, and GPT‑6 Luna, model token rates for [eligible background requests](https://developers.openai.com/api/docs/guides/background.md#use-discounted-completion-windows) are 30% below Standard for the 2‑hour completion window and 40% below Standard for the 8‑hour completion window.

Fast

### Fast pricing data

${wide.replaceAll("$", "$99")}
`;

test("Standard rates exclude Fast, background discounts, 12-hour writes and unreviewed models", () => {
  const prices = parse(text);
  assert.deepEqual(parse(text.replaceAll("\n", "\r\n")), prices);
  assert.equal(prices.length, 7);
  assert.deepEqual([...new Set(prices.map(t => t.meter.model))].sort(), ["gpt-5.4-mini", "gpt-6.2-astra"]);
  const expected = { uncached_input: ["100", "600"], output: ["200", "700"], cached_input: ["3", "8"], cache_write: ["400", "900"] };
  for (const [name, cents] of Object.entries(expected)) {
    const { rates } = prices.find(t => t.meter.model === "gpt-6.2-astra" && t.meter.meter === name);
    assert.deepEqual(rates.map(r => r.id), ["standard_short", "standard_long"]);
    assert.deepEqual(rates.map(r => r.priceMinorUnits), cents.map(numerator => ({ numerator, denominator: "1" })));
  }
  const small = prices.find(t => t.meter.model === "gpt-5.4-mini" && t.meter.meter === "cached_input");
  assert.deepEqual(small.rates.map(r => r.id), ["standard"]);
  assert.deepEqual(small.rates[0].priceMinorUnits, { numerator: "125", denominator: "100" });
  assert.ok(prices.every(t => t.rates.every(r => r.priceForUnits === "1000000")));
});

test("Changed tier semantics, units, annotations or table boundaries fail closed", () => {
  for (const [from, to] of [
    ['<a id="text-tokens"></a>', '<a id="text-tokens"></a>\n<a id="text-tokens"></a>'],
    ["up to 272,000", "up to 128,000"], ["Above 272,000", "Above 272,001"],
    ["including cached", "excluding cached"], ["all input and output", "excess input and output"],
    ["per 1M", "per 1K"], ["Short context 30m write", "Short context 12h write"],
    ["Long context input", "Long context audio input"], ["eligible background requests", "all requests"],
    ["30% below", "30% above"], ["\nFast\n", "\nBatch\n"], ["### Fast pricing data", "### Batch pricing data"],
    ["### Standard pricing data", "### Standard pricing data\n### Standard pricing data"],
    ["| Model | Input", "Different billing basis\n| Model | Input"],
    ["<a id=\"background-completion-windows\">", "| Model | Input |\n<a id=\"background-completion-windows\">"],
    ["| --- | --- | --- | --- |\n| gpt-5.4-mini | $10 | $11 | $0.0125 |", ""],
  ]) {
    assert.ok(text.includes(from));
    assert.deepEqual(parse(text.replace(from, to)), [], from);
  }
  assert.deepEqual(parse(text + "Short context: ≤272K input tokens. Long context: >272K input tokens."), []);
});

test("Duplicate variants or invalid rates cannot inherit values from Fast or another meter", () => {
  for (const extra of [wide, wide.replace("astra", "astra (another tier)")]) {
    const prices = parse(text.replace(wide, wide + "\n" + extra));
    assert.equal(prices.length, 3);
    assert.ok(prices.every(t => t.meter.model === "gpt-5.4-mini"));
  }
  for (const amount of ["-", "$0", "$0.0000001", "9", "€9"]) {
    const prices = parse(text.replace("$9 |", amount + " |"));
    assert.equal(prices.length, 6);
    assert.ok(prices.every(t => t.meter.meter !== "cache_write"));
  }
});
