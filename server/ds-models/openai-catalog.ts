import type { ModelCategory, ModelChatCompatibility } from "../contracts/ds-models";

export type OpenAIEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";
export type OpenAIReasoningMode = "standard" | "pro";

export interface OpenAIReasoningParameters {
  effort?: OpenAIEffort;
  mode?: OpenAIReasoningMode;
  summary?: "auto";
}

interface PublishedPrice {
  currency: "USD";
  source: string;
  reviewedOn: string;
  inputMicrosPerMillion: number;
  cachedInputMicrosPerMillion: number | null;
  outputMicrosPerMillion: number;
  cacheWrite30mMicrosPerMillion: number | null;
}

export interface OpenAIModelMetadata {
  name: string;
  family: string;
  version: string;
  category: ModelCategory;
  source: string;
  inputTokenLimit: number;
  outputTokenLimit: number;
  contextWindow: number;
  priceInputTokenLimit: number;
  reasoning: {
    efforts: readonly OpenAIEffort[];
    defaultEffort: OpenAIEffort | null;
    modes: readonly OpenAIReasoningMode[];
    defaultMode?: OpenAIReasoningMode;
  };
  publishedPrice: PublishedPrice;
}

const docsRoot = "https://developers.openai.com/api/docs/";
const activeEfforts = ["low", "medium", "high", "xhigh", "max"] as const;
const optionalEfforts = ["none", ...activeEfforts] as const;

// Only exact model IDs in the official Responses catalog. Published Standard short-context
// prices are reference evidence. The versioned, project-approved budget price controls dispatch.
const reviewedModels = new Map<string, OpenAIModelMetadata>();
for (const model of [
  { id: "gpt-6.2-astra", family: "GPT Astra", version: "6.2", category: "reasoning",
    input: 8_000_000, cached: 400_000, output: 40_000_000, write: 10_000_000, allowNone: false },
  { id: "gpt-6.2-sol", family: "GPT Sol", version: "6.2", category: "everyday",
    input: 2_000_000, cached: 100_000, output: 10_000_000, write: 2_500_000, allowNone: false },
  { id: "gpt-6-astra", family: "GPT Astra", version: "6", category: "reasoning",
    input: 10_000_000, cached: 1_000_000, output: 50_000_000, write: 12_500_000, allowNone: false },
  { id: "gpt-6.1-sol", family: "GPT Sol", version: "6.1", category: "everyday",
    input: 2_000_000, cached: 100_000, output: 10_000_000, write: 2_500_000, allowNone: false },
  { id: "gpt-6-sol", family: "GPT Sol", version: "6", category: "everyday",
    input: 2_000_000, cached: 200_000, output: 10_000_000, write: 2_500_000, allowNone: true },
  { id: "gpt-6.1-terra", family: "GPT Terra", version: "6.1", category: "everyday",
    input: 1_000_000, cached: 50_000, output: 5_000_000, write: 1_250_000, allowNone: true },
  { id: "gpt-6-luna", family: "GPT Luna", version: "6", category: "everyday",
    input: 100_000, cached: 10_000, output: 500_000, write: 125_000, allowNone: true },
  { id: "gpt-5.6-sol", family: "GPT Sol", version: "5.6", category: "everyday",
    input: 4_000_000, cached: 400_000, output: 20_000_000, write: 5_000_000, allowNone: true },
  { id: "gpt-5.6-terra", family: "GPT Terra", version: "5.6", category: "everyday",
    input: 2_000_000, cached: 200_000, output: 12_000_000, write: 2_500_000, allowNone: true },
  { id: "gpt-5.6-luna", family: "GPT Luna", version: "5.6", category: "everyday",
    input: 200_000, cached: 20_000, output: 1_200_000, write: 250_000, allowNone: true },
] as const) {
  reviewedModels.set(model.id, {
    name: model.family.replace("GPT ", "GPT-" + model.version + " "),
    family: model.family, version: model.version, category: model.category,
    source: docsRoot + "models/" + model.id,
    inputTokenLimit: 922_000, outputTokenLimit: 128_000, contextWindow: 1_050_000, priceInputTokenLimit: 272_000,
    reasoning: {
      efforts: model.allowNone ? optionalEfforts : activeEfforts,
      defaultEffort: model.allowNone || model.id === "gpt-6.1-sol" ? "medium" : null,
      modes: ["standard", "pro"],
      defaultMode: "standard",
    },
    publishedPrice: {
      source: docsRoot + "pricing", reviewedOn: "2026-12-01", currency: "USD",
      inputMicrosPerMillion: model.input, cachedInputMicrosPerMillion: model.cached,
      outputMicrosPerMillion: model.output, cacheWrite30mMicrosPerMillion: model.write,
    },
  });
}

// These Responses models use earlier implicit caching. There is no separately
// charged cache-write meter. A null cached-input rate also means OpenAI does
// not publish a cache-read price for that exact model.
const legacyEfforts = ["none", "low", "medium", "high", "xhigh"] as const;
const legacyProEfforts = ["medium", "high", "xhigh"] as const;
for (const model of [
  { id: "gpt-5.5", name: "GPT-5.5", version: "5.5", context: 1_050_000, priceInput: 272_000,
    input: 5_000_000, cached: 500_000, output: 30_000_000, defaultEffort: "medium" },
  { id: "gpt-5.4", name: "GPT-5.4", version: "5.4", context: 1_050_000, priceInput: 272_000,
    input: 2_500_000, cached: 250_000, output: 15_000_000, defaultEffort: "none" },
  { id: "gpt-5.4-mini", name: "GPT-5.4 mini", version: "5.4", context: 400_000, priceInput: 272_000,
    input: 750_000, cached: 75_000, output: 4_500_000, defaultEffort: "none" },
  { id: "gpt-5.4-pro", name: "GPT-5.4 Pro", version: "5.4", context: 1_050_000, priceInput: 272_000,
    input: 30_000_000, cached: null, output: 180_000_000, defaultEffort: "medium" },
  { id: "gpt-5.2", name: "GPT-5.2", version: "5.2", context: 400_000, priceInput: 272_000,
    input: 1_750_000, cached: 175_000, output: 14_000_000, defaultEffort: "none" },
  { id: "gpt-5.2-pro", name: "GPT-5.2 Pro", version: "5.2", context: 400_000, priceInput: 128_000,
    input: 21_000_000, cached: null, output: 168_000_000, defaultEffort: null },
] as const) {
  const source = docsRoot + "models/" + model.id;
  reviewedModels.set(model.id, {
    source, name: model.name, family: "GPT", version: model.version,
    category: model.cached === null ? "reasoning" : "everyday",
    inputTokenLimit: model.context - 128_000, outputTokenLimit: 128_000,
    contextWindow: model.context, priceInputTokenLimit: model.priceInput,
    reasoning: { efforts: model.cached === null ? legacyProEfforts : legacyEfforts, defaultEffort: model.defaultEffort, modes: [] },
    publishedPrice: {
      source, reviewedOn: "2026-12-01", currency: "USD",
      inputMicrosPerMillion: model.input, cachedInputMicrosPerMillion: model.cached,
      outputMicrosPerMillion: model.output, cacheWrite30mMicrosPerMillion: null,
    },
  });
}

export function openAIModelMetadata(externalId: string): OpenAIModelMetadata | undefined {
  return reviewedModels.get(externalId);
}

export const reviewedOpenAIModelIds: readonly string[] = [...reviewedModels.keys()];

const specializedFamilies = [
  [/^(?:whisper-1|gpt-.*-transcribe)(?:-|$)/, "OpenAI Transcription", "audio_transcription"],
  [/^(?:tts-|gpt-.*-tts(?:-|$)|gpt-.*-audio(?:-|$)|gpt-audio(?:-|$)|gpt-live(?:-|$)|gpt-realtime(?:-|$)|gpt-.*-realtime(?:-|$))/, "OpenAI Audio", "unsupported_protocol"],
  [/^(?:text-embedding-|embedding-)/, "OpenAI Embeddings", "unsupported_protocol"],
  [/^(?:omni-moderation|text-moderation)(?:-|$)/, "OpenAI Moderation", "unsupported_protocol"],
  [/^(?:gpt-image|dall-e|chatgpt-image)(?:-|$)/, "OpenAI Image", "unsupported_protocol"],
  [/^sora(?:-|$)/, "OpenAI Video", "unsupported_protocol"],
  [/^o[0-9].*-deep-research(?:-|$)/, "OpenAI Deep Research", "unsupported_protocol"],
] as const;

export function openAICatalogDefaults(externalId: string) {
  const reviewed = reviewedModels.get(externalId);
  if (reviewed) {
    return {
      category: reviewed.category, family: reviewed.family, version: reviewed.version, compatibility: "text_chat",
    } as const;
  }
  const specialized = specializedFamilies.find(([pattern]) => pattern.test(externalId));
  return {
    category: specialized ? "specialized" as const : "other" as const,
    family: specialized?.[1] ?? null, version: null,
    compatibility: (specialized?.[2] ?? "unsupported_protocol") satisfies ModelChatCompatibility,
  };
}
