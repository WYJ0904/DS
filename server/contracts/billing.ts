import type { Page, PageQuery, TokenUsage } from "./chat";
import type { AuthenticatedUser } from "./identity";

export interface Money {
  readonly currency: "CNY";
  /** Integer fen. Ledger debits use a negative value. */
  readonly minorUnits: number;
}

export interface WalletReader {
  balance(actor: AuthenticatedUser): Promise<Money>;
}

export interface LedgerEntry {
  readonly id: string;
  readonly kind: "collection" | "usage" | "reversal";
  readonly delta: Money;
  readonly createdAt: string;
}

export interface LedgerReader {
  list(actor: AuthenticatedUser, page: PageQuery): Promise<Page<LedgerEntry>>;
}

/** Debit from server-verified usage and a server-selected price version. */
export interface BillingService {
  settleUsage(actor: AuthenticatedUser, input: {
    requestId: string;
    model: string;
    usage: TokenUsage;
    priceVersion: string;
  }): Promise<LedgerEntry>;
}

/** Channels for personal collection QR codes. */
export type CollectionProvider = "wechat_pay" | "alipay";

export interface CollectionOrder {
  /** Unique DS order ID issued by the server. */
  readonly id: string;
  readonly provider: CollectionProvider;
  readonly amount: Money;
  readonly reviewStatus: "pending_review" | CollectionReviewDecision["status"];
}

export interface CollectionOrders {
  create(actor: AuthenticatedUser, input: {
    provider: CollectionProvider;
    amount: Money;
    idempotencyKey: string;
  }): Promise<CollectionOrder>;
  get(actor: AuthenticatedUser, orderId: string): Promise<CollectionOrder | null>;
}

/** Entered by an authorized reviewer from the receiving account's transaction records. */
export interface CollectionReceipt {
  readonly provider: CollectionProvider;
  /** Stable reference identifying this credit in the receiving account. */
  readonly transactionReference: string;
  readonly receivedAmount: Money;
  readonly receivedAt: string;
}

export type CollectionReviewDecision =
  | { readonly status: "confirmed"; readonly receipt: CollectionReceipt }
  | { readonly status: "rejected"; readonly reason: string };

export interface CollectionReviewRecord {
  readonly id: string;
  readonly orderId: string;
  readonly reviewerUserId: string;
  readonly decision: CollectionReviewDecision;
  readonly reviewedAt: string;
}

/**
 * P0 contract only. Review requires the server-side billing:reconcile permission.
 * Confirmation requires an independently matched receipt. User screenshots are supplemental.
 * Persist the audit record with the review and prevent repeat credits by order and receipt.
 */
export interface CollectionReviews {
  review(
    reviewer: AuthenticatedUser,
    input: { orderId: string; decision: CollectionReviewDecision },
  ): Promise<CollectionReviewRecord>;
}
