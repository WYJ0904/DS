import { Button } from "./deepseek-ui/Button";
import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import type { ProfileMemorySettings } from "../server/contracts/ds-memory";
import {
  type RoleMemory, type RoleMemoryCategory, type RoleMemoryClearConfirmation,
  type RoleMemoryList, type RoleMemorySource,
} from "../server/contracts/ds-role-memory";
import {
  displayMemoryTime, MemoryActions, MemoryCategoryOptions, MemoryConfirmation, MemoryEditor, memoryListQuery,
  MemoryListStatus, MemoryPagination, MemoryScopeNavigation, memorySourceHref, MemorySwitch,
} from "./MemoryControls";
import { HistoryError } from "./chat-history-api";
import { MemoryExport } from "./MemoryExport";
import { errorMessages, isSessionIssue } from "./chat-session";
import { roleFetch, rolePath, useRoleCatalog, visibleRoleName, type RoleSessionHandler } from "./role-api";

const categoryNames: Record<RoleMemoryCategory, string> = {
  event: "共同经历", relationship: "关系", agreement: "约定", fact: "角色事实", ongoing: "进行中的事项", background: "长期背景",
};
const memoryErrors: Record<string, string> = {
  NOT_FOUND: "暂时无法访问此角色的专属记忆。",
  ROLE_NOT_FOUND: "此角色已不可访问。请选择其他角色。",
  ROLE_INACTIVE: "角色已归档或删除。请刷新后确认状态。",
  INVALID_REQUEST: "请检查记忆内容、分类和事件时间。",
  MEMORY_NOT_FOUND: "这条记忆已不存在。请重新读取列表。",
  MEMORY_REVISION_CONFLICT: "这条记忆或设置已在另一处修改。请重新读取后再操作。",
  MEMORY_DUPLICATE: "此角色已有相同的记忆。请查看或修改原条目。",
  MEMORY_LIMIT_REACHED: "此角色的记忆已达上限。请删除不再需要的条目。",
  MEMORY_CONFIRMATION_EXPIRED: "确认已失效。请重新发起清除操作。",
  MEMORY_SOURCE_UNAVAILABLE: "当前来源已不可用。请重新打开来源对话。",
  MEMORY_UNAVAILABLE: "暂时无法管理角色专属记忆，请稍后重试。",
};
const unavailable = () => new HistoryError("MEMORY_UNAVAILABLE", 503);
type Decision = { kind: "delete"; memory: RoleMemory }
  | { kind: "clear"; confirmation: RoleMemoryClearConfirmation };
type MemoryScope = { context: string; onSessionIssue: RoleSessionHandler };

export function RoleMemoryLibrary({ context, roleRef, roleName, onSessionIssue, onOpenSource, sourceDisabled = false }: MemoryScope & {
  roleRef: string;
  roleName: string;
  onOpenSource?: (source: RoleMemorySource) => void;
  sourceDisabled?: boolean;
}) {
  const path = rolePath("/" + encodeURIComponent(roleRef) + "/memory");
  const [data, setData] = useState<RoleMemoryList>();
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState("");
  const [category, setCategory] = useState<RoleMemoryCategory | "">("");
  const [order, setOrder] = useState("event");
  const [offset, setOffset] = useState(0);
  const [editor, setEditor] = useState<RoleMemory | "new">();
  const [decision, setDecision] = useState<Decision>();
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const mutation = useRef<AbortController>();
  const heading = useRef<HTMLHeadingElement>(null);
  const listHeading = useId();
  const term = filter.trim();

  function describeError(error: unknown) {
    const code = error instanceof HistoryError ? error.message : "MEMORY_UNAVAILABLE";
    if (isSessionIssue(code)) onSessionIssue(context, code);
    return memoryErrors[code] ?? errorMessages[code] ?? memoryErrors.MEMORY_UNAVAILABLE;
  }

  useEffect(() => {
    const controller = new AbortController();
    setReadError("");
    setLoading(true);
    const timer = window.setTimeout(() => {
    void roleFetch<RoleMemoryList>(context, path + memoryListQuery({ offset, term, category, order }), { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (!result.settings || !Array.isArray(result.memories) || !["active", "archived"].includes(result.roleStatus)) throw unavailable();
      setData(result);
    }).catch(error => {
      if (!controller.signal.aborted) {
        const code = error instanceof HistoryError ? error.message : "MEMORY_UNAVAILABLE";
        if (isSessionIssue(code)) onSessionIssue(context, code);
        if (code === "ROLE_NOT_FOUND" || code === "NOT_FOUND") setData(undefined);
        setReadError(memoryErrors[code] ?? errorMessages[code] ?? memoryErrors.MEMORY_UNAVAILABLE);
      }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, term ? 180 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [context, onSessionIssue, path, refresh, order, offset, term, category]);
  useEffect(() => () => mutation.current?.abort(), []);

  function reload() {
    setReadError("");
    setLoading(true);
    setRefresh(value => value + 1);
  }

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (mutation.current || loading || readError) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setFailure("");
    setNotice("");
    try { await action(controller.signal); }
    catch (error) {
      if (!controller.signal.aborted) setFailure(describeError(error));
    } finally {
      mutation.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function request<T>(signal: AbortSignal, endpoint: string, method: string, payload: Record<string, unknown>) {
    return roleFetch<T>(context, path + endpoint, { signal, method, body: JSON.stringify(payload) });
  }

  function focusList() {
    requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
  }

  function settle(signal: AbortSignal, message: string) {
    if (signal.aborted) return;
    setNotice(message);
    reload();
  }

  function save(content: string, nextCategory: RoleMemoryCategory | "", eventAt: string | null) {
    if (!editor) return;
    const editing = editor === "new" ? undefined : editor;
    void run(async signal => {
      const itemPath = editing ? "/" + encodeURIComponent(editing.id) : "";
      const { memory } = await request<{ memory: RoleMemory }>(signal, itemPath, editing ? "PATCH" : "POST", {
        content, eventAt, ...(nextCategory ? { category: nextCategory } : {}), ...(editing ? { revision: editing.revision } : {}),
      });
      if (signal.aborted) return;
      if (memory?.roleRef !== roleRef || !Number.isInteger(memory.revision) || (editing && memory.id !== editing.id)) throw unavailable();
      setEditor(undefined);
      if (!editing) { setCategory(""); setFilter(""); setOffset(0); }
      settle(signal, editing ? "已更新记忆。" : "已添加记忆。");
      focusList();
    });
  }

  function setAuthorized(memory: RoleMemory) {
    void run(async signal => {
      const { memory: updated } = await request<{ memory: RoleMemory }>(signal, "/" + encodeURIComponent(memory.id), "PATCH", {
        revision: memory.revision, authorized: !memory.authorized,
      });
      if (updated?.id !== memory.id || updated.authorized !== !memory.authorized) throw unavailable();
      settle(signal, updated.authorized ? "已允许此角色使用这条记忆。" : "已停用这条记忆。");
    });
  }

  function toggle() {
    if (!data) return;
    void run(async signal => {
      const { enabled, revision } = data.settings;
      const { settings } = await request<{ settings: ProfileMemorySettings }>(signal, "/settings", "PATCH", { enabled: !enabled, revision });
      if (settings?.enabled !== !enabled || !Number.isInteger(settings.revision)) throw unavailable();
      settle(signal, settings.enabled ? "已开启此角色的长期记忆。" : "已关闭此角色的长期记忆。");
    });
  }

  function startClear() {
    void run(async signal => {
      const confirmation = await request<RoleMemoryClearConfirmation>(signal, "/clear", "POST", {});
      if (!confirmation?.confirmationToken || !Number.isSafeInteger(confirmation.count)) throw unavailable();
      if (!signal.aborted) setDecision({ kind: "clear", confirmation });
    });
  }

  function finishDecision() {
    if (!decision) return;
    void run(async signal => {
      if (decision.kind === "delete") {
        const { id, revision } = decision.memory;
        const { deleted } = await request<{ deleted: boolean }>(signal, "/" + encodeURIComponent(id), "DELETE", { revision });
        if (deleted !== true) throw unavailable();
      } else {
        const { cleared, count } = await request<{ cleared: boolean; count: number }>(signal, "/clear", "POST",
          { confirmationToken: decision.confirmation.confirmationToken });
        if (cleared !== true || count !== decision.confirmation.count) throw unavailable();
      }
      if (signal.aborted) return;
      setDecision(undefined);
      settle(signal, decision.kind === "clear" ? "已清除此角色的全部记忆。" : "已删除记忆。");
      focusList();
    });
  }

  function openEditor(value: RoleMemory | "new") {
    setFailure("");
    setNotice("");
    setEditor(value);
  }

  function cancelEditor() {
    setEditor(undefined);
    setFailure("");
    focusList();
  }

  function followSource(event: MouseEvent<HTMLAnchorElement>, source: RoleMemorySource) {
    if (!onOpenSource || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if (!sourceDisabled) onOpenSource(source);
  }

  const blocked = busy || loading || Boolean(readError);
  const active = data?.roleStatus === "active";
  const memories = data?.memories ?? [];
  const editError = editor && failure !== memoryErrors.MEMORY_REVISION_CONFLICT ? failure : undefined;
  return <div className="memory-settings role-memory-library" aria-busy={busy || loading}>
    <p className="memory-muted role-memory-scope">这些记忆仅用于「{roleName}」的对话。</p>
    {(readError || failure && !decision && !editError) ? <div className="memory-feedback">
      <p className="memory-error" role="alert">{readError || failure}</p>
      <Button variant="outlined" disabled={busy || loading} type="button" onClick={() => {
        setFailure("");
        setEditor(undefined);
        reload();
      }}>重新读取记忆</Button>
    </div> : null}
    {notice ? <p className="memory-notice" role="status">{notice}</p> : null}
    {!data && loading ? <div><p role="status">正在读取角色专属记忆…</p><div className="skeleton-line" aria-hidden="true" /></div> : null}
    {data ? <>
      <MemorySwitch label="使用此角色的长期记忆" enabled={data.settings.enabled} onChange={toggle}
        disabled={blocked || !!editor || (!active && !data.settings.enabled)}
        hint={active ? undefined : "归档期间暂停使用记忆。"} />
      <section className="memory-library" aria-labelledby={listHeading}>
        <div className="memory-setting-row memory-library-header">
          <h2 id={listHeading} ref={heading} tabIndex={-1}>已保存的角色记忆</h2>
          <div className="memory-actions">
            <MemoryExport context={context} path={path} scope={{ layer: "role", roleRef }}
              disabled={blocked || Boolean(editor)} onSessionIssue={onSessionIssue} />
            {active && editor !== "new" ? <Button variant="primary" type="button"
              disabled={blocked || !!editor} onClick={() => openEditor("new")}>添加记忆</Button> : null}
          </div>
        </div>
        {editor === "new" && active ? <MemoryEditor eventAt={null} labels={categoryNames} busy={blocked} error={editError} onCancel={cancelEditor} onSave={save} /> : null}
        <div className="memory-filters role-memory-filters">
          <label className="account-field"><span>搜索记忆</span>
            <input type="search" disabled={!!editor} value={filter} onChange={event => { setFilter(event.target.value); setOffset(0); }} />
          </label>
          <label className="account-field"><span>按分类筛选</span>
            <select disabled={!!editor} value={category} onChange={event => { setCategory(event.target.value as RoleMemoryCategory | ""); setOffset(0); }}>
              <option value="">全部分类</option><MemoryCategoryOptions labels={categoryNames} />
            </select>
          </label>
          <label className="account-field"><span>排序方式</span>
            <select value={order} disabled={!!editor} onChange={event => { setOrder(event.target.value); setOffset(0); }}>
              <option value="event">事件时间</option><option value="updated">最近更新</option>
            </select>
          </label>
        </div>
        <MemoryListStatus loading={loading} hasResults={Boolean(memories.length || readError)} empty="此角色还没有保存的记忆。"
          onClear={term || category ? () => { setFilter(""); setCategory(""); setOffset(0); } : undefined} />
        {memories.length ? <ul className="memory-list">
          {memories.map(memory => <li key={memory.id}>
            <article aria-label={memory.content} className="memory-entry">
              <h3 className="memory-content">{memory.content}</h3>
              <p className="memory-meta">
                <span>{categoryNames[memory.category]}</span>
                {memory.eventAt ? <span>发生于 <time dateTime={memory.eventAt}>{displayMemoryTime(memory.eventAt)}</time></span> : null}
                <span>更新于 <time dateTime={memory.updatedAt}>{displayMemoryTime(memory.updatedAt)}</time></span>
              </p>
              <p className="memory-meta">
                <span>{memory.sourceType === "manual" ? "手动添加" : "聊天中明确要求"}</span>
                {memory.roleVersion !== null ? <span>来源版本 {memory.roleVersion}</span> : null}
                <span>{memory.authorized ? active && data.settings.enabled ? "已授权" : "已授权 · 暂停使用" : "已停用"}</span>
                {memory.source ? <a href={memorySourceHref(memory.source.conversationId, memory.source.messageId, memory.source.branchId)}
                  aria-disabled={sourceDisabled || undefined} onClick={event => followSource(event, memory.source!)}>
                  {memory.source.messageId ? "查看来源消息" : "查看来源对话"}
                </a> : null}
              </p>
              {active && editor !== "new" && editor?.id === memory.id ? <MemoryEditor memory={editor} eventAt={editor.eventAt}
                labels={categoryNames} busy={blocked} error={editError} onCancel={cancelEditor} onSave={save} /> : <MemoryActions disabled={blocked || !!editor}>
                {active ? <Button variant="outlined" type="button" disabled={blocked || !!editor} onClick={() => openEditor(memory)}>编辑</Button> : null}
                {active ? <Button variant="outlined" type="button" disabled={blocked || !!editor}
                  onClick={() => setAuthorized(memory)}>{memory.authorized ? "停用此条" : "允许此角色使用"}</Button> : null}
                <Button variant="dangerOutlined"  type="button" disabled={blocked || !!editor}
                  onClick={() => { setFailure(""); setDecision({ kind: "delete", memory }); }}>删除</Button>
              </MemoryActions>}
            </article>
          </li>)}
        </ul> : null}
        <MemoryPagination offset={offset} nextOffset={data.nextOffset} disabled={blocked || !!editor}
          onPage={next => { setOffset(next); focusList(); }} />
      </section>
      <div className="memory-footer">
        <Button variant="dangerOutlined"  type="button" disabled={blocked || !!editor || (!data.memories.length && !term && !category && !offset)}
          onClick={startClear}>清除此角色的全部记忆</Button>
      </div>
    </> : null}
    {decision ? <MemoryConfirmation title={decision.kind === "clear" ? "清除此角色的全部记忆" : "删除这条记忆"}
      description={decision.kind === "clear"
        ? "将清除「" + roleName + "」的全部 " + decision.confirmation.count + " 条记忆。原始聊天记录会保留。"
        : "删除后，新的聊天将停止使用这条记忆。原始聊天记录会保留。"}
      content={decision.kind === "delete" ? decision.memory.content : undefined} danger busy={busy} error={failure}
      action={decision.kind === "clear" ? "确认清除全部" : "确认删除"} onConfirm={finishDecision}
      onClose={() => { setDecision(undefined); setFailure(""); }} /> : null}
  </div>;
}

export function DsRoleMemory({ context, onSessionIssue }: MemoryScope) {
  const [selected, setSelected] = useState(() => new URLSearchParams(window.location.search).get("role") ?? "general");
  const [refresh, setRefresh] = useState(0);
  const catalog = useRoleCatalog(context, refresh, onSessionIssue, "all");
  const roles = catalog.options.filter(role => !("status" in role) || role.status !== "deleted");
  const role = roles.find(item => item.id === selected);
  function choose(id: string) {
    setSelected(id);
    const url = new URL(window.location.href);
    url.searchParams.set("role", id);
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }
  return <div className="memory-settings">
    <MemoryScopeNavigation current="role" />
    <label className="account-field role-memory-selector"><span>当前角色</span>
      <select value={role?.id ?? ""} onChange={event => choose(event.target.value)}>
        {!role ? <option value="" disabled>{catalog.loading ? "正在读取角色…" : "请选择角色"}</option> : null}
        {roles.map(item => <option key={item.id} value={item.id}>
          {visibleRoleName(item, catalog.options)}{"status" in item ? item.status === "archived" ? " · 已归档" : "" : " · 内置"}
        </option>)}
      </select>
    </label>
    {catalog.error ? <div className="memory-feedback">
      <p role="alert" className="memory-error">{catalog.error}</p>
      <Button variant="outlined" type="button" onClick={() => setRefresh(value => value + 1)}>重新读取角色</Button>
    </div> : null}
    {role ? <RoleMemoryLibrary key={role.id} context={context} roleRef={role.id}
      roleName={visibleRoleName(role, catalog.options)} onSessionIssue={onSessionIssue} />
      : catalog.loading ? <div aria-busy="true">
        <p className="memory-muted" role="status">正在读取角色…</p><div className="skeleton-line" aria-hidden="true" />
      </div> : <p className="memory-muted" role="status">此角色已不可访问。请选择其他角色。</p>}
  </div>;
}
