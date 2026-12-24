export type PreviewEvidence = "VERIFIED" | "NOT_AVAILABLE" | "NEEDS_REVIEW" | "UNAUTHORIZED";

export interface MergePreviewField {
  key: string;
  state: PreviewEvidence;
  authority: string;
  value: string | null;
}

export interface MergePreviewAccount {
  key: string;
  username: string;
  current: boolean;
  proofExpiresAt: number | null;
  role: "user" | "admin" | "super_admin";
  fields: MergePreviewField[];
}

export type MergePreviewState =
  | "DRAFT" | "ACKNOWLEDGED" | "CONFIRMED" | "CANCELLED" | "REVOKED" | "EXPIRED" | "NEEDS_REAUTHENTICATION";

export interface MergePreviewPlan {
  id: string;
  state: MergePreviewState;
  expiresAt: number;
  snapshotVersion: string;
  statementVersion: string;
  statement: string;
  sourceAccountKeys: string[];
  keepAccountKey: string;
  configAccountKey: string;
  confirmationBlocked: boolean;
  risks: string[];
}

export interface MergePreviewStatus {
  userId: string;
  context: string;
  candidates: MergePreviewAccount[];
  reauthenticationRequired: boolean;
  plan: MergePreviewPlan | null;
}
