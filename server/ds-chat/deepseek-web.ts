import type { ChatWebCall, ChatWebEvidence, ChatWebMode, ChatWebSource } from "../contracts/ds-tools";
import { containsProviderIdentifier, fallbackWebTitle, providerWebUrl, webMetadataText } from "./web-metadata";

type Json = Record<string, unknown>;
type SourceDetails = Omit<ChatWebSource, "range">;
type CallIdentity = Pick<ChatWebCall, "id" | "tool" | "action">;
const maxCalls = 64;
const maxSources = 64;
const maxReplayBytes = 128 * 1024;

function object(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function allowsSearch(mode: ChatWebMode) {
  return mode === "search" || mode === "search_and_read";
}

function allowsRead(mode: ChatWebMode) {
  return mode === "read" || mode === "search_and_read";
}

export function deepSeekWebTools(mode: ChatWebMode) {
  const tools = [];
  if (allowsSearch(mode)) tools.push({ type: "deepseek_web_search" });
  if (allowsRead(mode)) tools.push({ type: "deepseek_read_url" });
  return tools;
}

function sourceDetails(raw: unknown, identifiers: readonly string[]): SourceDetails | null {
  const item = object(raw);
  const url = providerWebUrl(item?.url, identifiers);
  if (!url) return null;
  return {
    url,
    title: webMetadataText(item?.title, 512, identifiers) ?? fallbackWebTitle(url),
    publishedAt: webMetadataText(item?.published_at, 128, identifiers),
  };
}

function callId(value: unknown, identifiers: readonly string[]) {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,160}$/.test(value) && !containsProviderIdentifier(value, identifiers)
    ? value : null;
}

function callIdentity(call: Json | null, identifiers: readonly string[]): CallIdentity | null {
  const id = callId(call?.id, identifiers);
  if (!id) return null;
  const action = object(call?.action)?.type;
  if (call?.type === "deepseek_read_url" && action === "read_link") return { id, tool: "read", action };
  if (call?.type === "deepseek_web_search" && (action === "search" || action === "open_page" || action === "find_in_page")) {
    return { id, tool: "search", action };
  }
  return null;
}

function failureCode(value: unknown) {
  switch (object(value)?.code) {
    case "url_not_accessible": return "url_not_accessible";
    case "url_not_allowed": return "url_not_allowed";
    case "unavailable": return "unavailable";
    default: return "unknown";
  }
}

function replayable(raw: unknown, identifiers: readonly string[]): raw is Json[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > maxCalls) return false;
  let signedRead = false;
  const seen = new Set<string>();
  for (const [stepIndex, rawStep] of raw.entries()) {
    const step = object(rawStep);
    if (!step || step.index !== stepIndex || !Array.isArray(step.calls) || step.calls.length === 0) return false;
    for (const [callIndex, rawCall] of step.calls.entries()) {
      const call = object(rawCall);
      const identity = callIdentity(call, identifiers);
      if (!call || !identity || seen.has(identity.id) || seen.size >= maxCalls || call.index !== callIndex ||
        (call.status !== "completed" && call.status !== "failed")) return false;
      seen.add(identity.id);
      if (identity.tool === "read" && call.kind === "read_link" && call.status === "completed" &&
        typeof call.signature === "string" && call.signature.length > 0) signedRead = true;
    }
  }
  return signedRead;
}

function replayPayload(raw: unknown, identifiers: readonly string[]) {
  if (!replayable(raw, identifiers)) return undefined;
  const payload = JSON.stringify(raw);
  if (containsProviderIdentifier(payload, identifiers) || new TextEncoder().encode(payload).length > maxReplayBytes) return undefined;
  return payload;
}

export function readDeepSeekReplay(payload: string | undefined, identifiers: readonly string[]) {
  if (!payload || containsProviderIdentifier(payload, identifiers) || new TextEncoder().encode(payload).length > maxReplayBytes) {
    return undefined;
  }
  try {
    const raw: unknown = JSON.parse(payload);
    // Reserialized JSON also catches secrets hidden by Unicode escapes in stored strings.
    return replayable(raw, identifiers) && !containsProviderIdentifier(JSON.stringify(raw), identifiers) ? raw : undefined;
  } catch {
    return undefined;
  }
}

export class DeepSeekWebStream {
  readonly evidence: ChatWebEvidence = {
    calls: [], sources: [], usage: { search: null, fetch: null, imageSearch: null }, complete: false, anomalies: [],
  };
  private readonly calls = new Map<string, ChatWebCall>();
  private readonly startKinds = new Map<string, string>();
  private readonly callSources = new Map<string, SourceDetails[]>();
  private terminalUsageSeen = false;

  constructor(private readonly mode: ChatWebMode, private readonly identifiers: readonly string[]) {}

  private note(code: string) {
    if (!this.evidence.anomalies.includes(code)) this.evidence.anomalies.push(code);
  }

  private record(call: ChatWebCall, terminal: boolean) {
    const old = this.calls.get(call.id);
    if (old && (old.tool !== call.tool || old.action !== call.action)) {
      this.note("WEB_CALL_CONFLICT");
      return;
    }
    if (!old && this.calls.size >= maxCalls) {
      this.note("WEB_CALL_LIMIT");
      return;
    }
    if (!old && !terminal && call.state !== "running") this.note("WEB_CALL_START_MISSING");
    if (old?.state === call.state && old.error === call.error) return;
    // A late start cannot reopen a completed call. The terminal snapshot can
    // correct a conflicting completion without creating a second receipt.
    if (old && old.state !== "running" && (!terminal || call.state === "running")) return;
    this.calls.set(call.id, call);
    this.evidence.calls = [...this.calls.values()];
    return call;
  }

  private convertCall(item: Json | null, phase: "started" | "completed" | "terminal"): ChatWebCall | null {
    const id = phase === "completed" ? callId(item?.id, this.identifiers) : null;
    const known = id ? this.calls.get(id) : undefined;
    let identity = callIdentity(item, this.identifiers);
    if (known && item) {
      // A completion may carry only the ID and result. Any supplied identity
      // fields must agree with the verified start; the final snapshot stays strict.
      const expectedType = known.tool === "read" ? "deepseek_read_url" : "deepseek_web_search";
      const expectedKind = this.startKinds.get(known.id);
      if ((item.type != null && item.type !== expectedType) ||
        (item.action != null && object(item.action)?.type !== known.action) ||
        (expectedKind !== undefined && item.kind != null && item.kind !== expectedKind)) {
        this.note("WEB_CALL_CONFLICT");
        return null;
      }
      identity = { id: known.id, tool: known.tool, action: known.action };
    }
    if (!identity || (identity.tool === "search" ? !allowsSearch(this.mode) : !allowsRead(this.mode))) {
      this.note("WEB_CALL_INVALID");
      return null;
    }
    if (phase === "started") return { ...identity, state: "running", error: null };
    if (item?.status === "completed") return { ...identity, state: "completed", error: null };
    if (item?.status === "failed") return { ...identity, state: "failed", error: failureCode(item.error) };
    this.note("WEB_CALL_INVALID");
    return null;
  }

  progress(raw: unknown) {
    const event = object(raw);
    if (raw === null || raw === undefined || event?.type === "step_reasoning_done") return;
    if (event?.type !== "call_started" && event?.type !== "call_completed") {
      this.note("WEB_EVENT_INVALID");
      return;
    }
    const item = object(event.call);
    const call = this.convertCall(item, event.type === "call_started" ? "started" : "completed");
    if (!call) return;
    const changed = this.record(call, false);
    if (changed?.state === "running" && typeof item?.kind === "string" && item.kind.length <= 32) {
      this.startKinds.set(changed.id, item.kind);
    }
    return changed;
  }

  usage(raw: unknown) {
    const usage = object(raw);
    if (!usage) return;
    this.terminalUsageSeen = true;
    if (usage.server_tool_use === undefined) return;
    const tools = object(usage.server_tool_use);
    if (!tools) {
      this.note("WEB_USAGE_INVALID");
      return;
    }
    const { tool_search, tool_fetch, tool_image_search } = tools;
    this.evidence.usage = {
      search: count(tool_search), fetch: count(tool_fetch), imageSearch: count(tool_image_search),
    };
    if ([tool_search, tool_fetch, tool_image_search].some(item => item !== undefined && count(item) === null)) {
      this.note("WEB_USAGE_INVALID");
    }
  }

  prematureMetadata() {
    this.note("WEB_EARLY_FINAL_METADATA");
  }

  private recordResult(call: ChatWebCall, raw: unknown) {
    const details = object(raw);
    const results = Array.isArray(details?.sources) ? details.sources : [];
    if (results.length > maxSources) this.note("WEB_SOURCE_LIMIT");
    const records = results.slice(0, maxSources);
    if (details?.page !== undefined) records.unshift(details.page);
    const sources: SourceDetails[] = [];
    for (const record of records) {
      const source = sourceDetails(record, this.identifiers);
      if (source) sources.push(source);
      else this.note("WEB_SOURCE_INVALID");
    }
    if (records.length) this.callSources.set(call.id, sources);
  }

  terminalCalls(raw: unknown) {
    if (raw === undefined) return;
    if (!Array.isArray(raw)) {
      this.note("WEB_CALL_INVALID");
      return;
    }
    if (raw.length > maxCalls) this.note("WEB_CALL_LIMIT");
    let checked = 0;
    const terminalIds = new Set<string>();
    for (const rawStep of raw.slice(0, maxCalls)) {
      const step = object(rawStep);
      if (!Array.isArray(step?.calls)) {
        this.note("WEB_CALL_INVALID");
        continue;
      }
      for (const item of step.calls) {
        if (++checked > maxCalls) {
          this.note("WEB_CALL_LIMIT");
          return;
        }
        const call = this.convertCall(object(item), "terminal");
        if (!call) continue;
        if (terminalIds.has(call.id)) {
          this.note("WEB_CALL_CONFLICT");
          this.callSources.delete(call.id);
          continue;
        }
        terminalIds.add(call.id);
        this.record(call, true);
        const receipt = this.calls.get(call.id);
        if (receipt?.state !== "completed" || receipt.tool !== call.tool || receipt.action !== call.action) continue;
        this.recordResult(call, item);
      }
    }
  }

  finish(answer: string, annotations: unknown, calls: unknown, allowReplay: boolean) {
    // The wire indexes count code points. Retain them verbatim after validating
    // against the exact assembled text, including markup and combining marks.
    const answerLength = Array.from(answer).length;
    const sources: ChatWebSource[] = [];
    const seen = new Set<string>();
    const cited = new Set<string>();
    const metadataByUrl = new Map<string, SourceDetails>();
    const readPages = new Set<string>();
    for (const call of this.evidence.calls) {
      if (call.state !== "completed") continue;
      for (const source of this.callSources.get(call.id) ?? []) {
        const old = metadataByUrl.get(source.url);
        if (!old) metadataByUrl.set(source.url, source);
        else if (!old.publishedAt && source.publishedAt) metadataByUrl.set(source.url, { ...old, publishedAt: source.publishedAt });
        if (call.tool === "read") readPages.add(source.url);
      }
    }
    if (annotations !== undefined && !Array.isArray(annotations)) this.note("WEB_CITATION_INVALID");
    for (const raw of Array.isArray(annotations) ? annotations : []) {
      if (sources.length >= maxSources) {
        this.note("WEB_SOURCE_LIMIT");
        break;
      }
      const annotation = object(raw);
      const citation = annotation?.type === "url_citation" ? object(annotation.url_citation) : null;
      const source = sourceDetails(citation, this.identifiers);
      if (!source) {
        this.note("WEB_CITATION_INVALID");
        continue;
      }
      const metadata = metadataByUrl.get(source.url);
      if (!metadata) {
        this.note("WEB_CITATION_SOURCE_UNCONFIRMED");
        continue;
      }
      const start = count(citation?.start_index);
      const end = count(citation?.end_index);
      const validRange = start !== null && end !== null && start < end && end <= answerLength;
      if (!validRange) this.note("WEB_CITATION_RANGE_INVALID");
      const range = validRange ? { start, end } : null;
      const identity = JSON.stringify([source.url, range]);
      if (seen.has(identity)) continue;
      seen.add(identity);
      cited.add(source.url);
      sources.push({
        ...source, title: source.title === fallbackWebTitle(source.url) ? metadata.title : source.title,
        publishedAt: metadata.publishedAt, range,
      });
    }
    for (const url of readPages) {
      if (sources.length >= maxSources) {
        this.note("WEB_SOURCE_LIMIT");
        break;
      }
      const source = metadataByUrl.get(url);
      if (source && !cited.has(url)) sources.push({ ...source, range: null });
    }
    const unresolved = this.evidence.calls.filter(call => call.state === "running");
    if (unresolved.length) {
      this.note("WEB_CALL_RESULT_MISSING");
      for (const call of unresolved) this.record({ ...call, state: "failed", error: "unavailable" }, true);
    }
    if (this.evidence.calls.length && Object.values(this.evidence.usage).every(value => value === null)) {
      this.note("WEB_USAGE_MISSING");
    }
    if (this.terminalUsageSeen && !this.evidence.calls.length && Object.values(this.evidence.usage).every(value => value === null)
      && !this.evidence.anomalies.includes("WEB_USAGE_INVALID")) {
      this.evidence.usage = { search: 0, fetch: 0, imageSearch: 0 };
    }
    this.evidence.sources = sources;
    this.evidence.complete = unresolved.length === 0 && !this.evidence.anomalies.includes("WEB_CALL_LIMIT");
    if (!sources.length && this.evidence.calls.length) {
      this.evidence.outcome = this.evidence.calls.some(call => call.state === "completed") ? "no_results" : "unavailable";
    }
    const hasSuccessfulRead = this.evidence.calls.some(call => call.tool === "read" && call.state === "completed");
    if (!allowReplay || !hasSuccessfulRead) return undefined;
    const payload = replayPayload(calls, this.identifiers);
    if (payload === undefined) this.note("WEB_REPLAY_UNAVAILABLE");
    return payload;
  }
}
