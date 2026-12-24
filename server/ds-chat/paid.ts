import type { ChatThinkingCapability, ChatThinkingSelection, ThinkingLevel } from "../contracts/task11-chat";
import type { ResolvedModel } from "../ds-models/store";
import type { WalletSpendingEnvironment, WalletSpendingPolicy } from "../ds-wallet/spending";
import { GenerationError } from "./providers";

const thinkingLevels: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

export interface PaidChat {
  env: WalletSpendingEnvironment;
  policy: WalletSpendingPolicy;
  giftEligible: boolean;
}

export function canUseWalletGift(model: Pick<ResolvedModel, "provider" | "externalId" | "thinkingCapability">,
  selection: ChatThinkingSelection, unifiedTerms = false): boolean {
  const capability: ChatThinkingCapability = model.thinkingCapability;
  if (selection.mode === "pro" || capability.status !== "supported") return false;
  const choice = selection.choice === "default" ? capability.defaultBehavior : selection.choice;
  if (unifiedTerms) return model.provider === "deepseek" && model.externalId === "deepseek-flash"
    && capability.canDisable && choice === "off";
  if (choice === "off") return capability.canDisable;
  if (typeof choice === "number") return choice === capability.budget?.min;
  // A disabled thinking engine uses no thinking tier. Otherwise the lowest
  // supported tier qualifies, independent of the supplier's display order.
  const minimum = thinkingLevels.find(level => capability.levels.includes(level));
  return minimum !== undefined && choice === minimum;
}

export function walletDispatchError(status: string) {
  switch (status) {
    case "price_unverified": return new GenerationError("PRICE_QUOTE_UNAVAILABLE", 503);
    case "balance_insufficient": return new GenerationError("WALLET_BALANCE_INSUFFICIENT", 402);
    case "budget_insufficient": return new GenerationError("WALLET_BUDGET_INSUFFICIENT", 402);
    case "supplier_balance_insufficient": return new GenerationError("DEEPSEEK_BALANCE_INSUFFICIENT", 503);
    case "authorization_required": return new GenerationError("WALLET_AUTHORIZATION_REQUIRED", 403);
    case "idempotency_conflict": return new GenerationError("DUPLICATE_REQUEST", 409);
    default: return new GenerationError("WALLET_UNAVAILABLE", 503);
  }
}
