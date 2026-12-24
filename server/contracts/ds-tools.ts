export type ChatWebMode = "off" | "search" | "read" | "search_and_read";
export type ChatWebProtocol = "deepseek-chat-completions" | "deepseek-responses" | "gemini-stream-generate-content" | "openai-responses";

export interface ChatWebCapability {
  status: "supported" | "unsupported" | "unverified" | "unavailable";
  protocol: ChatWebProtocol;
  modes: Exclude<ChatWebMode, "off">[];
  standaloneModes?: ("search" | "read")[];
  platform?: true;
}

export type SearchPhase = "planning" | "reviewing" | "organizing" | "generating";

export interface ChatWebCall {
  id: string;
  tool: "search" | "read";
  action: "search" | "open_page" | "find_in_page" | "read_link";
  state: "running" | "completed" | "failed";
  error: string | null;
  url?: string;
  elapsedMs?: number;
  /** A supplementary source check that actually ran. */
  purpose?: "verification";
  /** Bounded details of a DS search dispatched on this account's behalf. */
  search?: { query: string; requested: number; received: number | null; dateMatched: number | null; accepted: number | null };
}

export interface ChatWebSource {
  url: string;
  title: string;
  publishedAt: string | null;
  historical?: { searchedAt: string; originalRef: number; excerpt: boolean };
  /** Unicode code point positions in the stored answer, end-exclusive. */
  range: { start: number; end: number } | null;
}

export interface ChatWebEvidence {
  /** Only DS-provided source links may be rendered for this response. */
  platform?: true;
  contextTruncated?: true;
  mode?: Exclude<ChatWebMode, "off">;
  calls: ChatWebCall[];
  sources: ChatWebSource[];
  searchScope?: {
    window?: { from: string; through: string; timeZone: string };
    verifiedCandidates: number;
    sourceHosts: number;
    events?: number;
    topic?: string;
    category?: string;
    region?: string;
    sourceLanguage?: string;
    strictLanguage?: boolean;
    timeHint?: string;
    answerLanguage?: string;
    contextBytes?: number;
    rejected?: { duplicate: number; outside: number; unknownDate: number; notSelected: number; unreviewed: number };
  };
  timing?: {
    planningMs: number[];
    reviewMs: number[];
    readyMs?: number;
    modelStartMs?: number;
    firstAnswerMs?: number;
    modelEndMs?: number;
    contextTokensEstimate?: number;
  };
  usage: { search: number | null; fetch: number | null; imageSearch: number | null; toolInputTokens?: number | null };
  complete: boolean;
  /** A terminal attempt that produced no usable sources. */
  outcome?: "no_results" | "unavailable" | "timeout";
  anomalies: string[];
  billing?: { category: "deepseek_native" | "gemini_url_context" | "gemini_grounding"; status: "included_in_tokens" | "unconfirmed" }
    | { category: "deepseek_standalone"; status: "provider_reported" | "unconfirmed"; successfulRequests: number | null };
}

export function isChatWebMode(value: unknown): value is ChatWebMode {
  return value === "off" || value === "search" || value === "read" || value === "search_and_read";
}

export function safeWebSourceUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 8192
    || Array.from(value).some(char => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/u, "");
    // The app delegates public URL retrieval to vendors; it never resolves or fetches user URLs.
    if (!host.includes(".") || host.startsWith("[") || /^[\d.]+$/u.test(host)
      || /\.(?:localhost|localdomain|local|internal|intranet|lan|corp|onion)$/u.test(host)
      || host === "home.arpa" || host.endsWith(".home.arpa")) return null;
    return url.href;
  } catch {
    return null;
  }
}
