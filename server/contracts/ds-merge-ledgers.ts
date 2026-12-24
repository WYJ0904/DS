export const mergeLedgerContractVersion = "ds_account_merge_ledger_v1";
export const mergeLedgerAvailability = {
  membership: "DEFERRED",
  wallet: "DEFERRED",
  allowance: "NOT_AVAILABLE",
  usage: "NOT_AVAILABLE",
  configuration: "NOT_AVAILABLE",
} as const;

export interface MergeProvenance {
  sourceUserId: string;
  recordId: string;
  /** Version of the authoritative record, for comparison during an atomic write. */
  revision: string;
}

export interface MergeUsage extends MergeProvenance {
  /** Stable server-issued usage ID. It must be globally scoped across accounts. */
  usageId: string;
  /** A billing period assigned by the source ledger under the named policy. */
  period: string;
  policyVersion: string;
  billing: "FREE" | "PAID";
  modelTier: "LOWEST" | "ADVANCED";
  thinkingTier: "LOWEST" | "ADVANCED";
  /** Canonical non-negative decimal integer string. */
  billableTokens: string;
}

export interface MergeLedgerPayment {
  provider: string;
  receivingAccount: string;
  transactionId: string;
  currency: string;
  exponent: number;
  minorUnits: string;
}

export type MergeWalletEvent = MergeProvenance & (
  | { kind: "PURCHASE_SETTLED"; paidPoints: string; payment: MergeLedgerPayment }
  | { kind: "GIFT_GRANTED"; giftedPoints: string; grantId: string }
  | { kind: "USAGE_SETTLED"; usageId: string; paidPoints: string; giftedPoints: string; billingVersion: string }
  | { kind: "REFUND_REQUESTED"; originalPurchaseId: string; requestId: string; requestedMinor: string }
  | { kind: "REFUND_SETTLED"; originalPurchaseId: string; requestId: string; originalChannelReceipt: MergeLedgerPayment }
  | { kind: "ADJUSTMENT"; originalEventId: string; auditId: string }
);

/** Global event identity for the future authoritative wallet adapter.
 * Receiving-account scope and evidence agreement are required before collapse.
 */
export function walletMergeIdentity(event: MergeWalletEvent): string {
  switch (event.kind) {
    case "PURCHASE_SETTLED": {
      const { provider, receivingAccount, transactionId } = event.payment;
      return JSON.stringify([event.kind, provider, receivingAccount, transactionId]);
    }
    case "REFUND_SETTLED": {
      const { provider, receivingAccount, transactionId } = event.originalChannelReceipt;
      return JSON.stringify([event.kind, provider, receivingAccount, transactionId]);
    }
    case "GIFT_GRANTED": return JSON.stringify([event.kind, event.grantId]);
    case "USAGE_SETTLED": return JSON.stringify([event.kind, event.usageId]);
    case "REFUND_REQUESTED": return JSON.stringify([event.kind, event.requestId]);
    case "ADJUSTMENT": return JSON.stringify([event.kind, event.auditId]);
  }
}

export interface MergeLedgerAdapter {
  readonly version: typeof mergeLedgerContractVersion;
  stage(input: {
    mergeId: string;
    mergeVersion: string;
    targetUserId: string;
    sourceUserIds: readonly string[];
    versionsByUser: Readonly<Record<string, string>>;
  }): Promise<{ receipt: string; status: "STAGED" | "NEEDS_REVIEW" } | { status: "NOT_AVAILABLE" }>;
  /** Compare source versions, reserve unique usage/payment references and commit once per receipt. */
  commit(mergeId: string, receipt: string): Promise<"COMMITTED" | "NEEDS_REVIEW">;
  compensate(mergeId: string, receipt: string): Promise<"COMPENSATED" | "NEEDS_REVIEW">;
}

const freeQuestions = 5;
const freeTokens = 1000000n;

/** Reference policy for a future authoritative usage adapter. No ledger is provisioned here. */
export function remainingMergedAllowance(period: string, policyVersion: string, usage: readonly MergeUsage[]) {
  const counted = new Map<string, string>();
  let questions = 0;
  let tokens = 0n;
  for (const event of usage) {
    if (event.period !== period) continue;
    const evidence = JSON.stringify([event.billing, event.modelTier, event.thinkingTier, event.billableTokens]);
    if (!event.usageId || !event.revision || event.policyVersion !== policyVersion
      || !/^(0|[1-9]\d{0,30})$/.test(event.billableTokens)
      || (event.billing === "FREE" && (event.modelTier !== "LOWEST" || event.thinkingTier !== "LOWEST"))) {
      return { status: "NEEDS_REVIEW" } as const;
    }
    if (counted.has(event.usageId)) {
      if (counted.get(event.usageId) !== evidence) return { status: "NEEDS_REVIEW" } as const;
      continue;
    }
    counted.set(event.usageId, evidence);
    if (event.billing === "FREE") {
      questions++;
      tokens += BigInt(event.billableTokens);
    }
  }
  return { status: "RECONCILED", questionsRemaining: Math.max(0, freeQuestions - questions),
    tokensRemaining: (tokens < freeTokens ? freeTokens - tokens : 0n).toString() } as const;
}
