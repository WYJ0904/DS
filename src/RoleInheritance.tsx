import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import {
  inheritanceTextLimit, roleInheritancePath as endpoint, type InheritanceConfirmation, type InheritanceRun,
  type InheritanceSource, type InheritanceSuggestion,
} from "../server/contracts/ds-role-inheritance";
import { isBuiltinRoleRef, roleFieldLimits, type RoleInput } from "../server/contracts/ds-roles";
import { Button } from "./deepseek-ui/Button";
import { HistoryError, historyTargetFragment } from "./chat-history-api";
import { describeRoleError, roleDate, roleFetch, visibleRoleName, type RoleOption, type RoleSessionHandler } from "./role-api";

interface SourcePage {
  sources: InheritanceSource[];
  nextOffset: number | null;
  batched?: boolean;
  limits: { conversations: number; messagesPerConversation: number; inputBytes: number };
}

const statusText: Record<InheritanceRun["status"], string> = {
  ready: "等待分析", queued: "等待分析", running: "正在分析", paused: "已暂停", review: "待确认", failed: "处理失败",
  cancelled: "已取消", confirmed: "已保存", revoked: "已撤回授权", undone: "已撤销",
};
const fieldText: Record<keyof RoleInput, string> = {
  name: "角色名称", description: "简介", personality: "性格", background: "背景",
  languageStyle: "语言风格", behavior: "行为习惯", greeting: "开场白",
};
const natureText: Record<InheritanceSuggestion["nature"], string> = {
  preference: "交流偏好", fact: "过去的自述，需核对", fiction: "虚构或角色扮演",
};
const errorText: Record<string, string> = {
  INHERITANCE_DISABLED: "历史继承暂未开放。",
  INHERITANCE_NOT_FOUND: "这次继承已不可访问。",
  INHERITANCE_SOURCE_UNAVAILABLE: "部分对话已不可用。请重新选择可访问的对话。",
  INHERITANCE_NO_RELEVANT_TEXT: "所选对话没有足够的相关文本。请换一段对话。",
  INHERITANCE_MEMORY_DISABLED: "相关记忆已关闭。可以到记忆设置检查授权。",
  INHERITANCE_ROLE_CHANGED: "角色已更新。请核对最新设定后再继续。",
  INHERITANCE_OFF: "历史继承暂未开放。",
  INHERITANCE_BUDGET: "已达到历史继承的可用处理额度。",
  INHERITANCE_RUN_CONFLICT: "作业状态已更新。请刷新进度。",
  INHERITANCE_EXPIRED: "这次继承的建议已过期。",
  INHERITANCE_CONFIRMATION_REQUIRED: "请检查选中的建议和角色名称。",
  INHERITANCE_UNAVAILABLE: "暂时无法处理历史继承，请稍后重试。",
  ROLE_MODEL_LIMIT: "暂时达到生成次数上限。",
  ROLE_MODEL_UNAVAILABLE: "模型暂时不可用。",
  FREE_MONTHLY_LIMIT: "本月免费用量已用完。",
  WALLET_BALANCE_INSUFFICIENT: "钱包余额不足。充值后会继续分析。",
  WALLET_BUDGET_INSUFFICIENT: "消费预算不足。提高预算后会继续分析。",
  SESSION_INVALID: "后台授权已失效。重新登录后可继续分析。",
  WALLET_AUTHORIZATION_REQUIRED: "钱包暂时无法结算。可以在账户设置里检查准入及预算。",
  ROLE_MODEL_RECONCILIATION_REQUIRED: "有一批费用待核对。已完成的批次和原始对话仍保留。",
  INHERITANCE_RESTART_REQUIRED: "这次分析使用旧版计费规则。请返回选择范围，启动新的分析。",
};
const suggestionGroups = [
  { kind: "roleField", label: "角色设定", help: "决定角色怎么说话、如何回应。已有角色只会补充选中的设定。" },
  { kind: "roleMemory", label: "角色专属记忆", help: "仅供这个角色参考的称呼、习惯和共同经历。" },
  { kind: "profileMemory", label: "用户记忆", help: "账户层面的偏好。新增条目先供继承后的角色参考，可在用户记忆里调整共享。" },
] as const;

function Review({ run, busy, error, confirm, discard, back, more }: {
  run: InheritanceRun;
  busy: boolean;
  error?: string;
  confirm: (value: InheritanceConfirmation) => void;
  discard: () => void;
  back: () => void;
  more: () => void;
}) {
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const chosen = run.suggestions.filter(item => checked[item.id]);
  const needsName = !run.roleId && !chosen.some(item => item.kind === "roleField" && item.field === "name");
  function value(item: InheritanceSuggestion) { return edits[item.id] ?? item.content; }

  function submit(event: FormEvent) {
    event.preventDefault();
    confirm({ suggestions: chosen.map(item => ({ id: item.id, content: value(item).trim() })),
      ...(needsName ? { fields: { name: name.trim() } } : {}) });
  }
  return <form className="role-form" onSubmit={submit}>
    <p>勾选要保存的建议，可先编辑文字。请核对久远、敏感或虚构的内容。</p>
    <p className="role-muted">建议保留至 {roleDate(run.expiresAt)}。</p>
    {suggestionGroups.map(({ kind, label, help }) => {
      const suggestions = run.suggestions.filter(item => item.kind === kind);
      return suggestions.length ? <fieldset className="role-inherit-group" key={kind}>
        <legend>{label}</legend>
        <p className="role-muted">{help}</p>
        {suggestions.map(item => {
          const itemLabel = item.kind === "roleField" ? fieldText[item.field] : natureText[item.nature];
          return <div className="role-inherit-suggestion" key={item.id}>
            <label className="role-inherit-check">
              <input type="checkbox" checked={Boolean(checked[item.id])}
                disabled={busy} onChange={event => setChecked({ ...checked, [item.id]: event.target.checked })} />
              <span>保留{item.kind === "roleField" ? itemLabel : label + "建议"}<small>{value(item)}</small></span>
            </label>
            {checked[item.id] ? <label className="role-form-field">
              <span>编辑{itemLabel}</span>
              <textarea rows={3} disabled={busy} value={value(item)} required
                maxLength={Math.min(inheritanceTextLimit, item.kind === "roleField" ? roleFieldLimits[item.field] ?? Infinity : Infinity)}
                onChange={event => setEdits({ ...edits, [item.id]: event.target.value })} />
            </label> : null}
            <details className="role-disclosure role-inherit-evidence">
              <summary>{item.sensitive ? "敏感内容 · " : ""}{natureText[item.nature]} · 查看来源</summary>
              <p>{item.source.title} · {roleDate(item.source.createdAt)}</p>
              <blockquote>{item.source.excerpt}</blockquote>
              <a href={"/" + historyTargetFragment({ id: item.source.conversationId, branchId: item.source.branchId,
                messageId: item.source.messageId })} target="_blank" rel="noopener noreferrer">打开原始对话（新标签页）</a>
              {item.field && run.baseFields?.[item.field] ? <p>当前设定：{run.baseFields[item.field]}</p> : null}
            </details>
          </div>;
        })}
      </fieldset> : null;
    })}
    {run.nextSuggestionOffset != null ? <Button type="button" variant="outlined" disabled={busy} onClick={more}>
      加载更多建议
    </Button> : null}
    {needsName ? <label className="role-form-field"><span>新角色名称</span>
      <input type="text" value={name} required disabled={busy} maxLength={roleFieldLimits.name}
        onChange={event => setName(event.target.value)} /></label> : null}
    <div className="role-actions role-inherit-review-actions">
      {error ? <p className="role-alert" role="alert">{error}</p> : null}
      <Button type="button" size="m" variant="outlined" disabled={busy} onClick={back}>返回选择</Button>
      <Button type="button" size="m" variant="outlined" disabled={busy} onClick={discard}>撤回授权</Button>
      <Button type="submit" size="m" variant="primary" disabled={busy || chosen.length < 1 || chosen.some(item => !value(item).trim()) || (needsName && !name.trim())}>
        {busy ? "正在处理…" : "确认保存所选建议"}
      </Button>
    </div>
  </form>;
}

export function RoleInheritance({ context, options, initialRoleId, chatBusy, onSessionIssue, onChange, onStart }: {
  context: string;
  options: readonly RoleOption[];
  initialRoleId?: string;
  chatBusy: boolean;
  onSessionIssue: RoleSessionHandler;
  onChange: () => void;
  onStart: (id: string) => void;
}) {
  const [sources, setSources] = useState<SourcePage>();
  const [runs, setRuns] = useState<InheritanceRun[]>([]);
  const [run, setRun] = useState<InheritanceRun>();
  const [roleId, setRoleId] = useState(initialRoleId ?? "");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectAll, setSelectAll] = useState(false);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [loadingPage, setLoadingPage] = useState(false);
  const [working, setWorking] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [undoPrompt, setUndoPrompt] = useState(false);
  const read = useRef<AbortController>();
  const write = useRef<AbortController>();
  const analysis = useRef<AbortController>();
  const stage = useRef<HTMLHeadingElement>(null);
  const startKey = useRef<string>();
  const custom = options.filter(role => !isBuiltinRoleRef(role.id));

  function message(failure: unknown) {
    if (failure instanceof HistoryError && errorText[failure.message]) return errorText[failure.message];
    return describeRoleError(failure, context, onSessionIssue);
  }

  useEffect(() => {
    const controller = new AbortController();
    read.current = controller;
    void Promise.all([
      roleFetch<SourcePage>(context, endpoint + "/sources", { signal: controller.signal }),
      roleFetch<{ runs: InheritanceRun[] }>(context, endpoint, { signal: controller.signal }),
    ]).then(([page, previous]) => {
      if (!controller.signal.aborted) {
        setSources(page);
        setRuns(previous.runs);
      }
    }, (error: unknown) => {
      if (!controller.signal.aborted) {
        setError(error instanceof HistoryError && errorText[error.message] ? errorText[error.message]
          : describeRoleError(error, context, onSessionIssue));
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => {
      read.current?.abort();
      write.current?.abort();
      analysis.current?.abort();
    };
  }, [context, onSessionIssue, reload]);

  function record(next: InheritanceRun) {
    setRun(next);
    setRuns(previous => [next, ...previous.filter(item => item.id !== next.id)]);
  }

  const pendingStatus = (value: InheritanceRun["status"] | undefined) => value === "queued" || value === "running" || value === "paused";
  const runningId = !analyzing && !working && pendingStatus(run?.status) ? run?.id : undefined;
  useEffect(() => {
    if (!runningId) return;
    const controller = new AbortController();
    async function poll() {
      try {
        const { run: next } = await roleFetch<{ run: InheritanceRun }>(context, endpoint + "/" + runningId, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setRun(next);
          setRuns(previous => [next, ...previous.filter(item => item.id !== next.id)]);
          if (pendingStatus(next.status)) timer = window.setTimeout(poll, next.status === "paused" ? 10_000 : 3_000);
        }
      } catch (failure) {
        if (!controller.signal.aborted) setError(describeRoleError(failure, context, onSessionIssue));
      }
    }
    let timer = window.setTimeout(poll, 1800);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [context, runningId, onSessionIssue]);

  useLayoutEffect(() => {
    if (run?.status === "review" || run?.status === "confirmed") stage.current?.focus();
  }, [run?.id, run?.status]);

  async function moreSources(offset: number) {
    if (loadingPage) return;
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    setLoadingPage(true);
    setError(undefined);
    try {
      const page = await roleFetch<SourcePage>(context, endpoint + "/sources?offset=" + offset, { signal: controller.signal });
      if (!controller.signal.aborted) setSources(previous => ({ ...page, sources: [...(previous?.sources ?? []), ...page.sources] }));
    } catch (failure) {
      if (!controller.signal.aborted) setError(message(failure));
    } finally {
      if (!controller.signal.aborted) setLoadingPage(false);
    }
  }

  async function analyze(id: string) {
    if (analysis.current) return;
    const controller = new AbortController();
    analysis.current = controller;
    setAnalyzing(true);
    setError(undefined);
    try {
      const { run: next } = await roleFetch<{ run: InheritanceRun }>(context, endpoint + "/" + id + "/analyze",
        { method: "POST", body: "{}", signal: controller.signal }, 65_000);
      if (!controller.signal.aborted) record(next);
    } catch (failure) {
      if (!controller.signal.aborted) setError(message(failure));
    } finally {
      if (analysis.current === controller) {
        analysis.current = undefined;
        if (!controller.signal.aborted) setAnalyzing(false);
      }
    }
  }

  async function action(path: string, body?: object, done?: (next: InheritanceRun) => void) {
    if (write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setError(undefined);
    setWorking(true);
    try {
      const { run: next } = await roleFetch<{ run: InheritanceRun }>(context, endpoint + path, {
        signal: controller.signal, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      if (!controller.signal.aborted) {
        record(next);
        done?.(next);
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(message(failure));
    } finally {
      if (write.current === controller) {
        write.current = undefined;
        if (!controller.signal.aborted) setWorking(false);
      }
    }
  }

  function select(id: string, checked: boolean) {
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    setSelected(next);
    setConsent(false);
    startKey.current = undefined;
  }

  async function moreSuggestions(run: InheritanceRun) {
    if (run.nextSuggestionOffset == null || write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setWorking(true);
    setError(undefined);
    try {
      const { run: next } = await roleFetch<{ run: InheritanceRun }>(context,
        endpoint + "/" + run.id + "?offset=" + run.nextSuggestionOffset, { signal: controller.signal });
      if (!controller.signal.aborted) record(next.status === "review"
        ? { ...next, suggestions: [...run.suggestions, ...next.suggestions] } : next);
    } catch (failure) {
      if (!controller.signal.aborted) setError(message(failure));
    } finally {
      if (write.current === controller) {
        write.current = undefined;
        if (!controller.signal.aborted) setWorking(false);
      }
    }
  }

  function stop(run: InheritanceRun, operation: "cancel" | "revoke") {
    void action("/" + run.id + "/" + operation, {}, () => {
      analysis.current?.abort();
      analysis.current = undefined;
      setAnalyzing(false);
    });
  }

  function back() {
    setRun(undefined);
    setConsent(false);
    setError(undefined);
  }

  if (loading) return <p className="role-muted" role="status">正在读取已导入的对话…</p>;
  const status = analyzing ? "running" : run?.status;
  const active = status && ["ready", "queued", "running", "paused", "review", "failed"].includes(status);
  const reviewing = status === "review" && Boolean(run?.suggestions.length);
  const readySources = sources && sources.sources.length > 0;
  return <>
    {error && !reviewing ? <p className="role-alert" role="alert">{error}</p> : null}
    {!sources ? <div className="role-actions"><Button variant="outlined" type="button" onClick={() => {
      setError(undefined);
      setLoading(true);
      setReload(value => value + 1);
    }}>重新读取对话</Button></div> : null}
    {!run && sources ? <>
      <p>选择已导入的对话，提取值得延续的角色设定和交流习惯。</p>
      {readySources ? <form className="role-form" onSubmit={event => {
        event.preventDefault();
        if (working || (sources.batched ? !selectAll && !selected.size : !consent || !selected.size)) return;
        const selection = selectAll ? { all: true } : { conversationIds: [...selected] };
        const request = sources.batched ? { requestId: startKey.current ??= crypto.randomUUID() } : { consent: true };
        void action("", { ...selection, ...request, roleId: roleId || null }, next => {
          if (next.status === "ready" && next.canAnalyze) void analyze(next.id);
        });
      }}>
        <fieldset className="role-inherit-group" aria-describedby="role-inherit-range">
          <legend>选择对话</legend>
          {sources.batched ? <label className="role-inherit-check"><input type="checkbox" checked={selectAll} disabled={working}
            onChange={event => { setSelectAll(event.target.checked); startKey.current = undefined; }} />
            <span>全部可继承的对话</span></label> : null}
          <p id="role-inherit-range" className="role-muted" role="status">{selectAll ? "已选全部可继承的对话"
            : "已选 " + selected.size + " 个" + (sources.batched ? "" : "，最多 " + sources.limits.conversations + " 个")}</p>
          {!selectAll ? <ul className="role-inherit-sources">
            {sources.sources.map(source => <li key={source.conversationId}><label className="role-inherit-check">
              <input type="checkbox" checked={selected.has(source.conversationId)}
                disabled={working || (!sources.batched && selected.size >= sources.limits.conversations && !selected.has(source.conversationId))}
                onChange={event => select(source.conversationId, event.target.checked)} />
              <span>{source.title || "未命名对话"}<small>{roleDate(source.updatedAt)}</small></span>
            </label></li>)}
          </ul> : null}
          {!selectAll && sources.nextOffset !== null ? <Button type="button" variant="outlined" disabled={loadingPage || working}
            onClick={() => { if (sources.nextOffset !== null) void moreSources(sources.nextOffset); }}>
            {loadingPage ? "正在读取…" : "显示更多对话"}
          </Button> : null}
        </fieldset>
        <label className="role-form-field">
          <span>继承到</span>
          <select value={roleId} disabled={working} onChange={event => {
            setRoleId(event.target.value); setConsent(false); startKey.current = undefined;
          }}>
            <option value="">创建新角色</option>
            {custom.map(role => <option key={role.id} value={role.id}>{visibleRoleName(role, custom)}</option>)}
          </select>
        </label>
        <p id="role-inherit-disclosure" className="role-muted">{sources.batched
          ? "从较早的对话开始分批分析。DeepSeek Flash 使用所选对话文字，按实际用量从钱包实付余额结算。"
          : `最多分析当前分支最近 ${sources.limits.messagesPerConversation} 轮已导入问答，使用可用免费用量。`}
          {" "}附件不发送。建议经确认后保存。</p>
        {!sources.batched ? <label className="role-inherit-check">
          <input type="checkbox" checked={consent} disabled={working || !selected.size} aria-describedby="role-inherit-disclosure"
            onChange={event => setConsent(event.target.checked)} />
          <span>我同意发送所选对话中的相关文字，用于生成继承建议。</span>
        </label> : null}
        <div className="role-actions role-actions-end"><Button type="submit" variant="primary"
          disabled={(sources.batched ? !selectAll && !selected.size : !consent || !selected.size)
            || working || Boolean(roleId && !custom.some(role => role.id === roleId))}>
          {working ? "正在准备…" : sources.batched ? "开始分析" : "生成继承建议"}
        </Button></div>
      </form> : <p className="role-muted">暂无可继承的 DeepSeek 对话。可到聊天管理导入对话。</p>}
    </> : null}
    {!run && runs.length ? <details className="role-disclosure">
      <summary>以往的继承记录</summary>
      <ul className="role-list">{runs.map(previous => <li key={previous.id}>
        <button type="button" className="role-link-row" disabled={working} onClick={() => { void action("/" + previous.id); }}>
          <span>{previous.sources[0]?.title || "DeepSeek 对话"}</span>
          <small>{statusText[previous.status]} · {roleDate(previous.updatedAt)}</small>
        </button>
      </li>)}</ul>
    </details> : null}
    {run && status ? <>
      <section aria-labelledby="role-inherit-stage">
        <h3 id="role-inherit-stage" ref={stage} tabIndex={-1}>{status === "review" ? "确认继承建议" : statusText[status]}</h3>
        {status === "review" ? <p className="role-muted">{run.roleId
          ? "补充角色 · " + (run.baseFields?.name ?? custom.find(role => role.id === run.roleId)?.name ?? "所选角色")
          : "创建新角色"}</p> : null}
        {status === "review" && !reviewing ? <p role="status">没有找到可保存的建议。可以换一段对话再试。</p> : null}
        {status === "queued" || status === "running" ? <p role="status">可以稍后从继承记录查看进度。</p> : null}
        {run.progress ? <>
          {run.progress.sources > 0 ? <progress className="role-inherit-progress" aria-hidden="true"
            max={run.progress.sources} value={run.progress.processedSources} /> : null}
          <p className="role-muted" role="status" key={status + ":" + run.progress.batches} data-motion-receipt>
            已完成 {run.progress.processedSources}/{run.progress.sources} 条分支，已分析 {run.progress.batches} 批。实扣
            {" "}{new Intl.NumberFormat("zh-HK", { style: "currency", currency: "CNY", maximumFractionDigits: 6 })
              .format(Number(run.progress.chargedMicros) / 1_000_000)}
          </p>
        </> : null}
        {status === "paused" ? <p role="status">{(run.error && errorText[run.error]) || "分析会在条件满足后继续。"}</p> : null}
        {status === "failed" ? <p className="role-alert" role="alert">{(run.error && errorText[run.error]) || "本次分析未生成可保存的建议。"}</p> : null}
        {status === "confirmed" ? <p role="status" data-motion-receipt>所选建议已保存。你可以用这个角色开始新对话。</p> : null}
        {status === "cancelled" || status === "revoked" ? <p role="status">这次继承已停止。原始对话仍保留在历史中。</p> : null}
        {status === "undone" ? <p role="status">已撤销仍可撤销的变更，保留后续主动编辑和原始对话。</p> : null}
      </section>
      {reviewing ? <Review key={run.id} run={run} busy={working} error={error} discard={() => stop(run, "revoke")} back={back}
        more={() => { void moreSuggestions(run); }}
        confirm={value => { void action("/" + run.id + "/confirm", value, onChange); }} /> : null}
      {undoPrompt ? <p>撤销这次继承保存的变更，保留原始对话和之后的主动编辑。</p> : null}
      {!reviewing ? <div className="role-actions">
        {run.resultRoleId && status === "confirmed" ? <Button type="button" variant="primary" disabled={working || chatBusy}
          onClick={() => { if (run.resultRoleId) onStart(run.resultRoleId); }}>用此角色开始聊天</Button> : null}
        {run.canAnalyze && !analyzing && (status === "ready" || status === "failed" || status === "paused") ? <Button type="button"
          variant="primary" disabled={working} onClick={() => { void analyze(run.id); }}>{status === "failed" ? "重试分析" : "继续分析"}</Button> : null}
        {status === "running" && !analyzing ? <Button type="button" variant="outlined" disabled={working}
          onClick={() => { void action("/" + run.id); }}>刷新进度</Button> : null}
        {status === "running" || status === "ready" || status === "queued" || status === "paused" ? <Button type="button" variant="outlined"
          disabled={working} onClick={() => stop(run, "cancel")}>取消分析</Button> : null}
        {active ? <Button type="button" variant="outlined"
          disabled={working} onClick={() => stop(run, "revoke")}>{status === "review" ? "丢弃建议并撤回授权" : "撤回授权"}</Button> : null}
        {status === "confirmed" && !undoPrompt ? <Button type="button" variant="outlined"
          disabled={working} onClick={() => setUndoPrompt(true)}>撤销本次继承</Button> : null}
        {undoPrompt ? <><Button type="button" variant="dangerOutlined" disabled={working}
          onClick={() => { void action("/" + run.id + "/undo", {}, () => { setUndoPrompt(false); onChange(); }); }}>确认撤销</Button>
          <Button type="button" variant="outlined" disabled={working} onClick={() => setUndoPrompt(false)}>保留变更</Button></> : null}
        {!analyzing && !undoPrompt ? <Button type="button" variant="outlined" disabled={working}
          onClick={back}>返回选择</Button> : null}
      </div> : null}
    </> : null}
  </>;
}
