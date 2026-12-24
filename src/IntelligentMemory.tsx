import { Button } from "./deepseek-ui/Button";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { ContextCompressionSettings } from "../server/contracts/ds-context";
import type { MemoryAutomationSettings } from "../server/contracts/ds-memory-automation";
import {
  isIntelligentMemoryText, type IntelligentMemoryChange, type IntelligentMemoryLayer,
  type IntelligentMemoryOperationType, type IntelligentMemoryProposal, type IntelligentMemorySourceView,
} from "../server/contracts/ds-intelligent-memory";
import { HistoryError } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import {
  decideIntelligentMemory, readIntelligentMemory, saveAutomationSettings, undoIntelligentMemory,
  type IntelligentMemoryOverview, type MemoryAutomationTaskView, type MemoryAutomationModelOption,
} from "./intelligent-memory-api";
import { readCompressionSettings, saveCompressionSettings, type CompressionSettingsView } from "./context-compression-api";
import { displayMemoryTime, MemoryConfirmation, memorySourceHref } from "./MemoryControls";
import { visibleRoleName, type RoleOption } from "./role-api";
import "./intelligent-memory.css";

const layerNames = { profile: "用户画像", role: "角色专属记忆", conversation: "当前会话记忆" };
const layers = Object.keys(layerNames) as IntelligentMemoryLayer[];
const actions: Record<IntelligentMemoryOperationType | "undo", string> = {
  create: "新增记忆", update: "更新记忆", delete: "删除记忆", supersede: "替换有效事实", merge: "合并记忆",
  confirm: "确认记忆", revoke: "撤回授权", change_scope: "更改范围", no_action: "保留原样",
  clarification_required: "待澄清", undo: "撤销变更",
};
const conflicts: Record<IntelligentMemoryProposal["conflict"], string> = {
  new_fact: "新事实", duplicate: "重复事实", correction: "事实纠正", time_change: "事实随时间变化",
  conflict: "与已有记忆冲突",
};
const reasons: Partial<Record<IntelligentMemoryProposal["reason"], string>> = {
  needs_confirmation: "需要你确认", sensitive: "涉及敏感信息", explicit: "你在聊天中提出",
  ambiguous: "存在歧义，请核对来源", duplicate: "已有相同事实", manual_priority: "请核对你此前确认的记忆",
  fiction_scope: "虚构内容仅适用于对应角色或会话", auto_authorized: "按自动记忆授权处理",
  accepted: "经你确认", undone: "由你撤销",
};
const taskStates: Record<MemoryAutomationTaskView["status"], string> = {
  pending: "等待处理", authorization_required: "等待授权", budget_reserved: "等待处理", dispatched: "处理中",
  completed: "已完成", reconciliation_required: "待核对用量", canceled: "已取消", failed: "已失败",
};
const taskNames: Record<string, string> = {
  compress: "压缩较早对话", interpret: "理解记忆操作", extract: "提取记忆", resolve_conflict: "检测冲突", summarize: "整理记忆", merge: "合并记忆",
};
const taskErrors: Record<string, string> = {
  budget_insufficient: "任务暂停", balance_insufficient: "任务暂停", price_unknown: "任务暂停",
  wallet_unavailable: "任务暂停", billing_not_ready: "任务暂停",
  authorization_required: "需要你的授权", model_unavailable: "所选模型不可用", memory_model_unavailable: "所选模型不可用",
  source_unavailable: "来源已不可用", intelligent_memory_source_unavailable: "来源已不可用",
  dispatch_unknown: "状态待确认", usage_unconfirmed: "用量待确认",
};

function messageFor(error: unknown) {
  if (error instanceof HistoryError) {
    if (error.status === 409) return "记忆、来源或设置已发生变化，请重新读取后再操作。";
    if (error.status === 404) return "这项建议或变更已不可用，请重新读取列表。";
    if (error.status === 400) return "请检查记忆内容和设置。";
    if (taskErrors[error.message.toLowerCase()]) return taskErrors[error.message.toLowerCase()] + "。";
  }
  return "暂时无法完成记忆操作。请重新读取状态后再试。";
}

function specificMemoryModels(options: readonly MemoryAutomationModelOption[]) {
  const rank = (provider: string) => provider === "deepseek" ? 0 : provider === "openai" ? 1 : 2;
  return options.filter(model => model.id !== "current").sort((a, b) => rank(a.provider) - rank(b.provider));
}

function SettingsForm({ overview, busy, save }: {
  overview: IntelligentMemoryOverview;
  busy: boolean;
  save: (settings: MemoryAutomationSettings) => void;
}) {
  const [draft, setDraft] = useState(overview.settings);
  const sensitiveLabel = useId();
  const modelLabel = useId();
  const models = specificMemoryModels(overview.models);
  const modelAvailable = draft.modelId === "current" || models.some(model => model.id === draft.modelId);
  const layersSelected = layers.some(layer => draft.layers[layer]);
  const valid = !draft.autoExtract || ((overview.flash || modelAvailable) && layersSelected);

  function change<K extends keyof MemoryAutomationSettings>(field: K, value: MemoryAutomationSettings[K]) {
    setDraft(previous => ({ ...previous, [field]: value }));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (valid) save(draft);
  }

  return <form className="intelligent-settings-form" aria-label="自动记忆设置" onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend className="sr-only">自动记忆规则</legend>
      <label><input type="checkbox" checked={draft.autoExtract} onChange={event => change("autoExtract", event.target.checked)} />
        自动提取记忆</label>
      <label><input type="checkbox" checked={draft.autoUpdate} disabled={!draft.autoExtract}
        onChange={event => change("autoUpdate", event.target.checked)} />
        自动更新已有记忆</label>
      <label><input type="checkbox" checked={draft.confirmNew} onChange={event => change("confirmNew", event.target.checked)} />
        保存新记忆前请我确认</label>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>允许自动处理的范围</legend>
      <div className="intelligent-layers">
        {layers.map(layer => <label key={layer}><input type="checkbox" checked={draft.layers[layer]}
          onChange={event => change("layers", { ...draft.layers, [layer]: event.target.checked })} />{layerNames[layer]}</label>)}
      </div>
    </fieldset>
    <div className="intelligent-fields">
      <label className="account-field"><span id={sensitiveLabel}>敏感信息处理</span>
        <select value={draft.sensitive} disabled={busy} aria-labelledby={sensitiveLabel}
          onChange={event => change("sensitive", event.target.value === "skip" ? "skip" : "require_confirmation")}>
          <option value="require_confirmation">由我确认</option>
          <option value="skip">跳过敏感信息</option>
        </select>
      </label>
      {!overview.flash && (models.length || !modelAvailable) ? <label className="account-field"><span id={modelLabel}>记忆模型</span>
        <select value={draft.modelId} disabled={busy} aria-labelledby={modelLabel} onChange={event => change("modelId", event.target.value)}>
          <option value="current">当前聊天模型</option>
          {!modelAvailable ? <option value={draft.modelId} disabled>原模型已不可用</option> : null}
          {models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
        </select>
      </label> : null}
    </div>
    {overview.flash ? <p className="memory-muted">使用 DeepSeek Flash 整理记忆，按实际用量从钱包实付余额结算。</p>
    : <label className="intelligent-provider-consent"><input type="checkbox" checked={draft.allowCrossProvider} disabled={busy}
      onChange={event => change("allowCrossProvider", event.target.checked)} />
      允许其他模型供应商处理用于整理记忆的聊天片段</label>}
    {draft.autoExtract && !layersSelected ? <p className="memory-muted">请选择至少一个记忆范围。</p> : null}
    <div className="memory-actions">
      <Button type="submit" variant="primary"  disabled={busy || !valid}>保存自动记忆设置</Button>
    </div>
  </form>;
}

function CompressionSettingsForm({ view, models, busy, save }: {
  view: CompressionSettingsView;
  models: readonly MemoryAutomationModelOption[];
  busy: boolean;
  save: (settings: ContextCompressionSettings) => void;
}) {
  const [draft, setDraft] = useState(view.settings);
  const options = specificMemoryModels(models);
  const modelAvailable = draft.modelMode === "current" || options.some(model => model.id === draft.modelId);
  const valid = view.flash || !draft.enabled || !draft.authorized || modelAvailable;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy && valid) {
      save(draft);
    }
  }

  return <form className="intelligent-settings-form" aria-label="上下文压缩设置" onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend className="sr-only">自动压缩规则</legend>
      <label><input type="checkbox" checked={draft.enabled && draft.authorized}
        onChange={event => {
          const authorized = event.target.checked;
          setDraft(value => ({ ...value, authorized, enabled: authorized }));
        }} />自动整理较早的对话内容</label>
      {!view.flash ? <label><input type="checkbox" checked={draft.allowCrossProvider}
        onChange={event => setDraft(value => ({ ...value, allowCrossProvider: event.target.checked }))} />
        允许其他供应商处理压缩所需的对话片段</label> : null}
    </fieldset>
    {view.flash ? <p className="memory-muted">使用 DeepSeek Flash 整理，按实际用量从钱包实付余额结算。</p> : null}
    {!view.flash && (options.length || !modelAvailable) ? <label className="account-field"><span>压缩模型</span>
      <select value={draft.modelMode === "current" ? "current" : draft.modelId ?? ""} disabled={busy}
        onChange={event => {
          const model = event.target.value;
          setDraft(value => ({ ...value, modelMode: model === "current" ? "current" : "specific",
            modelId: model === "current" ? null : model }));
        }}>
        <option value="current">当前聊天模型</option>
        {!modelAvailable ? <option value={draft.modelId ?? ""} disabled>已选模型不可用</option> : null}
        {options.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
      </select>
    </label> : null}
    {!valid ? <p className="memory-muted">请重新选择压缩模型。</p> : null}
    <div className="memory-actions">
      <Button type="submit" variant="primary"
        disabled={busy || !valid}>保存压缩设置</Button>
    </div>
  </form>;
}

function CompressionSettings({ context, models, onSessionIssue }: {
  context: string;
  models: readonly MemoryAutomationModelOption[];
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [loaded, setLoaded] = useState<{ context: string; view: CompressionSettingsView }>();
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const mutation = useRef<AbortController>();
  const data = loaded?.context === context ? loaded.view : undefined;

  useEffect(() => {
    if (!opened) return;
    const controller = new AbortController();
    setLoading(true);
    setFailure("");
    void readCompressionSettings(context, controller.signal).then(view => {
      if (!controller.signal.aborted) setLoaded({ context, view });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof HistoryError && isSessionIssue(error.message)) onSessionIssue(context, error.message);
      else setFailure("暂时无法读取压缩设置，请重试。");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [context, onSessionIssue, opened, reload]);

  useEffect(() => () => mutation.current?.abort(), [context]);

  async function save(settings: ContextCompressionSettings) {
    if (loading || mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      const view = await saveCompressionSettings(context, settings, controller.signal);
      if (controller.signal.aborted) return;
      setLoaded({ context, view });
      setNotice("已保存上下文压缩设置。");
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof HistoryError) {
        if (isSessionIssue(error.message)) onSessionIssue(context, error.message);
        else if (error.message === "MEMORY_MODEL_UNAVAILABLE") setFailure("指定的压缩模型暂不可用，请重新选择。");
        else if (error.status === 409) setFailure("压缩设置已发生变化，请重新读取后再保存。");
        else if (error.status === 400) setFailure("请检查压缩设置。");
        else setFailure("暂时无法保存压缩设置，请重试。");
      } else setFailure("暂时无法保存压缩设置，请重试。");
    } finally {
      mutation.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const available = data?.availability === "ready" && (data.flash || data.settings.modelMode === "current"
    || models.some(model => model.id === data.settings.modelId));
  const status = data?.settings.enabled && data.settings.authorized
    ? available ? "已开启" : "暂停"
    : data ? "已关闭" : "";
  return <details className="intelligent-memory-details" onToggle={event => {
    if (event.currentTarget.open) setOpened(true);
  }}>
    <summary>上下文压缩{status ? <span className="memory-muted">{status}</span> : null}</summary>
    {loading && !data ? <p className="memory-muted" role="status">正在读取压缩设置…</p> : null}
    {failure ? <div className="memory-feedback">
      <p role="alert" className="memory-error">{failure}</p>
      <Button type="button" variant="outlined" disabled={busy || loading}
        onClick={() => { setNotice(""); setReload(value => value + 1); }}>重新读取压缩设置</Button>
    </div> : null}
    {notice ? <p role="status" className="memory-notice">{notice}</p> : null}
    {data ? <CompressionSettingsForm key={`${context}:${data.settings.revision}`} view={data} models={models}
      busy={busy || loading} save={settings => void save(settings)} /> : null}
  </details>;
}

function SourceLink({ source }: { source: Omit<IntelligentMemorySourceView, "content"> }) {
  return <a href={memorySourceHref(source.conversationId, source.messageId, source.branchId)}>
    查看来源消息<span className="sr-only">，{source.title}</span>
  </a>;
}

function ChangeText({ before, after, applied = false }: { before: string | null; after: string | null; applied?: boolean }) {
  if (!before && !after) return null;
  return <dl className="intelligent-change">
    {before ? <div><dt>原记忆</dt><dd>{before}</dd></div> : null}
    {after ? <div><dt>{applied ? "变更后" : "建议内容"}</dt><dd>{after}</dd></div> : null}
  </dl>;
}

function Proposal({ proposal, roles, busy, onAccept, onReject, onEdit }: {
  proposal: IntelligentMemoryProposal;
  roles: readonly RoleOption[];
  busy: boolean;
  onAccept: () => void;
  onReject: () => void;
  onEdit: (content: string) => void;
}) {
  const { operation, source, conflict, reason } = proposal;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(operation.newContent ?? "");
  const editField = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const role = roles.find(option => option.id === source.roleRef);
  const evidence = operation.evidence;
  const description = (operation.layer && layerNames[operation.layer]) || "使用范围待确认";
  const heading = useId();

  function edit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isIntelligentMemoryText(text.trim())) onEdit(text.trim());
  }

  return <article className="memory-entry intelligent-proposal" aria-labelledby={heading}>
    <h4 id={heading}>{actions[operation.type]} · {description}</h4>
    <p className="memory-meta">
      <span>{conflicts[conflict]}</span>
      {reasons[reason] ? <span>{reasons[reason]}</span> : null}
      {operation.nature === "fiction" ? <span>虚构内容</span> : null}
      {role && operation.layer === "role" ? <span>{visibleRoleName(role, roles)}</span> : null}
      {operation.targetLayer && operation.targetLayer !== operation.layer ? <span>移至{layerNames[operation.targetLayer]}</span> : null}
    </p>
    <ChangeText before={operation.oldContent} after={operation.newContent} />
    {evidence ? <p className="intelligent-evidence">依据 <q>{evidence}</q></p> : null}
    <p className="memory-meta">
      {operation.validFrom ? <span>生效于 <time dateTime={operation.validFrom}>{displayMemoryTime(operation.validFrom)}</time></span> : null}
      {operation.validUntil ? <span>有效至 <time dateTime={operation.validUntil}>{displayMemoryTime(operation.validUntil)}</time></span> : null}
      <SourceLink source={source} />
      {proposal.origin === "automatic" ? <span>自动提取</span> : null}
    </p>
    {editing ? <form className="memory-editor" onSubmit={edit} aria-label="修改记忆建议">
      <label className="account-field"><span>修改后的内容</span>
        <textarea ref={editField} rows={3} value={text} onChange={event => setText(event.target.value)}
          aria-invalid={!isIntelligentMemoryText(text.trim()) || undefined} disabled={busy} />
      </label>
      <p className="memory-muted">内容最多 512 字节。</p>
      <div className="memory-actions">
        <Button type="submit" variant="primary"  disabled={busy || !isIntelligentMemoryText(text.trim())}>
          修改并接受</Button>
        <Button type="button" variant="outlined" disabled={busy} onClick={() => {
          setEditing(false);
          requestAnimationFrame(() => editButton.current?.focus());
        }}>取消修改</Button>
      </div>
    </form> : <div className="memory-actions">
      <Button type="button"  variant="primary" disabled={busy} onClick={onAccept}>接受建议</Button>
      {operation.newContent ? <Button type="button" ref={editButton} variant="outlined" disabled={busy} onClick={() => {
        setEditing(true);
        requestAnimationFrame(() => editField.current?.focus());
      }}>修改建议</Button> : null}
      <Button type="button" variant="outlined" disabled={busy} onClick={onReject}>拒绝建议</Button>
    </div>}
  </article>;
}

function Revision({ change, busy, onUndo }: { change: IntelligentMemoryChange; busy: boolean; onUndo: () => void }) {
  return <article className="memory-entry intelligent-proposal">
    <h4>{actions[change.operation]} · {layerNames[change.layer]}</h4>
    <p className="memory-meta"><span>{conflicts[change.conflict]}</span><span>{change.confirmed ? "由你确认" : "按授权处理"}</span>
      {reasons[change.reason] && reasons[change.reason] !== "经你确认" ? <span>{reasons[change.reason]}</span> : null}
      <time dateTime={change.createdAt}>{displayMemoryTime(change.createdAt)}</time></p>
    <ChangeText before={change.oldContent} after={change.newContent} applied />
    {change.source ? <p className="memory-meta"><SourceLink source={change.source} /></p> : null}
    {change.canUndo ? <div className="memory-actions">
      <Button type="button" variant="outlined" disabled={busy} onClick={onUndo}>撤销变更</Button>
    </div> : null}
  </article>;
}

type Decision = { kind: "accept"; proposal: IntelligentMemoryProposal } | { kind: "undo"; change: IntelligentMemoryChange };

export function IntelligentMemory({ context, roles, onSessionIssue, onMemoryChange }: {
  context: string;
  roles: readonly RoleOption[];
  onSessionIssue: (context: string, issue: SessionIssue) => void;
  onMemoryChange: () => void;
}) {
  const [data, setData] = useState<IntelligentMemoryOverview>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState("");
  const [decision, setDecision] = useState<Decision>();
  const mutation = useRef<AbortController | null>(null);
  const heading = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const proposalsHeading = useId();
  const reviewFocus = useRef<HTMLHeadingElement>(null);

  function reload() {
    setFailure("");
    setLoading(true);
    setRefresh(value => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    void readIntelligentMemory(context, controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof HistoryError && error.status === 404) {
        setData(undefined);
        return;
      }
      if (error instanceof HistoryError && isSessionIssue(error.message)) onSessionIssue(context, error.message);
      else setFailure(messageFor(error));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [context, onSessionIssue, refresh]);

  useEffect(() => () => mutation.current?.abort(), [context]);

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (mutation.current || loading) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setFailure("");
    setNotice("");
    try { await action(controller.signal); }
    catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof HistoryError && isSessionIssue(error.message)) onSessionIssue(context, error.message);
      else setFailure(messageFor(error));
    } finally {
      if (mutation.current === controller) {
        mutation.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }

  function save(settings: MemoryAutomationSettings) {
    void perform(async signal => {
      const saved = await saveAutomationSettings(context, settings, signal);
      if (signal.aborted) return;
      setData(previous => previous ? { ...previous, settings: saved } : previous);
      setNotice("已保存自动记忆设置。");
      reload();
    });
  }

  function decide(proposal: IntelligentMemoryProposal, action: "accept" | "reject" | "edit", content?: string) {
    void perform(async signal => {
      const receipt = await decideIntelligentMemory(context, proposal,
        action === "edit" ? { action, content: content ?? "" } : { action }, signal);
      if (signal.aborted) return;
      setData(previous => previous ? { ...previous, proposals: previous.proposals.filter(item => item.id !== proposal.id) } : previous);
      setDecision(undefined);
      if (receipt.status === "applied") onMemoryChange();
      setNotice(receipt.status === "rejected" ? "已拒绝建议。" : "已应用记忆变更。");
      reload();
      requestAnimationFrame(() => (reviewFocus.current ?? headingRef.current)?.focus({ preventScroll: true }));
    });
  }

  function undo(change: IntelligentMemoryChange) {
    void perform(async signal => {
      await undoIntelligentMemory(context, change, signal);
      if (signal.aborted) return;
      setDecision(undefined);
      onMemoryChange();
      setNotice("已撤销记忆变更。");
      reload();
    });
  }

  if (!data && !failure) return null;
  const disabled = loading || busy;
  const proposals = data?.proposals.filter(proposal => proposal.state === "pending") ?? [];
  const automationAvailable = data?.independentAvailable && (data.settings.modelId === "current"
    || data.models.some(option => option.id === data.settings.modelId));
  const model = (id: string) => data?.models.find(option => option.id === id)?.label ?? (id === "current" ? "当前聊天模型" : id);
  return <section className="intelligent-memory" aria-labelledby={heading} aria-busy={disabled}>
    <h2 id={heading} tabIndex={-1} ref={headingRef}>智能记忆</h2>
    {notice ? <p role="status" className="memory-notice">{notice}</p> : null}
    {failure && !decision ? <div className="memory-feedback">
      <p role="alert" className="memory-error">{failure}</p>
      <Button type="button" variant="outlined" disabled={disabled} onClick={reload}>重新读取智能记忆</Button>
    </div> : null}
    {data ? <>
      <details className="intelligent-memory-details">
        <summary>自动记忆设置<span className="memory-muted">{data.settings.autoExtract
          ? automationAvailable ? "已开启" : "暂停"
          : "已关闭"}</span></summary>
        <SettingsForm key={data.settings.revision} overview={data} busy={disabled} save={save} />
      </details>
      <CompressionSettings key={context} context={context} models={data.models} onSessionIssue={onSessionIssue} />
      {proposals.length ? <section className="intelligent-review" aria-labelledby={proposalsHeading}>
        <h3 ref={reviewFocus} id={proposalsHeading} tabIndex={-1}>待确认记忆</h3>
        <ul className="memory-list">{proposals.map(proposal => <li key={proposal.id}>
          <Proposal key={proposal.version} proposal={proposal} roles={roles} busy={disabled} onAccept={() => {
            setFailure("");
            setDecision({ kind: "accept", proposal });
          }} onReject={() => decide(proposal, "reject")} onEdit={content => decide(proposal, "edit", content)} />
        </li>)}</ul>
      </section> : null}
      <details className="intelligent-memory-details">
        <summary>记忆变更记录</summary>
        {data.revisions.length ? <ul className="memory-list">{data.revisions.map(change => <li key={change.id}>
          <Revision change={change} busy={disabled} onUndo={() => { setFailure(""); setDecision({ kind: "undo", change }); }} />
        </li>)}</ul> : <p className="memory-empty">暂无变更。</p>}
      </details>
      <details className="intelligent-memory-details">
        <summary>自动任务状态</summary>
        {data.tasks.length ? <ul className="memory-list">{data.tasks.map(task => <li key={task.id} className="memory-entry">
          <h4>{taskNames[task.kind] ?? "记忆任务"} · {taskStates[task.status]}</h4>
          <p className="memory-meta"><span>{model(task.modelId)}</span>
            {task.errorCode && taskErrors[task.errorCode] ? <span>{taskErrors[task.errorCode]}</span> : null}
            <time dateTime={task.createdAt}>{displayMemoryTime(task.createdAt)}</time></p>
        </li>)}</ul> : <p className="memory-empty">暂无自动任务。</p>}
      </details>
    </> : null}
    {decision ? <MemoryConfirmation title={decision.kind === "undo" ? "撤销这次记忆变更" : actions[decision.proposal.operation.type]}
      description={decision.kind === "undo" ? "系统将核对当前记忆版本和授权后撤销这次变更。"
        : "确认后，DS 将在显示的作用范围内应用这项建议。"}
      content={decision.kind === "accept" ? decision.proposal.operation.newContent ?? decision.proposal.operation.oldContent ?? undefined : undefined}
      action={decision.kind === "undo" ? "确认撤销" : "确认应用"} danger={decision.kind === "accept" && decision.proposal.operation.type === "delete"}
      busy={disabled} error={failure} onClose={() => { setDecision(undefined); setFailure(""); }}
      onConfirm={() => decision.kind === "undo" ? undo(decision.change) : decide(decision.proposal, "accept")} /> : null}
  </section>;
}
