import type { RoleInput } from "./ds-roles";

export const roleInheritancePath = "/api/role-inheritance";
export const roleInheritanceLimits = { conversations: 3, messagesPerConversation: 24, inputBytes: 16_000 } as const;
export const inheritanceTextLimit = 8_192;

export interface InheritanceSource {
  conversationId: string;
  title: string;
  updatedAt: string;
}

export interface InheritanceEvidence {
  conversationId: string;
  branchId: string;
  title: string;
  messageId: string;
  attemptId: string | null;
  createdAt: string;
  excerpt: string;
}

interface Suggestion {
  id: string;
  content: string;
  source: InheritanceEvidence;
  nature: "preference" | "fact" | "fiction";
  sensitive: boolean;
}

export type InheritanceSuggestion = Suggestion & (
  { kind: "roleField"; field: keyof RoleInput } | { kind: "profileMemory" | "roleMemory"; field?: never }
);

export type InheritanceStatus = "ready" | "queued" | "running" | "paused" | "review" | "failed" | "cancelled" | "confirmed" | "revoked" | "undone";

export interface InheritanceRun {
  id: string;
  status: InheritanceStatus;
  roleId: string | null;
  resultRoleId: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  error: string | null;
  canAnalyze: boolean;
  sources: InheritanceSource[];
  baseFields: RoleInput | null;
  suggestions: InheritanceSuggestion[];
  progress?: { sources: number; processedSources: number; batches: number; chargedMicros: string };
  nextSuggestionOffset?: number | null;
}

export interface InheritanceConfirmation {
  suggestions: { id: string; content: string }[];
  fields?: Pick<RoleInput, "name">;
}
