/** Supplied by DS after verifying its own session. */
export interface AuthenticatedUser {
  readonly userId: string;
}

/** Stable external identity from a verified Aeris sign-in. */
export interface VerifiedAerisIdentity {
  readonly issuer: string;
  readonly subject: string;
}

/** Server-only result of a verified native sign-in. */
export interface VerifiedAerisGrant extends VerifiedAerisIdentity {
  readonly grantId: string;
  readonly expiresAt: number;
  readonly sourceExpiresAt?: number;
}

export type Eligibility = "eligible" | "email_verification_required" | "ineligible";
export interface DsAgeAttestation {
  readonly declared18OrOlder: boolean;
  readonly acceptedTermsVersion: string | null;
}

export type SessionStatus =
  | { status: "signed_out" }
  | {
    status: "authenticated";
    userId: string;
    accountContext: string;
    aerisOrigin?: string;
    expiresAt: number;
    eligibility: Eligibility;
    attestation: DsAgeAttestation;
    ownershipAvailable?: boolean;
    admissionRequired?: boolean;
  };

/**
 * Task 06–10 admission contract. The server must verify a live identity, DS email,
 * an affirmative age declaration and current terms, local standing and unique
 * email qualification. No caller-supplied facts authorize a protected feature.
 * Task 05 keeps all business admission closed while these checks are incomplete.
 */
export interface DsEligibilityService {
  check(actor: AuthenticatedUser): Promise<Eligibility>;
}

export interface EmailVerificationService {
  requestChallenge(actor: AuthenticatedUser, email: string): Promise<{ challengeId: string }>;
  confirmChallenge(actor: AuthenticatedUser, challengeId: string, code: string): Promise<void>;
}

/** Target is the authenticated user. Confirmation requires fresh proof for both accounts. */
export interface AccountMergeService {
  prepare(actor: AuthenticatedUser, sourceUserId: string): Promise<{
    planId: string;
    expiresAt: string;
  }>;
  confirm(actor: AuthenticatedUser, input: {
    planId: string;
    sourceProof: string;
    targetProof: string;
    idempotencyKey: string;
  }): Promise<{ mergeId: string }>;
}

export type AdminPermission = "accounts:review_merge" | "billing:reconcile" | "billing:adjust";

/** Authorization is checked by DS on the server for each privileged operation. */
export interface AdminAuthorization {
  requirePermission(actor: AuthenticatedUser, permission: AdminPermission): Promise<void>;
}
