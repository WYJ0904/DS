export type BusinessFinanceProvider = "deepseek" | "openai" | "google";
export type BusinessAmountKind = "projectCost" | "modelCost" | "platformCost" | "unclassifiedCost" | "credits"
  | "adjustments" | "taxes" | "rounding";
export type BusinessBillingKind = "balance" | "usage" | BusinessAmountKind;

export interface BusinessBillingLine {
  syncId: string; lineNo: number; provider: BusinessFinanceProvider; source: string; scope: string | null;
  periodStart: number; periodEnd: number; syncedAt: number | null; postedAt: number | null;
  category: string; metric: string; kind: BusinessBillingKind; quantity: string; unit: string;
  currency: string | null; label: string; fullBucket: boolean; evidence: Record<string, string | number | boolean | null>;
}

export interface BusinessSync {
  id: string; provider: BusinessFinanceProvider; status: string; source: string; scope: string | null;
  startedAt: number; finishedAt: number | null; periodStart: number | null; periodEnd: number | null;
  throughAt: number | null; trigger: string;
}

export interface BusinessComparison {
  provider: BusinessFinanceProvider; scope: string | null; periodStart: number; periodEnd: number; currency: string | null;
  balanceChange?: string | null; localCalls?: number; pendingCostRows?: number;
  officialAmount: string | null; localAmount: string | null; difference: string | null; status: string;
}

export interface BusinessBalance {
  currency: string; total: string | null; granted: string | null; toppedUp: string | null;
  isAvailable: boolean | null; observedAt: number;
}

export interface BusinessSupplierStatus {
  provider: BusinessFinanceProvider; status: string; lastSync: BusinessSync | null; lastPosted: BusinessSync | null;
  comparison: BusinessComparison[]; balances: BusinessBalance[] | null;
}

export type BusinessAmountRow = { provider: BusinessFinanceProvider; scope: string; currency: string }
  & Record<BusinessAmountKind, string | null>;
export type BusinessCoverageRow = { provider: BusinessFinanceProvider; scope: string; coveredUtcDays: number; expectedUtcDays: number };

export interface BusinessBudgetPeriod {
  id: string; organization: string; project: string; startsAt: number; endsAt: number;
  status: "active" | "expired" | "future" | "unverified";
  grantMicros: string | null; confirmedUpstreamUsageMicros: string | null; verifiedAt: number | null;
  availableGrantMicros: string | null; budgetEnabled: boolean; monthlyBudgetMicros: string;
  dailyBudgetMicros: string; localCommittedMicros: string; unknownMicros: string;
  estimatedBudgetRemainingMicros: string | null; source: "manual_upstream_confirmation";
}

export interface BusinessPriceCheck {
  id: string; provider: BusinessFinanceProvider | null; source: string;
  status: "verified" | "partial" | "failed" | "expired" | "missing";
  checkedAt: number | null; validUntil: number | null; lastAttemptFailed: boolean;
}

export type BusinessFinanceAnomaly = { code: string; provider: BusinessFinanceProvider | null; sourceId: string; reference: string | null };

export interface BusinessFinanceView {
  amounts: BusinessAmountRow[] | null;
  coverage: BusinessCoverageRow[];
  lines: BusinessBillingLine[];
  hasMore: boolean;
  detailFilter: { provider: BusinessFinanceProvider | null; kind: BusinessBillingKind | null; currency: string | null } | null;
  suppliers: BusinessSupplierStatus[];
  budgets: BusinessBudgetPeriod[];
  pricing: BusinessPriceCheck[];
  anomalies: BusinessFinanceAnomaly[];
}
