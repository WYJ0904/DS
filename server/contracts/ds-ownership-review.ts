import type { OwnershipAttempt } from "./ds-ownership";

export const reviewStates = [
  "UNDER_REVIEW", "MORE_EVIDENCE_REQUIRED", "DENIED", "APPROVED_FOR_REAUTH", "EXPIRED", "REVOKED", "CLOSED",
] as const;

export type ReviewState = typeof reviewStates[number];

export interface OwnershipReview {
  id: string;
  state: ReviewState;
  requestedAt: number;
  expiresAt: number;
  approvalExpiresAt: number | null;
}

export interface OwnershipReviewStatus {
  userId: string;
  context: string;
  emailVerified: boolean;
  reviews: OwnershipReview[];
  attempt: (OwnershipAttempt & { flow: "review" | "reauth"; reviewId: string | null }) | null;
}
