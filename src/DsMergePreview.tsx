import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import type { MergePreviewStatus } from "../server/contracts/ds-merge-preview";

const fieldTitles: Record<string, string> = {
  profile: "账户资料与注册状态", registration: "注册状态", aerisProfile: "Aeris 账户资料", dsProfile: "DS 账户资料",
  dsEmail: "DS 已验证邮箱", aerisEmail: "Aeris 已验证安全邮箱", ownership: "独立所有权证明",
  membership: "会员权益", aerisMembership: "Aeris 会员权益", dsMembership: "DS 会员权益",
  usage: "历史使用记录", history: "历史使用记录", configuration: "配置", preferences: "配置",
  chat: "聊天归属", memory: "记忆归属", chatAndMemory: "聊天与记忆归属",
  freeQuestions: "免费提问已用次数", freeTokens: "免费 Token 已用量",
  paidCredits: "实付充值点数", giftedCredits: "赠送点数", refundableAmount: "未消费及可退款实付款",
  age: "18+ 自我声明", terms: "DS 条款确认", ageAndTerms: "年龄声明与条款确认",
  role: "管理员权限", finance: "Aeris 私人财务", financeConflicts: "财务去重及冲突", conflict: "冲突提示",
};

const outcomeLabels: Record<string, string> = {
  VERIFIED: "已核验",
  NOT_AVAILABLE: "暂无可用数据",
  NEEDS_REVIEW: "待核验",
  UNAUTHORIZED: "当前未授权",
};

const riskLabels: Record<string, string> = {
  PRIVILEGED_ACCOUNT_REVIEW: "涉及特权账户。需先核验权限继任安排。",
  AERIS_FINANCE_NOT_VERIFIED: "Aeris 私人财务的跨账户读取、交易去重和冲突仍待核验。",
  CONFIGURATION_VERSION_NOT_AVAILABLE: "服务端配置版本目前不可用。计划记录所选配置来源。",
};

const roleLabels: Record<string, string> = { user: "普通账户", admin: "管理员", super_admin: "超级管理员" };
const planLabels: Record<string, string> = {
  DRAFT: "已生成预览",
  ACKNOWLEDGED: "已提交预览确认书",
  CONFIRMED: "预览计划已确认",
  CANCELLED: "预览计划已取消",
  REVOKED: "预览确认已撤销",
  EXPIRED: "预览计划已过期",
  NEEDS_REAUTHENTICATION: "需要重新认证并生成预览",
};

const errors: Record<string, string> = {
  SESSION_INVALID: "会话已失效，请重新登录。",
  AUTHENTICATION_REQUIRED: "请先登录 DS。",
  INVALID_REQUEST: "请检查选择和表单。",
  MERGE_PREVIEW_CONTEXT_CHANGED: "当前登录已改变，请重新打开账户中心。",
  MERGE_PREVIEW_CHANGED: "预览状态已变化或证明已失效，请刷新。",
  MERGE_PREVIEW_PRIVILEGED_ACCOUNT: "当前账户权限风险阻断二次确认。",
  MERGE_PREVIEW_SOURCE_UNAVAILABLE: "一个或多个来源需要重新核验。",
  MERGE_PREVIEW_RATE_LIMITED: "生成计划过于频繁，请稍后重试。",
};

type Operation = "status" | "create" | "acknowledge" | "confirm" | "cancel" | "revoke";

function Deadline({ at }: { at: number }) {
  const date = new Date(at * 1000);
  return <time dateTime={date.toISOString()}>{date.toLocaleString("zh-CN")}</time>;
}

async function request(operation: Operation, signal: AbortSignal, input?: Record<string, unknown>, context?: string) {
  const response = await fetch("/api/ds-merge-preview/" + operation, {
    method: input ? "POST" : "GET",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    headers: {
      "X-DS-CSRF": "1",
      ...(input ? { "Content-Type": "application/json", "X-DS-Merge-Context": context ?? "" } : {}),
    },
    body: input ? JSON.stringify(input) : undefined,
  });
  if (response.status === 204) return null;
  const data = await response.json() as MergePreviewStatus & { error?: string };
  if (!response.ok) throw new Error(data.error ?? "MERGE_PREVIEW_UNAVAILABLE");
  return data;
}

function PreviewPanel({ userId }: { userId: string }) {
  const [state, setState] = useState<MergePreviewStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sources, setSources] = useState<string[]>([]);
  const [keep, setKeep] = useState("current");
  const [config, setConfig] = useState("current");
  const active = useRef<AbortController | null>(null);

  const run = useCallback(async (operation: Operation = "status", input?: Record<string, unknown>, context?: string) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    function accept(data: MergePreviewStatus | null) {
      if (controller.signal.aborted) return;
      if (!data || data.userId !== userId) throw new Error("MERGE_PREVIEW_CONTEXT_CHANGED");
      setState(data);
    }
    try {
      const result = await request(operation, controller.signal, input, context);
      accept(result ?? await request("status", controller.signal));
      if (controller.signal.aborted) return;
      setError("");
      if ((operation === "cancel" || operation === "revoke") && result && result.candidates.length === 0) {
        try {
          accept(await request("status", controller.signal));
        } catch {
          // The local cancellation or revocation already succeeded.
        }
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      const message = failure instanceof Error ? failure.message : "";
      setError(errors[message] ?? "暂时无法读取或更新预览。请稍后刷新。");
      if (operation !== "status" && !["SESSION_INVALID", "AUTHENTICATION_REQUIRED", "MERGE_PREVIEW_CONTEXT_CHANGED"].includes(message)) {
        try {
          accept(await request("status", controller.signal));
        } catch {
          if (!controller.signal.aborted) setState(null);
        }
      } else {
        setState(null);
      }
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [userId]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "hidden") void run();
    };
    refresh();
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, 30000);
    return () => {
      active.current?.abort();
      active.current = null;
      window.clearInterval(timer);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [run]);

  useEffect(() => {
    const expiry = Math.min(...(state?.candidates ?? []).flatMap(account => account.proofExpiresAt === null ? [] : [account.proofExpiresAt]));
    if (!Number.isFinite(expiry) || expiry * 1000 <= Date.now()) return;
    const timer = window.setTimeout(() => void run(), expiry * 1000 - Date.now());
    return () => window.clearTimeout(timer);
  }, [run, state]);

  const accounts = (state?.candidates ?? []).filter(account => account.current
    || (account.proofExpiresAt !== null && account.proofExpiresAt > Date.now() / 1000));
  const plan = state?.plan;
  const usableSources = accounts.filter(account => !account.current);
  const selected = sources.filter(key => usableSources.some(account => account.key === key));
  const choices = accounts.filter(account => account.current || selected.includes(account.key));
  const keepKey = choices.some(account => account.key === keep) ? keep : "current";
  const configKey = choices.some(account => account.key === config) ? config : "current";
  const editable = !plan || ["CANCELLED", "REVOKED", "EXPIRED", "NEEDS_REAUTHENTICATION"].includes(plan.state);

  function change(op: Operation, data: Record<string, unknown>) {
    if (state && !busy) void run(op, data, state.context);
  }

  function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (selected.length) change("create", { sourceAccountKeys: selected, keepAccountKey: keepKey, configAccountKey: configKey });
  }

  function name(key: string) {
    return accounts.find(account => account.key === key)?.username ?? "需重新核验的账户";
  }

  return <div className="account-settings ds-ownership-panel" aria-busy={busy}>
    <p>核对已证明的账户，选择保留账户和配置来源。预览与确认书只保存计划。</p>
    {!state && busy && <p role="status">正在重新核验账户和证明…</p>}
    {error && <p role="alert">{error}</p>}
    {state && <p>
      {state.reauthenticationRequired || !usableSources.length ? "当前存在需要重新核验的来源，或没有可选来源。" : "列表只含当前会话中仍有有效证明的来源。"}
      密码找回复核未结束的来源暂不可选，可在“密码找回后的账户复核”查看。
    </p>}

    {accounts.length > 0 && <section aria-label="已核验账户">
      {accounts.map(account => <details className="ds-merge-account" key={account.key}>
        <summary>{account.current ? "当前 DS 账户" : "已确权来源"} · <bdi>{account.username}</bdi> · {roleLabels[account.role] ?? "角色待核验"}</summary>
        {account.proofExpiresAt !== null && <p>证明有效至 <Deadline at={account.proofExpiresAt} />。</p>}
        {account.role !== "user" && <p role="status">涉及管理员权限。未经继任核验，二次确认保持阻断。</p>}
        <dl className="ds-merge-fields">
          {account.fields.map(field => <div key={field.key}>
            <dt>{fieldTitles[field.key] ?? field.key}</dt>
            <dd>
              <span>{field.value ?? outcomeLabels[field.state] ?? "待核验"}</span>
              {field.value && <span className="ds-merge-source"> · {outcomeLabels[field.state]}</span>}
              <small className="ds-merge-source">权威来源 {field.authority}</small>
            </dd>
          </div>)}
        </dl>
      </details>)}
    </section>}

    {state && editable && usableSources.length > 0 && <form className="account-form" onSubmit={generate}>
      <fieldset className="ds-merge-selection" disabled={busy}>
        <legend>选择纳入预览的来源账户</legend>
        {usableSources.map(account => <label key={account.key}>
          <input type="checkbox" checked={selected.includes(account.key)}
            onChange={event => {
              const checked = event.currentTarget.checked;
              setSources(previous => checked ? [...previous, account.key] : previous.filter(key => key !== account.key));
            }} /> <bdi>{account.username}</bdi>
        </label>)}
      </fieldset>
      <div className="account-field">
        <label htmlFor="ds-merge-keep">保留账户</label>
        <select id="ds-merge-keep" value={keepKey} disabled={busy} onChange={event => setKeep(event.currentTarget.value)}>
          {choices.map(account => <option key={account.key} value={account.key}>{account.username}</option>)}
        </select>
      </div>
      <div className="account-field">
        <label htmlFor="ds-merge-config">配置来源</label>
        <select id="ds-merge-config" value={configKey} disabled={busy} onChange={event => setConfig(event.currentTarget.value)}>
          {choices.map(account => <option key={account.key} value={account.key}>{account.username}</option>)}
        </select>
      </div>
      <Button type="submit" disabled={busy || selected.length === 0}>生成合户预览</Button>
    </form>}

    {plan && <section aria-labelledby="ds-merge-plan-title">
      <h4 id="ds-merge-plan-title">我的预览计划</h4>
      <p role="status">{planLabels[plan.state] ?? "计划状态待核验"}</p>
      {!editable && <>
        <p>保留账户 <strong><bdi>{name(plan.keepAccountKey)}</bdi></strong></p>
        <p>配置来源 <strong><bdi>{name(plan.configAccountKey)}</bdi></strong></p>
        <p>计划有效至 <Deadline at={plan.expiresAt} />。</p>
      </>}
      {plan.risks && plan.risks.length > 0 && <ul>{plan.risks.map(risk => <li key={risk}>{riskLabels[risk] ?? "需要人工核验。"}</li>)}</ul>}
      {plan.confirmationBlocked && <p>当前账户权限或证据状态需要进一步核验，二次确认暂不可用。</p>}
      {plan.state === "DRAFT" && <form className="account-form" key={plan.id} onSubmit={event => {
        event.preventDefault();
        change("acknowledge", { id: plan.id, snapshotVersion: plan.snapshotVersion, statementVersion: plan.statementVersion, accepted: true });
      }}>
        <p>{plan.statement}</p>
        <label><input name="accepted" type="checkbox" required disabled={busy} /> 我已阅读预览确认书，理解本次只保存计划。</label>
        <Button type="submit" disabled={busy}>提交确认书</Button>
      </form>}
      {plan.state === "ACKNOWLEDGED" && <Button variant="outlined" type="button" disabled={busy || plan.confirmationBlocked}
        onClick={() => change("confirm", { id: plan.id, snapshotVersion: plan.snapshotVersion, confirmed: true })}>二次确认预览</Button>}
      {["DRAFT", "ACKNOWLEDGED", "NEEDS_REAUTHENTICATION"].includes(plan.state) && <Button variant="outlined" type="button" disabled={busy}
        onClick={() => change("cancel", { id: plan.id })}>取消计划</Button>}
      {plan.state === "CONFIRMED" && <Button variant="outlined" type="button" disabled={busy}
        onClick={() => change("revoke", { id: plan.id })}>撤销确认</Button>}
    </section>}
    <Button variant="outlined" type="button" disabled={busy} onClick={() => void run()}>刷新合户预览</Button>
  </div>;
}

export function DsMergePreview({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  return <details id="ds-merge-preview" className="ds-ownership-settings" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>合户账户选择与预览</summary>
    {open && <PreviewPanel userId={userId} />}
  </details>;
}
