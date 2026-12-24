import { chatLimits } from "../contracts/task11-chat";
import { resolveContextCapability, type ContextModel } from "./capabilities";
import { contextPlatformLimits } from "./budget";

export function generationOutputTokens(model: ContextModel, test = false) {
  const { outputTokenLimit, contextWindow } = resolveContextCapability(model);
  const ceiling = Math.min(outputTokenLimit ?? contextPlatformLimits.fallbackInputTokens,
    contextWindow === null ? Infinity : Math.max(1, contextWindow - 1));
  return test ? Math.min(ceiling, chatLimits.testOutputTokens) : ceiling;
}
