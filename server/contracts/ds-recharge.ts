import type { CollectionProvider, Money } from "./billing";

export const rechargeFixedPresets = [100, 600, 3000, 6800, 12800, 32800, 64800, 88800] as const;
export const rechargeBonusFen = 11200;
export const rechargeEvidenceMaxBytes = 4 * 1024 * 1024;
export type RechargeMode = "legacy" | "synthetic" | "collection";

export const rechargeProviders = ["wechat_pay", "alipay"] as const;
export const rechargeStatuses = ["pending_payment", "pending_review", "confirmed", "rejected", "cancelled", "expired", "disputed"] as const;
export const rechargeDisputeReasons = ["wrong_payment", "duplicate_payment", "late_payment", "other"] as const;
export type RechargeStatus = typeof rechargeStatuses[number];
export type RechargeDisputeReason = typeof rechargeDisputeReasons[number];
export type RechargeQrVariant = "a" | "b";
export type RechargeResolution = "resolved" | "refund_required";

export interface RechargeChannel {
  provider: CollectionProvider;
  enabled: boolean;
  qrVariant: RechargeQrVariant;
  instructions: string;
  /** All configurable amounts are integer fen. */
  presets: number[];
  customMin: number | null;
  customMax: number | null;
  validityMinutes: number;
}

export interface RechargeOrder {
  id: string;
  provider: CollectionProvider;
  amount: Money;
  status: RechargeStatus;
  /** An active dispute can coexist with a verified wallet credit. */
  credited?: true;
  createdAt: number;
  expiresAt: number | null;
  payment: { transactionReference: string; paidAt: number } | null;
  dispute: { reason: RechargeDisputeReason; note: string } | null;
  resolution: { outcome: RechargeResolution; note: string } | null;
  rejectionReason: string | null;
  instructions: string | null;
  qrVariant: RechargeQrVariant | null;
  giftMinorUnits: number;
  matchingCode: string | null;
  reportedMatchingCode: boolean;
  hasPaymentEvidence: boolean;
  requiresPaymentEvidence: boolean;
  hasPrivateQr: boolean;
  fixedContract: boolean;
  canSubmitPayment: boolean;
  canCorrectPaymentReference: boolean;
  canCancel: boolean;
  canDispute: boolean;
}

export interface RechargePage {
  bonusFen?: number | null;
  mode: RechargeMode;
  channels: RechargeChannel[];
  orders: RechargeOrder[];
  nextCursor: string | null;
}

export interface AdminRechargeOrder extends RechargeOrder {
  accountId: string;
  reviewAvailable: boolean;
  review: { reviewerId: string; reviewedAt: number; verificationDigest: string | null; receivedAt: number | null } | null;
  paymentSubmittedAt: number | null;
  cancelledAt: number | null;
  disputedAt: number | null;
  resolutionReviewerId: string | null;
  resolvedAt: number | null;
}

export interface AdminRechargePage extends Omit<RechargePage, "orders"> {
  orders: AdminRechargeOrder[];
  personalStatementProviders?: CollectionProvider[];
}

export interface TestReceivingRecord {
  provider: CollectionProvider;
  transactionReference: string;
  matchedOrderId: string;
  minorUnits: number;
  receivedAt: number;
}
