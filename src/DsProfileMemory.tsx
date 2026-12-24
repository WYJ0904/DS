import { Button } from "./deepseek-ui/Button";
import { useEffect, useId, useRef, useState } from "react";
import { type MemoryCategory, type ProfileMemory, type ProfileMemoryList,
  type ProfileMemoryClearConfirmation, type ProfileMemorySettings } from "../server/contracts/ds-memory";
import { HistoryError, historyFetch } from "./chat-history-api";
import { IntelligentMemory } from "./IntelligentMemory";
import { MemoryExport } from "./MemoryExport";
import type { RoleOption } from "./role-api";
import { errorMessages, isSessionIssue, type SessionIssue } from "./chat-session";
import {
  displayMemoryTime, MemoryActions, MemoryCategoryOptions, MemoryConfirmation, MemoryEditor, memoryListQuery,
  MemoryListStatus, MemoryPagination, MemoryScopeNavigation, memorySourceHref, MemorySwitch,
} from "./MemoryControls";

const memoryPath = "/api/memory";
const categoryNames: Record<MemoryCategory, string> = {
  preference: "偏好", background: "背景", routine: "习惯", relationship: "家庭与关系", health: "健康",
  finance: "财务", politics: "政治观点", sexuality: "性与性取向", other: "其他",
};
const sourceNames: Record<ProfileMemory["sourceType"], string> = {
  manual: "手动添加", explicit: "聊天中明确要求", proposed: "模型提出", automatic: "自动提取",
};
const contextNames: Record<ProfileMemory["contextUse"], string> = {
  none: "不会用于聊天", source_role: "仅可用于来源角色", shared: "可用于各个角色",
};
const memoryErrors: Record<string, string> = {
  INVALID_REQUEST: "请检查记忆内容和分类。",
  MEMORY_NOT_FOUND: "这条记忆已不存在。请重新读取列表。",
  MEMORY_REVISION_CONFLICT: "这条记忆或设置已在另一处修改。请重新读取后再操作。",
  MEMORY_DUPLICATE: "已有相同的记忆。可以查看或修改原条目。",
  MEMORY_SOURCE_UNAVAILABLE: "来源已不可用。请在设置中新增记忆。",
  MEMORY_LIMIT_REACHED: "记忆已达上限。请先删除不再需要的条目。",
  MEMORY_CONFIRMATION_REQUIRED: "请先确认这项记忆操作。",
  MEMORY_CONFIRMATION_EXPIRED: "确认已失效。请重新发起操作。",
  MEMORY_UNAVAILABLE: "暂时无法管理记忆，请稍后重试。",
};
type Operation = "POST" | "PATCH" | "DELETE";
type Decision = { kind: "delete" | "share"; memory: ProfileMemory }
  | { kind: "clear"; confirmationToken: string; count: number };

async function request<T>(context: string, path: string, method: Operation, body: Record<string, unknown>) {
  const response = await historyFetch(context, memoryPath + path, { method, body: JSON.stringify(body) });
  return await response.json() as T;
}

function Confirmation({ decision, busy, error, onClose, onConfirm }: {
  decision: Decision;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const share = decision.kind === "share";
  const clear = decision.kind === "clear";
  const title = share ? "确认跨角色共享" : clear ? "清除全部记忆" : "删除这条记忆";
  const description = decision.kind === "share" ? (decision.memory.sensitive
    ? "这条记忆包含敏感信息。确认后，账户内各个角色都可以在符合授权和上下文预算时使用它。"
    : "确认后，账户内各个角色都可以在符合授权和上下文预算时使用这条记忆。")
    : decision.kind === "clear"
      ? "将清除账户内全部 " + decision.count + " 条长期记忆。原始聊天记录会保留。"
      : "删除后，这条记忆将停止用于新的聊天。原始聊天记录会保留。";
  return <MemoryConfirmation title={title} description={description}
    content={decision.kind === "clear" ? undefined : decision.memory.content}
    action={share ? "确认共享" : clear ? "确认清除全部" : "确认删除"} danger={!share}
    busy={busy} error={error} onClose={onClose} onConfirm={onConfirm} />;
}

export function DsProfileMemory({ context, roles, onSessionIssue }: {
  context: string;
  roles: readonly RoleOption[];
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const [data, setData] = useState<ProfileMemoryList>();
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState("");
  const [category, setCategory] = useState<MemoryCategory | "">("");
  const [offset, setOffset] = useState(0);
  const [editor, setEditor] = useState<ProfileMemory | "new">();
  const [decision, setDecision] = useState<Decision>();
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState("");
  const [readError, setReadError] = useState("");
  const [busy, setBusy] = useState(false);
  const mutation = useRef(false);
  const [loading, setLoading] = useState(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const listHeading = useId();
  const term = filter.trim();

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setReadError("");
    const timer = window.setTimeout(() => {
    void historyFetch(context, memoryPath + memoryListQuery({ offset, term, category }), { signal: controller.signal })
      .then(response => response.json() as Promise<ProfileMemoryList>)
      .then(result => {
        if (!controller.signal.aborted) {
          if (!result.settings || !Array.isArray(result.memories)) throw new HistoryError("MEMORY_UNAVAILABLE", 503);
          setData(result);
        }
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        const code = error instanceof HistoryError ? error.message : "MEMORY_UNAVAILABLE";
        if (isSessionIssue(code)) onSessionIssue(context, code);
        setReadError(memoryErrors[code] ?? errorMessages[code] ?? memoryErrors.MEMORY_UNAVAILABLE);
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, term ? 180 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [context, onSessionIssue, refresh, offset, term, category]);

  function reload() {
    setFailure("");
    setLoading(true);
    setRefresh(value => value + 1);
  }

  async function run(action: () => Promise<void>) {
    if (mutation.current || loading || readError) return;
    mutation.current = true;
    setBusy(true);
    setFailure("");
    setNotice("");
    try { await action(); }
    catch (error) {
      const code = error instanceof HistoryError ? error.message : "MEMORY_UNAVAILABLE";
      if (isSessionIssue(code)) onSessionIssue(context, code);
      setFailure(memoryErrors[code] ?? errorMessages[code] ?? memoryErrors.MEMORY_UNAVAILABLE);
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  function goToList() {
    requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
  }

  function acceptMemory(memory: ProfileMemory) {
    if (!memory?.id || !Number.isInteger(memory.revision)) throw new HistoryError("MEMORY_UNAVAILABLE", 503);
    setData(previous => previous ? { ...previous,
      memories: previous.memories.some(item => item.id === memory.id)
        ? previous.memories.map(item => item.id === memory.id ? memory : item)
        : [memory, ...previous.memories],
    } : previous);
    reload();
  }

  function saveMemory(content: string, selectedCategory: MemoryCategory | "") {
    if (!editor) return;
    const editing = editor === "new" ? undefined : editor;
    void run(async () => {
      const path = editing ? "/" + encodeURIComponent(editing.id) : "";
      const payload = { content, ...(selectedCategory ? { category: selectedCategory } : {}),
        ...(editing ? { revision: editing.revision, confirm: true } : {}) };
      const { memory } = await request<{ memory: ProfileMemory }>(context, path, editing ? "PATCH" : "POST", payload);
      acceptMemory(memory);
      setEditor(undefined);
      if (!editing) {
        setFilter("");
        setCategory("");
        setOffset(0);
      }
      setNotice(editing ? "已更新记忆。" : "已添加记忆。");
      goToList();
    });
  }

  function updateMemory(memory: ProfileMemory, patch: { confirm?: boolean; authorized?: boolean }, message: string) {
    void run(async () => {
      const reply = await request<{ memory: ProfileMemory }>(context, "/" + encodeURIComponent(memory.id), "PATCH",
        { revision: memory.revision, ...patch });
      acceptMemory(reply.memory);
      setNotice(message);
    });
  }

  async function updateSharing(memory: ProfileMemory, share: boolean) {
    const reply = await request<{ memory: ProfileMemory }>(context, "/" + encodeURIComponent(memory.id) + "/visibility",
      "POST", { revision: memory.revision, visibility: share ? "shared" : "private", ...(share ? { confirmed: true } : {}) });
    acceptMemory(reply.memory);
    setNotice(share ? "已允许跨角色共享。" : "已撤回跨角色共享。");
  }

  function updateSettings() {
    if (!data) return;
    void run(async () => {
      const { enabled, revision } = data.settings;
      const { settings } = await request<{ settings: ProfileMemorySettings }>(context, "/settings", "PATCH",
        { enabled: !enabled, revision });
      if (settings?.enabled !== !enabled || !Number.isInteger(settings.revision)) throw new HistoryError("MEMORY_UNAVAILABLE", 503);
      setData(previous => previous ? { ...previous, settings } : previous);
      setNotice(settings.enabled ? "已开启聊天记忆。" : "已关闭聊天记忆。");
      reload();
    });
  }

  function startClear() {
    void run(async () => {
      const result = await request<ProfileMemoryClearConfirmation>(context, "/clear", "POST", {});
      if (typeof result.confirmationToken !== "string" || !result.confirmationToken || !Number.isInteger(result.count))
        throw new HistoryError("MEMORY_UNAVAILABLE", 503);
      setDecision({ kind: "clear", confirmationToken: result.confirmationToken, count: result.count });
    });
  }

  function finishDecision() {
    if (!decision) return;
    void run(async () => {
      if (decision.kind === "share") await updateSharing(decision.memory, true);
      else if (decision.kind === "delete") {
        const { id, revision } = decision.memory;
        const { deleted } = await request<{ deleted: boolean }>(context, "/" + encodeURIComponent(id), "DELETE", { revision });
        if (deleted !== true) throw new HistoryError("MEMORY_UNAVAILABLE", 503);
        setData(previous => previous ? { ...previous, memories: previous.memories.filter(memory => memory.id !== id) } : previous);
        reload();
        setNotice("已删除记忆。");
        goToList();
      } else if (decision.kind === "clear") {
        const { cleared } = await request<{ cleared: boolean }>(context, "/clear", "POST",
          { confirmationToken: decision.confirmationToken });
        if (cleared !== true) throw new HistoryError("MEMORY_UNAVAILABLE", 503);
        setData(previous => previous ? { ...previous, memories: [] } : previous);
        setOffset(0);
        reload();
        setNotice("已清除全部长期记忆。");
        goToList();
      }
      setDecision(undefined);
    });
  }

  function openEditor(target: ProfileMemory | "new") {
    setNotice("");
    setFailure("");
    setEditor(target);
  }

  function cancelEditor() {
    setEditor(undefined);
    setFailure("");
    goToList();
  }

  const disabled = busy || loading || Boolean(readError);
  const memories = data?.memories;
  const editError = editor && failure !== memoryErrors.MEMORY_REVISION_CONFLICT ? failure : undefined;
  return <div className="memory-settings" aria-busy={busy || loading}>
    <MemoryScopeNavigation current="profile" />
    {readError || failure && !decision && !editError ? <div className="memory-feedback">
      <p className="memory-error" role="alert">{readError || failure}</p>
      <Button variant="outlined" disabled={busy || loading} type="button" onClick={() => {
        setEditor(undefined);
        reload();
      }}>重新读取记忆</Button>
    </div> : null}
    {notice ? <p className="memory-notice" role="status">{notice}</p> : null}
    {!data && loading ? <div>
      <p role="status">正在读取用户记忆…</p>
      <div className="skeleton-line" aria-hidden="true" />
    </div> : null}
    {data ? <>
      <MemorySwitch label="在聊天中使用记忆"
        hint="控制聊天中的用户画像引用。关闭后，已保存的记忆和原始聊天仍可查看。"
        enabled={data.settings.enabled} disabled={disabled || Boolean(editor)} onChange={updateSettings} />
      <section className="memory-library" aria-labelledby={listHeading}>
        <div className="memory-setting-row memory-library-header">
          <h2 ref={heading} id={listHeading} tabIndex={-1}>已保存的用户记忆</h2>
          <div className="memory-actions">
            <MemoryExport context={context} path={memoryPath} scope={{ layer: "profile" }}
              disabled={disabled || Boolean(editor)} onSessionIssue={onSessionIssue} />
            {editor !== "new" ? <Button variant="primary" type="button" disabled={disabled || !!editor}
              onClick={() => openEditor("new")}>添加记忆</Button> : null}
          </div>
        </div>
        {editor === "new" ? <MemoryEditor labels={categoryNames} busy={disabled} error={editError} onCancel={cancelEditor} onSave={saveMemory} /> : null}
        <div className="memory-filters">
          <label className="account-field"><span>搜索记忆</span>
            <input type="search" disabled={!!editor} value={filter} onChange={event => { setFilter(event.target.value); setOffset(0); }} />
          </label>
          <label className="account-field"><span>按分类筛选</span>
            <select disabled={!!editor} value={category} onChange={event => { setCategory(event.target.value as MemoryCategory | ""); setOffset(0); }}>
              <option value="">全部分类</option>
              <MemoryCategoryOptions labels={categoryNames} />
            </select>
          </label>
        </div>
        <MemoryListStatus loading={loading} hasResults={Boolean(memories?.length || readError)} empty="暂无保存的记忆。"
          onClear={term || category ? () => { setFilter(""); setCategory(""); setOffset(0); } : undefined} />
        {memories?.length ? <ul className="memory-list">
          {memories.map(memory => {
            const link = memory.sourceConversationId
              ? memorySourceHref(memory.sourceConversationId, memory.sourceMessageId) : undefined;
            const sourceRole = roles.find(role => role.id === memory.roleRef);
            return <li key={memory.id}>
              <article aria-label={memory.content} className="memory-entry">
                <h3 className="memory-content">{memory.content}</h3>
                <p className="memory-meta">
                  <span>{categoryNames[memory.category]}</span><span>{sourceNames[memory.sourceType]}</span>
                  {sourceRole ? <span>来源角色 {sourceRole.name}</span> : null}
                  <span>更新于 <time dateTime={memory.updatedAt}>{displayMemoryTime(memory.updatedAt)}</time></span>
                  {link ? <a href={link}>{memory.sourceMessageId ? "查看来源消息" : "查看来源对话"}</a> : null}
                </p>
                <p className="memory-meta">
                  <span>{memory.userConfirmed ? "已确认" : "待确认"}</span>
                  {memory.sensitive ? <span>敏感信息</span> : null}
                  <span>{memory.visibility === "shared" ? "已授权跨角色共享" : "未跨角色共享"}</span>
                  <span>{contextNames[memory.contextUse]}</span>
                </p>
                {editor !== "new" && editor?.id === memory.id ? <MemoryEditor memory={editor} labels={categoryNames} busy={disabled} error={editError}
                  hint={editor.visibility === "shared" ? "修改内容或分类后，需要重新确认跨角色共享。" : undefined}
                  onCancel={cancelEditor} onSave={saveMemory} /> : <MemoryActions disabled={disabled || !!editor}>
                  <Button variant="outlined" type="button" disabled={disabled || !!editor}
                    onClick={() => openEditor(memory)}>编辑</Button>
                  {memory.userConfirmed ? null : <Button variant="outlined" type="button" disabled={disabled || !!editor}
                    onClick={() => updateMemory(memory, { confirm: true }, "已确认记忆。")}>确认记忆</Button>}
                  <Button variant="outlined" type="button" disabled={disabled || !!editor}
                    onClick={() => updateMemory(memory, { authorized: !memory.authorized }, memory.authorized ? "已停止在聊天中使用这条记忆。" : "已允许在授权范围内使用这条记忆。")}>
                    {memory.authorized ? "停用此条" : "允许用于聊天"}
                  </Button>
                  <Button variant="outlined" type="button" disabled={disabled || !!editor || (!memory.userConfirmed && memory.visibility !== "shared")}
                    onClick={() => {
                      setFailure("");
                      if (memory.visibility === "shared") void run(() => updateSharing(memory, false));
                      else setDecision({ kind: "share", memory });
                    }}>
                    {memory.visibility === "shared" ? "撤回跨角色共享" : "跨角色共享"}
                  </Button>
                  <Button variant="dangerOutlined"  type="button" disabled={disabled || !!editor}
                    onClick={() => { setFailure(""); setDecision({ kind: "delete", memory }); }}>删除</Button>
                </MemoryActions>}
              </article>
            </li>;
          })}
        </ul> : null}
        <MemoryPagination offset={offset} nextOffset={data.nextOffset} disabled={disabled || !!editor}
          onPage={next => { setOffset(next); goToList(); }} />
      </section>
      <IntelligentMemory context={context} roles={roles} onSessionIssue={onSessionIssue} onMemoryChange={reload} />
      <div className="memory-footer">
        <a href="/privacy">记忆隐私</a>
        <Button variant="dangerOutlined"  type="button" disabled={disabled || !!editor || (!data.memories.length && !term && !category && !offset)}
          onClick={startClear}>清除全部记忆</Button>
      </div>
    </> : null}
    {decision ? <Confirmation decision={decision} busy={busy} error={failure} onClose={() => { setFailure(""); setDecision(undefined); }}
      onConfirm={finishDecision} /> : null}
  </div>;
}
