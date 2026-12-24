import { chatRequestBodyBytes, type ThinkingChoice } from "../contracts/task11-chat";
import { resolveContextCapability, type ContextModel, type ModelContextCapability } from "./capabilities";
import { contextTokenEstimateMethod, estimateContextTokens } from "./tokens";

export const contextPlatformLimits = {
  fallbackInputTokens: 8_192,
  toolReserveTokens: 2_048,
  safetyReserveTokens: 512,
} as const;

interface ContextBudgetOptions {
  outputTokens: number;
  inputCeiling?: number;
  web?: boolean;
  attachmentTokens?: number;
  inlineFileTokens?: number;
  thinking?: ThinkingChoice;
  wireInputBound?: true;
}

export interface ContextBudget {
  limits: ModelContextCapability;
  inputTokens: number;
  outputTokens: number;
  reasoningLimitTokens: number;
  attachmentTokens: number;
  inlineFileTokens: number;
  toolReserveTokens: number;
  safetyReserveTokens: number;
  inputCeiling: number;
  maxBodyBytes: number;
  estimateMethod: typeof contextTokenEstimateMethod;
  wireInputBound?: true;
}

function positiveRequestCap(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function createContextBudget(model: ContextModel, options: ContextBudgetOptions): ContextBudget {
  const limits = resolveContextCapability(model);
  const inlineFileTokens = positiveRequestCap(options.inlineFileTokens ?? 0);
  const outputTokens = Math.min(positiveRequestCap(options.outputTokens),
    limits.outputTokenLimit ?? contextPlatformLimits.fallbackInputTokens,
    limits.contextWindow === null ? Number.MAX_SAFE_INTEGER : Math.max(1, limits.contextWindow - 1));
  const requestedAttachments = options.attachmentTokens ?? 0;
  const attachmentTokens = Number.isSafeInteger(requestedAttachments) && requestedAttachments >= 0
    ? requestedAttachments : Number.MAX_SAFE_INTEGER;
  const toolReserveTokens = options.web ? contextPlatformLimits.toolReserveTokens : 0;
  const knownInputCeilings = [
    limits.inputTokenLimit,
    limits.contextWindow === null ? null : limits.contextWindow - outputTokens,
  ].filter((value): value is number => value !== null);
  const inputCeiling = Math.min(options.inputCeiling ?? Infinity, knownInputCeilings.length ? Math.min(...knownInputCeilings)
    : contextPlatformLimits.fallbackInputTokens + toolReserveTokens + contextPlatformLimits.safetyReserveTokens);
  const safetyReserveTokens = limits.provider === "openai" || !knownInputCeilings.length
    ? contextPlatformLimits.safetyReserveTokens
    : Math.min(contextPlatformLimits.safetyReserveTokens, Math.max(16, Math.floor(inputCeiling / 16)));
  return {
    limits,
    inputTokens: Math.max(0, inputCeiling - attachmentTokens - toolReserveTokens - safetyReserveTokens),
    outputTokens,
    reasoningLimitTokens: options.thinking === "off" ? 0
      : typeof options.thinking === "number" ? Math.min(outputTokens, positiveRequestCap(options.thinking)) : outputTokens,
    attachmentTokens, inlineFileTokens, toolReserveTokens, safetyReserveTokens, inputCeiling,
    maxBodyBytes: Math.min(chatRequestBodyBytes, inputCeiling * 12 + 4096),
    estimateMethod: contextTokenEstimateMethod,
    ...(options.wireInputBound ? { wireInputBound: true } : {}),
  };
}

type JsonObject = Record<string, unknown>;
type ContextRejection = "body_limit" | "invalid_body" | "model_mismatch" | "output_limit"
  | "unbudgeted_tools" | "unbudgeted_attachments" | "external_context" | "input_limit";

export interface ProviderRequestMeasurement {
  bodyBytes: number;
  estimatedInputTokens: number;
  accountedInputTokens: number;
  opaqueAttachments: number;
  fits: boolean;
  reason: ContextRejection | null;
}

const encoder = new TextEncoder();
const object = (value: unknown): JsonObject | null => value && typeof value === "object" && !Array.isArray(value)
  ? value as JsonObject : null;

function providerInput(body: JsonObject, budget: ContextBudget) {
  if (budget.limits.provider === "google") return {
    messages: body.contents, instructions: body.systemInstruction, tools: [body.tools, body.toolConfig],
    output: object(body.generationConfig)?.maxOutputTokens,
  };
  if (budget.limits.provider === "deepseek" && body.messages !== undefined) return {
    messages: body.messages, instructions: undefined, tools: [body.tools, body.tool_choice], output: body.max_tokens,
  };
  return {
    messages: body.input, instructions: body.instructions, tools: [body.tools, body.tool_choice], output: body.max_output_tokens,
  };
}

function measureContextValues(values: readonly unknown[]) {
  let tokens = 0;
  let opaqueAttachments = 0;
  const pending: unknown[] = [...values];
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === "string") {
      tokens += estimateContextTokens(next);
      continue;
    }
    if (Array.isArray(next)) {
      tokens += 2 + next.length;
      for (const item of next) pending.push(item);
      continue;
    }
    const child = object(next);
    if (child) {
      tokens += 2;
      if ("file_id" in child || "fileUri" in child || "inlineData" in child || "image_url" in child) opaqueAttachments++;
      for (const [key, part] of Object.entries(child)) {
        tokens += estimateContextTokens(key) + 1;
        pending.push(part);
      }
    } else if (next !== undefined) {
      tokens += estimateContextTokens(String(next));
    }
  }
  return { tokens, opaqueAttachments };
}

/** Inspect the exact string sent to the provider. Measurements contain no text or file IDs. */
export function measureProviderRequest(serializedBody: string, budget: ContextBudget): ProviderRequestMeasurement {
  const bodyBytes = encoder.encode(serializedBody).byteLength;
  let estimatedInputTokens = 0;
  let accountedInputTokens = 0;
  let opaqueAttachments = 0;
  const result = (reason: ContextRejection | null): ProviderRequestMeasurement => ({
    bodyBytes, estimatedInputTokens, accountedInputTokens, opaqueAttachments, fits: reason === null, reason,
  });
  if (bodyBytes > budget.maxBodyBytes) return result("body_limit");
  let body: JsonObject | null;
  try {
    body = object(JSON.parse(serializedBody));
  } catch {
    return result("invalid_body");
  }
  if (!body) return result("invalid_body");
  if (budget.limits.provider !== "google" && body.model !== budget.limits.externalId) return result("model_mismatch");
  if (body.previous_response_id || body.conversation || body.cachedContent) return result("external_context");
  const { messages, instructions, tools, output } = providerInput(body, budget);
  if (!Array.isArray(messages) || !messages.length) return result("invalid_body");
  if (typeof output !== "number" || !Number.isSafeInteger(output) || output <= 0 || output > budget.outputTokens) {
    return result("output_limit");
  }
  if (body.tools !== undefined && !Array.isArray(body.tools)) return result("invalid_body");
  if (Array.isArray(body.tools) && body.tools.length && !budget.toolReserveTokens) return result("unbudgeted_tools");
  const measured = measureContextValues([messages, instructions, ...tools]);
  opaqueAttachments = measured.opaqueAttachments;
  if (opaqueAttachments && !budget.attachmentTokens) return result("unbudgeted_attachments");
  estimatedInputTokens = measured.tokens;
  // OpenAI budget protection and request-sized wallet holds use a
  // byte-token envelope on the exact wire body, plus provider framing.
  const openAi = budget.limits.provider === "openai";
  const framing = (openAi ? 128 : 16) * (messages.length + (instructions === undefined ? 0 : 1));
  const input = (openAi || budget.wireInputBound ? Math.max(estimatedInputTokens, bodyBytes) : estimatedInputTokens) + framing;
  accountedInputTokens = input + budget.attachmentTokens + budget.toolReserveTokens + budget.safetyReserveTokens;
  return result(input > budget.inputTokens || accountedInputTokens > budget.inputCeiling ? "input_limit" : null);
}
