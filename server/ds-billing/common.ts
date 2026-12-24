import { readJsonObject } from "../http";

export const suppliers = ["deepseek", "openai", "gemini"] as const;
export type Supplier = typeof suppliers[number];
export type BillingEnvironment = {
  DB: D1Database;
  DS_DEEPSEEK_BALANCE_KEY?: string;
  DS_OPENAI_ADMIN_KEY?: string;
  DS_OPENAI_ORGANIZATION_ID?: string;
  DS_OPENAI_PROJECT_ID?: string;
  DS_GOOGLE_BILLING_SERVICE_ACCOUNT?: string;
  DS_GOOGLE_BILLING_TABLE?: string;
  DS_GOOGLE_BILLING_PROJECT?: string;
  DS_GOOGLE_BILLING_LOCATION?: string;
};
export type BillingLine = {
  periodStart: number; periodEnd: number; category: string; metric: string; quantity: string;
  unit: string; currency: string | null; label: string; evidence: Record<string, unknown>;
};
export type Sample = {
  scope: string; periodStart: number; periodEnd: number; throughAt: number | null; lines: BillingLine[];
};
export class BillingError extends Error {}
export function fail(code: string): never { throw new BillingError(code); }
export function object(value: unknown): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== "object") return fail("INVALID_RESPONSE");
  return value as Record<string, unknown>;
}
export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : fail("INVALID_RESPONSE");
}
export function field(value: unknown, max = 256): string {
  return typeof value === "string" && value.length > 0 && value.length <= max && Array.from(value).every(c => c.charCodeAt(0) >= 32)
    ? value : fail("INVALID_RESPONSE");
}
export function decimal(value: unknown): string {
  const s = String(value);
  // Providers may serialize a sub-micro charge using exponent notation.
  const match = /^(-?)(\d{1,18})(?:\.(\d{1,24}))?(?:[eE]([+-]?\d{1,2}))?$/u.exec(s);
  if (!match || Math.abs(Number(match[4] ?? 0)) > 24) return fail("INVALID_AMOUNT");
  const digits = match[2] + (match[3] ?? "");
  const point = match[2].length + Number(match[4] ?? 0);
  const integer = (point <= 0 ? "0" : digits.slice(0, point).padEnd(point, "0")).replace(/^0+(?=\d)/u, "");
  const fraction = ("0".repeat(Math.max(0, -point)) + digits.slice(Math.max(0, point))).replace(/0+$/u, "");
  return (integer === "0" && !fraction ? "" : match[1]) + integer + (fraction ? "." + fraction : "");
}
export function total(values: string[]): string {
  const scale = values.reduce((size, s) => Math.max(size, s.split(".")[1]?.length ?? 0), 0);
  const sum = values.reduce((n, s) => {
    const [whole, fraction = ""] = s.split(".");
    return n + BigInt(whole + fraction.padEnd(scale, "0"));
  }, 0n);
  const digits = (sum < 0n ? -sum : sum).toString().padStart(scale + 1, "0");
  const result = scale ? digits.slice(0, -scale) + "." + digits.slice(-scale).replace(/0+$/u, "") : digits;
  return (sum < 0n ? "-" : "") + result.replace(/\.$/u, "");
}
export async function json(fetcher: typeof fetch, url: string | URL, init: RequestInit) {
  const response = await fetcher(url, { ...init, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(20000) });
  if (!response.ok || response.redirected) {
    await response.body?.cancel();
    return fail("UPSTREAM_HTTP_" + response.status);
  }
  return await readJsonObject(response, 2_000_000);
}
