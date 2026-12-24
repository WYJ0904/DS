import { total } from "./common";

export const balanceEndpoint = "https://api.deepseek.com/user/balance";
const sqliteIntegerMaximum = 9_223_372_036_854_775_807n;

export function balanceFields(value: unknown) {
  const row = value && typeof value === "object" ? value as Record<string, unknown> : null;
  const currency = row?.currency;
  const amount = (s: unknown): s is string => typeof s === "string" && /^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,24})?$/u.test(s);
  if (currency !== "USD" && currency !== "CNY") return null;
  const available = row?.total_balance, granted = row?.granted_balance, purchased = row?.topped_up_balance;
  return amount(available) && amount(granted) && amount(purchased) && total([available]) === total([granted, purchased])
    ? { currency, available, granted, purchased } as const : null;
}

// Tool admission uses nonnegative SQLite integer micros. Billing snapshots also support
// an unavailable account with a negative balance or a finer reported precision.
function balanceMicros(value: string) {
  if (!/^(?:0|[1-9][0-9]{0,12})(?:\.\d{1,6})?$/u.test(value)) return null;
  const [major, fraction = ""] = value.split(".");
  const exact = BigInt(major) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
  return exact <= sqliteIntegerMaximum ? exact : null;
}
export function balanceRow(value: unknown) {
  const row = balanceFields(value);
  if (!row) return null;
  const amount = balanceMicros(row.available);
  return amount !== null && balanceMicros(row.purchased) !== null && balanceMicros(row.granted) !== null
    ? { currency: row.currency, total: amount } : null;
}
