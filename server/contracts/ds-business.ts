import type { ModelProvider } from "./ds-models";
import type { DsUsageReceipt } from "./ds-usage";

export type BusinessFeature = "chat" | "web" | "file" | "media" | "voice" | "memory" | "summary" | "compression" | "test" | "other";

export interface BusinessOperations {
  accounts: {
    registered: number;
    registrations: number;
    eligibilityQualified: number;
    eligibilityReview: number;
    active: number;
    chat: number;
  };
  usage: {
    userMessages: number;
    calls: number;
    modelCalls: number;
    toolCalls: number;
    backgroundCalls: number;
    tokens: string | null;
    tokenMissing: number;
    pendingUsage: number;
    legacyRecords: number;
  };
  trend: { day: string; userMessages: number; calls: number; tokens: string | null }[];
  models: { provider: ModelProvider; model: string; reasoning: string | null; calls: number; tokens: string | null }[];
  modelsTruncated: boolean;
  meters: { meter: string; unit: string; includedIn: string | null; units: string }[];
  volumeAnomalies: { day: string; calls: number; priorDailyAverage: number }[];
}

interface BusinessCost {
  currency: string;
  amount: string;
}

export interface BusinessCall {
  id: string;
  userId: string;
  provider: ModelProvider;
  model: string | null;
  reasoning: string | null;
  feature: BusinessFeature;
  activity: string;
  startedAt: number;
  status: string;
  evidence: string;
  tokens: string | null;
  legacyRecord: 0 | 1;
  purchaseCost: (BusinessCost & { source: "supplier" | "manual" }) | null;
  estimatedCost: BusinessCost | null;
  sale: {
    state: NonNullable<DsUsageReceipt["sale"]>["state"];
    quoted: string | null;
    maximum: string | null;
    calculated: string | null;
  } | null;
}

export interface BusinessCallDetail extends BusinessCall {
  finishedAt: number | null;
  requestId: string;
  sourceId: string;
  supplierRequestId: string | null;
  meters: unknown;
  rawUsage: unknown;
  legacyEvidence: unknown;
  saleEvidence: (NonNullable<DsUsageReceipt["sale"]> & { quotedAt: number | null; reason: string | null }) | null;
  review: (BusinessCost & { source: string; verifiedAt: number }) | null;
}

export interface BusinessCallGroup {
  provider: ModelProvider;
  model: string | null;
  reasoning: string | null;
  feature: BusinessFeature;
  calls: number;
  legacyRecords: number;
  tokens: string | null;
  pendingUsage: number;
  pendingCost: number;
}

export interface BusinessCallReport {
  totals: {
    calls: number;
    legacyRecords: number;
    pendingUsage: number;
    pendingCost: number;
    actualCosts: (BusinessCost & { calls: number })[];
    estimatedCosts: (BusinessCost & { calls: number })[];
    costsLimited: boolean;
    sales: {
      quoted: string | null;
      calculated: string | null;
      quotedCalls: number;
      calculatedCalls: number;
      pendingCalls: number;
      amountsLimited: boolean;
    };
  };
  groups: BusinessCallGroup[];
  groupsTruncated: boolean;
  calls: BusinessCall[];
  page: number;
  hasMore: boolean;
}

export interface BusinessWalletMovement {
  cashReceivedMicros: string;
  cashReversedMicros: string;
  realizedRevenueMicros: string;
  promotionUsedMicros: string;
  walletRefundMicros: string;
  walletRefundReversedMicros: string;
  paidLiabilityChangeMicros: string;
  giftBalanceChangeMicros: string;
  testUsageMicros?: string;
}

export interface BusinessCommerceReport {
  currency: "CNY";
  range: { from: string; to: string };
  ledger: {
    openingPaidLiabilityMicros: string;
    closingPaidLiabilityMicros: string;
    movement: BusinessWalletMovement;
    days: ({ day: string } & BusinessWalletMovement)[];
  } | null;
  purchase: Pick<BusinessCallReport["totals"], "actualCosts" | "estimatedCosts" | "pendingCost" | "costsLimited">;
  grossMarginCny: string | null;
}

export interface BusinessCommerceView extends BusinessCommerceReport {
  marginLabel?: string;
}

export interface BusinessWalletAudit {
  canAdjust: boolean;
  canCorrect?: boolean;
  canGrantTestCredit?: true;
  failedCalls?: { holdId: string; callId: string; requestId: string; model: string | null; provider: string;
    amountMicros: string; failedAt: number; canWaive: boolean }[];
  entitlement: "unlimited" | "wallet";
  page: number;
  hasMore: boolean;
  summary: null | {
    paidMicros: string;
    giftMicros: string;
    paidAvailableMicros: string;
    giftAvailableMicros: string;
    reservedMicros: string;
    frozenMicros: string;
  };
  records: {
    id: string;
    kind: "funding" | "usage" | "adjustment" | "refund" | "reversal";
    createdAt: number;
    creditAccount: string;
    amountMicros: string;
    paidMicros?: string;
    giftMicros?: string;
    orderId: string | null;
    originalPostingId: string | null;
  }[];
}
