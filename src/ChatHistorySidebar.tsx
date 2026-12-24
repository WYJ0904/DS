import { createPortal } from "react-dom";
import { Button } from "./deepseek-ui/Button";
import { Modal } from "./deepseek-ui/Modal";
import { memo, useEffect, useRef, useState } from "react";
import type { HistoryRetrievalItem, HistoryRetrievalResult } from "../server/contracts/ds-history-retrieval";
import { CompactMenu } from "./CompactMenu";
import {
  conversationDownload, HistoryError, historyErrorMessages, historyFetch, historyPath, timestampDate,
  type HistoryAction, type HistoryConversation, type HistoryItem, type HistoryList, type HistoryTarget, type HistoryView,
} from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import {
  continueHistoryIndex, retrievalDisabled, retrievalSourceLabels, retrievalTarget, searchHistory, type HistorySearchScope,
} from "./history-retrieval-api";
import { visibleRoleName, type RoleOption } from "./role-api";
import type { HistoryAvailability } from "./use-history-detail";

const managementViews: Array<{ id: HistoryView; label: string }> = [
  { id: "archived", label: "归档" }, { id: "deleted", label: "已删除" },
];
const actions: Record<Exclude<HistoryAction, "selectBranch">, string> = {
  rename: "重命名", pin: "置顶", unpin: "取消置顶", archive: "归档", unarchive: "取消归档",
  delete: "删除", restore: "恢复", purge: "永久删除",
};
type SidebarAction = keyof typeof actions;
type ExportFormat = "json" | "markdown";

interface Props {
  context: string;
  mode?: "sidebar" | "management";
  currentId?: string;
  resumeHost?: HTMLElement | null;
  roles?: readonly RoleOption[];
  busy: boolean;
  refreshVersion: number;
  availability: HistoryAvailability;
  onAvailability: (value: HistoryAvailability) => void;
  onSelect: (target: HistoryTarget) => void;
  onChange?: (id: string, action: SidebarAction, conversation?: HistoryConversation) => void;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}

interface Confirmation {
  entry: HistoryItem;
  action: "rename" | "delete" | "purge";
}

function HistoryDialog({ confirm, recoveryDays, pending, onClose, onSubmit }: {
  confirm: Confirmation;
  recoveryDays: number;
  pending: boolean;
  onClose: () => void;
  onSubmit: (title: string) => void;
}) {
  const [title, setTitle] = useState(confirm.entry.title);
  const description = confirm.action === "delete"
    ? `对话将移入「已删除」并从搜索中隐藏。你可在 ${recoveryDays} 天内恢复。到期后对话仍留在这里，需主动确认永久删除。`
    : confirm.action === "purge"
      ? "对话和消息将永久删除，无法恢复。已存入资料空间的文件仍可在资料空间管理。"
      : undefined;
  return (
    <Modal title={actions[confirm.action]} className="history-dialog history-action-dialog"
      descriptionId={description ? "history-action-description" : undefined} closable={false}
      onClose={() => { if (!pending) onClose(); }}>
      <form onSubmit={(event) => { event.preventDefault(); onSubmit(title.trim()); }}>
        {confirm.action === "rename" ? (
          <label>对话标题<input value={title} onChange={(event) => setTitle(event.target.value)} required maxLength={120} autoFocus /></label>
        ) : (
          <>
            <p className="history-confirm-name">{confirm.entry.title}</p>
            <p id="history-action-description">{description}</p>
          </>
        )}
        <div className="history-dialog-actions">
          <Button type="button" variant="outlined" autoFocus={confirm.action !== "rename"} disabled={pending}
            onClick={onClose}>取消</Button>
          <Button type="submit" variant={confirm.action === "rename" ? "primary" : "danger"} disabled={pending || (confirm.action === "rename" && !title.trim())}
            >{actions[confirm.action]}</Button>
        </div>
      </form>
    </Modal>
  );
}

const searchEncoder = new TextEncoder();
const searchDate = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "2-digit", day: "2-digit" });

interface SearchResults {
  query: string;
  scope: HistorySearchScope;
  roleRef: string;
  list?: HistoryList;
  retrieval?: HistoryRetrievalResult;
}

function SearchResult({ item, busy, onSelect }: { item: HistoryRetrievalItem; busy: boolean; onSelect: Props["onSelect"] }) {
  const target = retrievalTarget(item);
  const date = timestampDate(item.source.timestamp);
  const validDate = Number.isFinite(date.valueOf());
  const content = <>
    <span className="session-item-title">{item.title}</span>
    {item.snippet && item.snippet !== item.title ? <span className="history-excerpt">{item.snippet}</span> : null}
    <span className="history-result-meta">
      <span>{retrievalSourceLabels[item.source.kind]}{item.source.origin === "deepseek" ? " · DeepSeek 导入" : ""}
        {item.source.status === "archived" ? " · 已归档" : item.source.status === "unverified" ? " · 未确认" : ""}</span>
      {validDate ? <time dateTime={date.toISOString()}>{searchDate.format(date)}</time> : null}
    </span>
  </>;
  return <li>
    {target ? <button type="button" className="session-item history-entry history-match" title={item.title} disabled={busy}
      onClick={() => onSelect(target)}>{content}</button>
      : <div className="session-item history-deleted history-match">{content}</div>}
  </li>;
}

function HistorySearch({ hidden, onQuery }: { hidden: boolean; onQuery: (query: string) => void }) {
  const [draft, setDraft] = useState("");
  const [composing, setComposing] = useState(false);
  const query = draft.trim();
  const tooLong = !composing && searchEncoder.encode(query).length > 160;

  useEffect(() => {
    if (composing || tooLong) return;
    const timer = window.setTimeout(() => onQuery(query), query ? 240 : 0);
    return () => window.clearTimeout(timer);
  }, [composing, onQuery, query, tooLong]);

  return <div className="history-search-field" hidden={hidden}>
    <label>
      <span className="sr-only">搜索会话与消息</span>
      <input className="history-search" type="search" value={draft} maxLength={160} placeholder="搜索会话与消息"
        aria-invalid={tooLong || undefined}
        onChange={event => setDraft(event.target.value)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={event => { setDraft(event.currentTarget.value); setComposing(false); }} />
    </label>
    {tooLong ? <p className="history-note" role="alert">搜索文字超出长度限制，请缩短后再搜索。</p> : null}
  </div>;
}

export const ChatHistorySidebar = memo(function ChatHistorySidebar({
  context, mode = "sidebar", currentId, resumeHost, roles, busy, refreshVersion, availability, onAvailability, onSelect, onChange, onSessionIssue,
}: Props) {
  const [view, setView] = useState<HistoryView>(mode === "sidebar" ? "recent" : "archived");
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<HistorySearchScope>("active");
  const [roleRef, setRoleRef] = useState("");
  const [retrievalAvailable, setRetrievalAvailable] = useState<boolean>();
  const [results, setResults] = useState<SearchResults>();
  const requestQuery = view === "deleted" ? "" : query;
  const requestScope = mode === "sidebar" && requestQuery ? scope : view === "archived" ? "archived" : "active";
  const requestRoleRef = requestQuery && roles?.some(role => role.id === roleRef) ? roleRef : "";
  const useRetrieval = Boolean(requestQuery && retrievalAvailable);
  const matching = results?.query === requestQuery && results.scope === requestScope && results.roleRef === requestRoleRef ? results : undefined;
  const list = matching?.list ?? (!useRetrieval || !results?.query ? results?.list : undefined);
  const retrieval = matching?.retrieval;
  const [pending, setPending] = useState(false);
  const [indexPending, setIndexPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState(0);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const current = useRef<AbortController>();
  const exporting = useRef<AbortController>();
  const indexing = useRef<AbortController>();
  const mounted = useRef(false);
  const newestQuery = useRef({ view, query: requestQuery });
  newestQuery.current = { view, query: requestQuery };
  const paginated = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      current.current?.abort();
      exporting.current?.abort();
      indexing.current?.abort();
    };
  }, []);

  useEffect(() => {
    current.current?.abort();
    let alive = true;
    const params = new URLSearchParams({ view });
    if (requestQuery) params.set("q", requestQuery);

    async function read(background = false) {
      if (background && (document.visibilityState !== "visible" || current.current || paginated.current)) return;
      const controller = new AbortController();
      current.current = controller;
      try {
        let retrievalResult: HistoryRetrievalResult | undefined;
        let retrievalDenied = false;
        if (useRetrieval) {
          try {
            retrievalResult = await searchHistory(context, requestQuery, requestScope, requestRoleRef, controller.signal);
          } catch (failure) {
            if (!retrievalDisabled(failure)) throw failure;
            retrievalDenied = true;
          }
        }
        const data = retrievalResult ? undefined
          : await (await historyFetch(context, "/api/history?" + params, { signal: controller.signal })).json() as HistoryList;
        if (controller.signal.aborted || !alive) return;
        if (retrievalDenied) setRetrievalAvailable(false);
        else if (data && (!requestQuery || retrievalAvailable === undefined)) setRetrievalAvailable(data.historyRetrievalAvailable === true);
        setResults({ query: requestQuery, scope: requestScope, roleRef: requestRoleRef, list: data, retrieval: retrievalResult });
        if (!background) paginated.current = false;
        setError("");
        onAvailability("active");
      } catch (failure) {
        if (controller.signal.aborted || !alive) return;
        const code = failure instanceof HistoryError ? failure.message : "NETWORK_ERROR";
        if (code === "HISTORY_DISABLED" && failure instanceof HistoryError && failure.status === 501) {
          onAvailability("disabled");
          return;
        }
        if (isSessionIssue(code)) {
          onSessionIssue(context, code);
          return;
        }
        onAvailability("unavailable");
        setError(failure instanceof DOMException && failure.name === "TimeoutError"
          ? "读取历史超时，请重试。" : useRetrieval ? historyErrorMessages.HISTORY_RETRIEVAL_UNAVAILABLE
          : historyErrorMessages[code] ?? historyErrorMessages.HISTORY_UNAVAILABLE);
      } finally {
        if (current.current === controller) current.current = undefined;
        if (alive && !controller.signal.aborted) setLoading(false);
      }
    }
    if (availability === "disabled") return;
    setLoading(true);
    const start = window.setTimeout(() => void read(), 0);
    const refresh = () => {
      if (document.visibilityState !== "visible") indexing.current?.abort();
      else if (!indexing.current && !document.querySelector(".history-options[data-open], .history-dialog[open]")) void read(true);
    };
    const timer = useRetrieval ? undefined : window.setInterval(refresh, 20_000);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      alive = false;
      current.current?.abort();
      current.current = undefined;
      indexing.current?.abort();
      window.clearTimeout(start);
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  // The current query defines the request series. Availability updates in response to this request.
  }, [context, view, requestQuery, requestScope, requestRoleRef, useRetrieval, refreshVersion, retry, onAvailability, onSessionIssue]);

  if (availability === "disabled") return mode === "management"
    ? <p role="status">当前环境尚未启用对话历史。</p>
    : null;

  function report(failure: unknown) {
    if (!mounted.current) return;
    const code = failure instanceof HistoryError ? failure.message : "NETWORK_ERROR";
    if (isSessionIssue(code)) onSessionIssue(context, code);
    else setError(historyErrorMessages[code] ?? historyErrorMessages.HISTORY_UNAVAILABLE);
    if (failure instanceof HistoryError && [404, 409].includes(failure.status)) setRetry((value) => value + 1);
  }

  async function indexMore(button: HTMLButtonElement) {
    const visible = () => document.visibilityState === "visible" && button.isConnected && !button.closest("[inert]");
    if (loading || indexing.current || !retrieval || retrieval.index.complete || !visible()) return;
    const controller = new AbortController();
    indexing.current = controller;
    setIndexPending(true);
    setError("");
    try {
      await continueHistoryIndex(context, controller.signal);
      if (!controller.signal.aborted && visible()) setRetry(value => value + 1);
    } catch (failure) {
      if (!controller.signal.aborted && visible()) report(failure);
    } finally {
      if (indexing.current === controller) {
        indexing.current = undefined;
        if (mounted.current) setIndexPending(false);
      }
    }
  }

  async function loadMore() {
    if (!list?.nextCursor || results?.query !== requestQuery || loading || pending) return;
    current.current?.abort();
    const query = newestQuery.current;
    const params = new URLSearchParams({ view, cursor: list.nextCursor });
    if (requestQuery) params.set("q", requestQuery);
    const controller = new AbortController();
    current.current = controller;
    setPending(true);
    try {
      const next = await (await historyFetch(context, "/api/history?" + params, { signal: controller.signal })).json() as HistoryList;
      const latest = newestQuery.current;
      if (!mounted.current || controller.signal.aborted || query.view !== latest.view || query.query !== latest.query) return;
      paginated.current = true;
      setResults(previous => {
        if (previous?.query !== query.query || previous.list?.nextCursor !== list.nextCursor) return previous;
        const key = (item: HistoryItem) => [item.id, item.messageId].join(":");
        const have = new Set(previous.list.items.map(key));
        return { ...previous, list: { ...next, items: [...previous.list.items, ...next.items.filter(item => !have.has(key(item)))] } };
      });
    } catch (failure) {
      if (!controller.signal.aborted) report(failure);
    } finally {
      if (current.current === controller) current.current = undefined;
      if (mounted.current) setPending(false);
    }
  }

  async function mutate(item: HistoryItem, action: SidebarAction, title?: string) {
    if (pending) return;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await historyFetch(context, historyPath(item.id), {
        method: "PATCH", body: JSON.stringify({ revision: item.revision, action, title }),
      });
      const data = response.status === 204 ? undefined : await response.json() as { conversation: HistoryConversation };
      if (!mounted.current) return;
      setNotice(actions[action] + "成功。");
      onChange?.(item.id, action, data?.conversation);
      setRetry((value) => value + 1);
    } catch (failure) {
      if (mounted.current && failure instanceof HistoryError && failure.message === "FILE_DELETE_PENDING") {
        setNotice(historyErrorMessages.FILE_DELETE_PENDING);
      } else report(failure);
      if (currentId === item.id && failure instanceof HistoryError && failure.status === 409) onChange?.(item.id, action);
    } finally {
      if (mounted.current) {
        setPending(false);
        setConfirmation(undefined);
      }
    }
  }

  async function download(item: HistoryItem, format: ExportFormat) {
    if (pending) return;
    const controller = new AbortController();
    exporting.current = controller;
    setPending(true);
    setError("");
    try {
      const data = await conversationDownload(context, item.id, format, controller.signal);
      if (!mounted.current) return;
      const url = URL.createObjectURL(data);
      const link = document.createElement("a");
      link.download = (item.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 90) || "DS 对话") + (format === "json" ? ".json" : ".md");
      link.href = url;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setNotice("导出已准备好。");
    } catch (failure) {
      if (!controller.signal.aborted) report(failure);
    } finally {
      if (exporting.current === controller) exporting.current = undefined;
      if (mounted.current) setPending(false);
    }
  }

  function menuAction(item: HistoryItem, action: SidebarAction | ExportFormat) {
    if (action === "rename" || action === "delete" || action === "purge") {
      setConfirmation({ entry: item, action });
      return;
    }
    if (action === "json" || action === "markdown") void download(item, action);
    else void mutate(item, action);
  }

  function renderRows(items: HistoryItem[], label: string) {
    return <ul className="history-list session-list" aria-label={label}>
      {items.map((item) => {
        const deleted = Boolean(item.deletedAt);
        const archiveAction = item.archivedAt ? "unarchive" : "archive";
        const recoverable = !item.deletedAt || Date.now() - timestampDate(item.deletedAt).valueOf() < (list?.recoveryDays ?? 30) * 86_400_000;
        const itemActions: SidebarAction[] = deleted ? (recoverable ? ["restore", "purge"] : ["purge"])
          : ["rename", item.pinned ? "unpin" : "pin", archiveAction, "delete"];
        return <li key={[item.id, item.messageId].join(":")} className="history-row">
          {deleted ? <span className="session-item history-deleted" title={item.title}><span className="session-item-title">{item.title}</span></span>
            : <button type="button" className="session-item history-entry" aria-pressed={currentId === item.id}
              title={item.title} disabled={busy} onClick={() => onSelect({ id: item.id, branchId: item.branchId, messageId: item.messageId })}>
              <span className="session-item-title">{item.title}</span>
              {item.excerpt ? <span className="history-excerpt">{item.excerpt}</span> : null}
            </button>}
          <CompactMenu label={item.title + "的对话操作"} title="对话操作" parentClass="history-row-menu"
            triggerClass="icon-btn history-more" menuClass="history-options" placement={mode === "sidebar" ? "side" : "below"}
            triggerContent={<span aria-hidden="true">⋯</span>}>{(close) => <>
              {itemActions.map((action) => <button key={action} className="history-control" type="button" disabled={busy || pending}
                data-danger={action === "delete" || action === "purge" || undefined}
                onClick={() => { close(); menuAction(item, action); }}>{actions[action]}</button>)}
              {deleted ? null : <>
                <button type="button" className="history-control" disabled={pending} onClick={() => { close(); menuAction(item, "json"); }}>导出 JSON</button>
                <button type="button" className="history-control" disabled={pending} onClick={() => { close(); menuAction(item, "markdown"); }}>导出 Markdown</button>
              </>}
            </>}</CompactMenu>
        </li>;
      })}
    </ul>;
  }

  const grouped = mode === "sidebar" && !results?.query;
  const pinned = grouped ? list?.items.filter(item => item.pinned) ?? [] : [];
  const recent = grouped ? list?.items.filter(item => !item.pinned) ?? [] : [];
  // Reuse the authenticated, active list. Never mirror excerpts, stale results or a filtered query.
  const resume = resumeHost && grouped && !loading && !error && availability === "active" && !requestQuery
    ? matching?.list?.items.filter(item => !item.deletedAt && !item.archivedAt && !item.messageId)
        .sort((a, b) => +timestampDate(b.updatedAt) - +timestampDate(a.updatedAt)).slice(0, 2) : undefined;

  return (
    <section aria-label={mode === "sidebar" ? "对话历史" : "归档与已删除"}
      className={mode === "sidebar" ? "history-panel" : "history-panel history-management"}>
      {resumeHost && resume?.length ? createPortal(<section className="recent-chats" aria-label="接着聊">
        <h2>接着聊</h2>
        {resume.map(item => <button key={item.id} type="button" disabled={busy || pending}
          onClick={() => onSelect({ id: item.id })}>
          <span>{item.title}</span>
          <small>{roles?.find(role => role.id === (item.roleRef ?? item.roleKey))?.name}</small>
          <time>{timestampDate(item.updatedAt).toLocaleDateString("zh-CN", { month: "short", day: "numeric" })}</time>
        </button>)}
      </section>, resumeHost) : null}
      <div className="history-controls">
        {mode === "management" ? <div className="history-views" role="group" aria-label="历史视图">
          {managementViews.map(({ id, label }) => <button key={id} type="button" className="history-control"
            aria-pressed={view === id} disabled={pending} onClick={() => {
              if (view === id) return;
              setView(id);
              setResults(undefined);
              setLoading(true);
              setNotice("");
              setError("");
            }}>{label}</button>)}
        </div> : null}
        {view === "deleted" ? <p className="history-note">删除后可在 {list?.recoveryDays ?? 30} 天内恢复。到期后无法恢复，对话仍留在此处，需主动确认永久删除。</p> : null}
        <HistorySearch hidden={view === "deleted"} onQuery={setQuery} />
        {useRetrieval ? <div className="history-search-filters">
          {mode === "sidebar" ? <select aria-label="搜索范围" className="history-control" value={scope}
            onChange={event => setScope(event.target.value as HistorySearchScope)}>
            <option value="active">未归档</option>
            <option value="archived">已归档</option>
            <option value="all">全部对话</option>
          </select> : null}
          {roles?.length ? <select aria-label="搜索角色" className="history-control" value={requestRoleRef}
            onChange={event => setRoleRef(event.target.value)}>
            <option value="">全部角色</option>
            {roles.map(role => <option key={role.id} value={role.id}>{visibleRoleName(role, roles)}</option>)}
          </select> : null}
        </div> : null}
      </div>
      {error ? <p className="history-note" role="alert">{error}{" "}
        <button type="button" className="history-control" onClick={() => setRetry((value) => value + 1)}>刷新历史</button>
      </p> : null}
      {notice ? <p className="history-note" role="status">{notice}</p> : null}
      {loading && !matching ? <p className="history-note" role="status">{requestQuery ? "正在搜索历史…" : "正在读取历史…"}</p> : null}
      <div aria-busy={loading}>
        {matching && !loading && !error && (!retrieval || retrieval.index.complete) && !list?.items.length && !retrieval?.items.length ? <p className="history-note" role="status">
          {requestQuery ? retrieval ? "没有找到相关记录。" : "没有匹配的对话或消息。" : "暂无对话。"}</p> : null}
        {!error && retrieval && !retrieval.index.complete ? <div className="history-note history-index-status">
          <p role="status">历史仍在建立索引，部分结果可能暂未显示。</p>
          <button type="button" className="history-control" disabled={loading || indexPending}
            onClick={event => void indexMore(event.currentTarget)}>
            {indexPending ? "正在建立索引…" : "继续建立索引"}
          </button>
        </div> : null}
        {retrieval?.items.length ? <ul className="history-list session-list" aria-label="历史结果">
          {retrieval.items.map(item => <SearchResult key={item.id} item={item} busy={busy} onSelect={onSelect} />)}
        </ul> : null}
        {list?.items.length ? grouped ? <>
          {pinned.length ? <section className="history-group history-group-pinned">
            <h2>置顶</h2>{renderRows(pinned, "置顶对话")}
          </section> : null}
          {recent.length ? <section className="history-group">
            <h2>最近</h2>{renderRows(recent, "最近对话")}
          </section> : null}
        </> : renderRows(list.items, "历史结果") : null}
        {list?.nextCursor ? <button type="button" className="history-control history-load"
          disabled={loading || pending || results?.query !== requestQuery} onClick={() => void loadMore()}>更多对话</button> : null}
      </div>
      {confirmation ? (
        <HistoryDialog key={confirmation.entry.id + confirmation.action} confirm={confirmation} recoveryDays={list?.recoveryDays ?? 30}
          pending={pending} onClose={() => setConfirmation(undefined)}
          onSubmit={(title) => void mutate(confirmation.entry, confirmation.action, confirmation.action === "rename" ? title : undefined)} />
      ) : null}
    </section>
  );
});
