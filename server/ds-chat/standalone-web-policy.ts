import { safeWebSourceUrl, type ChatWebMode } from "../contracts/ds-tools";
import { planPublicWebSearch, publicUnifiedReadUrl } from "../ds-tools/web-policy";
import { promptWebUrls } from "./web-metadata";

export interface StandaloneWebEnvironment {
  DS_CHAT_WEB_STANDALONE_ENABLED?: string;
  DS_CHAT_WEB_STANDALONE_BUDGET_CALLS?: string;
  DS_CHAT_WEB_STANDALONE_READ_HOSTS?: string;
  DS_CHAT_WEB_PRO_SEARCH?: string;
}

export type StandaloneSettings = { budget: number; readHosts: readonly string[] };
export type StandaloneWebPlan = { endpoint: "search"; query: string; budget: number }
  | { endpoint: "fetch"; url: string; budget: number };
export const standaloneWebContextBytes = 4096;
export const standaloneSearchCount = 3;

function configuredHost(value: string) {
  const host = value.trim().toLowerCase();
  if (host.length > 253 || host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) return null;
  const url = safeWebSourceUrl("https://" + host);
  if (!url || new URL(url).hostname !== host || /\.(?:test|invalid|example)$/u.test(host)) return null;
  return host;
}

export function standaloneSettings(env: StandaloneWebEnvironment): StandaloneSettings | null {
  const configuredBudget = env.DS_CHAT_WEB_STANDALONE_BUDGET_CALLS ?? "";
  const budget = Number(configuredBudget);
  if (env.DS_CHAT_WEB_STANDALONE_ENABLED !== "true" || !/^[1-9]\d*$/u.test(configuredBudget)
    || !Number.isSafeInteger(budget)) return null;
  return { budget, readHosts: standaloneReadHosts(env.DS_CHAT_WEB_STANDALONE_READ_HOSTS) };
}

export function standaloneReadHosts(config?: string) {
  return [...new Set((config ?? "").split(",").flatMap(value => configuredHost(value) ?? []))];
}

export function standaloneEndpoint(mode: ChatWebMode, env: StandaloneWebEnvironment) {
  if (mode === "search" && env.DS_CHAT_WEB_PRO_SEARCH === "standalone") return "search" as const;
  if (mode === "read") return "fetch" as const;
  return null;
}

function standaloneReadUrl(raw: string, hosts: readonly string[], blockedValues: readonly string[]) {
  if (!/^https:\/\//iu.test(raw) || /[\s\\]/u.test(raw)) return null;
  const safe = publicUnifiedReadUrl(raw, blockedValues);
  if (!safe) return null;
  const url = new URL(safe);
  if (url.port || url.search || !hosts.includes(url.hostname)) return null;
  try {
    // Explicitly trusted hosts only. Reject encoded control characters,
    // scheme-like routes and URL indirection in the submitted path.
    const path = decodeURIComponent(url.pathname);
    if (/[%:\\]/u.test(path) || path.startsWith("//")
      || Array.from(path).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function planStandaloneWeb(endpoint: "search" | "fetch", prompt: string, settings: StandaloneSettings,
  blockedValues: readonly string[] = []): { plan: StandaloneWebPlan } | { error: string } {
  if (endpoint === "search") {
    const result = planPublicWebSearch(prompt, blockedValues);
    if ("error" in result) return result;
    return { plan: { endpoint, query: result.request.query, budget: settings.budget } };
  }
  const urls = promptWebUrls(prompt);
  if (!urls.length) return { error: "WEB_READ_URL_REQUIRED" };
  const approved = urls.map(url => standaloneReadUrl(url, settings.readHosts, blockedValues));
  if (approved.some(url => url === null)) return { error: "WEB_READ_URL_UNSAFE" };
  const distinct = [...new Set(approved)];
  if (distinct.length !== 1) return { error: "WEB_READ_URL_LIMIT" };
  return { plan: { endpoint, url: distinct[0]!, budget: settings.budget } };
}
