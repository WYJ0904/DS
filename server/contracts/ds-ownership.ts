export type OwnershipFactor = "none" | "totp" | "email";

export interface OwnershipAttempt {
  id: string;
  state: "checking_password" | "mfa" | "checking_mfa" | "verified" | "blocked" | "cancelled" | "expired";
  method: Exclude<OwnershipFactor, "none"> | null;
  expiresAt: number;
}

export interface OwnershipStatus {
  userId: string;
  context: string;
  emailVerified: boolean;
  attempt: OwnershipAttempt | null;
  proofs: Array<{
    id: string;
    state: "verified" | "expired" | "revoked" | "consumed";
    label?: string;
    expiresAt: number;
  }>;
  serverTime: number;
}
