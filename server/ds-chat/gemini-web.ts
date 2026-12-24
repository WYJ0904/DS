import type { ChatWebCall, ChatWebEvidence, ChatWebMode, ChatWebSource } from "../contracts/ds-tools";
import { fallbackWebTitle, providerWebUrl, webMetadataText } from "./web-metadata";

type Json = Record<string, unknown>;
type Source = Omit<ChatWebSource, "range">;
type Part = { text: string; offset: number };
type WireRange = { start: number; end: number; text: string };
const maxPublicRecords = 64;
const maxGroundingChunks = 256;
const maxSupports = 128;
const utf8 = new TextEncoder();

function object(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function hasEntries(value: unknown) {
  return Array.isArray(value) ? value.length > 0 : value != null;
}

function searches(mode: ChatWebMode) {
  return mode === "search" || mode === "search_and_read";
}

function reads(mode: ChatWebMode) {
  return mode === "read" || mode === "search_and_read";
}

export function geminiWebTools(mode: ChatWebMode) {
  const tools = [];
  if (searches(mode)) tools.push({ googleSearch: {} });
  if (reads(mode)) tools.push({ urlContext: {} });
  return tools;
}

function readStatus(raw: unknown) {
  switch (raw) {
    case "URL_RETRIEVAL_STATUS_SUCCESS": return { state: "completed", error: null } as const;
    case "URL_RETRIEVAL_STATUS_ERROR": return { state: "failed", error: "url_not_accessible" } as const;
    case "URL_RETRIEVAL_STATUS_PAYWALL": return { state: "failed", error: "url_paywall" } as const;
    case "URL_RETRIEVAL_STATUS_UNSAFE": return { state: "failed", error: "url_not_allowed" } as const;
    default: return null;
  }
}

function byteRange(raw: unknown, parts: readonly (Part | null)[]): WireRange | null {
  const segment = object(raw);
  if (!segment) return null;
  // Protobuf JSON omits a zero-valued partIndex or startIndex.
  const partIndex = count(segment.partIndex ?? 0);
  const start = count(segment.startIndex ?? 0);
  const end = count(segment.endIndex);
  const part = partIndex === null ? null : parts[partIndex];
  if (!part || start === null || end === null || start >= end) return null;
  const bytes = utf8.encode(part.text);
  if (end > bytes.length) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    const prefix = decoder.decode(bytes.subarray(0, start));
    const text = decoder.decode(bytes.subarray(start, end));
    if (typeof segment.text === "string" && segment.text !== text) return null;
    const position = part.offset + prefix.length;
    return { start: position, end: position + text.length, text };
  } catch {
    // A byte index inside a UTF-8 sequence does not identify a character boundary.
    return null;
  }
}

function codePointOffsets(answer: string) {
  const offsets = new Map<number, number>([[0, 0]]);
  let units = 0;
  let points = 0;
  for (const point of answer) {
    units += point.length;
    offsets.set(units, ++points);
  }
  return offsets;
}

/** REST candidate metadata consists of retrieval receipts and streamed grounding chunks. */
export class GeminiWebStream {
  readonly evidence: ChatWebEvidence = {
    calls: [], sources: [], usage: { search: null, fetch: null, imageSearch: null, toolInputTokens: null },
    complete: false, anomalies: [],
  };
  private readonly retrievals = new Map<string, ChatWebCall>();
  private readonly searchQueries = new Map<string, ChatWebCall>();
  private readonly chunks: (Source | null)[] = [];
  private readonly supports: { chunk: number; range: WireRange | null }[] = [];
  private readonly identifiers: string[];
  private searchSuggestions = false;
  private unrequestedSearch = false;
  private incompleteGrounding = false;
  private answerOffset = 0;

  constructor(private readonly mode: ChatWebMode, key: string, fileIdentifiers: readonly string[] = []) {
    this.identifiers = [key, ...fileIdentifiers];
  }

  private note(code: string) {
    if (!this.evidence.anomalies.includes(code)) this.evidence.anomalies.push(code);
  }

  usage(raw: unknown) {
    const usage = object(raw);
    if (!usage || usage.toolUsePromptTokenCount === undefined) return;
    const tokens = count(usage.toolUsePromptTokenCount);
    if (tokens === null) this.note("WEB_USAGE_INVALID");
    else this.evidence.usage.toolInputTokens = tokens;
  }

  private retrieve(raw: unknown) {
    const entry = object(raw);
    const url = providerWebUrl(entry?.retrievedUrl, this.identifiers);
    const outcome = readStatus(entry?.urlRetrievalStatus);
    if (!url || !outcome) {
      this.note("GEMINI_URL_RECEIPT_INVALID");
      return;
    }
    const previous = this.retrievals.get(url);
    if (!previous && this.retrievals.size >= maxPublicRecords) {
      this.note("WEB_CALL_LIMIT");
      return;
    }
    if (previous?.state === outcome.state && previous.error === outcome.error) return;
    const call: ChatWebCall = {
      id: previous?.id ?? "gemini-read-" + (this.retrievals.size + 1), tool: "read", action: "read_link", ...outcome,
    };
    this.retrievals.set(url, call);
    return call;
  }

  private findSources(metadata: Json, parts: readonly (Part | null)[]) {
    if ((metadata.groundingChunks != null && !Array.isArray(metadata.groundingChunks)) ||
      (metadata.groundingSupports != null && !Array.isArray(metadata.groundingSupports))) {
      this.incompleteGrounding = true;
    }
    if (Array.isArray(metadata.groundingChunks)) {
      for (const raw of metadata.groundingChunks) {
        if (this.chunks.length >= maxGroundingChunks) {
          this.note("WEB_SOURCE_LIMIT");
          this.incompleteGrounding = true;
          break;
        }
        const web = object(object(raw)?.web);
        const url = providerWebUrl(web?.uri, this.identifiers);
        // Keep invalid slots so later global chunk indices still point to the exact source.
        this.chunks.push(url ? {
          url, title: webMetadataText(web?.title, 512, this.identifiers) ?? fallbackWebTitle(url), publishedAt: null,
        } : null);
      }
    }
    if (!Array.isArray(metadata.groundingSupports)) return;
    for (const raw of metadata.groundingSupports) {
      const support = object(raw);
      const range = byteRange(support?.segment, parts);
      if (!range) this.note("WEB_CITATION_RANGE_INVALID");
      if (!Array.isArray(support?.groundingChunkIndices) || !support.groundingChunkIndices.length) {
        this.note("WEB_CITATION_INVALID");
        this.incompleteGrounding = true;
        continue;
      }
      for (const rawIndex of support.groundingChunkIndices) {
        if (this.supports.length >= maxSupports) {
          this.note("WEB_SOURCE_LIMIT");
          this.incompleteGrounding = true;
          return;
        }
        const chunk = count(rawIndex);
        if (chunk !== null && chunk < maxGroundingChunks) this.supports.push({ chunk, range });
        else {
          this.note("WEB_CITATION_INVALID");
          this.incompleteGrounding = true;
        }
      }
    }
  }

  private observeSearch(metadata: Json, events: ChatWebCall[]) {
    const suggestions = object(metadata.searchEntryPoint)?.renderedContent;
    // The isolated Search protocol observer does not retain or expose Google's HTML or query text.
    this.searchSuggestions ||= typeof suggestions === "string" && suggestions.length > 0;
    if (!Array.isArray(metadata.webSearchQueries)) return;
    for (const item of metadata.webSearchQueries) {
      if (this.searchQueries.size >= maxPublicRecords) {
        this.note("WEB_CALL_LIMIT");
        break;
      }
      const query = webMetadataText(item, 512, this.identifiers);
      if (!query || this.searchQueries.has(query)) continue;
      const call: ChatWebCall = {
        id: "gemini-search-" + (this.searchQueries.size + 1), tool: "search", action: "search", state: "completed", error: null,
      };
      this.searchQueries.set(query, call);
      events.push(call);
    }
  }

  observe(raw: unknown): ChatWebCall[] {
    const candidate = object(raw);
    const content = object(candidate?.content);
    const parts = (Array.isArray(content?.parts) ? content.parts : []).map(rawPart => {
      const part = object(rawPart);
      if (part?.thought === true || typeof part?.text !== "string") return null;
      const offset = this.answerOffset;
      this.answerOffset += part.text.length;
      return { offset, text: part.text };
    });
    const events: ChatWebCall[] = [];
    const retrievals = object(candidate?.urlContextMetadata)?.urlMetadata;
    if (reads(this.mode) && Array.isArray(retrievals)) {
      for (const rawReceipt of retrievals) {
        const call = this.retrieve(rawReceipt);
        if (call) events.push(call);
      }
      if (!retrievals.length || this.retrievals.size) this.evidence.usage.fetch = this.retrievals.size;
    }
    const grounding = object(candidate?.groundingMetadata);
    if (candidate?.groundingMetadata != null && !grounding) this.incompleteGrounding = true;
    if (grounding) {
      if (searches(this.mode)) {
        this.observeSearch(grounding, events);
        this.findSources(grounding, parts);
      } else if (grounding.searchEntryPoint != null || hasEntries(grounding.webSearchQueries) || hasEntries(grounding.imageSearchQueries)) {
        this.unrequestedSearch = true;
        this.note("GEMINI_SEARCH_METADATA_UNREQUESTED");
      } else {
        this.findSources(grounding, parts);
      }
    }
    if (events.length) this.evidence.calls = [...this.retrievals.values(), ...this.searchQueries.values()];
    return events;
  }

  searchMetadata() {
    return { distinctQueriesObserved: this.searchQueries.size, suggestionsReturned: this.searchSuggestions };
  }

  canPublishUrlContext() {
    if (this.mode !== "read" || this.unrequestedSearch) return false;
    // Without Search suggestions, positioned grounding is eligible only when
    // every source resolves to a successful URL Context retrieval in this run.
    if (this.incompleteGrounding || this.supports.some(support => !this.chunks[support.chunk]) ||
      this.chunks.some(source => !source || this.retrievals.get(source.url)?.state !== "completed")) {
      this.note("GEMINI_GROUNDING_UNVERIFIED");
      return false;
    }
    return true;
  }

  finish(answer: string) {
    const offsets = codePointOffsets(answer);
    const sources: ChatWebSource[] = [];
    const seen = new Set<string>();
    const cited = new Set<string>();
    for (const support of this.supports) {
      const source = this.chunks[support.chunk];
      if (!source || (!searches(this.mode) && this.retrievals.get(source.url)?.state !== "completed")) {
        this.note("WEB_CITATION_SOURCE_UNCONFIRMED");
        continue;
      }
      const wire = support.range;
      const start = wire ? offsets.get(wire.start) : undefined;
      const end = wire ? offsets.get(wire.end) : undefined;
      const range = wire && start !== undefined && end !== undefined && answer.slice(wire.start, wire.end) === wire.text
        ? { start, end } : null;
      if (!range) this.note("WEB_CITATION_RANGE_INVALID");
      const identifier = JSON.stringify([source.url, range]);
      if (seen.has(identifier)) continue;
      if (sources.length >= maxPublicRecords) {
        this.note("WEB_SOURCE_LIMIT");
        break;
      }
      seen.add(identifier);
      cited.add(source.url);
      sources.push({ ...source, range });
    }
    for (const [url, call] of this.retrievals) {
      if (call.state !== "completed" || cited.has(url)) continue;
      if (sources.length >= maxPublicRecords) {
        this.note("WEB_SOURCE_LIMIT");
        break;
      }
      sources.push({ url, title: fallbackWebTitle(url), publishedAt: null, range: null });
    }
    this.evidence.sources = sources;
    this.evidence.complete = true;
  }
}
