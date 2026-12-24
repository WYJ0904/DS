import { Button } from "./deepseek-ui/Button";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DsUsageMeter, DsUsageReceipt } from "../server/contracts/ds-usage";
import { isSessionIssue, type FreeMonthlyUsage, type SessionIssue } from "./chat-session";
import { publicYuan } from "./operation-quote";
import "./usage-receipts.css";

const activity = {
  chat: "聊天生成", search: "联网搜索", read: "读取网页", ocr: "文字识别", vision: "图片识别", parse: "文件解析",
  video_frames: "视频画面识别", video_asr: "视频音轨转写", video_captions: "视频字幕提取",
  voice_asr: "语音转写", voice_tts: "朗读", memory: "记忆整理", compression: "对话整理",
  role_draft: "生成角色草稿", history_inheritance: "分析导入对话",
};
const providers = { deepseek: "DeepSeek", google: "Google Gemini", openai: "OpenAI" };
const outcome = { pending: "处理中", completed: "已完成", failed: "未完成", canceled: "已取消", unconfirmed: "结果待核实" };
const payment = {
  payment_disabled: "未扣款",
  no_charge: "未扣款",
  unconfirmed: "用量或费用待核实",
  synthetic_settlement: "未扣款",
  production_usage_recorded: "未扣款",
  wallet_settled: "已结算",
  customer_waiver: "费用已豁免，预留已释放",
  platform_sponsored: "未扣款",
};
const meterLabel = {
  input: "输入", cached_input: "缓存命中输入", cache_write: "缓存写入", uncached_input: "未命中缓存的输入",
  output: "输出", reasoning: "推理", pages: "处理页数", successful_requests: "成功请求", audio_duration: "音频时长",
  characters: "文字长度",
};
const unitLabel = { token: "Token", page: "页", request: "次", second: "秒", character: "字" };
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const numberFormat = new Intl.NumberFormat("zh-CN");
const safeId = /^[A-Za-z0-9._:/-]{1,128}$/u;
const receiptId = /^[A-Za-z0-9._:/-]{1,256}$/u;
const safeCursor = /^[A-Za-z0-9_-]{1,512}$/u;
const exactUnits = /^(0|[1-9][0-9]{0,19})$/u;
type DisplayReceipt = Omit<DsUsageReceipt, "billing"> & {
  billing: { state: DsUsageReceipt["billing"]["state"]; chargedMicros: string | null };
};
type ReceiptPage = { records: DisplayReceipt[]; nextCursor: string | null; freeQuota?: FreeMonthlyUsage };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function ownedKey(keys: object, value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(keys, value);
}

function validFreeQuota(value: unknown): value is FreeMonthlyUsage {
  const quota = record(value);
  return Boolean(quota && typeof quota.month === "string" && /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(quota.month)
    && typeof quota.timeZone === "string" && [quota.questions, quota.questionLimit, quota.tokens, quota.tokenLimit]
      .every(number => typeof number === "number" && Number.isSafeInteger(number) && number >= 0));
}

function validMeter(value: unknown): value is DsUsageMeter {
  const meter = record(value);
  return Boolean(meter && ownedKey(meterLabel, meter.meter) && ownedKey(unitLabel, meter.unit)
    && typeof meter.units === "string" && exactUnits.test(meter.units));
}

function settledMicros(value: unknown) {
  const amount = record(value);
  const currency = record(amount?.currency);
  const ratio = record(amount?.minorUnits);
  return currency?.code === "CNY" && currency.minorUnitExponent === 2 && ratio?.denominator === "10000"
    && typeof ratio.numerator === "string" && exactUnits.test(ratio.numerator) ? ratio.numerator : null;
}

function validSale(value: unknown) {
  const sale = record(value);
  const optionalId = (id: unknown) => id === null || typeof id === "string" && safeId.test(id);
  const optionalUnits = (n: unknown) => n === null || typeof n === "string" && /^\d{1,64}$/u.test(n);
  return sale !== undefined && ["calculated", "pending", "reconciliation_required"].includes(String(sale.state))
    && [sale.estimated, sale.maximum, sale.calculated].every(amount => amount === null || publicYuan(amount))
    && Array.isArray(sale.lines) && sale.lines.length <= 128 && sale.lines.every(line => {
      const item = record(line);
      return item && [item.meter, item.unit, item.priceVersion].every(id => typeof id === "string" && safeId.test(id))
        && optionalId(item.fxVersion) && optionalId(item.billedPriceVersion)
        && optionalUnits(item.maximumUnits) && optionalUnits(item.measuredUnits) && (item.calculated === null || publicYuan(item.calculated));
    });
}

function validReceipt(value: unknown): value is DsUsageReceipt {
  const item = record(value);
  if (!item || !Number.isSafeInteger(item.createdAt) || typeof item.createdAt !== "number"
    || item.createdAt < 0 || item.createdAt > 8.64e15) return false;
  const billing = record(item.billing);
  return typeof item.id === "string" && receiptId.test(item.id) && ownedKey(activity, item.activity)
    && ownedKey(providers, item.provider) && ownedKey(outcome, item.status)
    && (item.model === null || typeof item.model === "string" && safeId.test(item.model))
    && Array.isArray(item.meters) && item.meters.length <= 10 && item.meters.every(validMeter)
    && (item.sale === undefined || validSale(item.sale))
    && ownedKey(payment, billing?.state) && (billing?.state !== "wallet_settled" || settledMicros(billing.chargedAmount) !== null)
    && (billing?.state !== "customer_waiver" || settledMicros(billing.chargedAmount) === "0");
}

function parsePage(value: unknown): ReceiptPage {
  const result = record(value);
  if (!result || !Array.isArray(result.records) || result.records.length > 25 || !result.records.every(validReceipt)
    || (result.nextCursor !== null && (typeof result.nextCursor !== "string" || !safeCursor.test(result.nextCursor)))) {
    throw new Error("Invalid usage response");
  }
  const records = result.records.map(({ id, activity, createdAt, provider, model, status, meters, billing, sale }) => ({
    id, activity, createdAt, provider, model, status, sale,
    meters: meters.map(({ meter, unit, units }) => ({ meter, unit, units })),
    billing: { state: billing.state, chargedMicros: billing.state === "wallet_settled" || billing.state === "customer_waiver"
      ? settledMicros(billing.chargedAmount) : null },
  }));
  return { records, nextCursor: result.nextCursor, freeQuota: validFreeQuota(result.freeQuota) ? result.freeQuota : undefined };
}

function Receipt({ receipt }: { receipt: DisplayReceipt }) {
  const sale = receipt.sale;
  const date = new Date(receipt.createdAt);
  const micros = receipt.billing.chargedMicros === null ? null : BigInt(receipt.billing.chargedMicros);
  const fraction = micros === null ? "" : (micros % 1_000_000n).toString().padStart(6, "0").replace(/0+$/u, "").padEnd(2, "0");
  const charged = micros === null ? null : "¥" + numberFormat.format(micros / 1_000_000n) + "." + fraction;
  return <li className="usage-receipt">
    <div className="usage-receipt-heading">
      <h2>{activity[receipt.activity]}</h2>
      <time dateTime={date.toISOString()}>{dateFormat.format(date)}</time>
    </div>
    <p className="usage-receipt-details">
      {providers[receipt.provider]}{receipt.model ? " · " + receipt.model : ""} · {outcome[receipt.status]}
    </p>
    {receipt.meters.length ? <dl className="usage-receipt-meters">
      {receipt.meters.map(({ meter, unit, units }) => <div key={meter}>
        <dt>{meterLabel[meter]}</dt>
        <dd>{numberFormat.format(BigInt(units))} {unitLabel[unit]}</dd>
      </div>)}
    </dl> : !sale ? <p className="usage-receipt-details">暂无确认用量。</p> : null}
    {receipt.billing.state === "customer_waiver" && <p className="usage-receipt-payment">{payment.customer_waiver}</p>}
    {sale ? <>
      <dl className="usage-receipt-meters">
        {sale.estimated !== null ? <div><dt>预计金额</dt><dd>¥{sale.estimated}</dd></div> : null}
        {sale.maximum !== null ? <div><dt>报价上限</dt><dd>¥{sale.maximum}</dd></div> : null}
        {sale.calculated !== null ? <div><dt>按实际用量计算</dt><dd>¥{sale.calculated}</dd></div>
          : receipt.billing.state === "no_charge" ? <div><dt>按实际用量计算</dt>
            <dd>{sale.state === "pending" ? "等待用量" : "待核对"}</dd></div> : null}
        <div><dt>实扣金额</dt><dd>{charged ?? (receipt.billing.state === "no_charge" ? "未扣款" : "待核对")}</dd></div>
      </dl>
      {sale.lines.length ? <details className="usage-receipt-details">
        <summary>计量明细与价格版本</summary>
        <div>调用编号 {receipt.id}</div>
        {sale.lines.map(line => <div key={line.priceVersion}>
          <strong>{Object.hasOwn(meterLabel, line.meter) ? meterLabel[line.meter as keyof typeof meterLabel] : line.meter}</strong>
          <div>实际用量 {line.measuredUnits ?? "待核对"}{line.measuredUnits === null ? "" : " " + (unitLabel[line.unit as keyof typeof unitLabel] ?? line.unit)}
            {line.maximumUnits !== null ? " · 上限 " + line.maximumUnits + " " + (unitLabel[line.unit as keyof typeof unitLabel] ?? line.unit) : ""}</div>
          <div>价格版本 {line.priceVersion}</div>
          {line.billedPriceVersion ? <div>归属价格版本 {line.billedPriceVersion}</div> : null}
          {line.fxVersion ? <div>汇率版本 {line.fxVersion}</div> : null}
        </div>)}
      </details> : null}
    </> : null}
    {!sale && charged !== null ? <p className="usage-receipt-payment">
      {receipt.billing.state !== "customer_waiver" && `${payment.wallet_settled} · `}{charged}
    </p> : null}
  </li>;
}

type ReceiptState = ReceiptPage & { loaded: boolean };
const receiptKey = (item: DisplayReceipt) => item.activity + ":" + item.id;

interface UsageProps {
  context: string;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}
export function DsUsageReceipts(props: UsageProps) {
  const [calls, setCalls] = useState(false);
  return <>
    <div className="account-actions" aria-label="用量视图">
      <Button size="s" variant={calls ? "outlined" : "primary"} aria-pressed={!calls} onClick={() => setCalls(false)}>业务记录</Button>
      <Button size="s" variant={calls ? "primary" : "outlined"} aria-pressed={calls} onClick={() => setCalls(true)}>调用明细</Button>
    </div>
    <UsageList key={String(calls)} {...props} calls={calls} />
  </>;
}

function UsageList({ context, onSessionIssue, calls }: UsageProps & { calls: boolean }) {
  const [page, setPage] = useState<ReceiptState>({ records: [], nextCursor: null, loaded: false });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const pending = useRef<AbortController>();

  const load = useCallback(async (cursor: string | null) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError(false);
    try {
      const params = new URLSearchParams();
      if (calls) params.set("view", "calls");
      if (cursor) params.set("cursor", cursor);
      const query = params.size ? "?" + params : "";
      const response = await fetch("/api/account/usage" + query, {
        credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { "X-DS-CSRF": "1", "X-DS-Account-Context": context },
      });
      const data: unknown = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) {
        const code = record(data)?.error;
        if (typeof code === "string" && isSessionIssue(code)) {
          setPage({ records: [], nextCursor: null, loaded: false });
          onSessionIssue(context, code);
          return;
        }
        throw new Error("Usage receipts unavailable");
      }
      const next = parsePage(data);
      if (next.nextCursor && next.nextCursor === cursor) throw new Error("Invalid usage cursor");
      setPage(previous => {
        const records = cursor ? new Map(previous.records.map(item => [receiptKey(item), item])) : new Map<string, DisplayReceipt>();
        for (const item of next.records) records.set(receiptKey(item), item);
        return { records: [...records.values()], nextCursor: next.nextCursor, freeQuota: next.freeQuota ?? previous.freeQuota, loaded: true };
      });
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (pending.current === controller) {
        pending.current = undefined;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
  }, [context, onSessionIssue, calls]);

  useEffect(() => {
    void load(null);
    return () => {
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [load]);

  return <section aria-label="工具与聊天用量" className="usage-receipts">
    {page.freeQuota ? <section className="usage-monthly" aria-label="本月免费用量">
      <h2>本月免费用量</h2>
      <dl className="usage-receipt-meters">
        <div><dt>聊天消息</dt><dd>{page.freeQuota.questions} / {page.freeQuota.questionLimit} 条</dd></div>
        <div><dt>Token</dt><dd>{numberFormat.format(page.freeQuota.tokens)} / {numberFormat.format(page.freeQuota.tokenLimit)}</dd></div>
      </dl>
    </section> : null}
    {page.records.length ? <ul className="usage-receipt-list" aria-label="用量明细" aria-busy={loading}>
      {page.records.map(item => <Receipt key={receiptKey(item)} receipt={item} />)}
    </ul> : page.loaded && !error ? <p role="status">还没有用量记录。</p> : null}
    {loading ? <div role="status" className="usage-receipt-details">
      {page.loaded ? "正在加载更多记录…" : "正在加载用量记录…"}
      {!page.loaded ? <div className="skeleton-line" aria-hidden="true" /> : null}
    </div> : null}
    {error ? <p role="alert">{page.loaded ? "暂时无法加载更多记录。" : "暂时无法读取用量记录。"}</p> : null}
    {error || page.nextCursor ? <div className="account-actions">
      <Button type="button" variant="outlined" disabled={loading} onClick={() => void load(page.nextCursor)}>
        {error ? "重试加载" : "加载更多"}
      </Button>
    </div> : null}
  </section>;
}
