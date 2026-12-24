export type HistoryRetrievalKind = "title" | "message" | "attempt" | "profile" | "role" | "conversation" | "summary";
export type HistoryRetrievalMode = "off" | "conversation" | "role";
export type HistoryRetrievalScope = "active" | "archived" | "all";
export type HistoryIndexAction = "clear" | "rebuild";

export interface HistoryRetrievalSource {
  kind: HistoryRetrievalKind;
  conversationId: string | null;
  branchId: string | null;
  messageId: string | null;
  attemptId: string | null;
  historyRevision: number | null;
  timestamp: string;
  origin: "ds" | "deepseek";
  status: "active" | "archived" | "confirmed" | "derived" | "unverified";
}

export interface HistoryRetrievalReference {
  id: string;
  title: string;
  source: HistoryRetrievalSource;
}

export interface HistoryRetrievalItem extends HistoryRetrievalReference {
  snippet: string;
}

export interface HistoryRetrievalResult {
  items: HistoryRetrievalItem[];
  index: { complete: boolean };
  nextCursor: null;
}

export interface HistoryRetrievalSettings {
  roleRef: string;
  mode: HistoryRetrievalMode;
  revision: number;
}
