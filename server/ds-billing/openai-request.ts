import { readJsonObject } from "../http";
import { fail } from "./common";

export const openAiBillingFeeds = ["usage/completions", "usage/audio_transcriptions", "usage/audio_speeches", "costs"] as const;
export type OpenAiBillingFeed = typeof openAiBillingFeeds[number];

const quotaCodes = new Set(["insufficient_quota", "billing_hard_limit_reached", "billing_not_active"]);

/** Only known error categories may reach staff views and logs. */
async function errorCategory(response: Response) {
  let body: Record<string, unknown>;
  try {
    body = await readJsonObject(response, 4096);
  } catch {
    return "unknown";
  }
  const error = body.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return "unknown";
  const { code, type } = error as Record<string, unknown>;
  const values = [code, type];
  if (values.some(value => typeof value === "string" && quotaCodes.has(value))) return "quota";
  if (values.includes("invalid_api_key") || values.includes("insufficient_permissions")) return "permission";
  if (values.includes("rate_limit_exceeded") || values.includes("rate_limit_error") || values.includes("requests") || values.includes("tokens")) {
    return "rate_limit";
  }
  return "unknown";
}

function retryAfterMs(headers: Headers) {
  const milliseconds = headers.get("retry-after-ms");
  if (milliseconds && /^\d+(?:\.\d+)?$/u.test(milliseconds)) return Math.ceil(Number(milliseconds));
  const header = headers.get("retry-after");
  if (!header) return null;
  if (/^\d+(?:\.\d+)?$/u.test(header)) return Math.ceil(Number(header) * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

export function openAiBillingReader(fetcher: typeof fetch, headers: Record<string, string>) {
  const deadline = Date.now() + 180_000;
  let remainingRetries = 3;
  let remainingWaitMs = 30_000;
  return async function read(endpoint: OpenAiBillingFeed | "project", url: string | URL) {
    const code = "OPENAI_" + endpoint.replace("/", "_").toUpperCase();
    for (let attempt = 0; ; attempt++) {
      const timeLeft = deadline - Date.now();
      if (timeLeft <= 0) return fail(code + "_SYNC_TIMEOUT");
      const signal = AbortSignal.timeout(Math.min(timeLeft, 20_000));
      const response = await fetcher(url, { headers, redirect: "manual", cache: "no-store", signal })
        .catch(() => fail(code + (signal.aborted ? "_TIMEOUT" : "_TRANSPORT_ERROR")));
      if (response.ok && !response.redirected) return await readJsonObject(response, 2_000_000);

      const category = await errorCategory(response);
      const retry = response.status === 429 && (category === "rate_limit" || category === "unknown");
      const after = retryAfterMs(response.headers);
      const wait = after ?? 1000 * 2 ** attempt + Math.floor(Math.random() * 250);
      const accepted = retry && attempt < 2 && remainingRetries > 0 && wait <= remainingWaitMs && wait < deadline - Date.now();
      const diagnostic = { event: "ds_openai_billing_http_error", endpoint, status: response.status,
        category, attempt: attempt + 1, retryAfterMs: Number.isFinite(after) ? after : null, retryInMs: accepted ? wait : null };
      if (!accepted) {
        console.error(JSON.stringify(diagnostic));
        return fail(code + "_HTTP_" + response.status + "_" + category.toUpperCase());
      }
      console.warn(JSON.stringify(diagnostic));
      remainingRetries--;
      remainingWaitMs -= wait;
      await new Promise<void>(resolve => setTimeout(resolve, wait));
    }
  };
}
