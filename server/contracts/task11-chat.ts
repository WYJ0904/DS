import type { HistoryGenerationReceipt } from "./ds-history";
import type { SearchPhase, ChatWebCall, ChatWebEvidence, ChatWebMode } from "./ds-tools";
import type { ChatFile } from "./ds-files";

// Cloudflare D1 limits a row to 2,000,000 bytes. Leave room for the
// attempt's identifiers, model snapshot and other persisted metadata.
export const chatStorageTextBytes = 1_980_000;
export const chatRequestBodyBytes = 6 * chatStorageTextBytes + 4096;

export const chatLimits = {
  inputBytes: 12_000,
  outputTokens: 2048,
  testOutputTokens: 512,
  maxTurns: 25,
  userPerMinute: 5,
  concurrent: 4,
  timeoutMs: 60_000,
} as const;

export type ChatUsagePolicy = { mode: "staff" | "unavailable" | "isolated" | "legacy" }
  | { mode: "free"; freeModelId: string; thinking: "off" | "low" };

export type ChatPersona = "general" | "writing" | "coding";
export type ChatTurn = { role: "user" | "assistant"; content: string };
export type ChatFinish = "stop" | "length";

export type OpenAIReasoningMode = "standard" | "pro";
export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThinkingChoice = "default" | "off" | "dynamic" | ThinkingLevel | number;
export interface ChatThinkingCapability {
  version: string;
  protocol: "deepseek-chat-completions" | "gemini-stream-generate-content" | "openai-responses";
  status: "supported" | "unsupported" | "unknown";
  levels: ThinkingLevel[];
  budget: { min: number; max: number; dynamic: boolean } | null;
  canDisable: boolean;
  reasoningModes?: readonly OpenAIReasoningMode[];
  defaultReasoningMode?: OpenAIReasoningMode;
  defaultBehavior: "unknown" | "unsupported" | "dynamic" | "off" | ThinkingLevel;
}

export interface ChatThinkingSelection {
  choice: ThinkingChoice;
  version: string;
  mode?: OpenAIReasoningMode;
}

export function thinkingRequestShape(value: unknown): value is Record<"choice" | "version", unknown> & { mode?: OpenAIReasoningMode } {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("choice" in value)
    || !("version" in value) || typeof value.version !== "string" || value.version.length > 512) return false;
  return Object.keys(value).every(key => key === "choice" || key === "version" || key === "mode")
    && (!("mode" in value) || value.mode === "standard" || value.mode === "pro");
}

export function thinkingChoiceAllowed(capability: ChatThinkingCapability, choice: unknown): choice is ThinkingChoice {
  if (choice === "default") return true;
  if (capability.status !== "supported") return false;
  if (choice === "off") return capability.canDisable;
  if (choice === "dynamic") return capability.budget?.dynamic === true;
  if (typeof choice === "number") {
    const budget = capability.budget;
    return budget !== null && Number.isSafeInteger(choice) && choice >= budget.min && choice <= budget.max;
  }
  return capability.levels.some(level => level === choice);
}

export type ChatStreamEvent =
  | { type: "meta"; requestId: string; modelId: string; externalId: string; thinking: ChatThinkingSelection; history?: HistoryGenerationReceipt; webMode?: ChatWebMode; files?: ChatFile[] }
  | { type: "context_status"; olderHistoryOmitted?: true; privateContextLimited?: true; compression?: "paused" | "budget_insufficient" | "completed" }
  | { type: "history_references"; references: import("./ds-history-retrieval").HistoryRetrievalReference[] }
  | { type: "delta"; channel: "answer" | "thinking"; text: string }
  | { type: "web_progress"; phase: SearchPhase }
  | { type: "web_tool"; call: ChatWebCall }
  | { type: "web"; evidence: ChatWebEvidence }
  | { type: "done"; reason: ChatFinish }
  | { type: "error"; error: string; requestId: string };
