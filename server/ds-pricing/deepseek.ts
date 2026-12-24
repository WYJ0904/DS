import type { OfficialRate, PriceMeter, PricingCurrency } from "../contracts/ds-pricing";

export const deepSeekPricingSource = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md";
export const deepSeekUsdPricingSource = "https://api-docs.deepseek.com/quick_start/pricing.md";
export const deepSeekCurrency = { code: "CNY", minorUnitExponent: 2 } as const satisfies PricingCurrency;
export const deepSeekUsdCurrency = { code: "USD", minorUnitExponent: 2 } as const satisfies PricingCurrency;
export const deepSeekModelPrices = ["deepseek-flash", "deepseek-v4-pro"] as const;
export const deepSeekChatMeters = ["cached_input", "uncached_input", "output"] as const;
type DeepSeekModel = typeof deepSeekModelPrices[number];
type DeepSeekChatMeter = typeof deepSeekChatMeters[number];

export function canonicalDeepSeekPriceModel(model: string): DeepSeekModel | undefined {
  if (model === "deepseek-flash" || model === "deepseek-v4-flash" || model === "deepseek-v4-flash-vision-exp") return "deepseek-flash";
  return model === "deepseek-v4-pro" ? model : undefined;
}

export function deepSeekChatPriceMeter(model: DeepSeekModel, meter: DeepSeekChatMeter): PriceMeter {
  return { provider: "deepseek", model, service: "chat_completions", meter, unit: "token" };
}

const tools = {
  search: { service: "standalone_search", meter: "successful_requests", unit: "request", units: "1000" },
  read: { service: "standalone_fetch", meter: "successful_requests", unit: "request", units: "1000" },
  ocr: { service: "standalone_ocr", meter: "pages", unit: "page", units: "1000" },
  parse: { service: "files", meter: "pages", unit: "page", units: "1000" },
  tts: { service: "standalone_tts", meter: "characters", unit: "character", units: "10000" },
  asr: { service: "standalone_asr", meter: "audio_duration", unit: "second", units: "3600" },
} as const;

export type DeepSeekToolPrice = keyof typeof tools;

function toolScope(key: DeepSeekToolPrice) {
  const { service, meter, unit, units } = tools[key];
  return { meter: { provider: "deepseek", model: null, service, meter, unit } satisfies PriceMeter, units };
}

type TariffRate = Omit<OfficialRate, "receipt">;

export interface DeepSeekTariff {
  meter: PriceMeter;
  rates: readonly TariffRate[];
}

interface TariffScope { meter: PriceMeter; units: string }
export const deepSeekPublicScopes: readonly TariffScope[] = [
  ...deepSeekModelPrices.flatMap(model => deepSeekChatMeters.map(meter => ({ meter: deepSeekChatPriceMeter(model, meter), units: "1000000" }))),
  ...Object.keys(tools).map(key => toolScope(key as DeepSeekToolPrice)),
];

export function samePriceMeter(first: PriceMeter, second: PriceMeter) {
  return first?.provider === second.provider && first?.service === second.service && first?.model === second.model
    && first?.meter === second.meter && first?.unit === second.unit;
}

export function priceScopeKey(meter: PriceMeter) {
  return JSON.stringify([meter.provider, meter.service, meter.model, meter.meter, meter.unit]);
}

const drift = (): never => { throw new Error("OFFICIAL_PRICING_SOURCE_CHANGED"); };
const compact = (value: string) => value.normalize("NFKC").replace(/\s+/gu, "");
const textOf = (value: string) => compact(value.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1"));

function sectionTable(doc: string, title: string) {
  const sections = doc.split(/^## /gmu).slice(1);
  const matching = sections.filter(section => section.split("\n")[0].trim() === title);
  if (matching.length !== 1) return drift();
  const table = matching[0].split("\n").map(line => line.trim())
    .filter(line => line.startsWith("|") && line.endsWith("|"))
    .map(line => line.slice(1, -1).split("|").map(cell => cell.trim()));
  if (table.length < 3 || !table[1].every(cell => /^:?-{2,}:?$/u.test(cell))) return drift();
  return { header: table[0], rows: table.slice(2) };
}

function assertHeaders(actual: readonly string[], expected: readonly string[]) {
  if (actual.length !== expected.length || !expected.every((label, index) => compact(actual[index]) === compact(label))) drift();
}

export function officialPriceMinorUnits(text: string, currency: PricingCurrency["code"]): OfficialRate["priceMinorUnits"] {
  // Only the explicit currency for this authority is accepted. Do not recover from unknown
  // units, locale separators, zero entries, spellings or missing decimals.
  const cell = compact(text);
  const units = currency === "CNY" && cell.endsWith("元") ? cell.slice(0, -1)
    : currency === "USD" && cell.startsWith("$") ? cell.slice(1) : "";
  const amount = /^(0|[1-9][0-9]{0,9})(?:\.([0-9]{1,6}))?$/u.exec(units);
  if (!amount) return drift();
  const decimal = (amount[2] ?? "").replace(/0+$/u, "");
  const magnitude = BigInt(amount[1] + decimal);
  if (magnitude <= 0n) return drift();
  const scale = 10n ** BigInt(decimal.length);
  return scale >= 100n ? { numerator: magnitude.toString(), denominator: (scale / 100n).toString() }
    : { numerator: (magnitude * 100n / scale).toString(), denominator: "1" };
}

function rate(currency: PricingCurrency["code"], id: string, units: string, cell: string,
  basis: TariffRate["basis"] = "list"): TariffRate {
  return { id, basis, priceForUnits: units, priceMinorUnits: officialPriceMinorUnits(cell, currency) };
}

const pricingLabels = {
  CNY: {
    title: "模型 & 价格", models: "模型细节", modelColumn: "模型", priceRow: "价格", peak: "高峰时段", offPeak: "空闲时段",
    modelBilling: { cached_input: "百万tokens输入/(缓存命中)", uncached_input: "百万tokens输入/(缓存未命中)", output: "百万tokens输出" },
    basic: ["项目", "计费单位", "价格"], web: "Search 与 Fetch API 价格",
    search: "Search API(文字)", fetch: "Fetch API", requestUnit: "每 1,000 次成功请求",
    pages: "文件解析与 OCR 价格", pageItem: "文件解析、OCR API", pageUnit: "每 1,000 页",
    speech: "语音价格", speechColumns: ["API", "计费单位", "刊例价", "限时折扣价(5 折)"],
    asr: "语音识别(ASR)", tts: "语音合成(TTS)", ttsUnit: "每 10,000 字符", asrUnit: "每小时音频",
  },
  USD: {
    title: "Models & Pricing", models: "Model Details", modelColumn: "MODEL", priceRow: "PRICING", peak: "PEAK", offPeak: "OFF-PEAK",
    modelBilling: { cached_input: "1MINPUTTOKENS/(CACHEHIT)", uncached_input: "1MINPUTTOKENS/(CACHEMISS)", output: "1MOUTPUTTOKENS" },
    basic: ["Item", "Unit", "Price"], web: "Search & Fetch API Pricing",
    search: "Search API (text)", fetch: "Fetch API", requestUnit: "Per 1,000 successful requests",
    pages: "File Parsing & OCR Pricing", pageItem: "File parsing, OCR API", pageUnit: "Per 1,000 pages",
    speech: "Speech Pricing", speechColumns: ["API", "Unit", "List price", "Limited-time price (50% off)"],
    asr: "Speech to Text (ASR)", tts: "Text to Speech (TTS)", ttsUnit: "Per 10,000 characters", asrUnit: "Per hour of audio",
  },
} as const;

function modelTariffs(doc: string, currency: PricingCurrency["code"]): DeepSeekTariff[] {
  const labels = pricingLabels[currency];
  const { header, rows } = sectionTable(doc, labels.models);
  assertHeaders(header.map(cell => cell.replace(/\([0-9]+\)$/u, "")),
    [labels.modelColumn, labels.modelColumn, labels.modelColumn, ...deepSeekModelPrices]);
  const pricing = rows.filter(row => compact(row[0] ?? "").startsWith(labels.priceRow));
  if (pricing.length !== deepSeekChatMeters.length * 2 || !pricing.every(row => row.length === header.length
    && compact(row[0]).replace(/\([0-9]+\)$/u, "") === labels.priceRow)) return drift();
  return deepSeekModelPrices.flatMap((model, index) => deepSeekChatMeters.map(meter => {
    const cells = pricing.filter(row => compact(row[1]) === labels.modelBilling[meter]);
    const peak = cells.filter(row => compact(row[2]) === labels.peak);
    const offPeak = cells.filter(row => compact(row[2]) === labels.offPeak);
    if (cells.length !== 2 || peak.length !== 1 || offPeak.length !== 1) return drift();
    return { meter: deepSeekChatPriceMeter(model, meter), rates: [
      rate(currency, "peak", "1000000", peak[0][index + 3]), rate(currency, "off_peak", "1000000", offPeak[0][index + 3]),
    ] };
  }));
}

function tablePrice(doc: string, section: string, header: readonly string[], label: string, unit: string,
  knownRows: readonly string[]): string[] {
  const table = sectionTable(doc, section);
  assertHeaders(table.header, header);
  // A new tier or row could change the governing maximum. Keep exact
  // current table coverage until the adapter is reviewed for that change.
  if (table.rows.length !== knownRows.length || knownRows.some(known =>
    table.rows.filter(row => textOf(row[0] ?? "") === compact(known)).length !== 1)) return drift();
  const rows = table.rows.filter(row => textOf(row[0] ?? "") === compact(label));
  if (rows.length !== 1 || rows[0].length !== header.length || compact(rows[0][1]) !== compact(unit)) return drift();
  return rows[0].slice(2);
}

/** Narrow adapter tied to reviewed official row names, units, and coverage. */
function parseDeepSeekPrices(document: string, currency: PricingCurrency["code"]): readonly DeepSeekTariff[] {
  const doc = document.replace(/\r\n?/gu, "\n");
  const labels = pricingLabels[currency];
  if (!doc.startsWith("# " + labels.title + "\n")) return drift();
  const webRows = [labels.search, labels.fetch];
  const one = (key: Exclude<DeepSeekToolPrice, "asr">, cell: string) => {
    const scope = toolScope(key);
    return { meter: scope.meter, rates: [rate(currency, "standard", scope.units, cell)] };
  };
  const groups: (() => DeepSeekTariff[])[] = [
    () => modelTariffs(doc, currency),
    () => [one("search", tablePrice(doc, labels.web, labels.basic, labels.search, labels.requestUnit, webRows)[0])],
    () => [one("read", tablePrice(doc, labels.web, labels.basic, labels.fetch, labels.requestUnit, webRows)[0])],
    () => {
      const pages = tablePrice(doc, labels.pages, labels.basic, labels.pageItem, labels.pageUnit, [labels.pageItem]);
      return [one("ocr", pages[0]), one("parse", pages[0])];
    },
    () => {
      const tts = tablePrice(doc, labels.speech, labels.speechColumns, labels.tts, labels.ttsUnit, [labels.tts, labels.asr]);
      return [{ meter: toolScope("tts").meter,
        rates: [rate(currency, "list", "10000", tts[0]), rate(currency, "promotion", "10000", tts[1], "promotion")] }];
    },
    () => {
      const asr = tablePrice(doc, labels.speech, labels.speechColumns, labels.asr, labels.asrUnit, [labels.tts, labels.asr]);
      return [{ meter: toolScope("asr").meter,
        rates: [rate(currency, "list", "3600", asr[0]), rate(currency, "promotion", "3600", asr[1], "promotion")] }];
    },
  ];
  const tariffs = groups.flatMap(read => {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "OFFICIAL_PRICING_SOURCE_CHANGED") throw error;
      return [];
    }
  });
  return tariffs.length ? tariffs : drift();
}

export const parseDeepSeekCnyPrices = (document: string) => parseDeepSeekPrices(document, "CNY");
export const parseDeepSeekUsdPrices = (document: string) => parseDeepSeekPrices(document, "USD");
