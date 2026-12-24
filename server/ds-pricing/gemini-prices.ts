import { reviewedGoogleModelIds } from "../ds-context/capabilities";
import { scope, usdRate, type ForeignPriceSource, type ForeignTariff } from "./foreign-tariff";
import { beijingPricingDay, dsPricingDayMs } from "./source";

const noExactPaidModel = new Set(["gemini-2.5-pro", "gemini-2.5-flash", "gemini-3.7-flash", "gemma-4-26b-a4b-it", "gemma-4-31b-it"]);
const pricedModels = reviewedGoogleModelIds.filter(model => !noExactPaidModel.has(model));
const fileModel = "gemini-3.1-flash-lite";
const standardHeader = ["Feature", "Free Tier", "Paid Tier, per 1M tokens in USD"];
export const geminiFileParents = new Map([
  ["image_input_cached_input", "cached_input"], ["image_input_uncached_input", "uncached_input"],
  ["document_input_cached_input", "cached_input"], ["document_input_uncached_input", "uncached_input"],
  ["url_context", "uncached_input"],
]);

// The pricing document has no exact paid rate for redirected IDs or hosted Gemma.
// Block the full Beijing day where a documented shutdown can start in any timezone.
export function googleModelReviewable(model: string, at: number) {
  return pricedModels.includes(model) && (model !== fileModel || at < Date.UTC(2027, 4, 5, 16));
}

// A published price can remain effective for the entire Beijing day. Exclude
// the first day overlapping the announced change anywhere (no timezone given).
export function googleCacheIncluded(model: string, at: number) {
  return !model.startsWith("gemini-4-")
    || beijingPricingDay(at) + dsPricingDayMs <= Date.UTC(2027, 0, 11, 10);
}

function modelMeters(model: string) {
  if (noExactPaidModel.has(model)) return ["uncached_input", "output"];
  return ["uncached_input", "output", "cached_input", "reasoning", ...(model.startsWith("gemini-4-") ? [] : ["cache_storage"]),
    ...(model === fileModel ? geminiFileParents.keys() : [])];
}

function tableCells(table: string) {
  return table.trim().split(/^\s*---\s*$/mu).map(row => row.trim().split(/^\s*\* /mu).slice(1)
    .map(cell => cell.trim().replace(/\s+/gu, " ")));
}

function uniqueSection(document: string, id: string) {
  const matches = document.split(/^## /gmu).filter(section => {
    const heading = section.split("\n", 1)[0];
    return heading.endsWith('{% id="' + id + '" %}') || heading.endsWith(" {#" + id + "}");
  });
  return matches.length === 1 ? matches[0] : "";
}

// The current Markdown renders literal HTML. Only consume complete, rectangular
// tables in the published shape. Never strip tags from qualifiers or join cells.
function htmlTable(section: string) {
  const tables = section.match(/<table>[\s\S]*?<\/table>/gu);
  if (tables?.length !== 1 || section.split("<table").length !== 2) return [];
  const table = tables[0].replace(/\s+/gu, " ");
  const parts = /^<table> <thead> (<tr> .*? <\/tr>) <\/thead> <tbody> (<tr> .* <\/tr>) <\/tbody> <\/table>$/u.exec(table);
  if (!parts) return [];
  const rows = [parts[1], ...parts[2].split(/ (?=<tr>)/u)];
  const parsed = rows.map((row, i) => {
    const tag = i < 2 ? "th" : "td";
    const start = "<tr> <" + tag + "> ", end = " </" + tag + "> </tr>";
    if (!row.startsWith(start) || !row.endsWith(end)) return [];
    const cells = row.slice(start.length, -end.length).split(" </" + tag + "> <" + tag + "> ");
    return cells.every(cell => cell && !/<(?!=)/u.test(cell)) ? cells : [];
  });
  return parsed.every(row => row.length === 3) && standardHeader.every((name, i) => parsed[0][i] === name) ? parsed : [];
}

function standardTable(section: string) {
  let cells: string[][];
  if (section.split("\n", 1)[0].includes(" {#")) {
    const tiers = section.split(/^Standard$/mu);
    if (tiers.length !== 2 || !tiers[1].trimStart().startsWith("<table>") || section.includes("{% tab")) return [];
    cells = htmlTable(tiers[1].split(/^(?:Batch|Flex|Priority)$/mu, 1)[0]);
    // The new format uses a literal footnote marker rather than a sup directive.
    for (const row of cells) if (row[0] === "Grounding with Google Search*") row[0] = "Grounding with Google Search";
  } else {
    const tabs = [...section.matchAll(/\{% tab title="Standard" %\}([\s\S]*?)\{% \/tab %\}/gu)];
    if (tabs.length !== 1 || section.includes("<table")) return [];
    const matches = [...tabs[0][1].matchAll(/\{% table %\}([\s\S]*?)\{% \/table %\}/gu)];
    if (matches.length !== 1) return [];
    cells = tableCells(matches[0][1]);
  }
  const [header = [], ...rows] = cells;
  if (header.length !== 3 || !standardHeader.every((name, index) => header[index] === name)
    || rows.some(row => row.length !== 3)) return [];
  const known = /^(?:Input price(?: \(text, image, video\))?|Output price \(including thinking tokens\)|Context caching price|Grounding with Google (?:Search|Maps)(?:\{% sup %\}\*+\{% \/sup %\})?|Used to improve our products)$/u;
  return rows.every(row => known.test(row[0])) ? rows : [];
}

function usdComponents(value: string) {
  const pieces = value.split(/(?=\$)/u);
  return pieces.map(piece => {
    const match = /^(\$(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,6})?)(.*)$/u.exec(piece.trim());
    if (!match) throw new Error("OFFICIAL_PRICING_SOURCE_CHANGED");
    return { price: match[1], qualifier: match[2].trim() };
  });
}

type Component = ReturnType<typeof usdComponents>[number];

function applicableRates(parts: Component[], at: number) {
  const [first, second] = parts;
  if (!first) return [];
  if (parts.length === 1 && ["", "(text / image / video / audio)", "Implicit caching only (explicit caching is not supported)."].includes(first.qualifier)) {
    return [usdRate("standard", first.price)];
  }
  if (parts.length !== 2) return [];
  if (first.qualifier === "(text / image / video)" && second.qualifier === "(audio)") {
    // DS supplies text or image/PDF tokens to these exact models. Out-of-band audio has its own supplier rate.
    return [usdRate("standard_text_image_video", first.price)];
  }
  if (first.qualifier === ", prompts <= 200k tokens" && /^, prompts > 200k(?: tokens)?$/u.test(second.qualifier)) {
    return [usdRate("standard_le200k", first.price), usdRate("standard_gt200k", second.price)];
  }
  if (first.qualifier === "through December 31, 2026." && second.qualifier === "starting January 1, 2027.") {
    // The table doesn't name a timezone. Publish only if the whole Beijing verification day
    // is on one side of the date in every timezone (UTC+14 to UTC-12).
    const start = beijingPricingDay(at);
    if (start + dsPricingDayMs <= Date.UTC(2026, 11, 31, 10)) return [usdRate("standard_through_20261231", first.price)];
    if (start >= Date.UTC(2027, 0, 1, 12)) return [usdRate("standard_from_20270101", second.price)];
  }
  return [];
}

function priced(model: string, meter: string, parts: Component[], at: number): ForeignTariff[] {
  const rates = applicableRates(parts, at);
  return rates.length ? [{ meter: scope("google", model, meter).meter, rates }] : [];
}

const storageUnit = "/ 1,000,000 tokens per hour (storage price)";
function parsePaymentRow(model: string, field: string, value: string, at: number): ForeignTariff[] {
  const parts = usdComponents(value);
  if (field === "Input price" || field === "Input price (text, image, video)") return priced(model, "uncached_input", parts, at);
  if (field === "Output price (including thinking tokens)") {
    const output = priced(model, "output", parts, at);
    return output.length ? [...output, { meter: scope("google", model, "reasoning").meter, billedInMeter: output[0].meter }] : [];
  }
  const read = parts.filter(part => !part.qualifier.startsWith(storageUnit));
  const storage = parts.filter(part => part.qualifier.startsWith(storageUnit)).map(part => ({
    price: part.price, qualifier: part.qualifier.slice(storageUnit.length).trim(),
  }));
  return [...priced(model, "cached_input", read, at), ...(model.startsWith("gemini-4-") ? [] : priced(model, "cache_storage", storage, at))];
}

function parseGooglePrices(document: string, at: number): ForeignTariff[] {
  const doc = document.replace(/\r\n?/gu, "\n");
  if (!/^# Gemini Developer API pricing$/mu.test(doc) || !Number.isSafeInteger(at) || at < 0) return [];
  const normalized = doc.replace(/\s+/gu, " ");
  const tools = uniqueSection(doc, "pricing-for-tools");
  const urlRows = htmlTable(tools).filter(row => row[0]?.startsWith("[URL context]"));
  const paidUrlContext = tools.includes(" {#pricing-for-tools}")
    ? urlRows.length === 1 && urlRows[0].length === 3 && urlRows[0][0] === "[URL context](/docs/url-context#limitations)"
      && urlRows[0][1] === "Free of charge" && urlRows[0][2] === "Charged as input tokens per model pricing."
    : tools.replace(/\s+/gu, " ")
      .includes("* [URL context](/docs/url-context#limitations) * Free of charge * Charged as input tokens per model pricing.");
  const pdfUsesImage = normalized.includes("Tokens for the `DOCUMENT` modality (for example, PDFs) are billed at the image token rate.");
  return pricedModels.flatMap(model => {
    if (!googleModelReviewable(model, at)) return [];
    const section = uniqueSection(doc, model);
    const link = "[`" + model + "`](/docs/models/" + model + ")";
    const html = section.split("\n", 1)[0].endsWith(" {#" + model + "}");
    if (html ? !section.slice(section.indexOf("\n")).trimStart().startsWith("*" + link) : !section.includes(link)) return [];
    const rows = standardTable(section);
    const tariffs: ForeignTariff[] = [];
    for (const [field, , paidCell] of rows) {
      if (!/^(?:Input price|Output price|Context caching price)/u.test(field)) continue;
      const related = rows.filter(([name]) => name.split(" (")[0] === field.split(" (")[0]);
      if (related.length !== 1) continue;
      try {
        tariffs.push(...parsePaymentRow(model, field, paidCell, at));
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "OFFICIAL_PRICING_SOURCE_CHANGED") throw error;
      }
    }
    if (model === fileModel) {
      for (const [name, parent] of geminiFileParents) {
        if (name === "url_context" && !paidUrlContext || name.startsWith("document_input_") && !pdfUsesImage) continue;
        const input = tariffs.find(tariff => tariff.meter.meter === parent && "rates" in tariff
          && tariff.rates.some(rate => rate.id === "standard_text_image_video"));
        if (input) tariffs.push({ meter: scope("google", model, name).meter, billedInMeter: input.meter });
      }
    }
    return tariffs;
  });
}

const writeScopes = pricedModels.map(model => scope("google", model, "cache_write"));
export const googleSources: ForeignPriceSource[] = [
  { id: "google_usd", provider: "google", url: "https://aistudio.google.com/docs/pricing.md",
    scopes: reviewedGoogleModelIds.flatMap(model => modelMeters(model).map(name => scope("google", model, name))),
    parse: parseGooglePrices },
  { id: "google_cache", provider: "google", url: "https://aistudio.google.com/docs/caching.md",
    scopes: writeScopes, parse(document, at) {
      if (!Number.isSafeInteger(at) || at < 0) return [];
      const doc = document.replace(/\r\n?/gu, "\n");
      const implicit = uniqueSection(doc, "implicit-caching").replace(/\s+/gu, " ");
      const changes = uniqueSection(doc, "gemini-4-caching-pricing-changes").replace(/\s+/gu, " ");
      const text = doc.replace(/\s+/gu, " ");
      const legacy = !doc.includes("cache writes on all Gemini 4") && !doc.includes("gemini-4-caching-pricing-changes")
        && text.includes("You pay no storage fees and no cache-write surcharges.");
      const current = /^# Context caching$/mu.test(doc)
        && doc.split(/^## /mu, 1)[0].includes("Starting January 12, 2027, cache writes on all Gemini 4 models cost 1.25x your service tier's base input rate.")
        && implicit.includes("You pay no storage fees. Cache writes have no surcharge today. Starting January 12, 2027, cache writes on all Gemini 4 models cost 1.25x your service tier's base input rate (see ")
        && changes.includes("Starting January 12, 2027, prompt caching behavior and pricing will update for all Gemini 4 models on the Gemini API.")
        && changes.includes("Caching behavior and pricing do not change for Gemini 3 or earlier models.");
      if ((!legacy && !current) || !(legacy ? text : implicit)
        .includes("Implicit caching is enabled by default on all Gemini 2.5 and newer models.")) return [];
      return writeScopes.filter(({ meter: { model } }) => googleModelReviewable(model, at)
        && googleCacheIncluded(model, at)
        && (!model.startsWith("gemini-4-") || legacy || implicit.includes("(`" + model + "`)")))
        .map(({ meter }) => ({ meter, billedInMeter: { ...meter, meter: "uncached_input" } }));
    } },
];
