import { Button } from "./deepseek-ui/Button";
import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type {
  ConversationMemory, ConversationMemoryCategory, ConversationMemoryClearConfirmation, ConversationMemoryMutation,
  ConversationMemoryScope, ConversationMemorySnapshot, ConversationMemorySource,
} from "../server/contracts/ds-conversation-memory";
import type { ContextSummaryKind } from "../server/contracts/ds-context";
import { HistoryError, historyFetch, type HistoryTarget } from "./chat-history-api";
import { readCompressionSummary, type CompressionSummaryView } from "./context-compression-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { MemoryExport } from "./MemoryExport";
import { displayMemoryTime, MemoryActions, MemoryConfirmation, MemoryEditor, MemoryPagination, memorySourceHref, MemorySwitch } from "./MemoryControls";

const endpoint = "/api/conversation-memory";
const encoder = new TextEncoder();
const labels: Record<ConversationMemoryCategory, string> = {
  story: "故事状态", event: "事件", person: "人物", relationship: "人物关系",
  project: "项目进度", agreement: "约定", task: "事项", fact: "事实",
};
const errors: Record<string, string> = {
  HISTORY_NOT_FOUND: "此对话已不可访问。",
  NOT_FOUND: "暂时无法访问此对话的记忆。",
  HISTORY_REVISION_CONFLICT: "原始对话已更新。请重新读取此分支的记忆。",
  MEMORY_REVISION_CONFLICT: "这条记忆或设置已在别处更新。请重新读取后操作。",
  MEMORY_NOT_FOUND: "找不到这条记忆。请重新读取。",
  MEMORY_SOURCE_UNAVAILABLE: "无法核对记忆来源。请确认已选择正确的分支。",
  MEMORY_CONFIRMATION_EXPIRED: "清除确认已失效。请重新发起操作。",
  MEMORY_LIMIT_REACHED: "此对话的记忆已达上限。请管理已保存的记忆。",
  MEMORY_DUPLICATE: "这条记忆已保存。",
  INVALID_REQUEST: "请检查记忆内容、分类和事件时间。",
  MEMORY_UNAVAILABLE: "暂时无法管理会话记忆。请稍后重试。",
};
const unavailable = () => new HistoryError("MEMORY_UNAVAILABLE", 503);
type MutationFields<T = ConversationMemoryMutation> = T extends ConversationMemoryMutation ? Omit<T, keyof ConversationMemoryScope> : never;
type Confirmation =
  | { kind: "delete"; memory: ConversationMemory }
  | { kind: "clear"; count: number; confirmationToken: string };

const summaryKinds: Record<ContextSummaryKind, string> = {
  person: "人物", relationship: "人物关系", event: "事件", timeline: "时间线", preference: "偏好",
  constraint: "约束", fact: "事实", agreement: "约定", complete: "已完成", open: "待处理", continuity: "对话进展",
};

function CompressionSummary({ context, conversationId, branchId, historyRevision, onSessionIssue, sourceLink, refresh }: {
  context: string;
  conversationId: string;
  branchId: string;
  historyRevision: number;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
  sourceLink: (messageId: string, attemptId: string | null, branchId: string, label: string) => ReactNode;
  refresh: () => void;
}) {
  const [view, setView] = useState<CompressionSummaryView>();
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void readCompressionSummary(context, conversationId, branchId, historyRevision, controller.signal).then(next => {
      if (!controller.signal.aborted) setView(next);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof HistoryError) {
        if (error.status === 404) return;
        if (isSessionIssue(error.message)) {
          onSessionIssue(context, error.message);
          return;
        }
      }
      setProblem("暂时无法确认此分支的压缩摘要。");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [context, conversationId, branchId, historyRevision, onSessionIssue]);

  if (!view && !loading && !problem) return null;
  const summary = view?.summary;
  const job = view?.job;
  const status = job?.state === "queued" ? "等待整理较早的对话…"
    : job?.state === "running" ? "正在整理较早的对话…"
    : job?.state === "paused" ? job.reason === "WALLET_BALANCE_INSUFFICIENT" ? "余额不足。充值后将继续整理。"
      : job.reason === "WALLET_BUDGET_INSUFFICIENT" ? "消费预算不足。提高预算后将继续整理。"
      : job.reason === "SESSION_INVALID" ? "后台授权已失效。重新登录并打开对话后会继续整理。"
      : "整理已暂停，条件满足后将继续。"
    : job?.state === "failed" ? "当前整理未完成，仍可查看此前的摘要和原始对话。" : null;
  return <section className="memory-library context-compression-summary" aria-label="压缩摘要" aria-busy={loading}>
    <div className="memory-setting-row memory-library-header"><h2>压缩摘要</h2></div>
    {loading ? <p className="memory-muted" role="status">正在读取压缩摘要…</p> : null}
    {status ? <p className="memory-muted" role="status">{status}</p> : null}
    {problem ? <div className="memory-feedback">
      <p className="memory-error" role="alert">{problem}</p>
      <Button type="button" variant="outlined" onClick={refresh}>重新读取压缩摘要</Button>
    </div> : null}
    {summary ? <>
      <p className="memory-meta">
        <span>{summary.fromPosition === summary.throughPosition
          ? `覆盖第 ${summary.throughPosition} 条消息`
          : `覆盖第 ${summary.fromPosition} 至 ${summary.throughPosition} 条消息`}</span>
        <time dateTime={summary.createdAt}>{displayMemoryTime(summary.createdAt)}</time>
      </p>
      <ul className="memory-list">{summary.entries.map((entry, index) => <li key={entry.kind + ":" + index} className="memory-entry">
        <p className="memory-content conversation-summary-content"><strong>{summaryKinds[entry.kind]}</strong> {entry.text}</p>
        <p className="memory-meta">{entry.sources.map(source =>
          <span key={source.messageId + ":" + (source.attemptId ?? "")}>
            {sourceLink(source.messageId, source.attemptId, summary.branchId, `查看第 ${source.position} 条消息的来源`)}
          </span>)}</p>
      </li>)}</ul>
    </> : view ? <p className="memory-empty">暂无压缩摘要。</p> : null}
  </section>;
}

export function ConversationMemoryDialog({
  context, conversationId, branchId, title, branchLabel, historyRevision, archived, sourceAnchor, onClose, onOpenSource, onSessionIssue,
}: {
  context: string;
  conversationId: string;
  branchId: string;
  title: string;
  branchLabel: string;
  historyRevision: number;
  archived: boolean;
  sourceAnchor?: Omit<ConversationMemorySource, "historyRevision">;
  onClose: () => void;
  onOpenSource: (target: HistoryTarget) => void;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const labelId = useId();
  const scopeId = useId();
  const listId = useId();
  const mutation = useRef<AbortController>();
  const [data, setData] = useState<ConversationMemorySnapshot>();
  const [query, setQuery] = useState("");
  const [reload, setReload] = useState(0);
  const [summaryVersion, setSummaryVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [notice, setNotice] = useState("");
  const [editor, setEditor] = useState<ConversationMemory | "new">();
  const [attachSource, setAttachSource] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [offset, setOffset] = useState(0);
  const filter = query.trim();

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    heading.current?.focus();
    return () => { element?.close(); mutation.current?.abort(); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ conversationId, branchId });
    if (filter) params.set("q", filter);
    if (offset) params.set("offset", String(offset));
    setLoading(true);
    setReadError("");
    if (encoder.encode(filter).byteLength > 160) {
      setReadError("搜索词最多 160 字节，请缩短后重试。");
      setLoading(false);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const response = await historyFetch(context, endpoint + "?" + params, { signal: controller.signal });
        const next = await response.json() as ConversationMemorySnapshot;
        if (controller.signal.aborted) return;
        if (next.conversationId !== conversationId || next.branchId !== branchId
          || !Number.isSafeInteger(next.historyRevision) || !next.settings || !Array.isArray(next.memories)) throw unavailable();
        setData(next);
      } catch (error) {
        if (controller.signal.aborted) return;
        const code = error instanceof HistoryError ? error.message : "MEMORY_UNAVAILABLE";
        if (isSessionIssue(code)) onSessionIssue(context, code);
        setReadError(errors[code] ?? errors.MEMORY_UNAVAILABLE);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, filter ? 180 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [context, conversationId, branchId, filter, offset, historyRevision, reload, onSessionIssue]);

  function requestRefresh() {
    setReadError("");
    setMutationError("");
    setEditor(undefined);
    setConfirmation(undefined);
    setLoading(true);
    setReload(value => value + 1);
  }

  function edit(value: ConversationMemory | "new") {
    setEditor(value);
    setAttachSource(false);
    setNotice("");
    setMutationError("");
  }

  function focusList() {
    window.requestAnimationFrame(() => listHeading.current?.focus({ preventScroll: true }));
  }

  async function mutate(input: MutationFields, message: string = "") {
    if (mutation.current || !data || loading || readError) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setNotice("");
    setMutationError("");
    try {
      const response = await historyFetch(context, endpoint, {
        method: "POST",
        body: JSON.stringify({ conversationId, branchId, historyRevision: data.historyRevision, ...input }),
        signal: controller.signal,
      });
      const result: unknown = await response.json();
      if (controller.signal.aborted) return;
      if (input.action === "prepare_clear") {
        const { count, confirmationToken } = result as ConversationMemoryClearConfirmation;
        if (!Number.isSafeInteger(count) || count < 0 || typeof confirmationToken !== "string" || !confirmationToken) throw unavailable();
        setConfirmation({ kind: "clear", count, confirmationToken });
      } else {
        const next = result as ConversationMemorySnapshot;
        if (next.conversationId !== conversationId || next.branchId !== branchId
          || !Number.isSafeInteger(next.historyRevision) || !next.settings || !Array.isArray(next.memories)) throw unavailable();
        setData(next);
        setEditor(undefined);
        setConfirmation(undefined);
        setSummaryVersion(value => value + 1);
        if (input.action === "create" || input.action === "clear") {
          setQuery("");
          setOffset(0);
        } else if (filter || offset) {
          setLoading(true);
          setReload(value => value + 1);
        }
        setNotice(message);
        if (input.action === "create" || input.action === "update" || input.action === "delete" || input.action === "clear") focusList();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const code = error instanceof HistoryError ? error.message : "MEMORY_UNAVAILABLE";
      if (isSessionIssue(code)) onSessionIssue(context, code);
      setMutationError(errors[code] ?? errors.MEMORY_UNAVAILABLE);
    } finally {
      mutation.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function save(content: string, category: ConversationMemoryCategory | "", eventAt: string | null) {
    if (!editor) return;
    if (editor === "new" && attachSource && !sourceAnchor) {
      setMutationError("当前来源已变化。请重新定位来源，或取消关联。");
      return;
    }
    const fields = { content, category: category || "fact", eventAt };
    if (editor === "new") void mutate({ action: "create", ...fields, ...(attachSource && sourceAnchor ? { source: sourceAnchor } : {}) },
      "已添加会话记忆。");
    else void mutate({ action: "update", id: editor.id, revision: editor.revision, ...fields }, "已更新会话记忆。");
  }

  function followSource(event: MouseEvent<HTMLAnchorElement>, target: HistoryTarget) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    onClose();
    onOpenSource(target);
  }

  function sourceLink(messageId: string, attemptId: string | null, sourceBranch: string, label: string) {
    const target = { id: conversationId, branchId: sourceBranch, messageId, attemptId: attemptId ?? undefined };
    return <a href={memorySourceHref(conversationId, messageId, sourceBranch, attemptId)}
      onClick={event => followSource(event, target)}>{label}</a>;
  }

  function finishConfirmation() {
    if (confirmation?.kind === "clear") {
      void mutate({ action: "clear", confirmationToken: confirmation.confirmationToken }, "已清除此对话的会话记忆。");
    } else if (confirmation) {
      void mutate({ action: "delete", id: confirmation.memory.id, revision: confirmation.memory.revision }, "已删除会话记忆。");
    }
  }

  const blocked = busy || loading || Boolean(readError);
  const summary = data?.summary;
  const coverage = summary?.coverage;
  const coverageLabel = coverage ? coverage.fromPosition === coverage.position
    ? `第 ${coverage.position} 条消息` : `第 ${coverage.fromPosition} 至 ${coverage.position} 条消息` : "";
  const problem = readError || (!confirmation && mutationError);
  return <dialog ref={dialog} className="history-dialog conversation-memory-dialog" aria-labelledby={labelId} aria-describedby={scopeId}
    onCancel={event => { if (event.target === event.currentTarget) { event.preventDefault(); if (!busy) onClose(); } }}>
    <div className="conversation-memory-header">
      <h2 id={labelId} ref={heading} tabIndex={-1}>会话记忆</h2>
      <Button type="button" variant="outlined" disabled={busy} onClick={onClose}>关闭</Button>
    </div>
    <p className="memory-muted conversation-memory-scope" id={scopeId}><strong>{title}</strong> · {branchLabel}</p>
    {problem ? <div className="memory-feedback">
      <p className="memory-error" role="alert">{problem}</p>
      <Button variant="outlined" disabled={busy || loading} type="button" onClick={requestRefresh}>重新读取记忆</Button>
    </div> : null}
    {notice ? <p className="memory-notice" role="status">{notice}</p> : null}
    {!data && loading ? <div><p role="status">正在读取会话记忆…</p><div className="skeleton-line" aria-hidden="true" /></div> : null}
    {data ? <div className="memory-settings conversation-memory-body" aria-busy={busy || loading}>
      <MemorySwitch label="使用此对话的会话记忆"
        hint={archived ? "归档期间暂停召回。" : undefined}
        enabled={data.settings.enabled} disabled={blocked || Boolean(editor)}
        onChange={() => void mutate({ action: "settings", enabled: !data.settings.enabled, revision: data.settings.revision },
          data.settings.enabled ? "已停用此对话的会话记忆。" : "已启用此对话的会话记忆。")} />
      <section className="memory-library" aria-label="会话摘要">
        <div className="memory-setting-row memory-library-header">
          <h2>会话摘要</h2>
          <Button type="button" variant="outlined" disabled={blocked || Boolean(editor)}
            onClick={() => void mutate({ action: "rebuild" }, "已根据原始记录整理会话摘要。")}>整理摘要</Button>
        </div>
        {summary ? <>
          <p className="memory-muted">原始记录摘录</p>
          {summary.state === "stale" ? <p className="memory-muted" role="status">对话已变化。此摘要已过期，暂停召回。</p> : null}
          {summary.content ? <p className="memory-content conversation-summary-content">{summary.content}</p> : null}
          <p className="memory-meta">
            {!coverage ? <span>没有覆盖任何消息</span> : summary.state === "current"
              ? sourceLink(coverage.messageId, coverage.attemptId, branchId, "覆盖" + coverageLabel)
              : <span>原覆盖{coverageLabel}</span>}
            <time dateTime={summary.updatedAt}>{displayMemoryTime(summary.updatedAt)}</time>
          </p>
        </> : <p className="memory-empty">此分支还没有摘要。</p>}
      </section>
      {data.historyRevision >= historyRevision ? <CompressionSummary
        key={`${context}:${conversationId}:${branchId}:${data.historyRevision}:${reload}:${summaryVersion}`}
        context={context} conversationId={conversationId} branchId={branchId} historyRevision={data.historyRevision}
        onSessionIssue={onSessionIssue} sourceLink={sourceLink} refresh={requestRefresh} /> : null}
      <section className="memory-library" aria-labelledby={listId}>
        <div className="memory-setting-row memory-library-header">
          <h2 id={listId} ref={listHeading} tabIndex={-1}>已保存的会话记忆</h2>
          <div className="memory-actions">
            <MemoryExport context={context} path={endpoint + "?" + new URLSearchParams({ conversationId, branchId })}
              scope={{ layer: "conversation", conversationId, branchId }} disabled={blocked || Boolean(editor)}
              onSessionIssue={onSessionIssue} />
            {editor !== "new" ? <Button type="button" variant="primary"
              disabled={blocked || Boolean(editor)} onClick={() => edit("new")}>添加记忆</Button> : null}
          </div>
        </div>
        <label className="account-field conversation-memory-search">
          <span>搜索此分支的记忆</span>
          <input type="search" value={query} maxLength={160} disabled={busy || Boolean(editor)}
            onChange={event => { setQuery(event.target.value); setOffset(0); }} />
        </label>
        {editor === "new" ? <>
          {sourceAnchor || attachSource ? <label className="conversation-memory-source-option">
            <input type="checkbox" checked={attachSource} disabled={blocked} onChange={event => setAttachSource(event.target.checked)} />
            {sourceAnchor?.attemptId ? "关联当前定位的回复版本" : "关联当前定位的消息"}
          </label> : null}
          <MemoryEditor labels={labels} eventAt={null} busy={blocked} onSave={save}
            onCancel={() => { setEditor(undefined); focusList(); }} />
        </> : null}
        {data.memories.length ? <ul className="memory-list">{data.memories.map(memory => <li key={memory.id} className="memory-entry">
          <p className="memory-content">{memory.content}</p>
          <p className="memory-meta">
            <span>{labels[memory.category]}</span>
            {memory.eventAt ? <span>事件时间 <time dateTime={memory.eventAt}>{displayMemoryTime(memory.eventAt)}</time></span> : null}
            <span>更新于 <time dateTime={memory.updatedAt}>{displayMemoryTime(memory.updatedAt)}</time></span>
            {memory.recallState === "source_inactive" ? <span>来源已失效，暂停召回</span> : null}
            {memory.inherited ? <span>继承自共同历史</span> : null}
            {memory.source ? sourceLink(memory.source.messageId, memory.source.attemptId, memory.branchId,
              memory.source.attemptId ? "查看来源回复版本" : "查看来源消息") :
              <span>手动确认</span>}
          </p>
          {editor && editor !== "new" && editor.id === memory.id
            ? <MemoryEditor key={memory.id} labels={labels} memory={editor} eventAt={editor.eventAt}
              busy={blocked} onSave={save} onCancel={() => { setEditor(undefined); focusList(); }} />
            : !memory.inherited ? <MemoryActions disabled={blocked || Boolean(editor)}>
              <Button type="button" variant="outlined" disabled={blocked || Boolean(editor)}
                onClick={() => edit(memory)}>编辑</Button>
              <Button type="button" variant="outlined" disabled={blocked || Boolean(editor)} onClick={() => {
                setMutationError(""); setConfirmation({ kind: "delete", memory });
              }}>删除</Button>
            </MemoryActions> : null}
        </li>)}</ul> : !loading ? <p className="memory-empty">{filter ? "没有匹配的记忆。" : "此分支还没有会话记忆。"}</p> : null}
        <MemoryPagination offset={offset} nextOffset={data.nextOffset} disabled={blocked || Boolean(editor)}
          onPage={next => { setOffset(next); focusList(); }} />
      </section>
      <div className="memory-footer">
        <Button variant="outlined" type="button" disabled={blocked || Boolean(editor)}
          onClick={() => void mutate({ action: "prepare_clear" })}>清除整个对话的会话记忆</Button>
      </div>
    </div> : null}
    {confirmation ? <MemoryConfirmation title={confirmation.kind === "clear" ? "清除整个对话的会话记忆" : "删除会话记忆"}
      description={confirmation.kind === "clear"
        ? "此操作会清除这个对话所有分支的 " + confirmation.count + " 条记忆和摘要。原始聊天记录会保留。"
        : "这条记忆将从此对话移除。原始聊天记录会保留。"}
      content={confirmation.kind === "delete" ? confirmation.memory.content : undefined}
      action={confirmation.kind === "clear" ? "清除会话记忆" : "删除记忆"}
      danger busy={busy} error={mutationError} onClose={() => { setConfirmation(undefined); setMutationError(""); }}
      onConfirm={finishConfirmation} /> : null}
  </dialog>;
}
