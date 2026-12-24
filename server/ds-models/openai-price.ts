import { openAIModelMetadata } from "./openai-catalog";

export interface OpenAiPrice {
  version: string;
  inputMicrosPerMillion: number;
  cachedInputMicrosPerMillion: number | null;
  cacheWriteMicrosPerMillion: number | null;
  outputMicrosPerMillion: number;
  contextTokens: number;
  maxOutputTokens: number;
}

export interface OpenAiUsageEvidence {
  upstreamId: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens?: number | null;
  openAiStandardTier?: boolean;
  outputTokens: number | null;
  thinkingTokens: number | null;
}

export const openAiPriceFields = `version,input_micros_per_million AS inputMicrosPerMillion,
  cached_input_micros_per_million AS cachedInputMicrosPerMillion,cache_write_micros_per_million AS cacheWriteMicrosPerMillion,
  output_micros_per_million AS outputMicrosPerMillion,context_tokens AS contextTokens,max_output_tokens AS maxOutputTokens`;

const million = 1_000_000n;
const safeMicros = BigInt(Number.MAX_SAFE_INTEGER);
export const exactNonnegative = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function costMicros(parts: readonly (readonly [tokens: number, rate: number])[]) {
  const scaled = parts.reduce((total, [tokens, rate]) => total + BigInt(tokens) * BigInt(rate), 0n);
  // Round up once after summing all components, giving an exact integer-microdollar ledger amount.
  const rounded = (scaled + million - 1n) / million;
  return rounded <= safeMicros ? Number(rounded) : null;
}

function applicableCacheMeters(price: OpenAiPrice, externalModelId?: string) {
  if (externalModelId === undefined) return price.cachedInputMicrosPerMillion !== null && price.cacheWriteMicrosPerMillion !== null;
  const reviewed = openAIModelMetadata(externalModelId)?.publishedPrice;
  return reviewed !== undefined && (price.cachedInputMicrosPerMillion === null) === (reviewed.cachedInputMicrosPerMillion === null)
    && (price.cacheWriteMicrosPerMillion === null) === (reviewed.cacheWrite30mMicrosPerMillion === null);
}

export function estimateOpenAiMicros(price: OpenAiPrice, inputTokenBound: number, outputTokenCap: number, externalModelId?: string) {
  const { inputMicrosPerMillion, cachedInputMicrosPerMillion, cacheWriteMicrosPerMillion, outputMicrosPerMillion } = price;
  if (!applicableCacheMeters(price, externalModelId)) return null;
  if (!exactNonnegative(inputTokenBound) || !exactNonnegative(outputTokenCap)) return null;
  // Current models use the 30-minute write rate. Earlier models include
  // implicit cache writes in ordinary input pricing.
  const maxInputRate = Math.max(inputMicrosPerMillion, cachedInputMicrosPerMillion ?? 0, cacheWriteMicrosPerMillion ?? 0);
  return costMicros([[inputTokenBound, maxInputRate], [outputTokenCap, outputMicrosPerMillion]]);
}

function usageForMeter(rate: number | null, observed: number | null | undefined) {
  if (rate === null) return observed == null || observed === 0 ? 0 : null;
  return exactNonnegative(observed) ? observed : null;
}

export function calculateOpenAiMicros(price: OpenAiPrice, usage: OpenAiUsageEvidence, externalModelId?: string) {
  const { inputTokens, outputTokens, thinkingTokens } = usage;
  const { inputMicrosPerMillion, cachedInputMicrosPerMillion, cacheWriteMicrosPerMillion, outputMicrosPerMillion } = price;
  if (usage.openAiStandardTier === false || !applicableCacheMeters(price, externalModelId)) return null;
  const cached = usageForMeter(cachedInputMicrosPerMillion, usage.cachedInputTokens);
  const writes = usageForMeter(cacheWriteMicrosPerMillion, usage.cacheWriteTokens);
  if (!exactNonnegative(inputTokens) || cached === null || writes === null || !exactNonnegative(outputTokens)
    || cached > inputTokens || writes > inputTokens - cached
    || (thinkingTokens !== null && (!exactNonnegative(thinkingTokens) || thinkingTokens > outputTokens))) return null;
  // Cache reads and writes are distinct input subsets. Reasoning is already included in output.
  return costMicros([
    [inputTokens - cached - writes, inputMicrosPerMillion],
    [cached, cachedInputMicrosPerMillion ?? 0], [writes, cacheWriteMicrosPerMillion ?? 0], [outputTokens, outputMicrosPerMillion],
  ]);
}


function coversMeter(rate: number | null, reviewed: number | null) {
  return reviewed === null ? rate === null : rate !== null && rate >= reviewed;
}

export function coversReviewedOpenAiRates(externalModelId: string, price: Pick<OpenAiPrice, "inputMicrosPerMillion"
  | "cachedInputMicrosPerMillion" | "cacheWriteMicrosPerMillion" | "outputMicrosPerMillion">) {
  const reviewed = openAIModelMetadata(externalModelId)?.publishedPrice;
  return reviewed !== undefined
    && price.inputMicrosPerMillion >= reviewed.inputMicrosPerMillion
    && coversMeter(price.cachedInputMicrosPerMillion, reviewed.cachedInputMicrosPerMillion)
    && coversMeter(price.cacheWriteMicrosPerMillion, reviewed.cacheWrite30mMicrosPerMillion)
    && price.outputMicrosPerMillion >= reviewed.outputMicrosPerMillion;
}
