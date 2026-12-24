import type { ModelMessage } from "../contracts/chat";
import type { ChatFile, SupplementalFileInputs } from "../contracts/ds-files";
import { thinkingChoiceAllowed, thinkingRequestShape, type ChatThinkingCapability, type ChatThinkingSelection,
  type ThinkingChoice } from "../contracts/task11-chat";
import { createContextBudget, measureProviderRequest, type ContextBudget } from "../ds-context/budget";
import { estimateContextTokens } from "../ds-context/tokens";
import type { ResolvedModel } from "../ds-models/store";
import { GenerationError, localFileContext, prepareGenerationRequest, unifiedFileContext, type ProviderWebOptions } from "./providers";
import type { GenerationConfiguration } from "./usage";

const encoder = new TextEncoder();

export function resolveChatThinking(capability: ChatThinkingCapability, requested: unknown,
  defaultChoice: ThinkingChoice = "default"): ChatThinkingSelection {
  let choice: unknown = defaultChoice;
  let mode = capability.defaultReasoningMode;
  if (requested !== undefined) {
    if (!thinkingRequestShape(requested) || (requested.mode && !capability.reasoningModes?.includes(requested.mode))) {
      throw new GenerationError("THINKING_UNSUPPORTED", 400);
    }
    if (requested.version !== capability.version) throw new GenerationError("THINKING_CAPABILITY_CHANGED", 409);
    choice = requested.choice;
    mode = requested.mode ?? mode;
  }
  if (!thinkingChoiceAllowed(capability, choice)) throw new GenerationError("THINKING_UNSUPPORTED", 400);
  return { choice, version: capability.version, ...(mode ? { mode } : {}) };
}

function opaqueFileReserve(files: readonly ChatFile[]) {
  return files.reduce((total, file) => {
    // A provider reference hides the parsed payload. Reserve from authorized
    // metadata; the provider still enforces its decoded file/token limits.
    if (file.kind === "text") return total + file.bytes;
    if (file.kind === "image") return total + 8192 + Math.min(8192, Math.ceil(file.bytes / 1024));
    return total + 8192 + Math.min(120_000, Math.ceil(file.bytes / 32));
  }, 0);
}

export function chatContextBudget(model: ResolvedModel, configuration: GenerationConfiguration, nativeWeb: boolean,
  files?: SupplementalFileInputs & { files: readonly ChatFile[]; opaqueFiles?: readonly ChatFile[] },
  bounds?: { inputCeiling?: number; wireInputBound?: true }) {
  const legacyText = files?.textFiles.length ? localFileContext(files.textFiles) : "";
  const text = legacyText + (files?.unifiedTextFiles?.length ? unifiedFileContext(files.unifiedTextFiles) : "");
  const fileContextBytes = encoder.encode(text).length;
  const fileContextTokens = estimateContextTokens(text);
  const budget = createContextBudget(model, {
    outputTokens: configuration.outputTokenCap, thinking: configuration.selection.choice, web: nativeWeb, ...bounds,
    // Legacy text renditions are measured in the same window as the prompt.
    inlineFileTokens: estimateContextTokens(legacyText),
    attachmentTokens: files ? opaqueFileReserve(files.opaqueFiles ?? (text ? [] : files.files)) : 0,
  });
  return { budget, fileContextBytes, fileContextTokens };
}

/** Bind question-specific visual text to the exact same escaped carrier as files. */
export function budgetQuestionVision(before: SupplementalFileInputs, rendered: SupplementalFileInputs, allowance: number) {
  const existing = before.unifiedTextFiles ?? [];
  const fresh = (rendered.unifiedTextFiles ?? []).slice(existing.length);
  const result = [...existing];
  const maxBytes = encoder.encode(unifiedFileContext(existing)).length + allowance;
  let used = encoder.encode(unifiedFileContext(existing)).length;
  for (const [index, item] of fresh.entries()) {
    const room = Math.floor((maxBytes - used) / (fresh.length - index));
    const dataBytes = (text: string) => encoder.encode(unifiedFileContext([...result, { name: item.name, text }])).length;
    let text = item.text;
    if (dataBytes(text) > used + room) {
      const notice = "\n（仅纳入部分视觉分析内容）";
      const points = Array.from(text);
      let first = 0;
      let last = points.length;
      while (first < last) {
        const mid = Math.ceil((first + last) / 2);
        if (dataBytes(points.slice(0, mid).join("") + notice) <= used + room) first = mid;
        else last = mid - 1;
      }
      if (first < 1) throw new GenerationError("FILE_CONTEXT_LIMIT", 413);
      text = points.slice(0, first).join("") + notice;
    }
    used = dataBytes(text);
    result.push({ name: item.name, text });
  }
  return { ...rendered, unifiedTextFiles: result };
}

export function fitProviderRequest(model: ResolvedModel, messages: readonly ModelMessage[], budget: ContextBudget,
  configuration: GenerationConfiguration, web?: ProviderWebOptions, fileIds?: readonly string[], files?: SupplementalFileInputs) {
  const request = prepareGenerationRequest(model, messages, budget.outputTokens, configuration.parameters, web, fileIds, files);
  return { request, measurement: measureProviderRequest(request.body, budget) };
}

export function requireContextFit(fits: boolean, hasFiles: boolean) {
  if (!fits) throw new GenerationError(hasFiles ? "FILE_CONTEXT_LIMIT" : "INPUT_LIMIT", hasFiles ? 413 : 400);
}

export function omitOlderPairs(messages: readonly ModelMessage[], count: number) {
  return [messages[0], ...messages.slice(1 + 2 * count)];
}

export function keepRecentReplay(web: ProviderWebOptions | undefined, trimmedPairs: number, dropAll: boolean) {
  if (!web?.replay?.size) return { web, omitted: false };
  const replay = new Map<number, string>();
  if (!dropAll) {
    const shift = 2 * trimmedPairs;
    for (const [index, payload] of web.replay) if (index > shift) replay.set(index - shift, payload);
  }
  return { web: { ...web, replay }, omitted: replay.size < web.replay.size };
}
