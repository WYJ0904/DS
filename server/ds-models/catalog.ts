import type { ModelCategory, ModelChatCompatibility, ModelProvider } from "../contracts/ds-models";

import { openAICatalogDefaults } from "./openai-catalog";

interface CatalogDefaults {
  category: ModelCategory;
  family: string | null;
  version: string | null;
}

// These ID families are documented protocol exceptions. The Google Models API can list
// agents and speech models, including entries with a generic generation method.
// https://aistudio.google.com/docs/models#tool-and-agent-models
// https://aistudio.google.com/docs/models/gemini-3.5-transcribe
// https://aistudio.google.com/docs/image-generation
// https://aistudio.google.com/docs/omni
// https://aistudio.google.com/docs/music-generation
const googleModelExceptions = [
  [/^deep-research(?:-(?:pro|max))?(?:-preview(?:-(?:\d{2}-\d{4}|latest))?)?$/, "Deep Research", "interactions_agent"],
  [/^antigravity(?:-agent)?(?:-preview(?:-(?:\d{2}-\d{4}|latest))?)?$/, "Antigravity Agent", "interactions_agent"],
  [/^gemini-\d+(?:\.\d+)?-transcribe(?:-|$)/, "Gemini Transcribe", "audio_transcription"],
  [/^gemini-decision-\d+(?:-|$)/, "Gemini Decision", "unsupported_protocol"],
  [/^(?:gemini-)?nano-banana(?:-|$)/, "Nano Banana", "unsupported_protocol"],
  [/^gemini-omni(?:-|$)/, "Gemini Omni", "unsupported_protocol"],
  [/^lyria-(?:3(?:\.5)?)(?:-|$)/, "Lyria", "unsupported_protocol"],
] as const;

// Retain the text-adapter exclusions established before Task 12.
const otherGoogleModalities = /(?:^|-)(?:embed|embedding|image|audio|speech|tts|live|robotics|computer-use)(?:-|$)/i;

export function knownGoogleChatException(externalId: string) {
  return googleModelExceptions.find(([pattern]) => pattern.test(externalId));
}

export function modelChatCompatibility(
  provider: ModelProvider, externalId: string, discovered: ModelChatCompatibility | null,
): ModelChatCompatibility {
  if (provider === "openai") return openAICatalogDefaults(externalId).compatibility;
  if (provider === "google") {
    const exception = knownGoogleChatException(externalId);
    if (exception) return exception[2];
    if (otherGoogleModalities.test(externalId)) return "unsupported_protocol";
  }
  // Older rows passed the text-model discovery filter before capability data was persisted.
  return discovered ?? "text_chat";
}

const geminiFamilies = {
  "flash": "Gemini Flash",
  "flash-lite": "Gemini Flash-Lite",
  "pro": "Gemini Pro",
  "hydrogen": "Gemini Hydrogen",
  "neon": "Gemini Neon",
  "carbon": "Gemini Carbon",
  "argon": "Gemini Argon",
} as const;

// DS positioning for specifically reviewed offerings. The version parser is display metadata
// only. It supplies no capability or classification for an unfamiliar model generation.
const googleCategories = new Map<string, ModelCategory>([
  ["2.0-flash", "everyday"], ["2.0-flash-lite", "everyday"], ["2.5-flash", "everyday"],
  ["2.5-flash-lite", "everyday"], ["2.5-pro", "reasoning"], ["3-flash", "everyday"],
  ["3-pro", "reasoning"], ["3.1-pro", "reasoning"], ["3.1-flash-lite", "everyday"],
  ["3.5-flash-lite", "everyday"], ["3.6-flash", "everyday"], ["3.7-flash", "everyday"],
  ["3.8-flash", "everyday"], ["4-hydrogen", "everyday"], ["4-neon", "reasoning"], ["4-carbon", "reasoning"], ["4-argon", "reasoning"],
  ["latest-flash", "everyday"], ["latest-flash-lite", "everyday"], ["latest-pro", "reasoning"],
]);

const deepSeekDefaults = new Map<string, CatalogDefaults>([
  ["deepseek-chat", { category: "everyday", family: "DeepSeek Flash", version: "兼容别名 · Chat" }],
  ["deepseek-reasoner", { category: "everyday", family: "DeepSeek Flash", version: "兼容别名 · Reasoner" }],
  ["deepseek-flash", { category: "everyday", family: "DeepSeek Flash", version: "当前型号" }],
  ["deepseek-v4-flash", { category: "everyday", family: "DeepSeek Flash", version: "V4 · 兼容别名" }],
  ["deepseek-v4-flash-vision-exp", { category: "everyday", family: "DeepSeek Flash", version: "V4 Vision · 兼容别名" }],
  ["deepseek-v4-pro", { category: "reasoning", family: "DeepSeek Pro", version: "V4" }],
]);

export function catalogDefaults(provider: ModelProvider, externalId: string, compatibility: ModelChatCompatibility): CatalogDefaults {
  if (provider === "openai") {
    const { category, family, version } = openAICatalogDefaults(externalId);
    return { category, family, version };
  }
  if (provider === "deepseek") {
    return deepSeekDefaults.get(externalId) ?? {
      category: compatibility === "text_chat" ? "other" : "specialized", family: null, version: null,
    };
  }
  if (compatibility !== "text_chat") {
    const family = knownGoogleChatException(externalId)?.[1] ?? null;
    const preview = /-preview(?:-\d{2}-\d{4}|-latest)?$/.exec(externalId)?.[0] ?? "";
    const baseId = preview ? externalId.slice(0, -preview.length) : externalId;
    const release = /\d+(?:\.\d+)?/.exec(baseId)?.[0];
    const variant = /-(max|pro|live|clip)$/.exec(baseId)?.[1];
    const status = preview.endsWith("-latest") ? "Latest" : preview.slice(1);
    const version = [release, variant, status].filter(Boolean).join(" · ") || null;
    return { category: "specialized", family, version };
  }
  const gemma = /^gemma-(\d+)-(.*)$/.exec(externalId);
  if (gemma) return { category: "other", family: "Gemma", version: gemma[1] + " · " + gemma[2] };
  const parts = /^gemini-(?:(\d+(?:\.\d+)?)-)?(flash-lite|flash|pro|hydrogen|neon|carbon|argon)(?:-(.+))?$/.exec(externalId);
  if (!parts) return { category: "other", family: null, version: null };
  const [, generation, variant, qualifier] = parts;
  const family = geminiFamilies[variant as keyof typeof geminiFamilies];
  const release = generation ?? (qualifier === "latest" ? "latest" : "");
  const category = googleCategories.get(release + "-" + variant) ?? "other";
  const version = [generation, qualifier === "latest" ? "Latest" : qualifier].filter(Boolean).join(" · ") || null;
  return { category, family, version };
}
