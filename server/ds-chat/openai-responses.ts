import { openAiResponseServiceTier, supplierIdentifier } from "../ds-usage/calls";
import { modelUsageSnapshot } from "../ds-usage/model-usage";
import type { ModelMessage } from "../contracts/chat";
import type { ChatFinish, ChatStreamEvent } from "../contracts/task11-chat";
import { openAiOrganizationId, openAiProjectId, type OpenAiBudgetScope } from "../ds-models/openai-budget-scope";
import { openAIModelMetadata, type OpenAIReasoningParameters } from "../ds-models/openai-catalog";
import { readJsonObject } from "../http";
import { GenerationError, type GenerationEvidence, type GenerationModel } from "./providers";
import { readSse } from "./sse";
import { chatRequestBodyBytes, chatStorageTextBytes } from "../contracts/task11-chat";
import { containsProviderIdentifier } from "./web-metadata";

type OpenAIDelta = Extract<ChatStreamEvent, { type: "delta" }>;
type Emit = (event: OpenAIDelta) => Promise<void>;
type Json = Record<string, unknown>;
const responsesEndpoint = "https://api.openai.com/v1/responses";
const object = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null;
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const identifier = (value: unknown, apiKey: string) => typeof value === "string" && /^[A-Za-z0-9._-]{1,160}$/.test(value)
  && !containsProviderIdentifier(value, [apiKey]) ? value : null;

export function openAIResponsesRequest(
  model: Pick<GenerationModel, "externalId" | "apiKey">, messages: readonly ModelMessage[], output: number,
  reasoning: OpenAIReasoningParameters | undefined, signal: AbortSignal,
  project?: OpenAiBudgetScope,
): Promise<Response> {
  return sendOpenAIResponses(model.apiKey, serializeOpenAIResponses(model.externalId, messages, output, reasoning), signal, project);
}

export function serializeOpenAIResponses(externalId: string, messages: readonly ModelMessage[], output: number,
  reasoning: OpenAIReasoningParameters | undefined) {
  const known = openAIModelMetadata(externalId);
  if (!known) throw new GenerationError("PROVIDER_MODEL_UNAVAILABLE");
  if (!Number.isSafeInteger(output) || output < 16 || output > known.outputTokenLimit) {
    throw new GenerationError("PROVIDER_REQUEST_FAILED", 400);
  }
  const effort = reasoning?.effort;
  const mode = reasoning?.mode;
  const summary = reasoning?.summary;
  if ((effort !== undefined && !known.reasoning.efforts.includes(effort))
    || (mode !== undefined && !known.reasoning.modes.includes(mode))
    || (summary !== undefined && summary !== "auto")) {
    throw new GenerationError("PROVIDER_REQUEST_FAILED", 400);
  }
  return JSON.stringify({
    model: externalId,
    input: messages.map(({ role, content }) => ({ role: role === "system" ? "developer" : role, content })),
    stream: true,
    store: false,
    truncation: "disabled",
    service_tier: "default",
    ...(known.publishedPrice.cacheWrite30mMicrosPerMillion !== null ? { prompt_cache_options: { ttl: "30m" } } : {}),
    max_output_tokens: output,
    ...(effort || mode || summary ? { reasoning: { effort, mode, summary } } : {}),
  });
}

export function sendOpenAIResponses(apiKey: string, body: string, signal: AbortSignal, project?: OpenAiBudgetScope) {
  const headers = new Headers({
    Authorization: "Bearer " + apiKey, Accept: "text/event-stream", "Content-Type": "application/json",
  });
  if (project) {
    if (!openAiOrganizationId(project.organizationId) || !openAiProjectId(project.projectId)) {
      throw new GenerationError("PROVIDER_REQUEST_FAILED", 400);
    }
    headers.set("OpenAI-Organization", project.organizationId);
    headers.set("OpenAI-Project", project.projectId);
  }
  return fetch(responsesEndpoint, {
    method: "POST", redirect: "manual", cache: "no-store", headers, body, signal,
  });
}

export function openAIRequestIdentity(response: Response, apiKey: string) {
  return identifier(response.headers.get("x-request-id"), apiKey);
}

function providerFailure(code: unknown, status?: number): GenerationError {
  switch (code) {
    case "invalid_api_key": return new GenerationError("PROVIDER_KEY_INVALID");
    case "model_not_found": return new GenerationError("PROVIDER_MODEL_UNAVAILABLE");
    case "insufficient_quota":
    case "billing_hard_limit_reached":
    case "rate_limit_exceeded": return new GenerationError("PROVIDER_QUOTA", 429);
    case "context_length_exceeded": return new GenerationError("INPUT_LIMIT", 400);
    case "content_filter":
    case "content_policy_violation": return new GenerationError("PROVIDER_CONTENT_BLOCKED", 422);
    case "server_error": return new GenerationError("PROVIDER_UNAVAILABLE", 503);
  }
  if (status !== undefined && status >= 500) return new GenerationError("PROVIDER_UNAVAILABLE", 503);
  switch (status) {
    case 401: return new GenerationError("PROVIDER_KEY_INVALID");
    case 403: return new GenerationError("PROVIDER_DENIED");
    case 404: return new GenerationError("PROVIDER_MODEL_UNAVAILABLE");
    case 408: return new GenerationError("PROVIDER_TIMEOUT", 504);
    case 402:
    case 429: return new GenerationError("PROVIDER_QUOTA", 429);
    default: return new GenerationError("PROVIDER_REQUEST_FAILED");
  }
}

export async function openAIResponseError(response: Response): Promise<GenerationError> {
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    return new GenerationError("PROVIDER_REDIRECT");
  }
  const payload = await readJsonObject(response, 8192).catch(() => null);
  return providerFailure(object(payload?.error)?.code, response.status);
}

function observeUsage(response: Json, evidence: GenerationEvidence, apiKey: string) {
  const usage = object(response.usage);
  evidence.actualModel = supplierIdentifier(response.model, [apiKey]);
  evidence.openAiServiceTier = openAiResponseServiceTier(response.service_tier);
  evidence.openAiStandardTier = evidence.openAiServiceTier === "default" || evidence.openAiServiceTier === "standard";
  if (usage) {
    evidence.rawUsage = modelUsageSnapshot(usage);
    evidence.terminalUsage = true;
  }
  const input = count(usage?.input_tokens);
  const output = count(usage?.output_tokens);
  if (input === null || output === null) return;
  const inputDetails = object(usage?.input_tokens_details);
  const cached = count(inputDetails?.cached_tokens);
  const cacheWrites = count(inputDetails?.cache_write_tokens);
  const reasoning = count(object(usage?.output_tokens_details)?.reasoning_tokens);
  evidence.inputTokens = input;
  evidence.outputTokens = output;
  evidence.thinkingTokens = reasoning !== null && reasoning <= output ? reasoning : null;
  evidence.cachedInputTokens = cached !== null && cached <= input ? cached : null;
  const ttl = object(inputDetails?.cache_write_tokens_details);
  const writeMatchesTtl = ttl === null || (ttl.ttl_12h_tokens === 0 && ttl.ttl_30m_tokens === cacheWrites);
  evidence.cacheWriteTokens = evidence.openAiStandardTier && writeMatchesTtl && cached !== null && cacheWrites !== null
    && cached + cacheWrites <= input ? cacheWrites : null;
}

function terminalResult(event: Json, terminal: Json): ChatFinish {
  if (event.type === "response.completed") return "stop";
  if (event.type === "response.failed") throw providerFailure(object(terminal.error)?.code);
  const reason = object(terminal.incomplete_details)?.reason;
  if (reason === "max_output_tokens") return "length";
  if (reason === "content_filter") throw new GenerationError("PROVIDER_CONTENT_BLOCKED", 422);
  throw new GenerationError("PROVIDER_GENERATION_INCOMPLETE");
}

export async function readOpenAIResponseStream(
  response: Response, signal: AbortSignal, evidence: GenerationEvidence, emit: Emit, apiKey: string, includeSummary: boolean, progress?: () => void,
): Promise<ChatFinish> {
  evidence.upstreamId ??= openAIRequestIdentity(response, apiKey);
  if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel().catch(() => undefined);
    throw new GenerationError("PROVIDER_INVALID_RESPONSE");
  }
  const pending = { answer: "", thinking: "" };
  const streamed = { answer: false, thinking: false };
  const encoder = new TextEncoder();
  let storedBytes = 0;
  let responseId: string | null = null;

  async function send(channel: OpenAIDelta["channel"], value: unknown) {
    if (typeof value !== "string" || !value) return;
    storedBytes += encoder.encode(value).byteLength;
    if (storedBytes > chatStorageTextBytes) throw new GenerationError("PROVIDER_OUTPUT_LIMIT");
    streamed[channel] = true;
    const text = pending[channel] + value;
    if (containsProviderIdentifier(text, [apiKey])) throw new GenerationError("PROVIDER_INVALID_RESPONSE");
    // A credential echo must remain blocked even when it spans several SSE frames.
    let suffix = Math.min(text.length, apiKey.length - 1);
    while (suffix > 0 && !text.endsWith(apiKey.slice(0, suffix))) suffix--;
    const boundary = text.length - Math.max(0, suffix);
    pending[channel] = text.slice(boundary);
    if (boundary) await emit({ type: "delta", channel, text: text.slice(0, boundary) });
  }

  try {
    for await (const data of readSse(response.body, signal, chatRequestBodyBytes, progress)) {
      const event = object(JSON.parse(data) as unknown);
      if (!event || typeof event.type !== "string") throw new GenerationError("PROVIDER_INVALID_RESPONSE");
      const result = object(event.response);
      const observedId = identifier(result?.id, apiKey);
      if (observedId && responseId !== null && responseId !== observedId) {
        throw new GenerationError("PROVIDER_INVALID_RESPONSE");
      }
      responseId ??= observedId;
      evidence.upstreamId ??= responseId;
      if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
        await send("answer", event.delta);
      } else if (includeSummary && event.type === "response.reasoning_summary_text.delta") {
        await send("thinking", event.delta);
      } else if (event.type === "error") {
        throw providerFailure(event.code);
      } else if (event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") {
        if (!result || "response." + result.status !== event.type) throw new GenerationError("PROVIDER_INVALID_RESPONSE");
        observeUsage(result, evidence, apiKey);
        const finish = terminalResult(event, result);
        const missingAnswer = !streamed.answer;
        const missingSummary = includeSummary && !streamed.thinking;
        for (const item of array(result.output).map(object)) {
          if (missingAnswer && item?.type === "message" && item.role === "assistant") {
            for (const part of array(item.content).map(object)) {
              if (part?.type === "output_text") await send("answer", part.text);
              if (part?.type === "refusal") await send("answer", part.refusal);
            }
          }
          if (missingSummary && item?.type === "reasoning") {
            for (const part of array(item.summary).map(object)) {
              if (part?.type === "summary_text") await send("thinking", part.text);
            }
          }
        }
        if (pending.thinking) await emit({ type: "delta", channel: "thinking", text: pending.thinking });
        if (pending.answer) await emit({ type: "delta", channel: "answer", text: pending.answer });
        return finish;
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof GenerationError) throw error;
    throw new GenerationError("PROVIDER_STREAM_INTERRUPTED");
  }
  throw new GenerationError("PROVIDER_STREAM_INTERRUPTED");
}
