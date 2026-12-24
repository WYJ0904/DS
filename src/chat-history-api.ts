import type {
  HistoryAttemptState, HistoryBranch, HistoryConversation, HistoryGenerationReceipt, HistoryMessage,
} from "../server/contracts/ds-history";
import type { ChatPersona } from "../server/contracts/task11-chat";
export type { HistoryAttempt, HistoryConversation, HistoryMessage, HistoryView } from "../server/contracts/ds-history";
import type { AttemptState, Turn } from "./chat-session";

export type HistoryAction = "rename" | "pin" | "unpin" | "archive" | "unarchive" | "delete" | "restore" | "selectBranch" | "purge";
export type HistoryMode = "send" | "edit" | "retry";
export type Timestamp = string | number;
export interface HistoryItem extends HistoryConversation {
  messageId?: string;
  branchId?: string;
  excerpt?: string;
}
export interface HistoryList {
  items: HistoryItem[];
  nextCursor: string | null;
  recoveryDays: number;
  historyRetrievalAvailable?: boolean;
}
export interface HistoryTarget {
  id: string;
  branchId?: string;
  messageId?: string;
  attemptId?: string;
}
export interface HistoryDetail {
  conversation: HistoryConversation;
  branches: HistoryBranch[];
  branchId: string;
  messages: HistoryMessage[];
  nextCursor: string | null;
  newerCursor?: string | null;
  conversationMemoryAvailable?: boolean;
}
export type HistoryAck = HistoryGenerationReceipt;

export const historyErrorMessages: Record<string, string> = {
  HISTORY_EXPORT_USE_PAGES: "这段对话的 Markdown 文件超出单次导出限制，请选择导出 JSON。",
  HISTORY_UNAVAILABLE: "暂时无法加载或保存历史，请重试。",
  HISTORY_RETRIEVAL_UNAVAILABLE: "暂时无法检索历史，请重试。",
  HISTORY_NOT_FOUND: "此对话已不可访问。",
  NOT_FOUND: "此对话已不可访问。",
  REVISION_CONFLICT: "另一设备更新了此对话。已请求最新版本，请确认后重试。",
  HISTORY_REVISION_CONFLICT: "另一设备更新了此对话。请确认最新版本后重试。",
  HISTORY_LOCKED: "当前对话为只读，或仍在生成。",
  HISTORY_RECOVERY_EXPIRED: "该对话已超过可恢复期限。",
  FILE_DELETE_PENDING: "供应商文件副本仍待删除。请在「已删除」重试永久删除，处理期间无法恢复对话。",
  HISTORY_SAVE_FAILED: "暂时无法确认回复已保存。你可以刷新已保存的记录。",
  IDEMPOTENCY_CONFLICT: "请求编号已用于另一笔操作，请重新确认。",
  HISTORY_CONFLICT: "另一设备更新了此对话。已请求最新版本，请确认后重试。",
  HISTORY_READ_ONLY: "当前对话为只读。恢复到最近对话后可继续。",
  HISTORY_BUSY: "此对话正在生成，待回复结束后可再次操作。",
  HISTORY_GENERATION_ACTIVE: "此对话正在生成，待回复结束后可再次操作。",
  ACCOUNT_CONTEXT_CHANGED: "登录会话已变化，请重试。",
  NETWORK_ERROR: "连接失败，暂时无法确认历史是否已保存。",
};

export class HistoryError extends Error {
  constructor(code: string, readonly status: number) { super(code); }
}

export function credentialHeaders(context: string) {
  return { "X-DS-CSRF": "1", "X-DS-Account-Context": context };
}

export async function historyFetch(context: string, path: string, init: RequestInit = {}, timeoutMs = 18_000) {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(credentialHeaders(context))) headers.set(name, value);
  if (init.body) headers.set("Content-Type", "application/json");
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(path, {
    ...init, headers, cache: "no-store", redirect: "error",
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  });
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({})) as { error?: string };
    throw new HistoryError(error ?? "HISTORY_UNAVAILABLE", response.status);
  }
  return response;
}

const exportBuckets = ["branches", "messages", "attempts", "branchMessages", "branchAttempts"] as const;
type ExportBucket = typeof exportBuckets[number];
interface ExportPage {
  schema_version: number;
  conversation: HistoryConversation;
  bucket: ExportBucket;
  items: unknown[];
  nextCursor: string | null;
}

export async function conversationDownload(context: string, id: string, format: "json" | "markdown", signal: AbortSignal) {
  const path = historyPath(id) + "/export";
  try {
    return await (await historyFetch(context, path + "?format=" + format, { signal })).blob();
  } catch (failure) {
    if (!(failure instanceof HistoryError) || failure.message !== "HISTORY_EXPORT_USE_PAGES" || format !== "json") throw failure;
  }

  // Keep each server response bounded. Blob parts retain the page boundaries in
  // the browser instead of concatenating the entire transcript into one string.
  const parts: BlobPart[] = [];
  let revision: number | undefined;
  for (const bucket of exportBuckets) {
    let cursor: string | null = null;
    let separator = "";
    do {
      const params = new URLSearchParams({ format: "json", bucket });
      if (cursor) params.set("cursor", cursor);
      const page: ExportPage = await (await historyFetch(context, path + "?" + params, { signal })).json();
      if (page.conversation.id !== id || page.bucket !== bucket || (cursor && cursor === page.nextCursor)) {
        throw new HistoryError("HISTORY_UNAVAILABLE", 503);
      }
      if (revision === undefined) {
        revision = page.conversation.revision;
        parts.push('{"schema_version":' + page.schema_version + ',"conversation":' + JSON.stringify(page.conversation));
      }
      if (page.conversation.revision !== revision) throw new HistoryError("HISTORY_REVISION_CONFLICT", 409);
      if (!cursor) parts.push("," + JSON.stringify(bucket) + ":[");
      if (page.items.length) {
        parts.push(new Blob([separator + page.items.map((item) => JSON.stringify(item)).join(",")]));
        separator = ",";
      }
      cursor = page.nextCursor;
    } while (cursor);
    parts.push("]");
  }
  parts.push("}\n");
  return new Blob(parts, { type: "application/json;charset=utf-8" });
}

export function historyPath(id: string, fields: Record<string, string | undefined> = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value) params.set(key, value);
  const query = params.toString();
  return "/api/history/" + encodeURIComponent(id) + (query ? "?" + query : "");
}

export function historyTargetFragment(target: HistoryTarget) {
  const params = new URLSearchParams({ chat: target.id });
  if (target.branchId) params.set("branch", target.branchId);
  if (target.messageId) params.set("message", target.messageId);
  if (target.messageId && target.attemptId) params.set("attempt", target.attemptId);
  return "#" + params.toString();
}

export function historyUrlTarget(): HistoryTarget | undefined {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const id = params.get("chat");
  const messageId = params.get("message") ?? undefined;
  return id ? { id, branchId: params.get("branch") ?? undefined, messageId,
    attemptId: messageId ? params.get("attempt") ?? undefined : undefined } : undefined;
}

export function setHistoryUrl(target?: HistoryTarget) {
  if (target) window.history.replaceState(null, "", historyTargetFragment(target));
  else if (historyUrlTarget()) window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

const historyState: Record<HistoryAttemptState, AttemptState> = {
  pending: "waiting", streaming: "writing", done: "done", length: "length", stopped: "stopped",
  interrupted: "interrupted", timeout: "timeout", failed: "error", uncertain: "uncertain",
};

// Pagination keeps the previously read message objects. Preserve their view
// objects so existing replies can skip rendering when an older page is added.
const historyTurns = new WeakMap<HistoryMessage, Turn>();

export function historyTurn(message: HistoryMessage): Turn {
  const existing = historyTurns.get(message);
  if (existing) return existing;
  const turn: Turn = {
    id: message.id, prompt: message.content, createdAt: message.createdAt, attemptCursor: message.attemptCursor,
    legacyAssistant: message.role === "assistant",
    imported: message.imported,
    attempts: message.attempts.map((attempt) => ({
      id: attempt.id, model: attempt.model, role: attempt.persona as ChatPersona | null, thinkingChoice: attempt.thinkingSelection?.choice ?? null,
      roleVersion: attempt.roleVersion, roleName: attempt.roleName,
      thinkingVersion: attempt.thinkingSelection?.version, reasoningMode: attempt.thinkingSelection?.mode, accepted: !attempt.imported, retryOf: attempt.retryOf ?? undefined,
      answer: attempt.answer, thinking: attempt.thinking, state: historyState[attempt.state],
      error: !attempt.imported && attempt.state === "failed" ? attempt.errorCode ?? undefined : undefined,
      correlation: attempt.imported ? undefined : attempt.id, savedErrorCode: attempt.errorCode ?? undefined,
      createdAt: attempt.createdAt, contextOmitted: Boolean(attempt.contextOmitted),
      webMode: attempt.webMode, web: attempt.web, webContextOmitted: attempt.webContextOmitted,
      files: attempt.files, imported: attempt.imported,
      historyReferences: attempt.historyReferences,
    })),
  };
  historyTurns.set(message, turn);
  return turn;
}

export function timestampDate(value: Timestamp) {
  return new Date(typeof value === "number" && value < 10_000_000_000 ? value * 1000 : value);
}
