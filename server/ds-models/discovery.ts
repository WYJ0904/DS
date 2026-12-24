import type { ModelChatCompatibility, ModelProvider } from "../contracts/ds-models";
import { GenerationError, providerResponseError } from "../ds-chat/providers";
import { readJsonObject } from "../http";
import { knownGoogleChatException, modelChatCompatibility } from "./catalog";
import { safeLabelCharacter } from "./labels";
import { openAICatalogDefaults, openAIModelMetadata } from "./openai-catalog";
import { discoverDeepSeekEffort } from "./thinking";

export interface DiscoveredModel {
  externalId: string;
  name: string;
  inputTokenLimit: number | null;
  outputTokenLimit: number | null;
  contextWindow: number | null;
  thinking: boolean | null;
  effortMetadata: string | null;
  chatCompatibility: ModelChatCompatibility;
}

const deepSeekList = "https://api.deepseek.com/models";
const openAIList = "https://api.openai.com/v1/models";
const googleList = "https://generativelanguage.googleapis.com/v1beta/models";
const knownDeepSeekChatIds = new Set([
  "deepseek-chat", "deepseek-reasoner", "deepseek-flash", "deepseek-v4-pro", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp",
]);

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function displayName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  return Array.from(Array.from(value).filter(safeLabelCharacter).join("").trim()).slice(0, 128).join("") || fallback;
}

function validModelId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function deepSeekModel(value: unknown): DiscoveredModel | null {
  const data = object(value);
  const id = data.id;
  if (!validModelId(id)) return null;
  if (Array.isArray(data.input_modalities) && !data.input_modalities.includes("text")) return null;
  if (Array.isArray(data.output_modalities) ? !data.output_modalities.includes("text") : !knownDeepSeekChatIds.has(id)) return null;
  const effort = object(data.effort).supported_levels;
  return {
    externalId: id,
    name: displayName(data.name, id),
    inputTokenLimit: null,
    outputTokenLimit: positiveInt(data.max_output_tokens),
    contextWindow: positiveInt(data.context_window),
    thinking: Array.isArray(effort) ? effort.length > 0 : id === "deepseek-reasoner" ? true : null,
    effortMetadata: discoverDeepSeekEffort(data.effort),
    chatCompatibility: "text_chat",
  };
}

function googleModel(value: unknown): DiscoveredModel | null {
  const data = object(value);
  const id = typeof data.name === "string" && data.name.startsWith("models/") ? data.name.slice(7) : null;
  if (!validModelId(id)) return null;
  const compatibility = modelChatCompatibility("google", id, null);
  if (!knownGoogleChatException(id)) {
    if (compatibility !== "text_chat" || !Array.isArray(data.supportedGenerationMethods)
      || !data.supportedGenerationMethods.some(method => method === "generateContent" || method === "streamGenerateContent")) return null;
    if (Array.isArray(data.inputModalities) && !data.inputModalities.some(mode => typeof mode === "string" && mode.toLowerCase() === "text")) return null;
    if (Array.isArray(data.outputModalities) && !data.outputModalities.some(mode => typeof mode === "string" && mode.toLowerCase() === "text")) return null;
  }
  return {
    externalId: id,
    name: displayName(data.displayName, id),
    inputTokenLimit: positiveInt(data.inputTokenLimit),
    outputTokenLimit: positiveInt(data.outputTokenLimit),
    contextWindow: null,
    thinking: typeof data.thinking === "boolean" ? data.thinking : null,
    effortMetadata: null,
    chatCompatibility: compatibility,
  };
}

function openAIModel(value: unknown): DiscoveredModel | null {
  const data = object(value);
  const id = data.id;
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)
    || (data.object !== undefined && data.object !== "model")) return null;
  const reviewed = openAIModelMetadata(id);
  return {
    externalId: id,
    name: reviewed?.name ?? id,
    inputTokenLimit: reviewed?.inputTokenLimit ?? null,
    outputTokenLimit: reviewed?.outputTokenLimit ?? null,
    contextWindow: reviewed?.contextWindow ?? null,
    thinking: reviewed ? true : null,
    effortMetadata: null,
    chatCompatibility: openAICatalogDefaults(id).compatibility,
  };
}

async function fetchList(url: URL, headers: HeadersInit, signal: AbortSignal) {
  // Workerd only supports manual/follow. Inspect redirects without forwarding the provider credential.
  const response = await fetch(url, { method: "GET", redirect: "manual", cache: "no-store", signal, headers });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new GenerationError("PROVIDER_REDIRECT");
  }
  if (!response.ok) throw await providerResponseError(response);
  return readJsonObject(response, 256_000).catch(() => {
    signal.throwIfAborted();
    throw new GenerationError("PROVIDER_INVALID_RESPONSE");
  });
}

export async function discoverModels(provider: ModelProvider, apiKey: string, requestSignal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  const signal = requestSignal ? AbortSignal.any([timeout, requestSignal]) : timeout;
  const combined = new Map<string, DiscoveredModel>();
  const seenPages = new Set<string>();
  let pageToken: string | undefined;
  const paginated = provider === "google";
  const [endpoint, parse] = provider === "openai" ? [openAIList, openAIModel]
    : provider === "deepseek" ? [deepSeekList, deepSeekModel] : [googleList, googleModel];
  const headers = new Headers({ Accept: "application/json" });
  headers.set(paginated ? "x-goog-api-key" : "Authorization", paginated ? apiKey : "Bearer " + apiKey);

  try {
    for (let page = 0; page < 20; page++) {
      const url = new URL(endpoint);
      if (paginated) {
        url.searchParams.set("pageSize", "50");
        if (pageToken) url.searchParams.set("pageToken", pageToken);
      }
      const payload = await fetchList(url, headers, signal);
      const items = paginated ? payload.models : payload.data;
      if (!Array.isArray(items)) throw new GenerationError("PROVIDER_INVALID_RESPONSE");
      for (const raw of items) {
        const model = parse(raw);
        if (!model || combined.has(model.externalId) || model.externalId.includes(apiKey)) continue;
        if (model.name.includes(apiKey)) model.name = model.externalId;
        combined.set(model.externalId, model);
      }
      if (combined.size > 400) throw new GenerationError("PROVIDER_LIST_TOO_LARGE");
      const next = payload.nextPageToken;
      if (!paginated || next === undefined || next === "") return [...combined.values()];
      if (typeof next !== "string" || next.length > 2048 || seenPages.has(next)) {
        throw new GenerationError("PROVIDER_INVALID_RESPONSE");
      }
      seenPages.add(next);
      pageToken = next;
    }
    throw new GenerationError("PROVIDER_LIST_TOO_LARGE");
  } catch (failure) {
    if (failure instanceof GenerationError) throw failure;
    if (timeout.aborted) throw new GenerationError("PROVIDER_TIMEOUT", 504);
    if (requestSignal?.aborted) throw new GenerationError("REQUEST_CANCELLED", 409);
    throw new GenerationError("PROVIDER_UNAVAILABLE", 502);
  }
}
