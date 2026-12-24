import type { ModelProvider } from "../contracts/ds-models";
import type { SupplierMeter } from "./calls";

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
const counterKeys = new Set(("prompt_tokens completion_tokens total_tokens prompt_cache_hit_tokens prompt_cache_miss_tokens "
  + "input_tokens output_tokens cached_tokens cache_write_tokens ttl_12h_tokens ttl_30m_tokens reasoning_tokens safety_tokens "
  + "tool_search tool_fetch tool_image_search promptTokenCount candidatesTokenCount cachedContentTokenCount "
  + "thoughtsTokenCount toolUsePromptTokenCount totalTokenCount tokenCount").split(" "));
const details = new Set(("input_tokens_details prompt_tokens_details output_tokens_details completion_tokens_details "
  + "cache_write_tokens_details server_tool_use").split(" "));
const modalities = new Set(["promptTokensDetails", "cacheTokensDetails", "candidatesTokensDetails", "toolUsePromptTokensDetails"]);

// Keep the supplier's field names, modality and integer quantities. Provider message content,
// URL, labels and arbitrary strings have no place in the accounting record.
export function modelUsageSnapshot(raw: unknown, depth = 0): Fields {
  const result: Fields = {};
  for (const [key, value] of Object.entries(fields(raw))) {
    if (counterKeys.has(key)) result[key] = typeof value === "number" && Number.isFinite(value) ? value : null;
    else if (details.has(key) && depth < 2) result[key] = modelUsageSnapshot(value, depth + 1);
    else if (modalities.has(key)) {
      const split = modalityCounts(value);
      result[key] = split ? [...split].map(([modality, tokenCount]) => ({modality, tokenCount})) : null;
    }
  }
  return result;
}

function modalityCounts(value: unknown) {
  if (!Array.isArray(value) || value.length > 5) return null;
  const split = new Map<string, number>();
  for (const item of value) {
    const { modality, tokenCount } = fields(item);
    const units = count(tokenCount);
    if (typeof modality !== "string" || !["TEXT","IMAGE","AUDIO","VIDEO","DOCUMENT"].includes(modality)
      || units === undefined || split.has(modality)) return null;
    split.set(modality, units);
  }
  return split;
}

export function normalizeModelUsage(provider: ModelProvider, value: unknown) {
  const raw = fields(value);
  const gemini = provider === "google";
  const responses = "input_tokens" in raw;
  const input = count(gemini ? raw.promptTokenCount : responses ? raw.input_tokens : raw.prompt_tokens);
  const generated = count(gemini ? raw.candidatesTokenCount : responses ? raw.output_tokens : raw.completion_tokens);
  const total = count(gemini ? raw.totalTokenCount : raw.total_tokens);
  const inputDetail = fields(raw.input_tokens_details);
  const reportedHit = count(raw.prompt_cache_hit_tokens);
  const detailedHit = count(fields(raw.prompt_tokens_details).cached_tokens);
  const cache = gemini ? count(raw.cachedContentTokenCount) : responses ? count(inputDetail.cached_tokens) : reportedHit ?? detailedHit;
  const write = count(inputDetail.cache_write_tokens);
  const miss = count(raw.prompt_cache_miss_tokens);
  const reasoning = count(gemini ? raw.thoughtsTokenCount : fields(responses ? raw.output_tokens_details : raw.completion_tokens_details).reasoning_tokens);
  const safety = provider === "deepseek" && !responses ? count(fields(raw.completion_tokens_details).safety_tokens) : undefined;
  const toolInput = count(raw.toolUsePromptTokenCount);
  const meters: SupplierMeter[] = [];
  function meter(name: string, units: number | undefined, includedIn?: string, unit = "token") {
    if (units !== undefined) meters.push({meter: name, unit, units: String(units), ...(includedIn ? {includedIn} : {})});
  }
  function invalidCounters(node: Fields): boolean {
    return Object.entries(node).some(([key, n]) =>
      counterKeys.has(key) && count(n) === undefined || details.has(key) && invalidCounters(fields(n)));
  }
  const conflictingHit = reportedHit !== undefined && detailedHit !== undefined && reportedHit !== detailedHit;
  let incomplete = input === undefined || generated === undefined || invalidCounters(raw) || conflictingHit;
  const splitKnown = !conflictingHit && input !== undefined && cache !== undefined && cache + (write ?? 0) <= input
    && (miss === undefined || miss === input - cache - (write ?? 0));
  if (splitKnown) {
    meter("uncached_input", input - cache - (write ?? 0));
    meter("cached_input", cache);
    meter("cache_write", write);
  } else {
    meter("input", input);
    if (cache !== undefined || write !== undefined || miss !== undefined) incomplete = true;
  }
  meter("output", generated);
  if (reasoning !== undefined && (gemini || generated === undefined || reasoning <= generated)) {
    meter("reasoning", reasoning, gemini ? undefined : "output");
  } else if (reasoning !== undefined) incomplete = true;
  if (safety !== undefined && generated !== undefined) {
    if (safety > generated) incomplete = true;
    else meter("safety_output", safety, "output");
  }
  // Gemini reports tool-use prompts and thoughts separately from prompt/candidate counts.
  if (gemini) meter("tool_input", toolInput);
  const expected = input !== undefined && generated !== undefined
    ? input + generated + (gemini ? (reasoning ?? 0) + (toolInput ?? 0) : 0) : undefined;
  if (total !== undefined && expected !== undefined && total !== expected) incomplete = true;
  const ttl = fields(inputDetail.cache_write_tokens_details);
  const shortWrite = count(ttl.ttl_30m_tokens);
  const longWrite = count(ttl.ttl_12h_tokens);
  if (shortWrite !== undefined || longWrite !== undefined) {
    meter("cache_write_30m", shortWrite, "cache_write");
    meter("cache_write_12h", longWrite, "cache_write");
    if (write === undefined || shortWrite === undefined || longWrite === undefined || shortWrite + longWrite !== write) incomplete = true;
  }
  if (provider === "deepseek") {
    const native = fields(raw.server_tool_use);
    for (const name of ["tool_search", "tool_fetch", "tool_image_search"]) {
      meter(name, count(native[name]), "model_tokens", "request");
    }
  }
  if (gemini) {
    const splits = new Map<string, Map<string, number>>();
    const sum = (values: Map<string, number>) => [...values.values()].reduce((a, b) => a + b, 0);
    for (const [key, group, parent] of [["promptTokensDetails", "input", input], ["cacheTokensDetails", "cached_input", cache],
      ["candidatesTokensDetails", "output", generated], ["toolUsePromptTokensDetails", "tool_input", toolInput]] as const) {
      if (raw[key] === undefined) continue;
      const values = modalityCounts(raw[key]);
      if (!values || parent !== undefined && sum(values) > parent) {
        incomplete = true;
        continue;
      }
      for (const [modality, quantity] of values) meter(group + "_" + modality.toLowerCase(), quantity, group);
      splits.set(group, values);
    }
    const prompt = splits.get("input");
    const cached = splits.get("cached_input");
    if (prompt && input === sum(prompt) && cached && [...cached].some(([kind, n]) => n > (prompt.get(kind) ?? 0))) {
      incomplete = true;
    }
    if (!incomplete && splitKnown && prompt && sum(prompt) === input && (cache === 0 || cached && sum(cached) === cache)) {
      for (const [kind, n] of prompt) meter("uncached_input_" + kind.toLowerCase(), n - (cached?.get(kind) ?? 0), "uncached_input");
    }
  }
  return {meters, incomplete, tokens: incomplete ? null : expected ?? null};
}
