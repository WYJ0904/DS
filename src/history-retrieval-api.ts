import type {
  HistoryIndexAction, HistoryRetrievalReference, HistoryRetrievalResult, HistoryRetrievalScope, HistoryRetrievalSettings,
} from "../server/contracts/ds-history-retrieval";
import { HistoryError, historyFetch, type HistoryTarget } from "./chat-history-api";

export type HistorySearchScope = HistoryRetrievalScope;
export type HistoryRecallMode = HistoryRetrievalSettings["mode"];

export const retrievalPath = "/api/history/retrieval";

export function retrievalDisabled(error: unknown) {
  return error instanceof HistoryError && error.status === 404 && error.message === "HISTORY_RETRIEVAL_DISABLED";
}

export async function searchHistory(
  context: string, query: string, scope: HistorySearchScope, roleRef: string, signal: AbortSignal,
): Promise<HistoryRetrievalResult> {
  const params = new URLSearchParams({ q: query, scope });
  if (roleRef) params.set("roleRef", roleRef);
  return (await historyFetch(context, retrievalPath + "?" + params, { signal })).json();
}

export async function continueHistoryIndex(context: string, signal: AbortSignal, action?: HistoryIndexAction): Promise<{ complete: boolean }> {
  const response = await historyFetch(context, retrievalPath + "/index", { method: "POST", body: JSON.stringify({ action }), signal });
  return response.json();
}

export async function historyRecallSettings(
  context: string, roleRef: string, signal: AbortSignal, change?: { mode: HistoryRecallMode; revision: number },
): Promise<HistoryRetrievalSettings> {
  const params = new URLSearchParams({ roleRef });
  return (await historyFetch(context, retrievalPath + "/settings?" + params, {
    signal, ...(change ? { method: "POST", body: JSON.stringify(change) } : {}),
  })).json();
}

export function retrievalTarget({ source }: HistoryRetrievalReference): HistoryTarget | undefined {
  if (!source.conversationId) return undefined;
  return {
    id: source.conversationId,
    branchId: source.branchId ?? undefined,
    messageId: source.messageId ?? undefined,
    attemptId: source.attemptId ?? undefined,
  };
}

export const retrievalSourceLabels: Record<HistoryRetrievalReference["source"]["kind"], string> = {
  title: "会话标题", message: "原始消息", attempt: "助手回复", profile: "用户画像",
  role: "角色记忆", conversation: "会话记忆", summary: "结构摘要",
};
