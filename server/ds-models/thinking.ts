import { openAIModelMetadata, type OpenAIReasoningParameters } from "./openai-catalog";
import type { ModelProvider } from "../contracts/ds-models";
import type { ChatThinkingCapability, ThinkingChoice, ThinkingLevel, OpenAIReasoningMode } from "../contracts/task11-chat";

type Capability = Omit<ChatThinkingCapability, "version" | "protocol">;
type DeepSeekLevel = "low" | "high" | "max";
type GeminiLevel = Exclude<ThinkingLevel, "max">;

const deepSeekIds = new Set(["deepseek-flash", "deepseek-v4-pro"]);
const deepSeekLevels: DeepSeekLevel[] = ["low", "high", "max"];
const unknown: Capability = {
  status: "unknown", levels: [], budget: null, canDisable: false, defaultBehavior: "unknown",
};

function effortMetadata(raw: unknown) {
  if (!raw || typeof raw !== "object" || !("supported_levels" in raw) || !Array.isArray(raw.supported_levels)) {
    return null;
  }
  // Keep the supplier display order and only the canonical Chat Completions values.
  // Its compatibility spellings (minimal, medium, xhigh) are aliases.
  const levels = [...new Set(raw.supported_levels.filter((value: unknown): value is DeepSeekLevel =>
    deepSeekLevels.some(level => level === value)))];
  const defaultLevel = levels.find(level => "default_level" in raw && level === raw.default_level) ?? null;
  return { supported_levels: levels, default_level: defaultLevel };
}

export function discoverDeepSeekEffort(raw: unknown) {
  const metadata = effortMetadata(raw);
  return metadata === null ? null : JSON.stringify(metadata);
}

function deepSeekCapability(externalId: string, persisted: string | null): Capability {
  const documented = deepSeekIds.has(externalId);
  let effort: ReturnType<typeof effortMetadata> = null;
  if (persisted !== null) {
    try {
      effort = effortMetadata(JSON.parse(persisted) as unknown);
    } catch {
      return unknown;
    }
  } else if (documented) {
    // Existing connections may predate the metadata column. The supplier
    // documents these exact IDs; fresh discovery supersedes this fallback.
    effort = { supported_levels: deepSeekLevels, default_level: "high" };
  }
  if (!effort || !effort.supported_levels.length) return unknown;
  return {
    status: "supported", levels: effort.supported_levels, budget: null, canDisable: documented,
    defaultBehavior: documented ? effort.default_level ?? "unknown" : "unknown",
  };
}

// Exact Gemini Developer API model IDs. Do not apply this table to version
// suffixes, Latest aliases, or to the Interactions or Live APIs.
// https://aistudio.google.com/api-reference/generate-content/stream-generate-content
// https://aistudio.google.com/docs/thinking#thinking-levels
const geminiLevels: ReadonlyMap<string, [GeminiLevel, GeminiLevel[]]> = new Map([
  ["gemini-4-neon", ["high", ["low", "medium", "high", "xhigh"]]],
  ["gemini-4-hydrogen", ["high", ["low", "medium", "high", "xhigh"]]],
  ["gemini-4-carbon", ["medium", ["low", "medium", "high"]]],
  ["gemini-4-argon", ["medium", ["low", "medium", "high"]]],
  ["gemini-3.8-flash", ["medium", ["low", "medium", "high"]]],
  ["gemini-3.6-flash", ["medium", ["minimal", "low", "medium", "high"]]],
  ["gemini-3.5-flash-lite", ["minimal", ["minimal", "low", "medium", "high"]]],
  ["gemini-3.1-pro-preview", ["high", ["low", "medium", "high"]]],
  ["gemini-3.1-flash-lite", ["minimal", ["minimal", "low", "medium", "high"]]],
  ["gemini-3-flash-preview", ["high", ["minimal", "low", "medium", "high"]]],
]);

// https://firebase.google.com/docs/ai-logic/thinking#supported-thinking-budget-values
// https://aistudio.google.com/docs/deprecations#gemini-25-flash-models
const geminiBudgets: ReadonlyMap<string, { min: number; max: number; canDisable: boolean; defaultBehavior: "dynamic" | "off" }> = new Map([
  ["gemini-2.5-pro", { min: 128, max: 32768, canDisable: false, defaultBehavior: "dynamic" }],
  ["gemini-2.5-flash", { min: 1, max: 24576, canDisable: true, defaultBehavior: "dynamic" }],
  ["gemini-2.5-flash-lite", { min: 512, max: 24576, canDisable: true, defaultBehavior: "off" }],
]);
const geminiRedirectDate = Date.parse("2026-12-01T00:00:00Z");

// Gemma's documented binary switch is distinct from Gemini MINIMAL.
// https://gemma.ai/deployment/gemini-api/#thinking
const gemmaToggleIds = new Set(["gemma-4-26b-a4b-it", "gemma-4-31b-it"]);

function geminiCapability(externalId: string, outputTokenLimit: number | null): Capability {
  const id = externalId.replace(/^models\//, "");
  if (gemmaToggleIds.has(id)) {
    return { status: "supported", levels: ["high"], budget: null, canDisable: true, defaultBehavior: "unknown" };
  }
  const named = geminiLevels.get(id);
  if (named) {
    return { status: "supported", levels: named[1], budget: null, canDisable: false, defaultBehavior: named[0] };
  }
  const numeric = geminiBudgets.get(id);
  if (!numeric || (id !== "gemini-2.5-flash-lite" && Date.now() >= geminiRedirectDate)) return unknown;
  const max = Math.min(numeric.max, outputTokenLimit ?? numeric.max);
  return {
    status: "supported", levels: [], budget: max >= numeric.min ? { min: numeric.min, max, dynamic: true } : null,
    canDisable: numeric.canDisable, defaultBehavior: numeric.defaultBehavior,
  };
}

export function resolveThinkingCapability(
  provider: ModelProvider, externalId: string, metadata: string | null, outputTokenLimit: number | null,
  discoveredThinking?: boolean | null,
): ChatThinkingCapability {
  if (provider === "openai") {
    const model = openAIModelMetadata(externalId);
    const protocol = "openai-responses";
    if (!model) return { ...unknown, status: "unsupported", defaultBehavior: "unsupported", protocol, version: "v1:" + protocol + ":unsupported" };
    const { efforts, defaultEffort, modes, defaultMode } = model.reasoning;
    const levels = efforts.filter(effort => effort !== "none");
    const defaultBehavior = defaultEffort === "none" ? "off" : defaultEffort ?? "unknown";
    const version = ["v1", protocol, externalId, efforts.join(","), defaultBehavior, modes.join(","), defaultMode].join(":");
    return { protocol, version, status: "supported", levels, budget: null, canDisable: efforts.includes("none"), defaultBehavior,
      ...(defaultMode ? { reasoningModes: modes, defaultReasoningMode: defaultMode } : {}) };
  }
  const deepSeek = provider === "deepseek";
  const protocol = deepSeek ? "deepseek-chat-completions" : "gemini-stream-generate-content";
  let info = deepSeek ? deepSeekCapability(externalId, metadata) : geminiCapability(externalId, outputTokenLimit);
  // An explicit false is useful as negative discovery evidence. A positive
  // boolean never establishes the supported levels, range, or default.
  if (info.status === "unknown" && discoveredThinking === false) {
    info = { ...unknown, status: "unsupported", defaultBehavior: "unsupported" };
  }
  const { status, levels, budget, canDisable, defaultBehavior } = info;
  const version = [
    "v1", protocol, externalId, status, levels.join(","), budget ? [budget.min, budget.max, budget.dynamic].join(",") : "-",
    canDisable, defaultBehavior,
  ].join(":");
  return { ...info, protocol, version };
}

type ThinkingConfig = { includeThoughts?: true; thinkingLevel?: Uppercase<GeminiLevel>; thinkingBudget?: number };
export type ThinkingParameters = (
  | { reasoning_effort?: DeepSeekLevel | "none"; thinkingConfig?: never }
  | { reasoning_effort?: never; thinkingConfig: ThinkingConfig }
) & { reasoning?: OpenAIReasoningParameters };

export function thinkingParameters(
  provider: ModelProvider, externalId: string, choice: ThinkingChoice, includeThoughts: boolean, mode?: OpenAIReasoningMode,
): ThinkingParameters {
  if (provider === "openai") {
    const contract = openAIModelMetadata(externalId)?.reasoning;
    const effort = contract?.efforts.find(value => value === (choice === "off" ? "none" : choice));
    if (!contract || (choice !== "default" && !effort) || (mode && !contract.modes.includes(mode))) {
      throw new Error("Invalid OpenAI reasoning configuration");
    }
    const selectedMode = mode ?? contract.defaultMode;
    return { reasoning: { ...(effort ? { effort } : {}), ...(selectedMode ? { mode: selectedMode } : {}),
      ...(includeThoughts && effort !== "none" ? { summary: "auto" } : {}) } };
  }
  if (provider === "deepseek") {
    if (choice === "off") return { reasoning_effort: "none" };
    if (choice === "low" || choice === "high" || choice === "max") return { reasoning_effort: choice };
    if (choice === "default") return {};
    throw new Error("Invalid DeepSeek thinking choice");
  }
  if (gemmaToggleIds.has(externalId.replace(/^models\//, ""))) {
    if (choice === "off") return { thinkingConfig: { thinkingLevel: "MINIMAL" } };
    if (choice === "high") return { thinkingConfig: { thinkingLevel: "HIGH" } };
    if (choice === "default") return {};
    throw new Error("Invalid Gemma thinking choice");
  }
  if (choice === "off") return { thinkingConfig: { thinkingBudget: 0 } };
  if (choice === "max") throw new Error("Invalid Gemini thinking choice");
  const config: ThinkingConfig = includeThoughts ? { includeThoughts: true } : {};
  if (typeof choice === "number" || choice === "dynamic") {
    config.thinkingBudget = choice === "dynamic" ? -1 : choice;
  } else if (choice !== "default") {
    config.thinkingLevel = choice.toUpperCase() as Uppercase<GeminiLevel>;
  }
  return Object.keys(config).length ? { thinkingConfig: config } : {};
}
