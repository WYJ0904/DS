import { openAIModelMetadata, reviewedOpenAIModelIds } from "../ds-models/openai-catalog";
import { scope, usdRate, type ForeignPriceSource, type ForeignTariff } from "./foreign-tariff";

function openAiMeters(model: string) {
  const reference = openAIModelMetadata(model)!.publishedPrice;
  return ["uncached_input", "output", ...(reference.cachedInputMicrosPerMillion !== null ? ["cached_input"] : []),
    ...(reference.cacheWrite30mMicrosPerMillion !== null ? ["cache_write"] : [])];
}

const simpleHeader = ["Model", "Input", "Output", "Cached input"];
const contextHeader = ["Model", ...["Short", "Long"].flatMap(context =>
  ["input", "output", "cached input", "30m write", "12h write"].map(field => context + " context " + field))];
const cells = (row: string) => row.slice(1, -1).split("|").map(field => field.trim());

// The two reviewed layouts have different wording for the same cutoff and different section boundaries.
// DS uses default Responses pricing, never a discounted background completion window.
const legacyContext = "Short context: ≤272K input tokens. Long context: >272K input tokens.";
const textTokensAnchor = '<a id="text-tokens"></a>';
const flagshipIntro = [
  "Flagship models",
  "For models and service tiers with **Long** rates, use **Short** for requests with up to 272,000 input tokens, including cached input. "
    + "Above 272,000 input tokens, Long rates apply to all input and output tokens in that request.",
  "Speed",
  "Prices per 1M tokens.",
  "Standard",
].join("\n");
const flagshipEnd = [
  '<a id="background-completion-windows"></a>',
  "For GPT‑6.3 Astra, GPT‑6.2 Astra, GPT‑6.2 Sol, GPT‑6.1 Terra, and GPT‑6 Luna, model token rates for "
    + "[eligible background requests](https://developers.openai.com/api/docs/guides/background.md#use-discounted-completion-windows) "
    + "are 30% below Standard for the 2‑hour completion window and 40% below Standard for the 8‑hour completion window.",
  "Fast",
].join("\n");
const pricingLines = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean).join("\n");

function parseOpenAiPrices(document: string): ForeignTariff[] {
  const doc = document.replace(/\r\n?/gu, "\n");
  const standards = doc.split(/^### Standard pricing data[ \t]*$/gmu);
  if (!doc.startsWith("# Pricing\n") || standards.length !== 2
    || !/Prices per 1M tokens\.\s+Standard\s*$/u.test(standards[0])) return [];
  const [block, following] = standards[1].split(/^### /mu, 2);
  const tables = [...block.matchAll(/(?:^\|[^\n]*\|[ \t]*\n?)+/gmu)];
  if (tables.length !== 2 || block.slice(0, tables[0].index).trim()
    || block.slice(tables[0].index + tables[0][0].length, tables[1].index).trim()) return [];
  const tail = pricingLines(block.slice(tables[1].index + tables[1][0].length));
  const nextHeading = following?.split("\n", 1)[0].trim();
  if (nextHeading === "Fast pricing data") {
    const intro = standards[0].split(textTokensAnchor);
    if (intro.length !== 2 || pricingLines(intro[1]) !== flagshipIntro || tail !== flagshipEnd || doc.includes(legacyContext)) return [];
  } else if (nextHeading !== "Batch pricing data" || tail !== "Batch" || !doc.includes(legacyContext)
    || standards[0].includes("For models and service tiers with **Long** rates")) return [];
  const rows = new Map<string, { values: string[]; context: boolean }[]>();
  for (const [i, match] of tables.entries()) {
    const [header, separator, ...data] = match[0].trim().split("\n").map(cells);
    const expected = i === 0 ? contextHeader : simpleHeader;
    if (header.length !== expected.length || expected.some((field, index) => header[index] !== field)
      || separator?.length !== header.length || !separator.every(field => /^:?-{2,}:?$/u.test(field))) return [];
    for (const [label, ...values] of data) {
      const model = label.replace(/ \(<272K context length\)$/u, "");
      // Unknown variants or annotations beside an exact ID are unreviewed coverage for that model.
      const id = model.split(/\s/u)[0];
      if (!openAIModelMetadata(id)) continue;
      const candidates = rows.get(id) ?? [];
      candidates.push({ values: model === id && values.length + 1 === header.length ? values : [], context: i === 0 });
      rows.set(id, candidates);
    }
  }
  return reviewedOpenAIModelIds.flatMap(model => {
    const found = rows.get(model);
    if (found?.length !== 1) return [];
    const { values, context } = found[0];
    if (!values.length) return [];
    const columns = ["uncached_input", "output", "cached_input", "cache_write"];
    const expected = openAiMeters(model);
    const result: ForeignTariff[] = [];
    for (const [index, name] of columns.entries()) {
      const prices = context ? [values[index], values[index + 5]] : [values[index] ?? "-"];
      if (!expected.includes(name)) {
        if (prices.every(price => price === "-")) continue;
        return []; // A new independent meter requires review of the usage contract.
      }
      try {
        const rates = prices.map((price, tier) => usdRate(context ? (tier === 0 ? "standard_short" : "standard_long") : "standard", price));
        result.push({ meter: scope("openai", model, name).meter, rates });
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "OFFICIAL_PRICING_SOURCE_CHANGED") throw error;
      }
    }
    return result;
  });
}

const reasoningScopes = reviewedOpenAIModelIds.map(model => scope("openai", model, "reasoning"));
const implicitWriteScopes = reviewedOpenAIModelIds.filter(model => !openAiMeters(model).includes("cache_write"))
  .map(model => scope("openai", model, "cache_write"));
export const openAiSources: ForeignPriceSource[] = [
  { id: "openai_usd", provider: "openai", url: "https://developers.openai.com/api/docs/pricing.md",
    scopes: reviewedOpenAIModelIds.flatMap(model => openAiMeters(model).map(name => scope("openai", model, name))),
    parse: parseOpenAiPrices },
  { id: "openai_reasoning", provider: "openai", url: "https://developers.openai.com/api/docs/guides/reasoning.md",
    scopes: reasoningScopes, parse(document) {
      const text = document.replace(/\s+/gu, " ");
      return text.startsWith("# Reasoning models ")
        && text.includes("are billed as [output tokens](https://openai.com/api/pricing).")
        ? reasoningScopes.map(({ meter }) => ({ meter, billedInMeter: { ...meter, meter: "output" } })) : [];
    } },
  { id: "openai_cache", provider: "openai", url: "https://developers.openai.com/api/docs/guides/prompt-caching.md",
    scopes: implicitWriteScopes, parse(document) {
      const table = document.split("## Summary of model differences")[1]?.split(/\n## /u)[0] ?? "";
      const lines = table.split(/\r?\n/u).filter(line => line.startsWith("|")).map(cells);
      const write = lines.filter(row => row[0] === "Cache write charge");
      return lines[0]?.join("|") === "Behavior|GPT-5.6 and later|GPT-5.5 and GPT-5.5 Pro|Other earlier models"
        && write.length === 1 && write[0].length === 4 && write[0].slice(2).every(value => value === "No additional cache-write charge")
        ? implicitWriteScopes.map(({ meter }) => ({ meter, billedInMeter: { ...meter, meter: "uncached_input" } })) : [];
    } },
];
