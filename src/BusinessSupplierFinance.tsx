import { useEffect, useRef } from "react";
import { Button } from "./deepseek-ui/Button";
import type { BusinessBillingLine, BusinessFinanceView } from "../server/contracts/ds-business-finance";

const providers = { deepseek: "DeepSeek", openai: "OpenAI", google: "Gemini" };
const syncStates: Record<string, string> = {
  posted: "已同步", awaiting_posting: "等待入账", failed: "同步失败", unconfigured: "未配置", running: "同步中", missing: "暂无同步记录",
};
const comparisonStates: Record<string, string> = {
  balance_only: "余额变动", awaiting_cost: "等待入账", local_scope_unverified: "本地项目待核验", local_usage_pending: "本地用量待核对",
  aggregate_matches_estimate: "与本地估算一致", aggregate_difference: "与本地估算有差额",
};
const grantStates = { active: "有效", expired: "已到期", future: "未开始", unverified: "待核验" };
const priceStates = { verified: "已核验", partial: "部分待核验", expired: "已过期", failed: "核验失败", missing: "待核验" };
const priceSources: Record<string, string> = {
  deepseek_cny: "DeepSeek 价格", deepseek_cache: "DeepSeek 缓存", deepseek_usage: "DeepSeek 推理", deepseek_vision: "DeepSeek 视觉",
  deepseek_safety: "DeepSeek 安全审查", openai_usd: "OpenAI 价格", openai_reasoning: "OpenAI 推理", openai_cache: "OpenAI 缓存",
  google_usd: "Gemini 价格", google_cache: "Gemini 缓存", usd_cny: "美元汇率",
};
const amountLabels = {
  projectCost: "项目费用", modelCost: "模型采购", platformCost: "平台运营", unclassifiedCost: "待归类费用",
  credits: "供应商抵扣", adjustments: "费用调整", taxes: "税费", rounding: "舍入调整",
};
const lineLabels = { balance: "余额", usage: "用量", ...amountLabels };
const anomalyLabels: Record<string, string> = {
  BILLING_FAILED: "账务同步失败", BILLING_MISSING: "暂无账务同步", BILLING_UNCONFIGURED: "账务同步待配置",
  BILLING_AWAITING_POSTING: "账务等待入账", BILLING_INTERRUPTED: "账务同步超时", COST_DIFFERENCE: "成本对账有差额",
  BALANCE_UNAVAILABLE: "账户余额不可用", BUDGET_UNVERIFIED: "预算余额待核验", BUDGET_EXPIRED: "预算周期已到期",
  BUDGET_FUTURE: "预算周期未开始", BUDGET_EXHAUSTED: "预算已用尽", GRANT_EXHAUSTED: "可用赠额已用尽",
  GRANT_UNVERIFIED: "本期赠额待核验", BUDGET_USAGE_UNRECONCILED: "预算占用待核对",
  PRICE_FAILED: "核验失败", PRICE_RECHECK_FAILED: "最近复核失败", PRICE_EXPIRED: "核验已过期", PRICE_MISSING: "等待核验", PRICE_PARTIAL: "部分项目待核验",
};
const evidenceLabels: Record<string, string> = {
  invoice: "发票月份", service: "服务", sku: "项目", creditType: "抵扣类型", costType: "费用类型", adjustmentId: "调整凭证",
  model: "模型", line_item: "费用项目", quantity: "原始用量", quantity_unit: "原始单位", amountValue: "原始金额",
  amountCurrency: "原始币种", original: "原始计量值",
};
const amountKeys = Object.keys(amountLabels) as (keyof typeof amountLabels)[];
const utc = new Intl.DateTimeFormat("zh-HK", { timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const hongKong = new Intl.DateTimeFormat("zh-HK", { timeZone: "Asia/Hong_Kong", dateStyle: "short", timeStyle: "short", hourCycle: "h23" });
const utcTime = (seconds: number | null) => seconds === null ? "未提供" : utc.format(seconds * 1_000) + " UTC";
const hongKongTime = (seconds: number | null) => seconds === null ? "未提供" : hongKong.format(seconds * 1_000);
const period = (start: number, end: number) => start === end ? utcTime(start) : `${utcTime(start)} 至 ${utcTime(end)}`;
const money = (amount: string | null, currency: string | null) => amount === null ? "待核对" : `${amount} ${currency ?? ""}`.trim();

function usd(micros: string | null) {
  if (micros === null) return "待核对";
  const digits = micros.padStart(7, "0");
  const fraction = digits.slice(-6).replace(/0+$/u, "");
  return `${digits.slice(0, -6)}${fraction ? "." + fraction : ""} USD`;
}

function BillingLine({ row }: { row: BusinessBillingLine }) {
  const sourceFacts = Object.entries(row.evidence).filter(([key, value]) => Object.hasOwn(evidenceLabels, key) && value != null && value !== "");
  return <li className="ds-business-finance-row"><details>
    <summary>{providers[row.provider]} · {lineLabels[row.kind]} · {row.quantity} {row.currency ?? row.unit}</summary>
    <dl className="ds-business-facts">
      <div><dt>来源</dt><dd>{row.source}</dd></div>
      {row.scope && <div><dt>账务范围</dt><dd>{row.scope}</dd></div>}
      <div><dt>{row.kind === "balance" ? "余额观察时间" : "供应商账期"}</dt><dd>{period(row.periodStart, row.periodEnd)}</dd></div>
      <div><dt>同步时间</dt><dd>{utcTime(row.syncedAt)}</dd></div>
      {row.kind !== "balance" && <div><dt>入账时间</dt><dd>{utcTime(row.postedAt)}</dd></div>}
      <div><dt>凭证</dt><dd>{row.syncId} / {row.lineNo}</dd></div>
      <div><dt>账单项目</dt><dd>{row.label}</dd></div>
      {sourceFacts.map(([key, value]) => <div key={key}><dt>{evidenceLabels[key]}</dt><dd>{String(value)}</dd></div>)}
    </dl>
    {row.kind !== "balance" && !row.fullBucket && <p>账期跨筛选边界，未计入汇总。</p>}
  </details></li>;
}

export function BusinessSupplierFinance({ data, page, onPage, onFilter, onSupplierBilling }: {
  data: BusinessFinanceView; page: number; onPage: (page: number) => void;
  onFilter: (params: Record<string, string>) => void; onSupplierBilling: () => void;
}) {
  const receipts = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (page > 1 || data.detailFilter) receipts.current?.focus();
  }, [page, data.detailFilter]);
  const showReceipts = (params: Record<string, string>) => {
    onFilter(params);
    receipts.current?.focus();
  };
  return <>
    <section className="ds-business-section" aria-labelledby="business-supplier-status">
      <div className="ds-business-heading">
        <h3 id="business-supplier-status">供应商</h3>
        <Button size="s" variant="outlined" onClick={onSupplierBilling}>打开供应商账务</Button>
      </div>
      <ul className="ds-business-list">{data.suppliers.map(supplier => <li key={supplier.provider} className="ds-business-finance-row">
        <p><strong>{providers[supplier.provider]}</strong> · {syncStates[supplier.status]}</p>
        {supplier.lastSync && <p>{utcTime(supplier.lastSync.finishedAt ?? supplier.lastSync.startedAt)}</p>}
        {supplier.lastPosted && supplier.lastPosted.id !== supplier.lastSync?.id &&
          <p>最近成功同步 {utcTime(supplier.lastPosted.finishedAt)}</p>}
        {supplier.balances?.map(balance => <dl className="ds-business-facts" key={balance.currency}>
          <div><dt>总余额</dt><dd>{money(balance.total, balance.currency)}</dd></div>
          <div><dt>赠额余额</dt><dd>{money(balance.granted, balance.currency)}</dd></div>
          <div><dt>充值余额</dt><dd>{money(balance.toppedUp, balance.currency)}</dd></div>
        </dl>)}
        {!supplier.balances && supplier.provider !== "openai" && <p>余额待核验</p>}
        {supplier.provider === "deepseek" && <p>实际采购费用待核对</p>}
        {supplier.balances && <Button size="s" variant="outlined" onClick={() => showReceipts({ provider: supplier.provider, kind: "balance" })}>余额凭证</Button>}
        {supplier.comparison.length > 0 && <details><summary>账务对照</summary>
          {supplier.comparison.map((item, index) => <div key={index}>
            <p>{comparisonStates[item.status] ?? "待核对"} · {period(item.periodStart, item.periodEnd)}</p>
            <dl className="ds-business-facts">
              {item.balanceChange != null && <div><dt>余额变动</dt><dd>{money(item.balanceChange, item.currency)}</dd></div>}
              {item.status !== "balance_only" && <>
                <div><dt>官方费用</dt><dd>{money(item.officialAmount, item.currency)}</dd></div>
                <div><dt>{supplier.provider === "openai" ? "本地估算" : "本地成本"}</dt><dd>{money(item.localAmount, item.currency)}</dd></div>
                <div><dt>差额</dt><dd>{money(item.difference, item.currency)}</dd></div>
              </>}
            </dl>
          </div>)}
        </details>}
      </li>)}</ul>
    </section>

    <section className="ds-business-section" aria-labelledby="business-official-costs">
      <h3 id="business-official-costs">已入账费用</h3>
      <p>按完整 UTC 账期汇总。跨界账期可查看凭证。</p>
      {data.amounts === null ? <p>账务明细较多，请缩小日期范围查看汇总。</p> : !data.amounts.length ? <p>所选范围内的费用待核对。</p> :
        <ul className="ds-business-list">{data.amounts.map(row => {
          const coverage = data.coverage.find(item => row.provider === item.provider && row.scope === item.scope);
          return <li key={JSON.stringify([row.provider, row.scope, row.currency])} className="ds-business-finance-row">
            <strong>{providers[row.provider]} · {row.currency}</strong>
            <p>{row.scope}{coverage && coverage.coveredUtcDays < coverage.expectedUtcDays &&
              ` · 同步覆盖 ${coverage.coveredUtcDays}/${coverage.expectedUtcDays} 个完整 UTC 日`}</p>
            <dl className="ds-business-facts">{amountKeys.filter(key => row[key] !== null).map(key => <div key={key}>
              <dt>{amountLabels[key]}</dt><dd><Button size="s" variant="outlined"
                aria-label={`查看 ${providers[row.provider]} ${amountLabels[key]}凭证 ${money(row[key], row.currency)}`}
                onClick={() => showReceipts({ provider: row.provider, scope: row.scope, currency: row.currency, kind: key, fullBucketsOnly: "1" })}>
                {money(row[key], row.currency)}
              </Button></dd>
            </div>)}</dl>
          </li>;
        })}</ul>}
    </section>

    {data.suppliers.some(row => row.provider === "openai") && <section className="ds-business-section" aria-labelledby="business-openai-grants">
      <h3 id="business-openai-grants">OpenAI 赠额与预算</h3>
      {data.budgets.length ? <ul className="ds-business-list">{data.budgets.map(row => <li key={row.id} className="ds-business-finance-row">
        <p><strong>{row.project}</strong> · {grantStates[row.status]}</p>
        <p>{hongKongTime(row.startsAt)} 至 {hongKongTime(row.endsAt)}（香港）</p>
        <dl className="ds-business-facts">
          <div><dt>已确认赠额</dt><dd>{usd(row.grantMicros)}</dd></div>
          <div><dt>已确认上游使用</dt><dd>{usd(row.confirmedUpstreamUsageMicros)}</dd></div>
          {row.status === "active" && <div><dt>可用赠额估算</dt><dd>{usd(row.availableGrantMicros)}</dd></div>}
          <div><dt>供应商控制台核验时间</dt><dd>{hongKongTime(row.verifiedAt)}</dd></div>
        </dl>
        {row.budgetEnabled && <details><summary>DS 预算</summary><dl className="ds-business-facts">
          <div><dt>周期预算</dt><dd>{usd(row.monthlyBudgetMicros)}</dd></div>
          <div><dt>每日预算</dt><dd>{usd(row.dailyBudgetMicros)}</dd></div>
          <div><dt>已占用预算</dt><dd>{usd(row.localCommittedMicros)}</dd></div>
          <div><dt>待核对占用</dt><dd>{usd(row.unknownMicros)}</dd></div>
          <div><dt>可用预算估算</dt><dd>{usd(row.estimatedBudgetRemainingMicros)}</dd></div>
        </dl></details>}
      </li>)}</ul> : <p>暂无已核验的赠额周期。</p>}
    </section>}

    <section className="ds-business-section" aria-labelledby="business-billing-receipts">
      <h3 id="business-billing-receipts" ref={receipts} tabIndex={-1}>账务凭证</h3>
      {data.detailFilter && <div className="ds-business-nav">
        <span>{[data.detailFilter.provider && providers[data.detailFilter.provider], data.detailFilter.kind && lineLabels[data.detailFilter.kind],
          data.detailFilter.currency].filter(Boolean).join(" · ")}</span>
        <Button size="s" variant="outlined" onClick={() => showReceipts({})}>查看全部凭证</Button>
      </div>}
      {data.lines.length > 0 ? <ul className="ds-business-list">{data.lines.map(row =>
        <BillingLine row={row} key={`${row.syncId}:${row.lineNo}`} />)}</ul> : <p>暂无账务凭证。</p>}
      {(page > 1 || data.hasMore) && <nav className="ds-business-nav" aria-label="账务凭证分页">
        <Button size="s" variant="outlined" disabled={page === 1} onClick={() => { onPage(page - 1); receipts.current?.focus(); }}>上一页</Button>
        <span>第 {page} 页</span>
        <Button size="s" variant="outlined" disabled={!data.hasMore} onClick={() => { onPage(page + 1); receipts.current?.focus(); }}>下一页</Button>
      </nav>}
    </section>

    <section className="ds-business-section" aria-labelledby="business-finance-anomalies">
      <h3 id="business-finance-anomalies">异常</h3>
      {data.anomalies.length ? <ul className="ds-business-list">{data.anomalies.map((item, index) => <li key={index}>
        {priceSources[item.sourceId] ?? (item.provider ? providers[item.provider] : "汇率")} · {anomalyLabels[item.code] ?? "待核对"}
      </li>)}</ul> : <p>暂无账务异常。</p>}
      <details><summary>价格与汇率核验</summary><ul className="ds-business-list">
        {data.pricing.map(item => <li key={item.id} className="ds-business-finance-row">
          <p><a href={item.source} target="_blank" rel="noreferrer">{priceSources[item.id] ?? "官方核验来源"}</a> · {priceStates[item.status]}</p>
          {item.checkedAt !== null && <p>核验于 {utcTime(item.checkedAt / 1_000)}{item.validUntil !== null && ` · 有效至 ${utcTime(item.validUntil / 1_000)}`}</p>}
        </li>)}
      </ul></details>
    </section>
  </>;
}
