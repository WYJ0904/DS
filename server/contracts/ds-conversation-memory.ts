export const conversationMemoryCategories = [
  "story", "event", "person", "relationship", "project", "agreement", "task", "fact",
] as const;
export type ConversationMemoryCategory = typeof conversationMemoryCategories[number];

export interface ConversationMemorySource {
  messageId: string;
  attemptId: string | null;
  historyRevision: number;
}

export interface ConversationMemory {
  id: string;
  branchId: string;
  content: string;
  category: ConversationMemoryCategory;
  eventAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  inherited: boolean;
  recallState: "active" | "source_inactive";
  source: ConversationMemorySource | null;
}

export interface ConversationMemorySummary {
  state: "current" | "stale";
  revision: number;
  historyRevision: number;
  coverage: { messageId: string; attemptId: string | null; position: number; fromPosition: number } | null;
  content: string;
  updatedAt: string;
}

export interface ConversationMemorySnapshot {
  conversationId: string;
  branchId: string;
  historyRevision: number;
  settings: { enabled: boolean; revision: number };
  memories: ConversationMemory[];
  nextOffset?: number;
  summary: ConversationMemorySummary | null;
}

export interface ConversationMemoryScope {
  conversationId: string;
  branchId: string;
  historyRevision: number;
}

export interface ConversationMemoryInput {
  content: string;
  category: ConversationMemoryCategory;
  eventAt?: string | null;
}

export type ConversationMemoryMutation = ConversationMemoryScope & (
  | ({ action: "create"; source?: Omit<ConversationMemorySource, "historyRevision"> } & ConversationMemoryInput)
  | ({ action: "update"; id: string; revision: number } & ConversationMemoryInput)
  | { action: "delete"; id: string; revision: number }
  | { action: "settings"; enabled: boolean; revision: number }
  | { action: "prepare_clear" }
  | { action: "clear"; confirmationToken: string }
  | { action: "rebuild" }
);

export interface ConversationMemoryClearConfirmation {
  confirmationToken: string;
  count: number;
}

export function isConversationMemoryCategory(value: unknown): value is ConversationMemoryCategory {
  return typeof value === "string" && conversationMemoryCategories.some(category => category === value);
}
