import type { ChatWebSource } from "../contracts/ds-tools";
import { chatRequestBodyBytes } from "../contracts/task11-chat";
import { containsProviderIdentifier, fallbackWebTitle, webMetadataText } from "../ds-chat/web-metadata";
import { supplierIdentifier } from "../ds-usage/calls";
import { readJsonObject } from "../http";
import { deepSeekStandaloneWebEndpoints, deepSeekToolMeter, type ToolDispatchOutcome } from "./charging";
import { privateUnifiedWebInput, publicUnifiedReadUrl, unifiedSearchDefaultCount, unifiedSearchMaximumCount,
  type UnifiedSearchWindow, type UnifiedWebRequest } from "./web-policy";

export type WebDocument = Omit<ChatWebSource, "range"> & {
  text: string; authority?: number; rerankScore?: number; truncated?: true;
};
type ProviderOutput = { documents: WebDocument[]; failure?: { code: string; status: number } };

// The encrypted D1 row also stores a duplicate citation index, request
// provenance, and AES-GCM overhead. A search may produce 50 long URLs.
const artifactContentBytes = 1_400_000;
const encoder = new TextEncoder();

function cleanText(value: unknown, apiKey: string) {
  if (typeof value !== "string" || containsProviderIdentifier(value, [apiKey])) return "";
  // Keep line breaks and tabs. Drop other controls and bidirectional overrides
  // before the text is inserted into the structured context.
  let text = "";
  for (const character of value.replace(/\r\n?/gu, "\n").trim()) {
    const code = character.charCodeAt(0);
    if ((code < 32 && code !== 9 && code !== 10) || code === 127
      || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    text += character;
  }
  return text.trim();
}

export function webTextPrefix(text: string, length: number) {
  const scalar = text.charCodeAt(length - 1);
  return text.slice(0, scalar >= 0xd800 && scalar <= 0xdbff ? length - 1 : length);
}

function explicitPublicationDate(text: string) {
  const found = text.match(/(?:[发發][布佈表][日时時][期间間]|刊登日期|公開日|掲載日|配信日|発行日|발행일|게시일|입력|published(?: on| at)?|publication date|posted(?: on)?)\s*[:：* _-]*\s*(20\d{2})\s*[-/.年년]\s*(\d{1,2})\s*[-/.月월]\s*(\d{1,2})/iu);
  if (!found) return null;
  const date = found[1] + "-" + found[2].padStart(2, "0") + "-" + found[3].padStart(2, "0");
  const stamp = Date.parse(date);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().startsWith(date) ? date : null;
}

function numericField(value: unknown, low: number, high: number, integer = false) {
  return typeof value === "number" && Number.isFinite(value) && value >= low && value <= high
    && (!integer || Number.isInteger(value)) ? value : undefined;
}

function document(raw: unknown, apiKey: string, targetUrl: string | undefined, needContent: boolean): WebDocument | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { title, url: rawUrl, summary, snippet, content, date, authority, rerank_score } = raw as Record<string, unknown>;
  const candidate = targetUrl ?? rawUrl;
  const url = typeof candidate === "string" ? publicUnifiedReadUrl(candidate, [apiKey]) : null;
  if (!url) return null;
  const summaryText = cleanText(summary, apiKey);
  const body = targetUrl || needContent ? cleanText(content, apiKey) : undefined;
  const text = targetUrl ? body : body || summaryText || cleanText(snippet, apiKey);
  if (!text) return null;
  const published = targetUrl ? null : webMetadataText(date, 128, [apiKey]);
  const calendarDay = published && /^\d{4}-\d{2}-\d{2}$/u.test(published) && Number.isFinite(Date.parse(published))
    && new Date(published).toISOString().startsWith(published) ? published : null;
  const rank = targetUrl ? undefined : numericField(rerank_score, 0, 3);
  const credibility = targetUrl ? undefined : numericField(authority, -1, 4, true);
  return { url, text,
    ...(rank === undefined ? {} : { rerankScore: rank }), ...(credibility === undefined ? {} : { authority: credibility }),
    title: webMetadataText(title, 512, [apiKey]) ?? fallbackWebTitle(url),
    publishedAt: published && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/iu.test(published)
      && Number.isFinite(Date.parse(published)) ? new Date(published).toISOString() : calendarDay ?? explicitPublicationDate(text) };
}

export function canonicalWebSource(raw: string) {
  const url = new URL(raw);
  url.hash = "";
  for (const key of Array.from(url.searchParams.keys())) {
    if (/^(?:utm_.+|gclid|fbclid|msclkid|ref)$/iu.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  const path = url.pathname.replace(/\/$/u, "");
  const parts = path.split("/").slice(1);
  // A compact article view and the full headline slug may end in the
  // same compound article ID. Keep query parameters that distinguish pages.
  const edition = parts.at(-1)?.match(/(?:^|-)(\d{1,4}\.\d{7,})$/u)?.[1];
  if (edition) return url.hostname.replace(/^www\./iu, "") + "/" + edition + url.search;
  const articleId = parts.at(-2) ?? "";
  const calendarId = /^(?:19|20|21)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])?$/u;
  const locale = /^(?:zh(?:-(?:hans|hant|cn|hk|tw))?|en(?:-(?:gb|us))?)$/iu;
  // Article IDs remain stable when a localized mirror translates the slug.
  // Calendar index paths can hold multiple different stories on the same day.
  const localizedArticle = parts.length >= 3 && /^\d{6,16}$/u.test(articleId) && !calendarId.test(articleId)
    ? "/" + parts.slice(locale.test(parts[0]) ? 1 : 0, -1).join("/") : path;
  return url.hostname.replace(/^www\./iu, "") + localizedArticle + url.search;
}

function publishedOn(value: string, timeZone: string) {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(value));
    return ["year", "month", "day"].map(field => parts.find(part => part.type === field)?.value).join("-");
  } catch {
    return "";
  }
}

export function webPublicationStatus(item: WebDocument, window: UnifiedSearchWindow) {
  if (!item.publishedAt) return "unknown";
  const day = publishedOn(item.publishedAt, window.timeZone);
  return !day ? "unknown" : day >= window.from && day <= window.through ? "in_window" : "outside_window";
}

function rankDocuments(documents: readonly WebDocument[], window?: UnifiedSearchWindow) {
  const dateRelevance = (item: WebDocument) => {
    if (!window) return 0;
    const status = webPublicationStatus(item, window);
    return status === "in_window" ? 1.5 : status === "outside_window" ? -1.5 : 0;
  };
  const score = (item: WebDocument) => (item.rerankScore ?? 1.5) + 0.18 * (item.authority ?? -1) + dateRelevance(item);
  const ranked = documents.toSorted((a, b) => score(b) - score(a)
    || (window ? (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "") : 0));
  const urls = new Set<string>();
  const content = new Set<string>();
  const selected: WebDocument[] = [];
  for (const item of ranked) {
    const key = canonicalWebSource(item.url);
    const text = item.text.normalize("NFKC").replace(/\s+/gu, " ").slice(0, 160).toLowerCase();
    if (urls.has(key) || (text.length >= 40 && content.has(text))) continue;
    urls.add(key);
    content.add(text);
    selected.push(item);
  }
  return selected;
}

/** Preserve room for independently metered provenance in the encrypted D1 artifact. */
function storableDocuments(documents: readonly WebDocument[]) {
  const output: WebDocument[] = [];
  let bytes = 2;
  for (const [index, item] of documents.entries()) {
    const room = Math.floor((artifactContentBytes - bytes) / (documents.length - index));
    let text = item.text;
    let bounded = item;
    if (encoder.encode(JSON.stringify(item)).length + 1 > room) {
      let low = 0;
      let high = text.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (encoder.encode(JSON.stringify({ ...item, text: webTextPrefix(text, middle), truncated: true })).length + 1 <= room) low = middle;
        else high = middle - 1;
      }
      if (!low) continue;
      text = webTextPrefix(text, low);
      bounded = { ...item, text, truncated: true };
    }
    bytes += encoder.encode(JSON.stringify(bounded)).length + 1;
    output.push(bounded);
  }
  return output;
}

function failed(code: string, status: number): ProviderOutput {
  return { documents: [], failure: { code, status } };
}

function httpFailure(status: number) {
  if (status >= 300 && status < 400) return failed("PROVIDER_REDIRECT", 502);
  if (status === 401) return failed("PROVIDER_KEY_INVALID", 502);
  if (status === 403) return failed("PROVIDER_DENIED", 502);
  if (status === 402 || status === 429) return failed("PROVIDER_QUOTA", 429);
  if (status === 408 || status === 504) return failed("WEB_STANDALONE_TIMEOUT", 504);
  return failed("WEB_STANDALONE_UNAVAILABLE", 503);
}

function requestId(response: Response, apiKey: string) {
  const value = supplierIdentifier(response.headers.get("x-request-id"), [apiKey]);
  return value && /^[a-z0-9][a-z0-9_.:-]{0,127}$/iu.test(value) ? value : undefined;
}

export async function dispatchUnifiedWeb(
  request: UnifiedWebRequest, apiKey: string, signal: AbortSignal, fetcher: typeof fetch,
): Promise<ToolDispatchOutcome<ProviderOutput>> {
  if (signal.aborted) return { status: "no_charge", value: failed("WEB_STANDALONE_UNAVAILABLE", 503) };
  if (request.operation === "search" && (privateUnifiedWebInput(request.query, [apiKey])
    || request.originalQuestion && privateUnifiedWebInput(request.originalQuestion, [apiKey]))) {
    return { status: "no_charge", value: failed("WEB_PRIVATE_INPUT", 400) };
  }
  if (request.operation === "read") {
    const approved = publicUnifiedReadUrl(request.url, [apiKey]);
    if (approved !== request.url) {
      return { status: "no_charge", value: failed("WEB_READ_URL_UNSAFE", 400) };
    }
  }
  const count = request.operation === "search" ? request.count ?? unifiedSearchDefaultCount : 1;
  if (request.operation === "search" && (!Number.isInteger(count) || count < 1 || count > unifiedSearchMaximumCount
    || !request.query.trim() || Array.from(request.query).length > 128
    || request.originalQuestion !== undefined && (!request.originalQuestion.trim() || Array.from(request.originalQuestion).length > 128))) {
    return { status: "no_charge", value: failed("WEB_SEARCH_QUERY_REQUIRED", 400) };
  }
  const body = request.operation === "read" ? { url: request.url }
    : { query: request.query, count, need_content: request.needContent === true,
      ...(request.originalQuestion ? { ori_question: request.originalQuestion } : {}) };
  // The user URL is JSON data. Only fixed DeepSeek endpoints receive network requests.
  const response = await fetcher(deepSeekStandaloneWebEndpoints[request.operation], {
    method: "POST", redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(request.operation === "read" ? 60_000 : 30_000)]),
    headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!response) return { status: "unknown" };
  const supplierRequestId = requestId(response, apiKey);
  if (response.status !== 200 || response.redirected) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "no_charge", value: httpFailure(response.redirected ? 302 : response.status), supplierRequestId };
  }
  const data = await readJsonObject(response, chatRequestBodyBytes).catch(() => null);
  if (!data) return { status: "unknown", supplierRequestId };
  const rows = request.operation === "read"
    ? typeof data.title === "string" && typeof data.content === "string" ? (data.content.length ? [data] : []) : null
    : Array.isArray(data.results) ? data.results as unknown[] : null;
  if (!rows) return { status: "unknown", supplierRequestId };
  if (!rows.length) return { status: "no_charge", rawUsage: { result_count: 0 },
    value: failed("WEB_STANDALONE_EMPTY", 422), supplierRequestId };
  const normalized = rows.slice(0, count).flatMap(row => document(row, apiKey,
    request.operation === "read" ? request.url : undefined, request.operation === "search" && request.needContent === true) ?? []);
  const documents = storableDocuments(request.operation === "search" ? rankDocuments(normalized, request.window) : normalized);
  return {
    status: "measured", rawUsage: { result_count: rows.length },
    value: documents.length ? { documents } : failed("WEB_STANDALONE_EMPTY", 422),
    usage: [{ meter: deepSeekToolMeter(request.operation), units: "1" }],
    supplierCost: { status: "unconfirmed", supplierRequestId: supplierRequestId ?? null },
  };
}
