export const contextCompressionPath = "/api/memory/intelligent/compression";

export const contextSummaryKinds = [
  "person", "relationship", "event", "timeline", "preference", "constraint", "fact", "agreement", "complete", "open", "continuity",
] as const;
export type ContextSummaryKind = typeof contextSummaryKinds[number];

export interface ContextCompressionSettings {
  revision: number;
  enabled: boolean;
  authorized: boolean;
  modelMode: "current" | "specific";
  modelId: string | null;
  allowCrossProvider: boolean;
}

export interface ContextSummarySource {
  messageId: string;
  attemptId: string | null;
  position: number;
}

export interface ContextSummaryEntry {
  kind: ContextSummaryKind;
  text: string;
  sources: readonly ContextSummarySource[];
}

export interface ContextSummaryScope {
  conversationId: string;
  branchId: string;
  revision: number;
  roleRef?: string;
  beforePosition?: number;
  beforeTimestamp?: string | null;
}

export interface ContextSummaryView {
  id: string;
  conversationId: string;
  branchId: string;
  sourceBranchId: string;
  revision: number;
  historyRevision: number;
  currentHistoryRevision: number;
  fromPosition: number;
  throughPosition: number;
  createdAt: string;
  provider: "deepseek" | "google" | "openai";
  model: string;
  usageEventId: string;
  actualMicros: number | null;
  entries: readonly ContextSummaryEntry[];
  content: string;
}
