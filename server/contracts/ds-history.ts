import type { ChatModel } from "./ds-models";
import type { ChatThinkingSelection } from "./task11-chat";
import type { ChatWebEvidence, ChatWebMode } from "./ds-tools";
import type { ChatFile } from "./ds-files";
import type { HistoryRetrievalReference } from "./ds-history-retrieval";

export const HISTORY_RECOVERY_DAYS = 30;
export const HISTORY_SCHEMA_VERSION = 1;

export type HistoryView = "recent" | "archived" | "deleted";
export type HistoryAttemptState = "pending" | "streaming" | "done" | "length" | "stopped"
  | "interrupted" | "timeout" | "failed" | "uncertain";

export interface HistoryRole {
  name: string;
  status: "active" | "archived" | "deleted" | "unavailable";
  version: number | null;
  greeting: string | null;
}

export interface HistoryConversation {
  id: string;
  title: string;
  roleKey: string;
  roleRef: string | null;
  role?: HistoryRole;
  revision: number;
  activeBranchId: string;
  pinned: boolean;
  archivedAt: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  imported?: HistoryImportedSession;
}

export interface HistoryImportedSession {
  source: "deepseek";
  sessionId: string;
  original?: Record<string, unknown>;
}

export interface HistoryImportedAttachment {
  name: string;
  bytes: number | null;
  status: "missing" | "unsupported" | "available";
  reason?: "storage_disabled" | "size_limit" | "compression_limit" | "size_mismatch" | "session_limit" | "storage_limit"
    | "archive_integrity" | "image_validation" | "source_conflict" | "retry_limit" | "write_failed";
  downloadId?: string;
}

export interface HistoryImportedMessage {
  source: "deepseek";
  messageId: number;
  parentMessageId: number | null;
  status: string;
  contextEligible: boolean;
  template?: true;
  sources?: { url: string; title: string; snippet?: string }[];
  attachments?: HistoryImportedAttachment[];
}

export interface HistoryBranch {
  id: string;
  parentBranchId: string | null;
  forkMessageId: string | null;
  createdAt: string;
}

export interface HistoryAttempt {
  id: string;
  model: ChatModel | null;
  persona: string | null;
  roleRef?: string;
  roleVersion?: number;
  roleName?: string;
  thinkingSelection: ChatThinkingSelection | null;
  state: HistoryAttemptState;
  answer: string;
  thinking: string;
  errorCode: string | null;
  retryOf: string | null;
  createdAt: string;
  updatedAt: string;
  upstreamAcceptedAt: string | null;
  contextOmitted: number;
  web?: ChatWebEvidence;
  webMode?: ChatWebMode;
  webContextOmitted?: boolean;
  files?: ChatFile[];
  imported?: HistoryImportedMessage;
  historyReferences?: HistoryRetrievalReference[];
}

export interface HistoryMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  attempts: HistoryAttempt[];
  attemptCursor: string | null;
  imported?: HistoryImportedMessage;
}

export interface HistoryGenerationReceipt {
  conversationId: string;
  branchId: string;
  messageId: string;
  revision: number;
  contextOmitted: number;
  webContextOmitted?: boolean;
  historyReferences?: HistoryRetrievalReference[];
}

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
