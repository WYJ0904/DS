import { OpenAiGrantConfirmation } from "./OpenAiBudget";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import { Select } from "./deepseek-ui/Select";
import settingsStyles from "./deepseek-ui/Settings.module.css";
import type { DsUsageReceipt } from "../server/contracts/ds-usage";

type Row = Record<string,string|number|null>;
type Sale = NonNullable<DsUsageReceipt["sale"]> & { quotedAt: number; reason: string | null };
type Dashboard = {
  calls: Row[]; hasMore: boolean; groups: Row[]; meters: Row[]; budgets: Row[]; reviews: Row[]; truncated: boolean;
  sales?: Record<string, Sale>;
  billing: { syncs: Row[]; lines: Row[]; comparison: Row[] };
};
type Send = <T>(path:string, options:{context:string; body?:Record<string,unknown>; signal?:AbortSignal; timeoutMs?:number})=>Promise<T>;
const providers = {deepseek:"DeepSeek",openai:"OpenAI",gemini:"Gemini"};
const syncStatus: Record<string, string> = {
  running: "同步中", posted: "已同步", awaiting_posting: "待入账", failed: "同步失败", unconfigured: "缺少配置",
};
const groupOptions = [
  {value:"provider",label:"供应商"}, {value:"model",label:"模型"}, {value:"activity",label:"业务"}, {value:"account",label:"账户"},
];
const providerOptions = [
  {value:"",label:"全部"}, {value:"deepseek",label:"DeepSeek"}, {value:"openai",label:"OpenAI"}, {value:"google",label:"Gemini"},
];
const ledgerLabels: Record<string, string> = {
  total_balance:"总余额", granted_balance:"赠额", topped_up_balance:"充值余额", posted_cost:"费用", posted_credit:"抵扣", posted_amount:"费用",
  input_tokens:"输入 Token", input_cached_tokens:"缓存读取 Token", output_tokens:"输出 Token", num_model_requests:"请求次数",
};
const providerName = (value: Row[string]) => providers[(value === "google" ? "gemini" : value) as keyof typeof providers] ?? value;
const date = (seconds: Row[string]) => seconds ? new Date(Number(seconds)*1000).toLocaleString("zh-HK",{timeZone:"Asia/Hong_Kong",hour12:false}) : "—";
const text = (v: Row[string]) => v == null ? "待核对" : String(v);
const money = (r:Row) => r.amount == null ? "费用待核对" : r.amount+" "+r.currency;
const saleState = { pending: "等待用量", calculated: "已计算", reconciliation_required: "待核对" };
const saleReason: Record<string,string> = {
  NO_LOCKED_PRICE:"缺少锁定报价", USAGE_UNVERIFIED:"用量待核验", METER_UNVERIFIED:"计量项待核验",
  LOCKED_PRICE_UNVERIFIED:"锁定版本待核验", CAP_EXCEEDED:"实际用量超过确认上限",
};
const yuan = (amount: string | null) => amount === null ? "未取得" : "¥" + amount;

function SaleDetail({ sale, funding }: { sale?: Sale; funding: Row[string] }) {
  if (!sale) return <p>无逐次销售报价记录</p>;
  const funded = ["free", "unbilled", "platform_sponsored", "admin_supplier", "synthetic"].includes(String(funding));
  return <>
    <h4>DS 销售金额</h4>
    <p>{saleState[sale.state]}{sale.reason && " · " + (saleReason[sale.reason] ?? sale.reason)}</p>
    <dl className="ds-merge-fields">
      <div><dt>报价时间</dt><dd>{date(sale.quotedAt / 1000)}</dd></div>
      <div><dt>预计金额</dt><dd>{yuan(sale.estimated)}</dd></div>
      <div><dt>确认上限</dt><dd>{yuan(sale.maximum)}</dd></div>
      <div><dt>按用量计算</dt><dd>{yuan(sale.calculated)}</dd></div>
      <div><dt>实际扣款</dt><dd>{funded ? "未扣款" : "无扣款凭证"}</dd></div>
    </dl>
    {sale.lines.length > 0 && <details><summary>锁定计量项与版本（{sale.lines.length}）</summary>
      <ul className="ds-admin-list">{sale.lines.map(line => <li key={line.priceVersion}><div>
        <strong>{line.meter} · {line.unit}</strong>
        <p>价格版本 {line.priceVersion}</p>
        {line.fxVersion && <p>汇率版本 {line.fxVersion}</p>}
        {line.billedPriceVersion && <p>归属计费版本 {line.billedPriceVersion}</p>}
        {line.maximumUnits !== null && <p>确认数量上限 {line.maximumUnits}</p>}
        {line.measuredUnits !== null && <p>实测数量 {line.measuredUnits} · {yuan(line.calculated)}</p>}
      </div></li>)}</ul></details>}
  </>;
}

export function SupplierBilling({context,send}:{context:string;send:Send}) {
  const [query,setQuery] = useState("");
  const [page,setPage] = useState(1);
  const [revision,refresh] = useState(0);
  const [loaded,setLoaded] = useState<{context:string;query:string;page:number;data:GrantDashboard}>();
  const [group,setGroup] = useState("provider");
  const [provider,setProvider] = useState("");
  const [searching,setSearching] = useState(false);
  const [action,setAction] = useState("");
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const current = loaded?.context===context ? loaded.data : undefined;
  const data = current && loaded?.query===query && loaded.page===page ? current : undefined;
  const busy = action !== "";
  useEffect(()=>{
    const abort = new AbortController();
    setError("");
    void send<GrantDashboard>("billing?page="+page+"&"+query,{context,signal:abort.signal}).then(result=>{
      if (!abort.signal.aborted) setLoaded({context,query,page,data:result});
    }).catch(()=>{if (!abort.signal.aborted) setError("账务数据暂时无法读取。");})
      .finally(()=>{if (!abort.signal.aborted) setSearching(false);});
    return ()=>abort.abort();
  },[send,context,query,page,revision]);
  async function mutate(body:Record<string,unknown>) {
    const isSync = body.action==="refresh";
    setAction(String(isSync ? body.provider : body.action));
    setError("");
    setNotice("");
    try {
      await send("billing",{context,body,timeoutMs:isSync ? 90_000 : undefined});
      if (!isSync) setNotice("已保存。");
      refresh(n=>n+1);
      return true;
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "";
      setError(code==="BILLING_SYNC_UNCONFIGURED" ? "缺少同步配置。"
        : code==="OPENAI_GRANT_CONFLICT" ? "账期有冲突，请核对后重试。"
          : isSync ? "刷新失败，请重试。" : "无法保存，请核对输入。");
      return false;
    } finally {setAction("");}
  }
  function filter(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const params = new URLSearchParams();
    for (const [key,entry] of form.entries()) {
      const value = String(entry).trim();
      if (!value) continue;
      if (key==="from" || key==="to") params.set(key,String(Date.parse(value+"T00:00:00+08:00")+(key==="to"?86400000:0)));
      else params.set(key,value);
    }
    if (params.has("from") && params.has("to") && Number(params.get("to")) <= Number(params.get("from"))) {
      setError("结束日期须等于或晚于开始日期。"); return;
    }
    setSearching(true); setPage(1); setQuery(params.toString()); refresh(n=>n+1);
  }
  return <section className="placeholder-panel ds-admin-panel ds-admin-billing" aria-label="供应商账务与用量">
    <div role="list" aria-label="供应商">{Object.entries(providers).map(([key,name])=>{
      const sync = current?.billing.syncs.find(row=>row.provider===key);
      const balances = key==="deepseek" ? current?.billing.lines.filter(row=>row.provider===key && row.metric==="total_balance") ?? [] : [];
      return <div key={key} role="listitem" className={settingsStyles.cell+" "+settingsStyles.row}>
        <div className={settingsStyles.text}>
          <strong>{name}</strong>
          {balances.length > 0 && <p>余额 {balances.map(row=>row.quantity+" "+row.currency).join(" · ")}</p>}
          {current && <p role="status">{sync ? (syncStatus[String(sync.status)] ?? "待核对")+" · "+date(sync.finishedAt ?? sync.startedAt)
            : "未同步"}</p>}
        </div>
        <Button type="button" variant="outlined" aria-label={"刷新 "+name} disabled={busy}
          onClick={()=>void mutate({action:"refresh",provider:key})}>{action===key ? "刷新中…" : "刷新"}</Button>
      </div>;
    })}</div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {!current && !error && <p role="status">正在读取…</p>}
    {current && <>
      <GrantPeriods periods={current.budgets} busy={busy} save={mutate}/>
      <details>
        <summary>账务明细</summary>
        <Rows items={current.billing.lines} empty="暂无账务记录" render={r=><>
          <strong>{providerName(r.provider)} · {ledgerLabels[String(r.metric)] ?? r.label}</strong>
          <p>{text(r.quantity)} {r.currency || r.unit}</p>
          {r.category!=="balance" && <p>{ledgerLabels[String(r.metric)] ? r.label+" · " : ""}{date(r.periodStart)}</p>}
        </>}/>
      </details>
      <details>
        <summary>同期对账</summary>
        <Rows items={current.billing.comparison} empty="暂无可比较的账期" render={r=><><strong>{providerName(r.provider)}</strong>
          <p>{date(r.periodStart)} 至 {date(r.periodEnd)}</p>
          <p>官方费用 {text(r.officialAmount)} · {r.provider==="openai" ? "本地估算" : "本地实际"} {text(r.localAmount)} · 差额 {text(r.difference)} {r.currency}</p>
          {r.balanceChange != null && <p>余额变动 {r.balanceChange} {r.currency}</p>}
          {r.localCalls != null && <p>{r.localCalls} 次调用 · {text(r.pendingCostRows)} 次待核对</p>}
        </>}/>
      </details>
      {current.billing.syncs.length>0 && <details>
        <summary>同步历史</summary>
        <Rows items={current.billing.syncs} empty="" render={r=><>
          <strong>{providerName(r.provider)} · {syncStatus[String(r.status)] ?? "待核对"}</strong>
          <p>{date(r.finishedAt ?? r.startedAt)}</p>
          {r.periodStart != null && r.periodStart!==r.periodEnd && <p>账期 {date(r.periodStart)} 至 {date(r.periodEnd)}</p>}
          {r.throughAt != null && <p>入账至 {date(r.throughAt)}</p>}
        </>}/>
      </details>}
    </>}
    <h2>用量</h2>
    <form className="account-form" onSubmit={filter}>
      <div className="ds-model-fields">
        <div className="account-field"><span>分组</span><Select value={group} options={groupOptions} onChange={setGroup} ariaLabel="分组" /></div>
        <div className="account-field"><span>供应商</span><Select value={provider} options={providerOptions} onChange={setProvider} ariaLabel="供应商" /></div>
      </div>
      <input type="hidden" name="group" value={group}/><input type="hidden" name="provider" value={provider}/>
      <details>
        <summary>筛选</summary>
        <div className="ds-model-fields">
          <label className="account-field">开始日期（香港）<input type="date" name="from"/></label>
          <label className="account-field">结束日期（香港）<input type="date" name="to"/></label>
          {Object.entries({model:"模型",activity:"业务",account:"账户 ID"}).map(([key,label])=><label key={key} className="account-field">{label}<input name={key} maxLength={256}/></label>)}
          <label><input type="checkbox" name="pending" value="1"/> 只看待核对</label>
        </div>
      </details>
      <div className="account-actions"><Button type="submit" variant="outlined" disabled={searching}>{searching ? "查询中…" : "查询用量"}</Button></div>
    </form>
    {data && <>
      <Rows items={data.groups} empty="所选范围内没有调用" render={r=><><strong>{text(r.label)}</strong>
        <p>{r.calls} 次调用{r.legacyRecords ? " · 历史 "+r.legacyRecords : ""}{r.pendingUsage ? " · 用量待核对 "+r.pendingUsage : ""}{r.pendingCost ? " · 费用待核对 "+r.pendingCost : ""}</p></>}/>
      {data.truncated && <p role="status">汇总条目较多，请缩小查询范围。</p>}
      {data.meters.length>0 && <details><summary>计量项</summary>
        <Rows items={data.meters} empty="" render={r=><>{text(r.label)} · {r.meter} · {r.units} {r.unit} {r.includedIn && "（计入 "+r.includedIn+"）"}</>}/>
      </details>}
      {data.calls.length>0 && <details><summary>调用明细</summary>
      <Rows items={data.calls} empty="" render={r=><details>
        <summary>{providerName(r.provider)} · {r.model ?? r.activity ?? "调用"} · {r.reviewedCost && r.amount===null ? r.reviewedCost : money(r)}</summary>
        <dl className="ds-merge-fields">
          <div><dt>时间</dt><dd>{date(Number(r.startedAt)/1000)}</dd></div>
          <div><dt>账户</dt><dd>{text(r.account)}</dd></div>
          {r.provider==="openai" && <div><dt>响应档位</dt><dd>{text(r.serviceTier)}</dd></div>}
          {r.provider==="google" && <>
            <div><dt>请求模型</dt><dd>{text(r.requestedModel)}</dd></div>
            <div><dt>返回模型</dt><dd>{text(r.actualModel)}{r.modelRedirected===1 ? "（重定向）" : ""}</dd></div>
            <div><dt>缓存读取</dt><dd>{r.cachedInput==null ? "待核对" : r.cachedInput+" Token"}</dd></div>
            <div><dt>未缓存输入</dt><dd>{r.uncachedInput==null ? "待核对" : r.uncachedInput+" Token"}</dd></div>
          </>}
        </dl>
        {data.sales?.[String(r.id)] && <details><summary>报价明细</summary>
          <SaleDetail sale={data.sales[String(r.id)]} funding={r.funding}/></details>}
        {r.amount===null && <details><summary>核验费用</summary>
          <form className="account-form" onSubmit={event=>{event.preventDefault();const values=new FormData(event.currentTarget);
            void mutate({action:"review",callId:r.id,amount:values.get("amount"),currency:values.get("currency"),source:values.get("source")});}}>
            <label className="account-field">核验金额<input name="amount" required inputMode="decimal"/></label>
            <label className="account-field">币种<input name="currency" required pattern="[A-Z]{3}" maxLength={3}/></label>
            <label className="account-field">凭证编号<input name="source" required maxLength={160}/></label>
            <Button type="submit" variant="outlined" disabled={busy}>{action==="review" ? "保存中…" : "保存"}</Button>
          </form>
        </details>}
      </details>}/>
      {(page>1 || data.hasMore) && <nav className="account-actions" aria-label="用量分页"><Button variant="outlined" disabled={page===1} onClick={()=>setPage(n=>n-1)}>上一页</Button>
        <span>第 {page} 页</span><Button variant="outlined" disabled={!data.hasMore} onClick={()=>setPage(n=>n+1)}>下一页</Button></nav>}
      </details>}
      {data.reviews.length>0 && <details><summary>费用核验记录</summary>
        <Rows items={data.reviews} empty="" render={r=><><strong>{money(r)}</strong>
          <p>{r.source} · {date(r.verifiedAt)}</p></>}/></details>}
    </>}
  </section>;
}
function Rows({items,empty,render}:{items:Row[];empty:string;render:(row:Row)=>React.ReactNode}) {
  return items.length ? <ul className="ds-admin-list">{items.map((r,i)=><li key={String(r.id ?? i)}><div>{render(r)}</div></li>)}</ul> : <p>{empty}</p>;
}

type GrantPeriod = {
  id: string;
  revision: number;
  organization: string;
  project: string;
  startsAt: number;
  endsAt: number;
  monthlyMicros: number;
  status: "active" | "expired" | "future" | "unverified";
  balanceVerifiedAt: number | null;
  grantMicros: number | null;
  confirmedUpstreamUsageMicros: number | null;
  snapshotRemainingMicros: number | null;
  availableGrantMicros: number | null;
};
type GrantDashboard = Omit<Dashboard, "budgets"> & { budgets: GrantPeriod[] };

const usd = new Intl.NumberFormat("zh-HK", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const usdMicros = (amount: number | null) => amount === null ? "待核验" : usd.format(amount / 1_000_000) + " USD";
const grantStatus = { active: "有效", expired: "已到期", future: "未开始", unverified: "待核验" };

function GrantPeriods({ periods, busy, save }: {
  periods: GrantPeriod[]; busy: boolean; save: (body: Record<string, unknown>) => Promise<boolean>;
}) {
  const configured = periods.filter(period => period.monthlyMicros > 0);
  const scopes = [...new Map(periods.map(period => [period.organization + "/" + period.project, period])).values()];
  return <>
    <h3>OpenAI 赠额</h3>
    {periods.length ? <ul className="ds-admin-list">{periods.map(period => <li key={period.id}>
      <div>
        <strong>{period.project} · {grantStatus[period.status]}</strong>
        <dl className="ds-merge-fields">
          <div><dt>有效期（香港）</dt><dd>{date(period.startsAt)} 至 {date(period.endsAt)}</dd></div>
          {period.balanceVerifiedAt != null && <>
            <div><dt>当期赠额</dt><dd>{usdMicros(period.grantMicros)}</dd></div>
            <div><dt>核验时已使用</dt><dd>{usdMicros(period.confirmedUpstreamUsageMicros)}</dd></div>
            <div><dt>核验时余额</dt><dd>{usdMicros(period.snapshotRemainingMicros)}</dd></div>
            <div><dt>人工核验时间</dt><dd>{date(period.balanceVerifiedAt)}</dd></div>
          </>}
          {period.availableGrantMicros != null && <div><dt>估算可用额</dt><dd>{usdMicros(period.availableGrantMicros)}</dd></div>}
        </dl>
        <OpenAiGrantConfirmation key={period.revision} scope={period} period={period} busy={busy} save={save}/>
      </div>
    </li>)}</ul> : <p>暂无赠额账期</p>}
    {scopes.map(scope => <OpenAiGrantConfirmation key={scope.organization + "/" + scope.project}
      scope={scope} busy={busy} save={save} showProject={scopes.length>1}/>)}
    {configured.length>0 && <>
      <h3>DS 月预算</h3>
      {configured.map(period => <p key={period.id}>{period.project} · {usdMicros(period.monthlyMicros)}
        {configured.length>1 ? " · "+date(period.startsAt) : ""}</p>)}
    </>}
  </>;
}
