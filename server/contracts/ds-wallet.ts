/** Account-facing CNY wallet projection. All amounts are integral millionths of a yuan. */
export type WalletKind = "funding" | "usage" | "refund" | "reversal" | "adjustment" | "hold" | "order";
export type WalletState = "posted" | "held" | "dispatched" | "unknown" | "pending_review" | "rejected";
export type WalletFilter = Exclude<WalletKind, "order"> | "all";

export interface WalletSummary {
  balanceMicros: string;
  availableMicros: string;
  reservedMicros: string;
  frozenMicros: string;
  fundingMicros: string;
  usageMicros: string;
}

export interface WalletEntry {
  product?: "aeris" | "ds";
  business?: string | null;
  id: string;
  kind: WalletKind;
  state: WalletState;
  createdAt: number;
  amountMicros: string;
  direction: "credit" | "debit" | "none";
  orderId: string | null;
  channel: "wechat_pay" | "alipay" | null;
  usageEventId: string | null;
  originalPostingId: string | null;
}

export interface WalletBalanceSources {
  paidMicros: string;
  giftMicros: string;
  paidReservedMicros: string;
  giftReservedMicros: string;
  paidAvailableMicros: string;
  giftAvailableMicros: string;
}

export interface WalletPage {
  giftLots?: { expiresAt: number; remainingMicros: number; lockedMicros: number }[];
  moreGiftLots?: boolean;
  currency: "CNY";
  entitlement: "wallet" | "unlimited";
  summary: WalletSummary;
  sources: WalletBalanceSources;
  records: WalletEntry[];
  nextCursor: string | null;
}

export interface WalletSpendingSettings {
  directCharging?: true;
  revision: number;
  budgetMicros: string;
  committedMicros: string;
  enabled: boolean;
  automatic: boolean;
  automaticAvailable: boolean;
}
