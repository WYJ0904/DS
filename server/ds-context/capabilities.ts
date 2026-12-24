import type { ModelProvider } from "../contracts/ds-models";
import { openAIModelMetadata } from "../ds-models/openai-catalog";

export interface ContextModelLimits {
  inputTokenLimit: number | null;
  outputTokenLimit: number | null;
  contextWindow: number | null;
}

export interface ContextModel extends Partial<ContextModelLimits> {
  provider: ModelProvider;
  externalId: string;
}

type InputModality = "text" | "image" | "audio" | "video" | "pdf";

interface ReviewedCapability extends ContextModelLimits {
  documentedId: string;
  source: string;
  inputModalities: readonly InputModality[];
}

export interface ModelContextCapability extends ContextModelLimits {
  provider: ModelProvider;
  externalId: string;
  evidence: "official" | "discovered" | "conservative";
  official: ReviewedCapability | null;
  reviewedOn: string | null;
  reasoningAccounting: "within_output_limit";
  toolAccounting: "wire_and_local_reserve";
  attachmentAccounting: "wire_text_or_provider_reserve";
}

const reviewedOn = "2026-11-27";
const deepSeekSource = "https://api-docs.deepseek.com/api/list-models/";
const geminiModelSource = "https://aistudio.google.com/docs/models/";
const sharedContext = 1_048_576;
const geminiOutput = 65_536;
const geminiInputs = ["text", "image", "audio", "video", "pdf"] as const;

// Reviewed aliases have explicit provider redirects. The request still uses
// the original exact ID and its existing availability and reasoning policy.
const reviewedDeepSeekAliases = new Set(["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]);
const geminiUnified = new Set([
  "gemini-4-carbon", "gemini-4-argon", "gemini-4-neon", "gemini-4-hydrogen",
]);
const geminiSeparate = new Set([
  "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite",
  "gemini-3.1-pro-preview", "gemini-3.1-flash-lite", "gemini-3-flash-preview",
  "gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite",
]);
const hostedGemma = new Set(["gemma-4-26b-a4b-it", "gemma-4-31b-it"]);

export const reviewedGoogleModelIds: readonly string[] = [...geminiUnified, ...geminiSeparate, "gemini-3.7-flash", ...hostedGemma];

function reviewedCapability(model: ContextModel): ReviewedCapability | null {
  const id = model.externalId;
  if (model.provider === "openai") {
    const metadata = openAIModelMetadata(id);
    return metadata ? {
      documentedId: id, source: metadata.source, inputModalities: ["text", "image"],
      inputTokenLimit: metadata.inputTokenLimit, outputTokenLimit: metadata.outputTokenLimit,
      contextWindow: metadata.contextWindow,
    } : null;
  }
  if (model.provider === "deepseek") {
    const alias = reviewedDeepSeekAliases.has(id);
    const documentedId = alias ? "deepseek-flash" : id;
    if (documentedId !== "deepseek-flash" && documentedId !== "deepseek-v4-pro") return null;
    return {
      documentedId, source: alias ? "https://api-docs.deepseek.com/quick_start/pricing/" : deepSeekSource,
      inputModalities: documentedId === "deepseek-flash" ? ["text", "image"] : ["text"],
      inputTokenLimit: null, outputTokenLimit: 393_216, contextWindow: sharedContext,
    };
  }
  const normalized = id.replace(/^models\//u, "");
  const unified = geminiUnified.has(normalized);
  const redirected = normalized === "gemini-3.7-flash";
  const documentedId = redirected ? "gemini-3.8-flash" : normalized;
  if (unified || geminiSeparate.has(documentedId)) return {
    documentedId, source: geminiModelSource + normalized, inputModalities: geminiInputs,
    inputTokenLimit: unified ? null : sharedContext,
    outputTokenLimit: geminiOutput, contextWindow: unified ? sharedContext : null,
  };
  if (!hostedGemma.has(normalized)) return null;
  return {
    documentedId, source: "https://gemma.ai/deployment/gemini-api/", inputModalities: ["text", "image"],
    inputTokenLimit: null, outputTokenLimit: null, contextWindow: null,
  };
}

function checkedLimit(discovered: number | null | undefined, official: number | null | undefined): number | null {
  if (typeof discovered !== "number" || !Number.isSafeInteger(discovered) || discovered <= 0) return official ?? null;
  return official === null || official === undefined ? discovered : Math.min(discovered, official);
}

export function resolveContextCapability(model: ContextModel): ModelContextCapability {
  const official = reviewedCapability(model);
  const inputTokenLimit = checkedLimit(model.inputTokenLimit, official?.inputTokenLimit);
  const outputTokenLimit = checkedLimit(model.outputTokenLimit, official?.outputTokenLimit);
  const contextWindow = checkedLimit(model.contextWindow, official?.contextWindow);
  return {
    provider: model.provider, externalId: model.externalId,
    evidence: official ? "official"
      : inputTokenLimit !== null || outputTokenLimit !== null || contextWindow !== null ? "discovered" : "conservative",
    official, reviewedOn: official ? reviewedOn : null,
    inputTokenLimit, outputTokenLimit, contextWindow,
    reasoningAccounting: "within_output_limit", toolAccounting: "wire_and_local_reserve",
    attachmentAccounting: "wire_text_or_provider_reserve",
  };
}
