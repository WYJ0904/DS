import type { PriceMeter } from "../contracts/ds-pricing";
import { voiceLimits } from "../contracts/ds-voice";
import { openAIModelMetadata } from "../ds-models/openai-catalog";
import type { SupplierCallResult, SupplierMeter } from "../ds-usage/calls";
import { normalizeModelUsage } from "../ds-usage/model-usage";
import { canonicalDeepSeekPriceModel } from "./deepseek";
import type { CallSaleLine, CallSaleScope } from "./usage-sale";

type SaleQuantity = { meter: PriceMeter; units: string };
type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Fields : {};
const counter = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

// Official model cards identify these exact default snapshots. An unfamiliar date suffix never establishes equivalence.
const openAiSnapshots = new Map([
  ["gpt-5.2", "gpt-5.2-2025-12-11"], ["gpt-5.2-pro", "gpt-5.2-pro-2025-12-11"],
  ["gpt-5.4", "gpt-5.4-2026-03-05"], ["gpt-5.4-pro", "gpt-5.4-pro-2026-03-05"],
  ["gpt-5.4-mini", "gpt-5.4-mini-2026-03-17"], ["gpt-5.5", "gpt-5.5-2026-04-23"],
]);

function pricedModel(call: CallSaleScope, actual: string | null | undefined) {
  if (!call.model || !actual) return null;
  if (call.provider === "deepseek") {
    const model = canonicalDeepSeekPriceModel(call.model);
    return model && canonicalDeepSeekPriceModel(actual) === model ? model : null;
  }
  return actual === call.model || call.provider === "openai" && actual === openAiSnapshots.get(call.model) ? call.model : null;
}

function agreesWithRaw(reported: readonly SupplierMeter[], decoded: readonly SupplierMeter[]) {
  const raw = new Map(decoded.map(entry => [entry.meter, entry]));
  if (raw.size !== decoded.length || new Set(reported.map(entry => entry.meter)).size !== reported.length) return false;
  return reported.every(item => {
    const match = raw.get(item.meter);
    return match?.unit === item.unit && match.units === item.units;
  });
}

function standalone(call: CallSaleScope, result: SupplierCallResult, lines: readonly CallSaleLine[]): SaleQuantity[] | null {
  if (call.provider !== "deepseek" || result.actualModel || result.meters?.length !== 1) return null;
  const raw = fields(result.rawUsage);
  const observed = result.meters[0];
  if (raw.http_status !== undefined && (!counter(raw.http_status) || raw.http_status < 200 || raw.http_status >= 300)) return null;
  let amount: number;
  let service: string;
  switch (call.activity) {
    case "voice_asr":
    case "video_asr":
      service = "standalone_asr";
      if (observed.meter !== "audio_duration" || observed.unit !== "second"
        || !counter(raw.duration_ms) || raw.duration_ms === 0 || raw.duration_ms > 120_000) return null;
      amount = Math.ceil(raw.duration_ms / 1000);
      break;
    case "search":
    case "read": {
      service = call.activity === "search" ? "standalone_search" : "standalone_fetch";
      if (observed.meter !== "successful_requests" || observed.unit !== "request" || raw.http_status === undefined) return null;
      if (typeof raw.produced === "boolean") amount = raw.produced ? 1 : 0;
      else if (counter(raw.result_count)) amount = raw.result_count > 0 ? 1 : 0;
      else return null;
      break;
    }
    case "ocr":
    case "parse":
      service = call.activity === "ocr" ? "standalone_ocr" : "files";
      if (observed.meter !== "pages" || observed.unit !== "page"
        || !counter(raw.page_count) || raw.page_count === 0) return null;
      amount = raw.page_count;
      break;
    default:
      return null;
  }
  const meter = lines.find(line => line.reference.meter.model === null && line.reference.meter.provider === "deepseek"
    && line.reference.meter.service === service && line.reference.meter.meter === observed.meter
    && line.reference.meter.unit === observed.unit)?.reference.meter;
  return meter && observed.units === String(amount) ? [{ meter, units: observed.units }] : null;
}

function geminiDetails(raw: Fields, quantities: Map<string, number>, cached: number, input: number, generated: number, tools: number) {
  const totals = new Map<string, Map<string, number>>();
  for (const [group, total] of [["promptTokensDetails", input], ["cacheTokensDetails", cached], ["candidatesTokensDetails", generated],
    ["toolUsePromptTokensDetails", tools]] as const) {
    if (raw[group] === undefined) continue;
    if (!Array.isArray(raw[group])) return false;
    const split = new Map<string, number>();
    let sum = 0;
    for (const item of raw[group]) {
      const { modality, tokenCount } = fields(item);
      if (typeof modality !== "string" || !counter(tokenCount) || split.has(modality)
        || tokenCount > 0 && !["TEXT", "IMAGE", "DOCUMENT"].includes(modality)) return false;
      split.set(modality, tokenCount);
      sum += tokenCount;
    }
    if (sum !== total || !Number.isSafeInteger(sum)) return false;
    totals.set(group, split);
  }
  const prompt = totals.get("promptTokensDetails");
  const hits = totals.get("cacheTokensDetails");
  // Only allocate modalities when the split is proven; aggregate parent token quantities are independently measured.
  if (!prompt || cached > 0 && !hits) return true;
  if (hits && [...hits].some(([name, n]) => n > (prompt.get(name) ?? 0))) return false;
  for (const [modality, name] of [["IMAGE", "image_input"], ["DOCUMENT", "document_input"]]) {
    const count = prompt.get(modality) ?? 0;
    if (!count) continue;
    const hit = hits?.get(modality) ?? 0;
    if (hit) quantities.set(name + "_cached_input", hit);
    if (count > hit) quantities.set(name + "_uncached_input", count - hit);
  }
  return true;
}

/** Convert terminal supplier evidence to quantities for its pre-dispatch locks. */
export function normalizeCallSaleMeters(call: CallSaleScope, result: SupplierCallResult, lines: readonly CallSaleLine[]): SaleQuantity[] | null {
  if (result.incomplete || (result.status !== "completed" && result.terminalUsage !== true)) return null;
  if (call.activity === "voice_tts") {
    const submitted = result.submittedTtsCharacters;
    if (call.provider !== "deepseek" || call.model !== null || result.actualModel || result.status !== "completed"
      || !counter(submitted) || submitted === 0 || submitted > voiceLimits.maxTextCharacters) return null;
    const meter = lines.find(({ reference }) => {
      const scope = reference.meter;
      return scope.provider === "deepseek" && scope.model === null && scope.service === "standalone_tts"
        && scope.meter === "characters" && scope.unit === "character";
    })?.reference.meter;
    return meter ? [{ meter, units: String(submitted) }] : null;
  }
  if (!result.meters?.length) return null;
  if (call.model === null) return standalone(call, result, lines);
  const model = pricedModel(call, result.actualModel);
  if (!model || call.provider === "openai" && result.standardTier !== true) return null;
  const raw = fields(result.rawUsage);
  const decoded = normalizeModelUsage(call.provider, raw);
  if (decoded.incomplete || !counter(decoded.tokens) || result.tokens != null && result.tokens !== decoded.tokens
    || !agreesWithRaw(result.meters, decoded.meters)) return null;
  const counts = new Map(decoded.meters.map(item => [item.meter, Number(item.units)]));
  const amounts = new Map<string, number>();
  const google = call.provider === "google";
  const responses = raw.input_tokens !== undefined;
  if (call.provider === "openai" && !responses) return null;
  const input = google ? raw.promptTokenCount : responses ? raw.input_tokens : raw.prompt_tokens;
  const output = counts.get("output");
  if (!counter(input) || !counter(output)) return null;
  const hit = counts.get("cached_input");
  const write = counts.get("cache_write");
  const reasoning = counts.get("reasoning");
  const tools = counts.get("tool_input") ?? 0;
  // Gemini omits a zero cache count. Require the final chat receipt and a
  // complete token total before treating an omitted count as zero.
  const geminiUncached = google && call.activity === "chat" && result.status === "completed"
    && (result.terminalUsage === true || fields(raw.response_evidence).terminal_usage === true)
    && !Object.hasOwn(raw, "cachedContentTokenCount") && counter(raw.totalTokenCount);
  if (call.provider === "openai") {
    const metadata = openAIModelMetadata(model)?.publishedPrice;
    if (!metadata || (metadata.cachedInputMicrosPerMillion !== null ? hit === undefined : (hit ?? 0) > 0)
      || (metadata.cacheWrite30mMicrosPerMillion !== null ? write === undefined : (write ?? 0) > 0)
      || (counts.get("cache_write_12h") ?? 0) > 0) return null;
  } else if (hit === undefined && input > 0 && !geminiUncached || (write ?? 0) !== 0) {
    // An undifferentiated input count does not establish how many tokens received the cached rate.
    return null;
  }
  if (google && ((!counter(raw.totalTokenCount) && (reasoning === undefined || counts.get("tool_input") === undefined))
    || !geminiDetails(raw, amounts, hit ?? 0, input, output, tools))) return null;
  const miss = input - (hit ?? 0) - (write ?? 0);
  if (miss < 0 || !Number.isSafeInteger(miss + tools) || !Number.isSafeInteger(output + (google ? reasoning ?? 0 : 0))) return null;
  amounts.set("uncached_input", miss + tools);
  amounts.set("output", output + (google ? reasoning ?? 0 : 0));
  if (hit) amounts.set("cached_input", hit);
  if (write) amounts.set("cache_write", write);
  if (reasoning) amounts.set("reasoning", reasoning);
  // Task 25 preserves the additional tool-input count. Generic tool tokens alone do not identify which tool produced them.
  const service = google ? "generate_content" : call.provider === "openai" ? "responses" : "chat_completions";
  const sale: SaleQuantity[] = [];
  for (const [name, quantity] of amounts) {
    const line = lines.find(item => {
      const meter = item.reference.meter;
      return meter.provider === call.provider && meter.model === model && meter.service === service && meter.meter === name && meter.unit === "token";
    });
    if (!line) {
      if (quantity === 0) continue;
      return null;
    }
    sale.push({ meter: line.reference.meter, units: String(quantity) });
  }
  return sale.length ? sale : null;
}
