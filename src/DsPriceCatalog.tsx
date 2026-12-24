import { useEffect, useId, useState } from "react";
import type { PriceMeter } from "../server/contracts/ds-pricing";
import type { PublicPriceCatalog, PublicPriceRow } from "../server/contracts/ds-public-prices";
import { Button } from "./deepseek-ui/Button";
import { Select } from "./deepseek-ui/Select";
import { IconChevronDownOutline14 } from "./icons";
import "./price-catalog.css";

const providerTitles: Record<string, string> = { deepseek: "DeepSeek", google: "Gemini", openai: "OpenAI" };
const modelTitles: Record<string, string> = { "deepseek-flash": "DeepSeek Flash", "deepseek-v4-pro": "DeepSeek V4 Pro" };
const meterTitles: Record<string, string> = {
  cached_input: "缓存读取", uncached_input: "普通输入", output: "输出", cache_write: "缓存写入",
  cache_storage: "缓存存储", reasoning: "推理输出", image_input: "图片输入", document_input: "文档输入",
  url_context: "网页读取", safety_output: "安全检查输出",
  image_cached_input: "图片输入（缓存命中）", image_uncached_input: "图片输入（缓存未命中）",
  image_input_cached_input: "图片输入（缓存命中）", image_input_uncached_input: "图片输入（缓存未命中）",
  document_input_cached_input: "文档输入（缓存命中）", document_input_uncached_input: "文档输入（缓存未命中）",
  native_web_cached_input: "模型联网结果（缓存命中）", native_web_uncached_input: "模型联网结果（缓存未命中）",
};
const serviceTitles: Record<string, string> = {
  standalone_search: "联网搜索", standalone_fetch: "网页读取", standalone_ocr: "文字识别",
  files: "文件解析", standalone_asr: "语音识别", standalone_tts: "语音合成",
};
const unitTitles: Record<string, string> = {
  token: "token", page: "页", second: "秒", request: "次请求", character: "字符", token_hour: "token·小时",
};
const formatTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short",
});
const formatQuantity = new Intl.NumberFormat("zh-CN");
const identifier = /^[a-zA-Z0-9.:/_-]{1,128}$/u;
const validId = (value: unknown) => typeof value === "string" && identifier.test(value);
const validTime = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const validAmount = (value: unknown) => typeof value === "string"
  && /^(?:0|[1-9][0-9]{0,127})(?:\.[0-9]{1,128}|\/[1-9][0-9]{0,127})?$/u.test(value);

function validMeter(meter: PriceMeter) {
  return meter && Object.hasOwn(providerTitles, meter.provider) && validId(meter.service)
    && (meter.model === null || validId(meter.model)) && validId(meter.meter) && validId(meter.unit);
}

function validRows(data: PublicPriceCatalog) {
  return data && (data.verifiedAt === null || validTime(data.verifiedAt))
    && (data.validUntil === null || validTime(data.validUntil))
    && Array.isArray(data.unavailableProviders) && data.unavailableProviders.every(provider => Object.hasOwn(providerTitles, provider))
    && Array.isArray(data.rows) && data.rows.every(row => validMeter(row) && row.currency === "CNY"
      && typeof row.units === "string" && /^[1-9][0-9]{0,63}$/u.test(row.units) && (row.state === "unavailable"
        || (validId(row.priceVersion) && (row.fxVersion === null || validId(row.fxVersion))
          && validTime(row.effectiveFrom) && validTime(row.reviewedAt) && validTime(row.validUntil)
          && row.effectiveFrom <= row.reviewedAt && row.reviewedAt < row.validUntil
          && (row.state === "published" && validAmount(row.amount)
            || row.state === "included" && validMeter(row.billedInMeter) && validId(row.billedPriceVersion)))));
}

function modelTitle(row: PriceMeter) {
  return row.model ? modelTitles[row.model] ?? providerTitles[row.provider] + " · " + row.model : providerTitles[row.provider] + " 工具";
}

function itemTitle(row: PriceMeter) {
  if (row.provider === "openai" && row.meter === "cache_write" && "state" in row && row.state === "published") return "缓存写入（30 分钟）";
  if (row.provider === "google" && row.meter === "cache_storage") return "显式缓存存储";
  return row.model ? meterTitles[row.meter] ?? row.meter : serviceTitles[row.service] ?? row.service;
}

function business(row: PriceMeter) {
  if (row.service === "standalone_search" || row.service === "standalone_fetch"
    || row.meter === "url_context" || row.meter.startsWith("native_web_")) return "联网与网页";
  if (row.service === "standalone_asr" || row.service === "standalone_tts") return "语音";
  if (row.service === "files" || row.service === "standalone_ocr" || row.meter.startsWith("image_") || row.meter.startsWith("document_input")) return "图片与文档";
  if (["cached_input", "cache_write", "cache_storage"].includes(row.meter)) return "缓存";
  return "模型输入与输出";
}

function displayUnit(row: PublicPriceRow) {
  if (row.unit === "second" && row.units === "3600") return "每小时音频";
  const unit = row.meter === "successful_requests" ? "次成功请求" : unitTitles[row.unit] ?? row.unit;
  return "每 " + formatQuantity.format(BigInt(row.units)) + " " + unit;
}

// Show a short approximation for recurring yuan fractions. The disclosure retains the exact amount.
function displayAmount(amount: string) {
  if (!amount.includes("/")) return "¥" + amount;
  const [n, d] = amount.split("/").map(BigInt);
  const scaled = (n * 1_000_000n + d / 2n) / d;
  if (!scaled) return "¥" + amount;
  const decimal = (scaled % 1_000_000n).toString().padStart(6, "0").replace(/0+$/u, "");
  return "≈¥" + (scaled / 1_000_000n).toString() + (decimal ? "." + decimal : "");
}

function PriceRecord({ row }: { row: PublicPriceRow }) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const [copied, setCopied] = useState("");
  const current = row.state !== "unavailable" && row.validUntil > Date.now();
  return <>
    <tr>
      <th scope="row">{itemTitle(row)}</th>
      <td>{displayUnit(row)}</td>
      <td>{current ? <button type="button" className="ds-price-toggle" aria-expanded={open}
        aria-controls={open ? detailsId : undefined} onClick={() => setOpen(value => !value)}>
        <span>{row.state === "included" ? "计入" + itemTitle(row.billedInMeter) : displayAmount(row.amount)}</span>
        <IconChevronDownOutline14 />
      </button> : <span className="ds-price-secondary">暂不可报价</span>}</td>
    </tr>
    {current && open ? <tr className="ds-price-expanded">
      <td colSpan={3} id={detailsId}>
        <dl aria-label={itemTitle(row) + "价格明细"}>
          <div><dt>核验状态</dt><dd>已核验</dd></div>
          {row.state === "published" && row.amount.includes("/") ? <div><dt>精确单价</dt><dd>{row.amount} 元</dd></div> : null}
          <div><dt>有效至</dt><dd>{formatTime.format(row.validUntil)}</dd></div>
          <div><dt>价格版本</dt><dd><code>{row.priceVersion}</code>{" "}
            <button type="button" className="ds-price-toggle" onClick={async () => {
              try { await navigator.clipboard.writeText(row.priceVersion); setCopied("已复制"); }
              catch { setCopied("复制失败，请手动选择"); }
            }}>复制版本号</button><span role="status">{copied}</span>
          </dd></div>
          {row.state === "included" ? <div><dt>归属价格版本</dt><dd>{row.billedPriceVersion}</dd></div> : null}
          {row.fxVersion ? <div><dt>汇率版本</dt><dd>{row.fxVersion}</dd></div> : null}
          <div><dt>生效时间</dt><dd>{formatTime.format(row.effectiveFrom)}</dd></div>
          <div><dt>核验时间</dt><dd>{formatTime.format(row.reviewedAt)}</dd></div>
        </dl>
      </td>
    </tr> : null}
  </>;
}

function options(items: Iterable<string>, all: string, label = (item: string) => item) {
  return [{ value: "", label: all }, ...[...new Set(items)].map(value => ({ value, label: label(value) }))];
}

export function DsPriceCatalog() {
  const [catalog, setCatalog] = useState<PublicPriceCatalog>();
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [category, setCategory] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/prices", { cache: "no-store", redirect: "error", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error("Pricing unavailable");
      const data = await response.json() as PublicPriceCatalog;
      if (!validRows(data)) throw new Error("Invalid pricing data");
      if (!controller.signal.aborted) {
        setCatalog(data);
        setUnavailable(false);
      }
    }).catch(() => { if (!controller.signal.aborted) setUnavailable(true); });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    const now = Date.now();
    const expiries = catalog?.rows.flatMap(row => row.state !== "unavailable" && row.validUntil > now ? [row.validUntil] : []) ?? [];
    if (!expiries.length) return;
    const timer = window.setTimeout(() => setRevision(old => old + 1), Math.min(...expiries) - now);
    return () => window.clearTimeout(timer);
  }, [catalog, revision]);

  const rows = catalog?.rows ?? [];
  const providerRows = rows.filter(row => !provider || row.provider === provider);
  const modelRows = providerRows.filter(row => !model || (row.model ?? "__tools") === model);
  const groups = new Map<string, PublicPriceRow[]>();
  const terms = query.trim().toLowerCase().split(/\s+/u);
  for (const row of modelRows) {
    const group = modelTitle(row);
    const searchText = [group, row.model, row.provider, providerTitles[row.provider], row.service, row.meter, itemTitle(row), business(row)].join(" ").toLowerCase();
    if ((category && business(row) !== category) || !terms.every(term => searchText.includes(term))) continue;
    const entries = groups.get(group) ?? [];
    entries.push(row);
    groups.set(group, entries);
  }
  function resetFilters() {
    setQuery(""); setProvider(""); setModel(""); setCategory("");
  }

  return <div className="ds-price-catalog">
    <p>DS 销售价以人民币计。当前服务未收费，记忆提取、总结和上下文压缩按实际使用的模型和计费项目查询。</p>
    {unavailable ? <p role="alert">暂时无法读取 DS 价目表。{" "}
      <Button type="button" variant="outlined" onClick={() => { setUnavailable(false); setRevision(old => old + 1); }}>重新加载</Button>
    </p> : null}
    {!catalog ? !unavailable && <p role="status">正在加载 DS 价目表…</p> : <>
      <div role="search" aria-label="筛选价目表" className="ds-price-filters">
        <input className="history-search" type="search" aria-label="搜索价目表" placeholder="搜索模型或计费项目" maxLength={160}
          value={query} onChange={event => setQuery(event.currentTarget.value)} />
        <div className="ds-price-selects">
          <Select ariaLabel="供应商" value={provider} options={options(rows.map(row => row.provider), "所有供应商", id => providerTitles[id])}
            onChange={value => { setProvider(value); setModel(""); setCategory(""); }} />
          <Select ariaLabel="模型" value={model} options={options(providerRows.map(row => row.model ?? "__tools"), "所有模型与服务",
            id => id === "__tools" ? "独立服务" : modelTitles[id] ?? id)}
            onChange={value => { setModel(value); setCategory(""); }} />
          <Select ariaLabel="业务类型" value={category} options={options(modelRows.map(business), "所有业务类型")} onChange={setCategory} />
        </div>
      </div>
      <p className="ds-price-secondary">{catalog.verifiedAt === null ? "当前没有已核验的价格。" :
        "最近核验于 " + formatTime.format(catalog.verifiedAt) + "（北京时间）。展开价格可查看版本及有效期。"}</p>
      {groups.size === 0 ? <div role="status">没有符合条件的计费项目。{" "}
        {query || model || category || provider ? <Button type="button" size="s" variant="outlined" onClick={resetFilters}>清除筛选</Button> : null}
      </div> : null}
      {[...groups].map(([group, entries]) => <section className="settings-section" key={group}>
        <h2>{group}</h2>
        {entries[0].model === "deepseek-flash" ? <p className="ds-price-secondary">
          图片和视频采样画面的分析沿用模型输入和输出单价，视频音轨转写按时长另计。
        </p> : null}
        <table aria-label={group + "价目"}>
          <thead><tr><th scope="col">计费项目</th><th scope="col">单位</th><th scope="col">DS 销售价</th></tr></thead>
          <tbody>{entries.map(row => <PriceRecord key={[row.provider, row.service, row.meter, row.unit].join(":")} row={row} />)}</tbody>
        </table>
      </section>)}
      {rows.some(row => row.state !== "unavailable" && row.fxVersion) ? <p className="ds-price-secondary">
        外币报价采用加拿大银行公布的每日参考汇率换算。<a href="https://www.bankofcanada.ca/rates/exchange/daily-exchange-rates/">免费查阅参考汇率</a>
      </p> : null}
    </>}
  </div>;
}
