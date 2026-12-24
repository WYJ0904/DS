import { useEffect, useRef, useState } from "react";
import type { ChatMemoryChoice, ChatMemoryReceipt, ChatMemoryRequest, MemoryScope } from "../server/contracts/ds-memory-intent";
import { HistoryError, historyFetch } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import "./chat-memory.css";

interface CommandResult {
  scope: string;
  request: ChatMemoryRequest;
  receipt?: ChatMemoryReceipt;
  error?: string;
}

const failures: Record<string, string> = {
  MEMORY_DUPLICATE: "这条记忆已经保存。",
  MEMORY_REVISION_CONFLICT: "记忆已在其他地方修改。请重新查询后再试。",
  MEMORY_CONFIRMATION_EXPIRED: "确认已过期。请重新发送清除请求。",
  MEMORY_CONFIRMATION_REQUIRED: "需要重新确认此操作。",
  MEMORY_LIMIT_REACHED: "记忆已达到数量上限，请先管理已保存的记忆。",
  MEMORY_NOT_FOUND: "找不到这条记忆。请重新查询。",
  MEMORY_SOURCE_UNAVAILABLE: "记忆来源不可用，请确认当前对话和分支。",
  MEMORY_CONVERSATION_REQUIRED: "请打开一段已保存的对话，再操作会话记忆。",
  HISTORY_REVISION_CONFLICT: "对话内容已更新。请重新打开当前分支再试。",
  MEMORY_UNAVAILABLE: "记忆操作暂不可用。",
};

type CommandOptions = {
  account: string | undefined;
  roleRef: string;
  conversationId: string | null;
  branchId?: string;
  historyRevision?: number;
  onSessionIssue: (account: string, issue: SessionIssue) => void;
};

export function useChatMemory({account, roleRef, conversationId, branchId, historyRevision, onSessionIssue}: CommandOptions) {
  const scope = JSON.stringify([account ?? null, roleRef, conversationId, branchId ?? null]);
  const [stored, setStored] = useState<CommandResult>();
  const [working, setWorking] = useState<string>();
  const operation = useRef<{scope: string; controller: AbortController} | null>(null);
  const result = stored?.scope === scope ? stored : undefined;
  const pending = working === scope && operation.current?.scope === scope;
  useEffect(() => () => {
    if (operation.current?.scope === scope) {
      operation.current.controller.abort();
      operation.current = null;
    }
  }, [scope]);

  async function run(request: ChatMemoryRequest) {
    if (!account || operation.current) return false;
    const current = {scope, controller: new AbortController()};
    operation.current = current;
    setWorking(scope);
    setStored(undefined);
    try {
      const input = historyRevision === undefined ? request : {...request, historyRevision};
      const response = await historyFetch(account, "/api/memory/chat", {
        method:"POST", body:JSON.stringify(input), signal:current.controller.signal,
      });
      const receipt = await response.json() as ChatMemoryReceipt;
      if (operation.current !== current || current.controller.signal.aborted) return false;
      if (request.scope === "conversation" && receipt.scope !== "conversation") {
        throw new HistoryError("MEMORY_UNAVAILABLE", 503);
      }
      setStored({scope, request, receipt});
      return true;
    } catch (error) {
      if (operation.current !== current || current.controller.signal.aborted) return false;
      const code = error instanceof HistoryError ? error.message : "NETWORK_ERROR";
      if (isSessionIssue(code)) onSessionIssue(account, code);
      else setStored({scope, request, error:failures[code] ?? "记忆操作未完成。请重试。"});
      return false;
    } finally {
      if (operation.current === current) {
        operation.current = null;
        setWorking(undefined);
      }
    }
  }

  return {
    pending, result,
    send: (text: string, selectedScope?: MemoryScope) => run({text, roleRef, conversationId, branchId, scope:selectedScope}),
    chooseScope: (value: MemoryScope) => {
      if (result?.receipt?.status === "choose_scope") void run({...result.request, scope:value});
    },
    choose: ({id, revision}: ChatMemoryChoice) => {
      if (result?.receipt?.status === "choose") void run({...result.request, selection:{id, revision}});
    },
    confirmClear: () => {
      if (result?.receipt?.status === "confirm_clear") {
        void run({...result.request, confirmationToken:result.receipt.confirmationToken});
      }
    },
    dismiss: () => setStored(undefined),
  };
}

const statuses = {
  created:"已添加记忆。", updated:"已更新记忆。", deleted:"已删除记忆。原对话仍保留。",
  private:"已关闭这条记忆的跨角色共享。", missing:"未找到匹配的记忆。",
};

export function ChatMemoryPanel({memory, openConversationMemory}: {
  memory: ReturnType<typeof useChatMemory>;
  openConversationMemory?: () => void;
}) {
  const {pending, result} = memory;
  if (!pending && !result) return null;
  const receipt = result?.receipt;
  const scope = receipt?.scope ?? result?.request.scope;
  const role = scope === "role";
  const conversation = scope === "conversation";
  const choosingScope = receipt?.status === "choose_scope";
  const choices = choosingScope ? receipt.scopes ?? ["profile", "role"] : [];
  const contextLabel = conversation ? "会话记忆操作" : role ? "角色记忆操作" : choosingScope ? "记忆操作" : "用户记忆操作";
  const memoryLabel = conversation ? "会话" : role ? "角色专属" : "长期";
  const managementUrl = role && result ? "/role-memory?role=" + encodeURIComponent(result.request.roleRef) : "/memory";

  return <section className="chat-memory-panel chat-save-status" aria-label={contextLabel}>
    {pending ? <p className="chat-notice" role="status">正在处理记忆操作…</p> : null}
    {result?.error ? <p className="chat-notice" role="alert">{result.error}</p> : null}
    {choosingScope ? <>
      <p className="chat-notice" role="status">这项操作要用于哪类记忆？</p>
      <div className="chat-memory-actions">
        {choices.includes("profile") ? <button type="button" className="history-control"
          onClick={() => memory.chooseScope("profile")}>用户画像</button> : null}
        {choices.includes("role") ? <button type="button" className="history-control"
          onClick={() => memory.chooseScope("role")}>当前角色记忆</button> : null}
        {choices.includes("conversation") && openConversationMemory ? <button type="button" className="history-control"
          onClick={() => memory.chooseScope("conversation")}>当前会话记忆</button> : null}
      </div>
    </> : null}
    {receipt?.status === "listed" ? <>
      <p className="chat-notice" role="status">{conversation
        ? (receipt.items.length ? "当前分支的会话记忆" : "当前分支没有匹配的会话记忆。")
        : role
        ? (receipt.items.length ? "当前角色已授权的专属记忆" : "当前角色没有已授权的专属记忆。")
        : (receipt.items.length ? "已授权给当前角色的用户画像" : "当前角色没有已授权的用户画像。")}</p>
      {receipt.items.length ? <ul className="chat-memory-results">{receipt.items.map(item => <li key={item.id}>{item.content}</li>)}</ul> : null}
    </> : null}
    {receipt?.status === "choose" ? <>
      <p className="chat-notice" role="status">请选择要操作的记忆。</p>
      <ul className="chat-memory-results">{receipt.items.map(item => <li key={item.id}>
        <button type="button" className="history-control" onClick={() => memory.choose(item)}>{item.content}</button>
      </li>)}</ul>
    </> : null}
    {receipt?.status === "confirm_clear" ? <>
      <p className="chat-notice" role="status">{conversation ? "清除此对话所有分支的 " : "清除全部 "}
        {receipt.count} 条{memoryLabel}记忆。聊天记录会保留。</p>
      <button type="button" className="history-control" onClick={memory.confirmClear}>确认清除全部记忆</button>
    </> : null}
    {receipt?.status === "cleared" ? <p className="chat-notice" role="status">已清除 {receipt.count} 条{memoryLabel}记忆。</p> : null}
    {receipt && receipt.status in statuses ? <p className="chat-notice" role="status">
      {statuses[receipt.status as keyof typeof statuses]}</p> : null}
    {!pending && <div className="chat-memory-actions">
      {!choosingScope && conversation && openConversationMemory ? <button type="button" className="history-control"
        onClick={openConversationMemory}>管理会话记忆</button> : null}
      {!choosingScope && !conversation ? <a href={managementUrl} className="history-control">{role ? "角色专属记忆" : "用户记忆"}</a> : null}
      <button type="button" className="history-control" onClick={memory.dismiss}>
        {receipt?.status === "choose" || receipt?.status === "confirm_clear" || choosingScope ? "取消" : "关闭"}
      </button>
    </div>}
  </section>;
}
