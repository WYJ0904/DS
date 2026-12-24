import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import type { ManagedModel } from "../server/contracts/ds-models";
import { errorMessages } from "./chat-session";

interface Limits {
  monthlyBudgetMicros: number;
  dailyBudgetMicros: number;
  requestLimitMicros: number;
  maxConcurrent: number;
}
interface Period extends Limits {
  id: string;
  revision: number;
  organizationId: string;
  projectId: string;
  startsAt: number;
  endsAt: number;
  grantedMicros: number;
  confirmedUpstreamUsageMicros: number;
  balanceVerifiedAt: number | null;
  localCommittedMicros: number;
  unknownMicros: number;
  estimatedRemainingMicros: number;
  enabled: boolean;
  status: "disabled" | "expired" | "pending" | "unverified" | "active";
}
interface Price {
  externalModelId: string;
  version: string;
  sourceUrl: string;
  verifiedAt: number;
  inputMicrosPerMillion: number;
  cachedInputMicrosPerMillion: number | null;
  cacheWriteMicrosPerMillion: number | null;
  outputMicrosPerMillion: number;
}
interface Usage {
  requestId: string;
  externalModelId: string;
  priceVersion: string;
  state: string;
  startedAt: number;
  reservedMicros: number;
  settledMicros: number | null;
  unknownMicros: number;
  upstreamRequestId: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
}
interface BudgetRegistry {
  usage: Usage[];
  defaults: Limits;
  periods: Period[];
  prices: Price[];
}
type Save = (body: Record<string, unknown>) => Promise<void>;
const endpoint = "/api/admin/models/openai/budget";
const periodLabels = { disabled: "已停用", expired: "已到期", pending: "待开始", unverified: "待核验", active: "已启用" };
const usageLabels: Record<string, string> = { reserved: "已预留", dispatched: "已派发", unknown: "待核销", settled: "已结算", released: "已释放" };
const message = {
  OPENAI_PRICE_NOT_PUBLISHED: "价格版本未保存。请核对官方价格、模型和版本号。",
  OPENAI_BUDGET_UNAVAILABLE: "暂时无法读取 OpenAI 额度账本。",
  OPENAI_BUDGET_CHANGED: "额度周期已变更或重叠。请刷新并核对当前周期。",
  INVALID_REQUEST: "请核对金额、日期、项目及确认选项。",
  ADMIN_REQUIRED: "当前账户没有管理权限。",
  ADMIN_CONTEXT_CHANGED: "当前账户已切换，请刷新后台。",
  ...Object.fromEntries(Object.entries(errorMessages).filter(([code]) => code.startsWith("OPENAI_") && code !== "OPENAI_BUDGET_CHANGED")),
} as Record<string, string>;

const formatter = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6,
});
const usd = (micros: number) => formatter.format(micros / 1_000_000);
const dateLabel = (seconds: number | null) => seconds === null ? "待核验" : new Date(seconds * 1000).toLocaleString();
function dateField(seconds?: number | null) {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}

function amount(data: FormData, name: string) {
  const raw = String(data.get(name) ?? "").trim();
  if (!/^\d{1,8}(?:\.\d{1,6})?$/u.test(raw)) throw new Error(message.INVALID_REQUEST);
  const [dollars, decimals = ""] = raw.split(".");
  return Number(BigInt(dollars) * 1_000_000n + BigInt(decimals.padEnd(6, "0")));
}

function time(data: FormData, key: string) {
  const raw = String(data.get(key) ?? "");
  return raw ? Math.floor(new Date(raw).getTime() / 1000) : null;
}

function MoneyField({ name, label, micros }: { name: string; label: string; micros?: number }) {
  return <label className="account-field">{label}
    <input name={name} inputMode="decimal" maxLength={16} required
      defaultValue={micros === undefined ? "" : String(micros / 1_000_000)} />
  </label>;
}

type GrantScope = { organization: string; project: string };
type GrantConfirmationPeriod = GrantScope & {
  id: string;
  revision: number;
  startsAt: number;
  endsAt: number;
  grantMicros: number | null;
  confirmedUpstreamUsageMicros: number | null;
};

export function OpenAiGrantConfirmation({ scope, period, busy, save, showProject = false }: {
  scope: GrantScope;
  period?: GrantConfirmationPeriod;
  busy: boolean;
  save: (body: Record<string, unknown>) => Promise<boolean>;
  showProject?: boolean;
}) {
  const [error, setError] = useState("");
  const hongKongTime = (form: FormData, key: string) =>
    Date.parse(String(form.get(key) ?? "") + "+08:00") / 1000;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const element = event.currentTarget;
    const form = new FormData(element);
    try {
      const startsAt = period?.startsAt ?? hongKongTime(form, "startsAt");
      const endsAt = period?.endsAt ?? hongKongTime(form, "endsAt");
      const verifiedAt = hongKongTime(form, "verifiedAt");
      if (![startsAt, endsAt, verifiedAt].every(Number.isSafeInteger) || endsAt <= startsAt
        || verifiedAt < startsAt || verifiedAt >= endsAt || verifiedAt > Date.now() / 1000) throw new Error(message.INVALID_REQUEST);
      void save({
        action: "confirm_openai_grant", organization: scope.organization, project: scope.project,
        ...(period ? { id: period.id, revision: period.revision } : {}),
        startsAt, endsAt, verifiedAt, grantMicros: amount(form, "grantMicros"),
        confirmedUpstreamUsageMicros: amount(form, "confirmedUpstreamUsageMicros"),
      }).then(saved => { if (saved) element.reset(); });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : message.INVALID_REQUEST);
    }
  }
  return <details>
    <summary>{period ? "重新核验" : "核验新账期"}{showProject ? " · "+scope.project : ""}</summary>
    <form className="account-form" onSubmit={submit}>
      <fieldset className="ds-model-fields" disabled={busy}>
        {period ? null : <>
          <label className="account-field">开始（香港）<input type="datetime-local" step={1} name="startsAt" required /></label>
          <label className="account-field">到期（香港）<input type="datetime-local" step={1} name="endsAt" required /></label>
        </>}
        <label className="account-field">核验时间（香港）<input type="datetime-local" step={1} name="verifiedAt" required /></label>
        <MoneyField name="grantMicros" label="已领取（USD）" />
        <MoneyField name="confirmedUpstreamUsageMicros" label="已使用（USD）" />
      </fieldset>
      <label><input type="checkbox" required disabled={busy} /> 已核对 OpenAI 账期及金额</label>
      {error && <p role="alert">{error}</p>}
      <div className="account-actions"><Button type="submit" disabled={busy}>保存</Button></div>
    </form>
  </details>;
}

function PeriodEditor({ period, defaults, busy, save }: { period?: Period; defaults: Limits; busy: boolean; save: Save }) {
  const limits = period ?? defaults;
  const now = Math.floor(Date.now() / 1000);
  const [error, setError] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const data = new FormData(event.currentTarget);
    try {
      void save({
        action: "save_period", ...(period ? { id: period.id, revision: period.revision } : {}),
        organizationId: String(data.get("organizationId")).trim(), projectId: String(data.get("projectId")).trim(),
        startsAt: time(data, "startsAt"), endsAt: time(data, "endsAt"), balanceVerifiedAt: time(data, "balanceVerifiedAt"),
        grantedMicros: amount(data, "grantedMicros"),
        confirmedUpstreamUsageMicros: amount(data, "confirmedUpstreamUsageMicros"),
        monthlyBudgetMicros: amount(data, "monthlyBudgetMicros"), dailyBudgetMicros: amount(data, "dailyBudgetMicros"),
        requestLimitMicros: amount(data, "requestLimitMicros"), maxConcurrent: Number(data.get("maxConcurrent")),
        enabled: data.has("enabled"), manualConfirmation: data.has("manualConfirmation"),
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : message.INVALID_REQUEST);
    }
  }
  return <details>
    <summary>{period ? "修改或重新核验此周期" : "新增赠额周期"}</summary>
    <form className="account-form" onSubmit={submit}>
      <fieldset className="ds-model-fields" disabled={busy}>
        <label className="account-field">OpenAI Organization ID
          <input name="organizationId" defaultValue={period?.organizationId} maxLength={128} required />
        </label>
        <label className="account-field">OpenAI Project ID
          <input name="projectId" defaultValue={period?.projectId} maxLength={128} required />
        </label>
        <label className="account-field">赠额周期开始
          <input type="datetime-local" step={1} name="startsAt" defaultValue={dateField(period?.startsAt)} required />
        </label>
        <label className="account-field">赠额周期到期
          <input type="datetime-local" step={1} name="endsAt" defaultValue={dateField(period?.endsAt)} required />
        </label>
        <label className="account-field">上游余额核验时间
          <input type="datetime-local" step={1} name="balanceVerifiedAt" max={dateField(now)} defaultValue={dateField(period?.balanceVerifiedAt)} />
        </label>
        <MoneyField name="grantedMicros" label="实际已领取赠额（USD）" micros={period?.grantedMicros} />
        <MoneyField name="confirmedUpstreamUsageMicros" label="已确认上游使用量（USD）" micros={period?.confirmedUpstreamUsageMicros ?? 0} />
        <MoneyField name="monthlyBudgetMicros" label="周期预算（USD）" micros={limits.monthlyBudgetMicros} />
        <MoneyField name="dailyBudgetMicros" label="每日预算（USD）" micros={limits.dailyBudgetMicros} />
        <MoneyField name="requestLimitMicros" label="单次预算（USD）" micros={limits.requestLimitMicros} />
        <label className="account-field">最大并发
          <input type="number" name="maxConcurrent" min={1} step={1} defaultValue={limits.maxConcurrent} required />
        </label>
      </fieldset>
      <label><input type="checkbox" name="manualConfirmation" disabled={busy} /> 我已在 OpenAI 控制台核对周期、赠额及使用量</label>
      <label><input type="checkbox" name="enabled" defaultChecked={period?.enabled} disabled={busy} /> 启用此预算周期</label>
      {error ? <p role="alert">{error}</p> : null}
      <div className="account-actions"><Button type="submit" disabled={busy}>保存赠额周期</Button></div>
    </form>
  </details>;
}

function PriceEditor({ models, busy, save }: { models: ManagedModel[]; busy: boolean; save: Save }) {
  const eligible = models.filter(model => model.chatCompatibility === "text_chat" && !model.removed && model.openAIPublishedPrice);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const model = eligible.find(row => row.id === selected) ?? eligible[0];
  const price = model?.openAIPublishedPrice;
  if (!model || !price) return null;
  return <details>
    <summary>发布模型价格版本</summary>
    <form key={model.id} className="account-form" onSubmit={(event) => {
      event.preventDefault();
      setError("");
      const data = new FormData(event.currentTarget);
      try {
        void save({
          action: "publish_price", externalModelId: model.externalId, version: String(data.get("version")).trim(),
          inputMicrosPerMillion: amount(data, "inputMicrosPerMillion"),
          cachedInputMicrosPerMillion: price.cachedInputMicrosPerMillion === null ? null : amount(data, "cachedInputMicrosPerMillion"),
          cacheWriteMicrosPerMillion: price.cacheWrite30mMicrosPerMillion === null ? null : amount(data, "cacheWriteMicrosPerMillion"),
          outputMicrosPerMillion: amount(data, "outputMicrosPerMillion"),
          contextTokens: model.contextWindow, maxOutputTokens: model.outputTokenLimit, sourceUrl: price.source,
          verifiedAt: Math.floor(Date.now() / 1000) - 1,
        });
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : message.INVALID_REQUEST);
      }
    }}>
      <label className="account-field">定价模型
        <select value={model.id} disabled={busy} onChange={event => { setSelected(event.currentTarget.value); setError(""); }}>
          {eligible.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>
      </label>
      <label className="account-field">价格版本
        <input name="version" defaultValue={price.reviewedOn + "-standard"} required maxLength={128} disabled={busy} />
      </label>
      <fieldset className="ds-model-fields" disabled={busy}>
        <legend>每百万 token 的标准价格（USD）</legend>
        <MoneyField name="inputMicrosPerMillion" label="输入价格" micros={price.inputMicrosPerMillion} />
        {price.cachedInputMicrosPerMillion === null ? null
          : <MoneyField name="cachedInputMicrosPerMillion" label="缓存命中价格" micros={price.cachedInputMicrosPerMillion} />}
        {price.cacheWrite30mMicrosPerMillion === null ? null
          : <MoneyField name="cacheWriteMicrosPerMillion" label="30 分钟缓存写入价格" micros={price.cacheWrite30mMicrosPerMillion} />}
        <MoneyField name="outputMicrosPerMillion" label="输出价格" micros={price.outputMicrosPerMillion} />
      </fieldset>
      <p>字段预填最近核对的标准价格。保存前请核对当前价格和项目计费。 <a href={price.source} target="_blank" rel="noopener noreferrer">OpenAI 官方价格</a></p>
      <label><input type="checkbox" required disabled={busy} /> 我已核对以上价格与项目适用范围</label>
      {error ? <p role="alert">{error}</p> : null}
      <div className="account-actions"><Button type="submit" disabled={busy}>保存价格版本</Button></div>
    </form>
  </details>;
}

export function OpenAiBudget({ context, models, usageOnly }: { context: string; models: ManagedModel[]; usageOnly: boolean }) {
  const [view, setView] = useState<BudgetRegistry>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const request = useCallback(async (data?: Record<string, unknown>) => {
    if (active.current) return;
    const pending = new AbortController();
    active.current = pending;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const result = await fetch(endpoint, {
        method: data ? "POST" : "GET", cache: "no-store", redirect: "error",
        headers: { "X-DS-CSRF": "1", "X-DS-Admin-Context": context, ...(data ? { "Content-Type": "application/json" } : {}) },
        body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.any([pending.signal, AbortSignal.timeout(18_000)]),
      });
      const body = await result.json();
      if (!result.ok || !Array.isArray(body.periods) || !Array.isArray(body.prices) || !Array.isArray(body.usage) || !body.defaults) {
        throw new Error(message[body.error] ?? message.OPENAI_BUDGET_UNAVAILABLE);
      }
      if (!pending.signal.aborted) {
        setView(body);
        if (data) setStatus(usageOnly ? "已保存价格版本。" : "OpenAI 额度配置已保存。");
      }
    } catch (failure) {
      if (!pending.signal.aborted) setError(failure instanceof Error ? failure.message : message.OPENAI_BUDGET_UNAVAILABLE);
    } finally {
      if (active.current === pending) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [context, usageOnly]);

  useEffect(() => {
    void request();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [request]);

  return <section className="placeholder-panel ds-model-panel" aria-labelledby="openai-budget" aria-busy={busy}>
    <h3 id="openai-budget">{usageOnly ? "OpenAI 价格与用量" : "OpenAI 预算与费用"}</h3>
    {!usageOnly ? <p>赠额和上游使用量由管理员在 OpenAI 控制台核验。DS 余额为本地估算，组织内其他应用也可能消耗赠额。</p> : null}
    <Button type="button" variant="outlined" disabled={busy} onClick={() => void request()}>
      {usageOnly ? "刷新价格与用量" : "刷新 OpenAI 额度"}
    </Button>
    {error ? <p role="alert">{error}</p> : null}
    {status ? <p role="status">{status}</p> : null}
    {view ? <>
      {!usageOnly ? <>
      {view.periods.length === 0 ? <p>尚无已核验的赠额周期。</p> : null}
      {view.periods.map(period => <section key={period.id + ":" + period.revision} className="ds-model-editor">
        <h4>{periodLabels[period.status]} · {dateLabel(period.startsAt)}</h4>
        <dl className="ds-model-facts">
          <div><dt>组织</dt><dd>{period.organizationId}</dd></div>
          <div><dt>项目</dt><dd>{period.projectId}</dd></div>
          <div><dt>到期时间</dt><dd>{dateLabel(period.endsAt)}</dd></div>
          <div><dt>实际领取</dt><dd>{usd(period.grantedMicros)}</dd></div>
          <div><dt>已确认上游使用</dt><dd>{usd(period.confirmedUpstreamUsageMicros)}</dd></div>
          <div><dt>上游余额核验时间</dt><dd>{dateLabel(period.balanceVerifiedAt)}</dd></div>
          <div><dt>DS 已占用预算</dt><dd>{usd(period.localCommittedMicros)}</dd></div>
          <div><dt>待核销占用</dt><dd>{usd(period.unknownMicros)}</dd></div>
          <div><dt>DS 当前可用预算估算</dt><dd>{usd(period.estimatedRemainingMicros)}</dd></div>
        </dl>
        <PeriodEditor period={period} defaults={view.defaults} busy={busy} save={request} />
        {period.enabled ? <Button type="button" variant="outlined" disabled={busy}
          onClick={() => void request({ action: "disable_period", id: period.id, revision: period.revision })}>停用该预算周期</Button> : null}
      </section>)}
      <PeriodEditor defaults={view.defaults} busy={busy} save={request} />
      </> : null}
      <PriceEditor models={models} busy={busy} save={request} />
      {view.usage.length ? <details><summary>最近调用账本</summary>
        <ul>{view.usage.map(entry => <li key={entry.requestId}>
          <p>{entry.externalModelId} · {entry.priceVersion} · {dateLabel(entry.startedAt)} · {usageLabels[entry.state]}</p>
          <p>请求 {entry.requestId} · 上游 {entry.upstreamRequestId ?? "待确认"}</p>
          <p>输入 {entry.inputTokens ?? "–"} · 缓存命中 {entry.cachedInputTokens ?? "–"} · 缓存写入 {entry.cacheWriteTokens ?? "–"} ·
            输出 {entry.outputTokens ?? "–"} · 推理 {entry.reasoningTokens ?? "–"} token</p>
          <p>预留 {usd(entry.reservedMicros)} · 已结算 {entry.settledMicros === null ? "–" : usd(entry.settledMicros)} ·
            待核销 {usd(entry.unknownMicros)}</p>
        </li>)}</ul>
      </details> : null}
      {view.prices.length ? <details><summary>已发布价格</summary>
        <ul>{view.prices.map(price => <li key={price.externalModelId + ":" + price.version}>
          <p>{price.externalModelId} · {price.version} · {dateLabel(price.verifiedAt)} ·
            {" "}<a href={price.sourceUrl} target="_blank" rel="noopener noreferrer">来源</a></p>
          <p>每百万 token · 输入 {usd(price.inputMicrosPerMillion)} · 缓存命中 {price.cachedInputMicrosPerMillion === null ? "–" : usd(price.cachedInputMicrosPerMillion)} ·
            缓存写入 {price.cacheWriteMicrosPerMillion === null ? "–" : usd(price.cacheWriteMicrosPerMillion)} · 输出 {usd(price.outputMicrosPerMillion)}</p>
        </li>)}</ul>
      </details> : null}
    </> : null}
  </section>;
}
