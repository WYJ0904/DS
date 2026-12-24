import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "./deepseek-ui/Button";
import { Select } from "./deepseek-ui/Select";
import { BusinessSupplierFinance } from "./BusinessSupplierFinance";
import type { BusinessFinanceView } from "../server/contracts/ds-business-finance";
import type { BusinessCallDetail, BusinessCallReport, BusinessCommerceReport, BusinessCommerceView, BusinessOperations } from "../server/contracts/ds-business";
import { formatFinanceYuan as ledgerYuan } from "./finance-amount";
import "./business-admin.css";

type Send = <T>(path: string, options: { context: string; signal?: AbortSignal }) => Promise<T>;
type Period = "today" | "month" | "custom";
type ReportRange = { from: string; to: string };
type Operations = BusinessOperations & { range: ReportRange };
type Calls = BusinessCallReport;
type Call = BusinessCallDetail;
type Finance = BusinessFinanceView;
type Filters = Record<string, string>;
const periods: { value: Period; label: string }[] = [
  { value: "today", label: "今日" }, { value: "month", label: "本月" }, { value: "custom", label: "自定义" },
];
const providers: Record<string, string> = { deepseek: "DeepSeek", openai: "OpenAI", google: "Gemini" };
const features: Record<string, string> = {
  chat: "普通聊天", web: "联网", file: "文件", media: "媒体", voice: "语音", memory: "自动记忆",
  summary: "总结", compression: "上下文压缩", test: "后台测试", other: "其他",
};
const options = (values: Record<string, string>, all: string) =>
  [{ value: "", label: all }, ...Object.entries(values).map(([value, label]) => ({ value, label }))];
const number = new Intl.NumberFormat("zh-HK");
const hongKongDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit" });
const hongKongTime = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Hong_Kong", dateStyle: "short", timeStyle: "medium" });
const count = (value: string | number | null) => value === null ? "待核对" : number.format(typeof value === "string" ? BigInt(value) : value);
const name = (provider: string) => providers[provider] ?? provider;
const yuan = (amount: string | null) => amount === null ? "待核对" : "¥" + amount;
const money = (amounts: readonly { currency: string; amount: string }[]) =>
  amounts.length ? amounts.map(({ currency, amount }) => amount + " " + currency).join(" · ") : "待核对";

function useReport<T>(send: Send, context: string, path: string | null) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ path: string; context: string; revision: number; data?: T; error?: string }>();
  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    const save = (value: { data?: T; error?: string }) => {
      if (!abort.signal.aborted) setResult({ path, context, revision, ...value });
    };
    void send<T>(path, { context, signal: abort.signal }).then(data => save({ data }), failure => {
      const message = failure instanceof Error ? failure.message : "";
      save({ error: message === "FINANCE_READ_REQUIRED" || message === "ADMIN_REQUIRED"
        ? "当前账户没有查看权限。"
        : message === "ACCOUNT_CONTEXT_CHANGED" ? "登录会话已切换，请重新打开管理后台。"
          : message === "INVALID_REQUEST" ? "请检查查询范围。" : "暂时无法读取，请重试。" });
    });
    return () => abort.abort();
  }, [send, context, path, revision]);
  const current = result?.path === path && result.context === context && result.revision === revision ? result : undefined;
  return { data: current?.data, error: current?.error, retry: () => setRevision(value => value + 1) };
}

function ReadState({ error, retry }: { error?: string; retry: () => void }) {
  return error ? <div className="ds-business-nav"><p role="alert">{error}</p>
    <Button type="button" variant="outlined" onClick={retry}>重试</Button></div>
    : <p role="status">正在读取…</p>;
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className="ds-business-facts">{rows.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function OperationsReport({ data, openCosts }: {
  data: Operations;
  openCosts?: (filters: Filters) => void;
}) {
  const [series, setSeries] = useState<"userMessages" | "calls">("userMessages");
  const [day, setDay] = useState("");
  const trend = data.trend;
  const selected = trend.find(row => row.day === day) ?? trend.at(-1);
  const largest = Math.max(1, ...trend.map(row => row[series]));
  const { accounts, usage } = data;
  return <>
    <Facts rows={[
      ["注册账户总数", count(accounts.registered)], ["新增注册", count(accounts.registrations)],
      ["已确认符合准入", count(accounts.eligibilityQualified)], ["活跃用户", count(accounts.active)],
      ["聊天用户", count(accounts.chat)], ["用户消息", count(usage.userMessages)],
      ["模型调用", count(usage.modelCalls)], ["工具调用", count(usage.toolCalls)],
      ["后台任务调用", count(usage.backgroundCalls)], ["已核验 Token", count(usage.tokens)],
    ]} />
    <details>
      <summary>统计口径</summary>
      <p>注册账户总数与已确认准入为当前快照。准入待核验 {count(accounts.eligibilityReview)} 个账户。活跃用户按区间内本人发送消息或发起业务调用去重，聊天用户按本人发送消息去重。用户消息以留存的站内发送记录计数。模型、工具和后台任务维度可能交叉。</p>
      <p>Token 按供应商已核验的总量汇总。另有 {count(usage.tokenMissing)} 次调用缺少完整 Token 证据。历史回执 {count(usage.legacyRecords)} 条。</p>
    </details>
    <section className="ds-business-section" aria-labelledby="business-trend">
      <div className="ds-business-heading"><h3 id="business-trend">使用趋势</h3>
        <Select value={series} options={[{ value: "userMessages", label: "用户消息" }, { value: "calls", label: "供应商调用" }]}
          ariaLabel="趋势指标" onChange={setSeries} />
      </div>
      {trend.length > 0 && <div className="ds-business-chart" role="group" aria-label="按香港日期查看趋势">
        {trend.map(row => <Button key={row.day} type="button" variant="outlined" size="s"
          aria-label={row.day + " · " + count(row[series])} aria-pressed={row.day === selected?.day}
          title={row.day + " · " + count(row[series])} onClick={() => setDay(row.day)}>
          <span aria-hidden="true" style={{ blockSize: Math.max(2, row[series] * 100 / largest) + "%" }} />
        </Button>)}
      </div>}
      {selected && <div className="ds-business-nav" aria-live="polite">
        <span>{selected.day} · {count(selected.userMessages)} 条消息 · {count(selected.calls)} 次调用</span>
        {openCosts && <Button type="button" variant="outlined" onClick={() => openCosts({ day: selected.day })}>查看当日调用</Button>}
      </div>}
    </section>
    {(usage.pendingUsage > 0 || data.volumeAnomalies.length > 0) && <section className="ds-business-section" aria-labelledby="business-operations-alerts">
      <h3 id="business-operations-alerts">待核对</h3>
      <ul className="ds-business-list">
        {usage.pendingUsage > 0 && <li>{count(usage.pendingUsage)} 条用量记录待核验
          {openCosts && <Button type="button" variant="outlined" onClick={() => openCosts({ pending: "usage" })}>查看明细</Button>}</li>}
        {data.volumeAnomalies.map(item => <li key={item.day}>{item.day} · {count(item.calls)} 次调用，高于近期日均
          {openCosts && <Button type="button" variant="outlined" onClick={() => openCosts({ day: item.day })}>查看调用</Button>}</li>)}
      </ul>
    </section>}
    <section className="ds-business-section" aria-labelledby="business-models">
      <h3 id="business-models">模型分布</h3>
      {data.models.length ? <ul className="ds-business-list">{data.models.map(row => <li key={JSON.stringify([row.provider, row.model, row.reasoning])}>
        <div><strong>{row.model ?? "未记录型号"}</strong><div>{name(row.provider)}{row.reasoning ? " · " + row.reasoning : ""}</div></div>
        <meter aria-label={(row.model ?? "未记录型号") + " 调用次数"} min={0} max={Math.max(1, usage.modelCalls)} value={row.calls} />
        {openCosts && row.model
          ? <Button type="button" variant="outlined" aria-label={"查看 " + row.model + " 调用"}
            onClick={() => openCosts({ provider: row.provider, model: row.model, reasoning: row.reasoning ?? "" })}>{count(row.calls)} 次</Button>
          : <span>{count(row.calls)} 次</span>}
      </li>)}</ul> : <p>此范围没有模型调用。</p>}
    </section>
    {data.modelsTruncated && <p>模型较多，请缩小日期范围。</p>}
    <details>
      <summary>计量明细</summary>
      {data.meters.length ? <ul className="ds-business-list">{data.meters.map(row =>
        <li key={JSON.stringify([row.meter, row.unit, row.includedIn])}><span>{row.meter}{row.includedIn && "（计入 " + row.includedIn + "）"}</span>
          <span>{count(row.units)} {row.unit}</span></li>)}</ul> : <p>此范围没有已核验计量。</p>}
    </details>
  </>;
}

function CallFilters({ filters, setFilters }: { filters: Filters; setFilters: (filter: Filters) => void }) {
  const [provider, setProvider] = useState(filters.provider ?? "");
  const [feature, setFeature] = useState(filters.feature ?? "");
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries([...new FormData(event.currentTarget)]
      .map(([key, entry]) => [key, String(entry).trim()]).filter(([, entry]) => Boolean(entry)));
    setFilters({ ...values, ...(provider ? { provider } : {}), ...(feature ? { feature } : {}),
      ...(filters.day ? { day: filters.day } : {}) });
  }
  return <form className="account-form ds-business-filter" onSubmit={apply}>
    <Select value={provider} options={options(providers, "全部供应商")} onChange={setProvider} ariaLabel="供应商" />
    <Select value={feature} options={options(features, "全部业务")} onChange={setFeature} ariaLabel="业务类型" />
    <label className="account-field">精确模型<input name="model" maxLength={256} defaultValue={filters.model} /></label>
    <label className="account-field">思考档位<input name="reasoning" maxLength={128} defaultValue={filters.reasoning} /></label>
    <label className="account-field">账户 ID<input name="userId" maxLength={120} defaultValue={filters.userId} /></label>
    <label><input type="checkbox" name="pending" value={filters.pending ?? "1"} defaultChecked={Boolean(filters.pending)} /> 只看待核对</label>
    <Button type="submit" variant="outlined">应用筛选</Button>
  </form>;
}

function CallDetail({ row }: { row: Call }) {
  return <>
    <Facts rows={[
      ["账户", row.userId ?? "未记录"], ["调用时间（香港）", hongKongTime.format(row.startedAt)],
      ["供应商请求", row.supplierRequestId ?? "未提供"], ["业务请求", row.requestId],
      ["用量证据", row.evidence === "measured" ? "已核验" : "待核对"], ["Token", count(row.tokens)],
      ["已核验采购成本", row.purchaseCost ? money([row.purchaseCost]) : "待核对"],
      ["本地采购成本估算", row.estimatedCost ? money([row.estimatedCost]) : "待核对"],
      ["参考报价", yuan(row.sale?.quoted ?? null)],
      ["按用量计算的销售金额（未实现）", yuan(row.sale?.calculated ?? null)],
    ]} />
    <details><summary>计量、价格版本与原始凭证</summary>
      <pre className="ds-business-evidence">{JSON.stringify({
        meters: row.meters, supplierUsage: row.rawUsage, priceEvidence: row.saleEvidence,
        verifiedCost: row.review, historicalUsage: row.legacyEvidence,
      }, null, 2)}</pre>
    </details>
  </>;
}

function CallsReport({ data, send, context, page, setPage, setFilters }: {
  data: Calls; send: Send; context: string; page: number; setPage: (page: number) => void;
  setFilters: (filters: Filters) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const detail = useReport<Call>(send, context, selected ? "business/calls/" + encodeURIComponent(selected) : null);
  const { totals } = data;
  return <>
    <Facts rows={[
      ["供应商调用", count(totals.calls)], ["用量待核对", count(totals.pendingUsage)],
      ["采购成本待核对", count(totals.pendingCost)], ["逐次已核验采购成本", money(totals.actualCosts)],
      ["本地采购成本估算", money(totals.estimatedCosts)], ["参考报价", yuan(totals.sales.quoted)],
      ["按用量计算的销售金额（未实现）", yuan(totals.sales.calculated)],
      ["用户实际扣费", "暂不可计算"], ["已确认销售收入", "暂不可计算"],
    ]} />
    {(totals.costsLimited || totals.sales.amountsLimited) && <p>明细较多，请缩小日期范围查看完整金额。</p>}
    <details>
      <summary>按模型和业务汇总</summary>
      {data.groups.length ? <ul className="ds-business-list">{data.groups.map(group =>
        <li key={JSON.stringify([group.provider, group.model, group.reasoning, group.feature])}>
          <span>{name(group.provider)} · {group.model ?? "未记录型号"}{group.reasoning && " · " + group.reasoning} · {features[group.feature] ?? group.feature}</span>
          <Button type="button" variant="outlined" onClick={() => setFilters({
            provider: group.provider, feature: group.feature, model: group.model ?? "",
            reasoning: group.reasoning ?? "",
          })}>{count(group.calls)} 次 · 查看</Button>
        </li>)}</ul> : <p>此范围没有调用。</p>}
    </details>
    {data.groupsTruncated && <p>汇总条目较多，请缩小筛选范围。</p>}
    <h3>逐次调用</h3>
    {data.calls.length ? <ul className="ds-business-list">{data.calls.map(row => <li className="ds-business-call" key={row.id}>
      <div className="ds-business-heading"><span><strong>{row.model ?? name(row.provider)}</strong> · {features[row.feature] ?? row.feature}
        <br />{hongKongTime.format(row.startedAt)} · {row.evidence === "measured" ? "用量已核验" : "用量待核对"}</span>
      <Button type="button" variant="outlined" aria-expanded={selected === row.id} onClick={() => setSelected(selected === row.id ? null : row.id)}>
        {selected === row.id ? "收起" : "查看凭证"}
      </Button></div>
      {selected === row.id && (detail.data ? <CallDetail row={detail.data} /> : <ReadState error={detail.error} retry={detail.retry} />)}
    </li>)}</ul> : <p>此范围没有调用。</p>}
    {(page > 1 || data.hasMore) && <nav className="ds-business-nav" aria-label="调用分页">
      <Button variant="outlined" type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</Button>
      <span>第 {page} 页</span>
      <Button variant="outlined" type="button" disabled={!data.hasMore} onClick={() => setPage(page + 1)}>下一页</Button>
    </nav>}
  </>;
}

function CommerceReport({ data, openCosts, exportReport }: {
  data: BusinessCommerceView;
  openCosts: (filters: Filters) => void;
  exportReport?: (signal: AbortSignal) => Promise<BusinessCommerceReport>;
}) {
  const [state, setState] = useState<"idle" | "loading" | "failed" | "done">("idle");
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);
  const { ledger, purchase, grossMarginCny, marginLabel } = data;
  const settledLabel = typeof marginLabel === "string" && marginLabel.length <= 40 && marginLabel.trim()
    ? marginLabel : "已核验调用收入减成本";

  async function download() {
    if (!exportReport || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState("loading");
    try {
      const report = await exportReport(controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `DS-经营财务-${report.range.from}-${report.range.to}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setState("done");
    } catch {
      if (!controller.signal.aborted) setState("failed");
    } finally {
      active.current = undefined;
    }
  }

  return <>
    <p className="ds-business-period">{data.range.from} 至 {data.range.to} · 香港时间</p>
    {ledger ? <Facts rows={[
      ["已确认消费收入", ledgerYuan(ledger.movement.realizedRevenueMicros)],
      ...(ledger.movement.testUsageMicros && ledger.movement.testUsageMicros !== "0"
        ? [["受控测试消费", ledgerYuan(ledger.movement.testUsageMicros)] as [string, string]] : []),
      ["期初实付预收负债", ledgerYuan(ledger.openingPaidLiabilityMicros)],
      ["期末实付预收负债", ledgerYuan(ledger.closingPaidLiabilityMicros)],
      ["实付充值入账", ledgerYuan(ledger.movement.cashReceivedMicros)],
      ["现金分录冲正", ledgerYuan(ledger.movement.cashReversedMicros)],
      ["钱包退款", ledgerYuan(ledger.movement.walletRefundMicros)],
      ["钱包退款冲正", ledgerYuan(ledger.movement.walletRefundReversedMicros)],
      ["赠额净消耗", ledgerYuan(ledger.movement.promotionUsedMicros)],
      [settledLabel, yuan(grossMarginCny)],
    ]} /> : <p role="status">钱包账本尚未接入。</p>}
    <Facts rows={[
      ["已核验采购成本", money(purchase.actualCosts)],
      ["本地成本估算", money(purchase.estimatedCosts)],
      ["成本待核对", count(purchase.pendingCost)],
    ]} />
    <div className="ds-business-nav">
      <Button variant="outlined" onClick={() => openCosts({})}>查看采购凭证</Button>
      {exportReport && ledger && <Button variant="outlined" disabled={state === "loading"} onClick={() => void download()}>
        {state === "loading" ? "正在导出…" : "导出经营财务"}
      </Button>}
      {state === "failed" && <p role="alert">导出失败，请核对权限后重试。</p>}
      {state === "done" && <p role="status">报表已导出。</p>}
    </div>
    {ledger && ledger.days.length > 0 && <details>
      <summary>每日财务</summary>
      <ul className="ds-business-list">{ledger.days.map(day => <li key={day.day}>
        <span>{day.day} · 实付充值 {ledgerYuan(day.cashReceivedMicros)} · 消费收入 {ledgerYuan(day.realizedRevenueMicros)}</span>
        <Button variant="outlined" onClick={() => openCosts({ day: day.day })}>查看当日调用</Button>
      </li>)}</ul>
    </details>}
  </>;
}

export function BusinessAdmin({ context, send, financeAllowed, exportAllowed, onSupplierBilling }: {
  context: string; send: Send; financeAllowed: boolean; exportAllowed: boolean; onSupplierBilling: () => void;
}) {
  const [period, setPeriod] = useState<Period>("month");
  const [range, setRange] = useState({ preset: "month", from: "", to: "" });
  const [view, setView] = useState<"operations" | "calls" | "finance" | "commerce">("operations");
  const [filters, setFilters] = useState<Filters>({});
  const [page, setPage] = useState(1);
  const [rangeError, setRangeError] = useState("");
  const { preset, from, to } = range;
  const query = new URLSearchParams({ preset, ...(preset === "custom" ? { from, to } : {}),
    ...(view === "calls" || view === "finance" ? { ...filters, page: String(page) } : {}) });
  const path = (report: typeof view) => view === report && (report === "operations" || financeAllowed)
    ? "business/" + report + "?" + query : null;
  const operations = useReport<Operations>(send, context, path("operations"));
  const calls = useReport<Calls>(send, context, path("calls"));
  const finance = useReport<Finance>(send, context, path("finance"));
  const commerce = useReport<BusinessCommerceView>(send, context, path("commerce"));
  const today = hongKongDay.format(new Date());
  function changeReport(report: typeof view, selected: Filters = {}) {
    setView(report);
    setFilters(selected);
    setPage(1);
  }
  function applyDate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const start = String(values.get("from")), end = String(values.get("to"));
    if (start > end || Date.parse(end) - Date.parse(start) >= 366 * 86_400_000) {
      setRangeError("请选择不超过 366 天的有效区间。"); return;
    }
    setRangeError("");
    setRange({ preset: "custom", from: start, to: end });
    setFilters(({ day: _day, ...rest }) => rest);
    setPage(1);
  }

  return <section className="placeholder-panel ds-admin-panel ds-business" aria-label="商业运营">
    <div className="ds-business-heading"><h2>{financeAllowed ? "商业报表" : "运营总览"}</h2>
      <Select value={period} options={periods} ariaLabel="统计日期" onChange={value => {
        setPeriod(value);
        setRangeError("");
        if (value !== "custom") {
          setRange({ preset: value, from: "", to: "" });
          setFilters(({ day: _day, ...rest }) => rest);
          setPage(1);
        }
      }} />
    </div>
    {period === "custom" && <form className="account-form ds-business-filter" onSubmit={applyDate}>
      <label className="account-field">开始日期<input type="date" name="from" required min="2000-01-01" max={today} defaultValue={from || today.slice(0, 8) + "01"} /></label>
      <label className="account-field">结束日期<input type="date" name="to" required min="2000-01-01" max={today} defaultValue={to || today} /></label>
      <Button type="submit" variant="outlined">应用日期</Button>
    </form>}
    {rangeError && <p role="alert">{rangeError}</p>}
    {financeAllowed && <nav className="ds-business-nav" aria-label="商业报表">
      <Button type="button" variant={view === "operations" ? "primary" : "outlined"} aria-pressed={view === "operations"}
        onClick={() => changeReport("operations")}>运营总览</Button>
      <Button type="button" variant={view === "calls" ? "primary" : "outlined"} aria-pressed={view === "calls"}
        onClick={() => changeReport("calls")}>成本分析</Button>
      <Button type="button" variant={view === "finance" ? "primary" : "outlined"} aria-pressed={view === "finance"}
        onClick={() => changeReport("finance")}>供应商财务</Button>
      <Button type="button" variant={view === "commerce" ? "primary" : "outlined"} aria-pressed={view === "commerce"}
        onClick={() => changeReport("commerce")}>经营财务</Button>
    </nav>}
    {view === "operations" && (operations.data
      ? <><p className="ds-business-period">{operations.data.range.from} 至 {operations.data.range.to} · 香港时间</p>
        <OperationsReport data={operations.data} openCosts={financeAllowed ? selected => changeReport("calls", selected) : undefined} /></>
      : <ReadState error={operations.error} retry={operations.retry} />)}
    {view === "calls" && financeAllowed && <>
      {filters.day && <div className="ds-business-nav"><span>{filters.day} · 香港时间</span>
        <Button type="button" variant="outlined" onClick={() => { const { day: _day, ...rest } = filters; changeReport("calls", rest); }}>清除日期明细筛选</Button></div>}
      <CallFilters key={JSON.stringify(filters)} filters={filters} setFilters={selected => changeReport("calls", selected)} />
      {calls.data ? <CallsReport key={String(query)} data={calls.data} context={context} send={send}
        page={page} setPage={setPage} setFilters={selected => changeReport("calls", { ...filters, ...selected })} />
        : <ReadState error={calls.error} retry={calls.retry} />}
    </>}
    {view === "finance" && financeAllowed && (finance.data
      ? <BusinessSupplierFinance data={finance.data} page={page} onPage={setPage}
        onFilter={selected => changeReport("finance", selected)} onSupplierBilling={onSupplierBilling} />
      : <ReadState error={finance.error} retry={finance.retry} />)}
    {view === "commerce" && financeAllowed && (commerce.data
      ? <CommerceReport key={context + String(query)} data={commerce.data} openCosts={selected => changeReport("calls", selected)}
        exportReport={exportAllowed ? signal => send<BusinessCommerceReport>("business/commerce/export?" + query, { context, signal }) : undefined} />
      : <ReadState error={commerce.error} retry={commerce.retry} />)}
  </section>;
}
