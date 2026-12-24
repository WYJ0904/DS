import { Button } from "./deepseek-ui/Button";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  roleDraftDescriptionLimit, roleFieldLimits, type RoleDetails, type RoleInput, type RoleStatus,
} from "../server/contracts/ds-roles";
import { builtinRoles, describeRoleError, roleDate, roleFetch, rolePath, visibleRoleName, type RolePage, type RoleSessionHandler } from "./role-api";
import { IconRoleOutline16 } from "./icons";
import { HistoryError } from "./chat-history-api";
import type { RoleOption } from "./role-api";
import "./role-manager.css";

const RoleMemoryLibrary = lazy(async () => ({ default: (await import("./DsRoleMemory")).RoleMemoryLibrary }));
const RoleInheritance = lazy(async () => ({ default: (await import("./RoleInheritance")).RoleInheritance }));
const blank: RoleInput = { name: "", description: "", personality: "", background: "", languageStyle: "", behavior: "", greeting: "" };
const fields = [
  { key: "name", label: "角色名称", singleLine: true },
  { key: "description", label: "简介", singleLine: true },
  { key: "personality", label: "人格设定" },
  { key: "background", label: "背景设定" },
  { key: "languageStyle", label: "语言风格" },
  { key: "behavior", label: "行为指导" },
  { key: "greeting", label: "开场白" },
] as const;

const statuses: Record<RoleStatus, string> = { active: "使用中", archived: "已归档", deleted: "已删除" };
export type RoleManagerEntry =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "editor"; id: string }
  | { kind: "memory"; id: string; name: string }
  | { kind: "inherit"; id?: string };
type RoleView =
  | RoleManagerEntry
  | { kind: "detail"; id: string }
  | { kind: "import" }
  | { kind: "delete"; role: RoleDetails }
  | { kind: "conversations"; id: string }
  | { kind: "memory"; id: string; name: string }
  | { kind: "versions"; id: string; version?: number };

interface RoleManagerProps {
  context: string;
  entry: RoleManagerEntry;
  options: readonly RoleOption[];
  defaultRoleRef: string | null;
  chatBusy: boolean;
  onClose: () => void;
  onChange: () => void;
  onStart: (roleRef: string) => void;
  onOpenChat: (id: string, branchId?: string, messageId?: string) => void;
  onSessionIssue: RoleSessionHandler;
}

interface PageResult { nextCursor: string | null }
interface RoleReadProps { context: string; onSessionIssue: RoleSessionHandler }
interface RoleVersion { version: number; createdAt: string | number }
interface RelatedConversation { id: string; title: string; archivedAt: string | number | null; deletedAt: string | number | null }

function useRoleRead<T>(path: string | undefined, { context, onSessionIssue }: RoleReadProps) {
  const [state, setState] = useState<{ path: string; data?: T; error?: string }>();
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    setState(undefined);
    void roleFetch<T>(context, path, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setState({ path, data });
    }, (error) => {
      if (!controller.signal.aborted) setState({ path, error: describeRoleError(error, context, onSessionIssue) });
    });
    return () => controller.abort();
  }, [path, context, onSessionIssue, reload]);
  return {
    data: state?.path === path ? state?.data : undefined,
    error: state?.path === path ? state?.error : undefined,
    retry: () => setReload((previous) => previous + 1),
  };
}

function Reading<T>({ resource, children }: {
  resource: ReturnType<typeof useRoleRead<T>>;
  children: (data: T) => ReactNode;
}) {
  if (resource.error) return <div className="role-inline-status">
    <p role="alert">{resource.error}</p>
    <Button variant="outlined" type="button" onClick={resource.retry}>重试</Button>
  </div>;
  return resource.data ? children(resource.data) : <div aria-busy="true">
    <p className="role-muted" role="status">正在加载角色资料…</p>
    <div className="skeleton-line" aria-hidden="true" />
    <div className="skeleton-line" aria-hidden="true" />
  </div>;
}

function useRolePages() {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  return {
    query: cursor ? { limit: "20", cursor } : { limit: "20" } as Record<string, string>,
    canGoBack: cursors.length > 0,
    reset: () => setCursors([]),
    back: () => setCursors((previous) => previous.slice(0, -1)),
    next: (value: string) => setCursors((previous) => [...previous, value]),
  };
}

function RolePager({ page, paging }: { page: PageResult; paging: ReturnType<typeof useRolePages> }) {
  const { nextCursor } = page;
  return paging.canGoBack || nextCursor ? <div className="role-actions" aria-label="分页">
    <Button variant="outlined" type="button" disabled={!paging.canGoBack} onClick={paging.back}>上一页</Button>
    <Button variant="outlined" type="button" disabled={!nextCursor} onClick={() => { if (nextCursor) paging.next(nextCursor); }}>下一页</Button>
  </div> : null;
}

function RoleList({ read, onOpen, onNew, onImport, onInherit }: {
  read: RoleReadProps;
  onOpen: (id: string) => void;
  onNew: () => void;
  onImport: () => void;
  onInherit: () => void;
}) {
  const paging = useRolePages();
  const [status, setStatus] = useState<RoleStatus | "all">("all");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const resource = useRoleRead<RolePage>(rolePath("", { ...paging.query, status, ...(search ? { q: search } : {}) }), read);
  const builtins = (status === "all" || status === "active")
    ? builtinRoles.filter(({ name, description }) => `${name} ${description}`.toLowerCase().includes(search.toLowerCase())) : [];
  return <>
    <div className="role-actions">
      <Button variant="primary"  type="button" onClick={onNew}>新建角色</Button>
      <Button variant="outlined" type="button" onClick={onInherit}>从历史继承</Button>
      <Button variant="outlined" type="button" onClick={onImport}>导入角色</Button>
    </div>
    <form className="role-search" onSubmit={(event) => {
      event.preventDefault();
      paging.reset();
      setSearch(query.trim());
    }}>
      <label className="sr-only" htmlFor="role-search-name">搜索角色</label>
      <input id="role-search-name" type="search" value={query} placeholder="按名称或简介搜索" maxLength={80}
        onChange={(event) => {
          setQuery(event.target.value);
          if (!event.target.value) { setSearch(""); paging.reset(); }
        }} />
      <Button variant="outlined" type="submit">搜索</Button>
      <label className="sr-only" htmlFor="role-list-status">角色状态</label>
      <select id="role-list-status" value={status} onChange={(event) => {
        paging.reset();
        setStatus(event.target.value as RoleStatus | "all");
      }}>
        <option value="all">全部状态</option>
        {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </form>
    <Reading resource={resource}>{(page) => <>
      <section aria-labelledby="custom-role-title">
        <h3 id="custom-role-title">我的角色</h3>
        {page.roles.length ? <ul className="role-list">
          {page.roles.map((role) => <li key={role.id}>
            <RoleRow name={visibleRoleName(role, [...builtinRoles, ...page.roles])} avatar={Array.from(role.name)[0]}
              metadata={[role.status === "active" ? null : statuses[role.status], page.defaultRoleRef === role.id ? "账户默认" : null].filter(Boolean).join(" · ")}
              description={role.description} onClick={() => onOpen(role.id)} />
          </li>)}
        </ul> : <p className="role-muted">{search ? "未找到符合条件的角色。" : "暂无符合条件的角色。"}</p>}
        <RolePager page={page} paging={paging} />
      </section>
      {builtins.length && !paging.canGoBack ? <section aria-labelledby="builtin-role-title">
        <h3 id="builtin-role-title">内置角色</h3>
        <ul className="role-list">
          {builtins.map((role) => <li key={role.id}>
            <RoleRow name={role.name} avatar={<IconRoleOutline16 />} description={role.description}
              metadata={page.defaultRoleRef === role.id ? "账户默认" : undefined}
              onClick={() => onOpen(role.id)} />
          </li>)}
        </ul>
      </section> : null}
    </>}</Reading>
  </>;
}

function RoleRow({ name, avatar, metadata, description, onClick }: {
  name: string; avatar: ReactNode; metadata?: string; description?: string; onClick: () => void;
}) {
  return <button className="role-row" type="button" onClick={onClick}>
    <span className="role-avatar" aria-hidden="true">{avatar}</span>
    <span className="role-row-body">
      <strong>{name}</strong>
      {description ? <span className="role-row-description">{description}</span> : null}
      {metadata ? <small>{metadata}</small> : null}
    </span>
  </button>;
}

function RoleFields({ values }: { values: RoleInput }) {
  return <dl className="role-fields">
    {fields.filter(({ key }) => Boolean(values[key])).map(({ key, label }) => <div key={key}>
      <dt>{label}</dt>
      <dd>{values[key]}</dd>
    </div>)}
  </dl>;
}

function roleValues(role: RoleInput): RoleInput {
  return { name: role.name, description: role.description, personality: role.personality, background: role.background,
    languageStyle: role.languageStyle, behavior: role.behavior, greeting: role.greeting };
}

function RoleEditor({ initial, pending, saving = pending, save, compact, editing }: {
  initial: RoleInput; pending: boolean; saving?: boolean; save: (values: RoleInput) => void; compact?: boolean; editing?: boolean;
}) {
  const [values, setValues] = useState(() => roleValues(initial));
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!pending && values.name.trim()) save(values);
  }
  const renderField = ({ key, label, ...options }: typeof fields[number]) => <label key={key} className="role-form-field">
      <span>{label}{key === "name" ? "（必填）" : ""}</span>
      {"singleLine" in options ? <input aria-label={label} value={values[key]} maxLength={roleFieldLimits[key]} disabled={pending} required={key === "name"}
        onChange={(event) => setValues({ ...values, [key]: event.target.value })} />
        : <textarea aria-label={label} value={values[key]} rows={key === "greeting" ? 2 : 3} maxLength={roleFieldLimits[key]} disabled={pending}
          onChange={(event) => setValues({ ...values, [key]: event.target.value })} />}
    </label>;
  const primary = ["name", "description", "greeting"];
  return <form className="role-form" onSubmit={submit}>
    {editing ? <p className="role-muted">后续消息会使用更新后的设定。已有回复保留生成时的版本。</p> : null}
    {compact ? <>
      {fields.filter(({ key }) => primary.includes(key)).map(renderField)}
      <details className="role-disclosure">
        <summary>高级设定</summary>
        <div className="role-form">{fields.filter(({ key }) => !primary.includes(key)).map(renderField)}</div>
      </details>
    </> : fields.map(renderField)}
    <div className="role-actions role-actions-end">
      <Button variant="primary"  type="submit"
        disabled={pending || !values.name.trim()}>
        {saving ? "正在保存…" : "保存角色"}
      </Button>
    </div>
  </form>;
}

function RoleCreator({ pending, saving, save, generate }: {
  pending: boolean;
  saving: boolean;
  save: (values: RoleInput) => void;
  generate: (description: string, accept: (values: RoleInput) => void) => void;
}) {
  const [description, setDescription] = useState("");
  const [draft, setDraft] = useState<{ fields: RoleInput; advanced: boolean; revision: number }>();
  const preview = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (draft) preview.current?.focus();
  }, [draft]);
  function openDraft(fields: RoleInput, advanced: boolean) {
    setDraft(previous => ({ fields, advanced, revision: (previous?.revision ?? 0) + 1 }));
  }
  const canGenerate = Boolean(description.trim()) && !pending;
  return <>
    <div className="role-form">
      <label className="role-form-field">
        <span>你想和怎样的角色聊天？</span>
        <textarea rows={4} aria-describedby="role-draft-disclosure" maxLength={roleDraftDescriptionLimit} value={description} disabled={pending}
          placeholder="比如：像认识很久的朋友一样聊天，耐心听我说，少列建议。"
          onChange={event => setDescription(event.target.value)} />
      </label>
      <p id="role-draft-disclosure" className="role-muted">生成时会把这段描述发送给 DeepSeek Flash，费用按服务协议从钱包实付余额扣除。</p>
      <div className="role-actions">
        <Button type="button" variant={draft ? "outlined" : "primary"} disabled={!canGenerate}
          onClick={() => generate(description.trim(), values => openDraft(values, false))}>
          {draft ? "重新生成" : "生成角色草稿"}
        </Button>
        {!draft ? <Button variant="outlined" type="button" disabled={pending}
          onClick={() => openDraft({ ...blank, behavior: description.trim() }, true)}>手工创建</Button> : null}
      </div>
    </div>
    {draft ? <section aria-labelledby="role-draft-title">
      <h3 id="role-draft-title" ref={preview} tabIndex={-1}>{draft.advanced ? "手工填写角色设定" : "角色草稿"}</h3>
      <RoleEditor key={draft.revision} initial={draft.fields} pending={pending} saving={saving} save={save} compact={!draft.advanced} />
    </section> : null}
  </>;
}

interface ImportPreview { fields: RoleInput; duplicateRoleId: string | null }
function RoleImporter({ pending, preview, confirm, onOpen }: {
  pending: boolean;
  preview: (text: string, accept: (value: ImportPreview) => void) => void;
  confirm: (text: string) => void;
  onOpen: (id: string) => void;
}) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<ImportPreview>();
  return <>
    <form className="role-form" onSubmit={(event) => {
      event.preventDefault();
      if (!pending && text.trim()) preview(text, setResult);
    }}>
      <p className="role-muted">粘贴包含角色设定的 JSON。确认后会创建独立角色。若已有相同设定，可直接查看原角色。</p>
      <label className="role-form-field">
        <span>角色 JSON</span>
        <textarea rows={7} value={text} spellCheck={false}
          disabled={pending} placeholder={'{"name":"语言助手","languageStyle":"简洁，提供示例"}'} onChange={(event) => {
            setText(event.target.value);
            setResult(undefined);
          }} />
      </label>
      <p className="role-muted">可填写 name、description、personality、background、languageStyle、behavior、greeting。</p>
      <div className="role-actions">
        <Button variant="outlined" type="submit" disabled={pending || !text.trim()}>预览导入</Button>
      </div>
    </form>
    {result ? <section aria-labelledby="role-import-preview-title">
      <h3 id="role-import-preview-title">导入预览</h3>
      <RoleFields values={result.fields} />
      {result.duplicateRoleId ? <>
        <p className="role-muted" role="status">已有相同的角色设定。</p>
        <Button variant="outlined" type="button" onClick={() => onOpen(result.duplicateRoleId!)}>查看已有角色</Button>
      </> : <Button variant="primary"  type="button" disabled={pending} onClick={() => confirm(text)}>
        确认导入
      </Button>}
    </section> : null}
  </>;
}

function RelatedChats({ read, id, disabled, open }: {
  read: RoleReadProps; id: string; disabled: boolean; open: (id: string) => void;
}) {
  const paging = useRolePages();
  const resource = useRoleRead<{ conversations: RelatedConversation[] } & PageResult>(
    rolePath("/" + encodeURIComponent(id) + "/conversations", paging.query), read,
  );
  return <Reading resource={resource}>{(page) => <>
    {page.conversations.length ? <ul className="role-list">{page.conversations.map((item) => <li key={item.id}>
      <button type="button" className="role-link-row" disabled={disabled || Boolean(item.deletedAt)} onClick={() => open(item.id)}>
        <span>{item.title}</span>
        {item.deletedAt || item.archivedAt ? <small>{item.deletedAt ? "已删除" : "已归档"}</small> : null}
      </button>
    </li>)}</ul> : <p className="role-muted">此角色暂无关联对话。</p>}
    {page.conversations.some((item) => item.deletedAt) ? <p className="role-muted">可在聊天侧栏的「已删除」中查看恢复选项。</p> : null}
    <RolePager page={page} paging={paging} />
  </>}</Reading>;
}

function RoleVersions({ read, id, version, onSelect }: {
  read: RoleReadProps; id: string; version?: number; onSelect: (version?: number) => void;
}) {
  const paging = useRolePages();
  const path = "/" + encodeURIComponent(id) + "/versions";
  const versions = useRoleRead<{ versions: RoleVersion[] } & PageResult>(version === undefined ? rolePath(path, paging.query) : undefined, read);
  const snapshot = useRoleRead<{ fields: RoleInput } & RoleVersion>(version === undefined ? undefined : rolePath(path + "/" + version), read);
  if (version !== undefined) return <Reading resource={snapshot}>{(data) => <>
    <p className="role-muted">第 {data.version} 版 · {roleDate(data.createdAt)}</p>
    <RoleFields values={data.fields} />
    <Button variant="outlined" type="button" onClick={() => onSelect()}>返回版本列表</Button>
  </>}</Reading>;
  return <Reading resource={versions}>{(page) => <>
    <ul className="role-list">{page.versions.map((item) => <li key={item.version}>
      <button className="role-link-row" type="button" onClick={() => onSelect(item.version)}>
        <span>第 {item.version} 版</span>
        <small>{roleDate(item.createdAt)}</small>
      </button>
    </li>)}</ul>
    <RolePager page={page} paging={paging} />
  </>}</Reading>;
}

export function RoleManager({ context, entry, options, defaultRoleRef, chatBusy, onClose, onChange, onStart, onOpenChat, onSessionIssue }: RoleManagerProps) {
  const [view, setView] = useState<RoleView>(entry);
  const [explicitDefault, setExplicitDefault] = useState<string | null>();
  const [pending, setPending] = useState<"save" | "generate">();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const operation = useRef<AbortController>();
  const operationId = useRef<{ key: string; id: string }>();
  const read = { context, onSessionIssue };
  const builtin = view.kind === "detail" ? builtinRoles.find(({ id }) => id === view.id) : undefined;
  const role = useRoleRead<{ role: RoleDetails }>((view.kind === "detail" && !builtin) || view.kind === "editor"
    ? rolePath("/" + encodeURIComponent(view.id)) : undefined, read);
  const titles = { list: "角色管理", detail: "角色详情", create: "新建角色", editor: "编辑角色", import: "导入角色",
    delete: "删除角色", conversations: "关联对话", versions: "设定版本", memory: "角色专属记忆", inherit: "从 DeepSeek 历史继承" };

  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => { node?.close(); operation.current?.abort(); };
  }, []);
  useLayoutEffect(() => { heading.current?.focus(); }, [view]);

  function go(next: RoleView) {
    setNotice(undefined);
    operationId.current = undefined;
    setView(next);
  }
  function detail(id: string) { go({ kind: "detail", id }); }
  function back() {
    if (view.kind === "delete") detail(view.role.id);
    else if (view.kind === "versions" || view.kind === "conversations" || view.kind === "memory" || view.kind === "editor") detail(view.id);
    else if (view.kind === "inherit" && view.id) detail(view.id);
    else go({ kind: "list" });
  }

  function mutate<T>(endpoint: string, method: string, data: Record<string, unknown>, done: (value: T) => void, deduplicate = false) {
    if (operation.current) return;
    if (deduplicate) {
      const key = JSON.stringify([endpoint, data]);
      if (operationId.current?.key !== key) operationId.current = { key, id: crypto.randomUUID() };
      data = { ...data, requestId: operationId.current.id };
    }
    const controller = new AbortController();
    operation.current = controller;
    const generating = endpoint === "/draft";
    setPending(generating ? "generate" : "save");
    setNotice(undefined);
    void roleFetch<T>(context, rolePath(endpoint), { method, body: JSON.stringify(data), signal: controller.signal },
      generating ? 65_000 : undefined).then((value) => {
      if (!controller.signal.aborted) {
        if (deduplicate) operationId.current = undefined;
        done(value);
      }
    }, (error) => {
      if (!controller.signal.aborted) {
        if (generating && error instanceof HistoryError && error.message === "ROLE_MODEL_RESPONSE_INVALID") operationId.current = undefined;
        setNotice({ text: describeRoleError(error, context, onSessionIssue), error: true });
      }
    }).finally(() => {
      if (operation.current === controller) operation.current = undefined;
      if (!controller.signal.aborted) setPending(undefined);
    });
  }

  function saved({ role: value }: { role: RoleDetails }) {
    onChange();
    detail(value.id);
    setNotice({ text: value.status === "deleted" ? "角色已删除。" : value.status === "archived" ? "角色已归档。" : "角色已保存。" });
    role.retry();
  }
  function changeDefault(id: string) {
    mutate<{ defaultRoleRef: string | null }>("/default", "PATCH", { roleRef: (explicitDefault === undefined ? defaultRoleRef : explicitDefault) === id ? null : id }, (value) => {
      setExplicitDefault(value.defaultRoleRef);
      onChange();
      setNotice({ text: value.defaultRoleRef ? "已设为新对话默认角色。" : "已取消默认角色。" });
    });
  }
  function defaultButton(id: string) {
    return <Button variant="outlined" type="button" disabled={Boolean(pending)} onClick={() => changeDefault(id)}>
      {(explicitDefault === undefined ? defaultRoleRef : explicitDefault) === id ? "取消默认" : "设为默认"}
    </Button>;
  }
  function startButton(id: string) {
    return <Button variant="primary"  type="button" disabled={Boolean(pending) || chatBusy} onClick={() => onStart(id)}>
      开始聊天
    </Button>;
  }
  function memoryButton(id: string, name: string) {
    return <Button variant="outlined" type="button" disabled={Boolean(pending)}
      onClick={() => go({ kind: "memory", id, name })}>角色专属记忆</Button>;
  }

  function exportRole(value: RoleDetails) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(roleValues(value), null, 2) + "\n"], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "ds-role.json";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setNotice({ text: "已开始下载角色设定。" });
  }

  function customDetail(value: RoleDetails) {
    const path = "/" + encodeURIComponent(value.id);
    const active = value.status === "active";
    return <>
      <h3 className="role-detail-name">{value.name}</h3>
      <p className="role-muted">{statuses[value.status]} · 第 {value.version} 版 · {roleDate(value.updatedAt)}</p>
      {value.status !== "active" ? <p className="role-muted">
        {value.status === "deleted" ? "该角色的对话仅供查看和导出；历史设定仍可查看。" : "该角色的对话暂为只读。恢复角色后可继续。"}
      </p> : null}
      <div className="role-actions">
        {active ? startButton(value.id) : null}
        {active ? defaultButton(value.id) : null}
        {active ? <Button variant="outlined" type="button" disabled={Boolean(pending)} onClick={() => go({ kind: "editor", id: value.id })}>编辑角色</Button> : null}
        {active ? <Button variant="outlined" type="button" disabled={Boolean(pending)}
          onClick={() => go({ kind: "inherit", id: value.id })}>从历史继承</Button> : null}
        {value.status !== "deleted" ? <Button variant="outlined" type="button" disabled={Boolean(pending)}
          onClick={() => mutate(path + "/copy", "POST", {}, saved, true)}>复制角色</Button> : null}
        {value.status !== "deleted" ? <Button variant="outlined" type="button" disabled={Boolean(pending)}
          onClick={() => mutate(path + (active ? "/archive" : "/restore"), "POST", { revision: value.revision }, saved)}>
          {active ? "归档角色" : "恢复角色"}
        </Button> : null}
      </div>
      <RoleFields values={value} />
      <div className="role-actions">
        <Button variant="outlined" type="button" disabled={Boolean(pending)}
          onClick={() => go({ kind: "conversations", id: value.id })}>关联对话</Button>
        {value.status !== "deleted" ? memoryButton(value.id, value.name) : null}
        <Button variant="outlined" type="button" disabled={Boolean(pending)}
          onClick={() => go({ kind: "versions", id: value.id })}>设定版本</Button>
        <Button variant="outlined" type="button" disabled={Boolean(pending)} onClick={() => exportRole(value)}>导出角色 JSON</Button>
        {value.status !== "deleted" ? <Button variant="dangerOutlined"  type="button" disabled={Boolean(pending)}
          onClick={() => go({ kind: "delete", role: value })}>删除角色</Button> : null}
      </div>
    </>;
  }

  return <dialog ref={dialog} className="role-dialog" aria-labelledby="role-dialog-title" aria-busy={Boolean(pending) || undefined} onCancel={(event) => {
    event.preventDefault();
    if (!pending) onClose();
  }}>
    <div className="role-dialog-header">
      <div>
        {view.kind !== "list" ? <button className="control-button" data-variant="ghost" type="button" disabled={Boolean(pending)} onClick={back}>返回</button> : null}
        <h2 ref={heading} id="role-dialog-title" tabIndex={-1}>{titles[view.kind]}</h2>
      </div>
      <button type="button" className="icon-btn role-close" aria-label="关闭角色管理" disabled={Boolean(pending)} onClick={onClose}>
        <span aria-hidden="true">×</span>
      </button>
    </div>
    <div className="role-dialog-content" key={view.kind}>
      {notice ? <p className={notice.error ? "role-alert" : "role-muted"} key={notice.text}
        data-motion-receipt role={notice.error ? "alert" : "status"}>{notice.text}</p> : null}
      {pending === "generate" ? <p className="role-muted" role="status" data-motion-pending>正在生成角色草稿…</p> : null}
      {chatBusy && view.kind !== "list" ? <p className="role-muted" role="status">当前对话正在生成，结束后可切换对话。</p> : null}
      {view.kind === "list" ? <RoleList read={read} onOpen={detail}
        onNew={() => go({ kind: "create" })} onImport={() => go({ kind: "import" })} onInherit={() => go({ kind: "inherit" })} /> : null}
      {view.kind === "detail" ? builtin ? <>
        <h3 className="role-detail-name">{builtin.name}</h3>
        <p className="role-muted">{builtin.description}</p>
        <div className="role-actions">{startButton(builtin.id)}{defaultButton(builtin.id)}{memoryButton(builtin.id, builtin.name)}</div>
      </> : <Reading resource={role}>{({ role }) => customDetail(role)}</Reading> : null}
      {view.kind === "create" ? <RoleCreator pending={Boolean(pending)} saving={pending === "save"}
        generate={(description, accept) => mutate<{ fields: RoleInput }>("/draft", "POST", { description, confirmed: true },
          ({ fields }) => accept(fields), true)}
        save={values => mutate("", "POST", values, saved, true)} /> : null}
      {view.kind === "editor" ? <Reading resource={role}>{({ role: value }) => value.status === "active"
        ? <RoleEditor initial={value} pending={Boolean(pending)} editing
          save={values => mutate("/" + encodeURIComponent(value.id), "PATCH", { ...values, revision: value.revision }, saved)} />
        : <p className="role-muted">恢复此角色后可编辑设定。</p>}</Reading> : null}
      {view.kind === "inherit" ? <Suspense fallback={<p className="role-muted" role="status">正在打开历史继承…</p>}>
        <RoleInheritance {...read} options={options} initialRoleId={view.id} chatBusy={chatBusy}
          onChange={onChange} onStart={onStart} />
      </Suspense> : null}
      {view.kind === "import" ? <RoleImporter pending={Boolean(pending)} onOpen={detail}
        preview={(text, accept) => mutate("/import/preview", "POST", { text }, accept)}
        confirm={(text) => mutate("/import", "POST", { text, confirmed: true }, saved, true)} /> : null}
      {view.kind === "delete" ? <>
        <p>删除「{view.role.name}」后，将解除账户默认设置。关联对话及已有回复、分支、来源、附件和历史设定继续保留，关联对话转为只读。</p>
        <p className="role-muted">角色删除后无法恢复。仍可从「已删除」查看保留的设定版本。</p>
        <div className="role-actions role-actions-end">
          <Button type="button" variant="outlined" disabled={Boolean(pending)} onClick={back}>取消</Button>
          <Button type="button" variant="dangerOutlined"  disabled={Boolean(pending)}
            onClick={() => mutate("/" + encodeURIComponent(view.role.id), "DELETE", { revision: view.role.revision, confirmed: true }, saved)}>
            确认删除角色
          </Button>
        </div>
      </> : null}
      {view.kind === "conversations" ? <RelatedChats read={read} id={view.id} disabled={chatBusy} open={onOpenChat} /> : null}
      {view.kind === "memory" ? <Suspense fallback={<p className="role-muted" role="status">正在打开角色专属记忆…</p>}>
        <RoleMemoryLibrary {...read} roleRef={view.id} roleName={view.name} sourceDisabled={chatBusy}
          onOpenSource={source => onOpenChat(source.conversationId, source.branchId, source.messageId ?? undefined)} />
      </Suspense> : null}
      {view.kind === "versions" ? <RoleVersions read={read} {...view} onSelect={(version) => go({ kind: "versions", id: view.id, version })} /> : null}
    </div>
  </dialog>;
}
