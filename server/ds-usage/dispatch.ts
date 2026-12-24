import { addExactPriceAmounts, quoteDsMeter, type PricingCurrency } from "../contracts/ds-pricing";
import type { ModelProvider } from "../contracts/ds-models";
import { loadPriceBook } from "../ds-pricing/catalog-store";
import { priceScopeKey, samePriceMeter } from "../ds-pricing/deepseek";
import { callSaleScopes, modelSaleCaps, type CallSaleCap, type CallSaleScope } from "../ds-pricing/usage-sale";

const denialStatuses = {
  SUPPLIER_PAUSED: 503,
  SUPPLIER_CAPACITY: 429,
  SUPPLIER_BUDGET_UNAVAILABLE: 503,
  SUPPLIER_BUDGET_EXCEEDED: 429,
} as const;

export class SupplierDispatchDenied extends Error {
  readonly status: number;
  constructor(readonly code: keyof typeof denialStatuses) {
    super(code);
    this.status = denialStatuses[code];
  }
}

// Denials always fail at D1. Diagnostics are best-effort and rate-limited per isolate.
const lastLoggedMinute = new Map<string, number>();

export function rethrowSupplierDispatchError(error: unknown, call: Pick<CallSaleScope, "provider" | "activity">): never {
  if (error instanceof Error) {
    const code = (Object.keys(denialStatuses) as (keyof typeof denialStatuses)[])
      .find(value => error.message.includes("DS_" + value));
    if (code) {
      if (code !== "SUPPLIER_CAPACITY") {
        const key = call.provider + ":" + code;
        const minute = Math.floor(Date.now() / 60_000);
        if (lastLoggedMinute.get(key) !== minute) {
          lastLoggedMinute.set(key, minute);
          console.warn(JSON.stringify({ event: "ds_supplier_dispatch_denied", code, provider: call.provider, activity: call.activity }));
        }
      }
      throw new SupplierDispatchDenied(code);
    }
  }
  throw error;
}

export function supplierBudgetCurrency(db: D1Database, provider: ModelProvider) {
  return db.prepare("SELECT currency FROM ds_supplier_dispatch_policies WHERE provider=? AND enabled=1")
    .bind(provider).first<PricingCurrency["code"]>("currency");
}

export async function supplierCostBound(db: D1Database, call: CallSaleScope, caps: readonly CallSaleCap[] | undefined,
  code: PricingCurrency["code"], startedAt: number) {
  if (!caps?.length) return null;
  const scopes = callSaleScopes(call);
  const required = call.model === null ? scopes : modelSaleCaps({ provider: call.provider, externalId: call.model },
    { inputCeiling: 0, outputTokens: 0 }).map(item => item.meter);
  if (!required.length || required.some(meter => !caps.some(cap => samePriceMeter(cap.meter, meter)))
    || new Set(caps.map(({ meter }) => priceScopeKey(meter))).size !== caps.length
    || caps.some(({ meter, units }) => !/^(?:0|[1-9][0-9]{0,63})$/u.test(units)
      || !scopes.some(expected => samePriceMeter(expected, meter)))) return null;
  const { versions } = await loadPriceBook(db, startedAt);
  const currency = { code, minorUnitExponent: 2 } as const;
  const amounts = [];
  const prices = [];
  let validUntil = Infinity;
  for (const { meter, units } of caps) {
    const result = quoteDsMeter(versions, meter, currency, startedAt);
    if (result.status !== "quoted") return null;
    const quote = result.quote;
    if (quote.kind === "included") {
      if (!caps.some(cap => samePriceMeter(cap.meter, quote.billedInMeter) && BigInt(cap.units) >= BigInt(units))) return null;
    } else {
      const { numerator, denominator } = quote.officialMinorUnitsPerUnit;
      amounts.push({ currency, minorUnits: { numerator: String(BigInt(numerator) * BigInt(units)), denominator } });
    }
    prices.push({ meter, units, version: quote.versionId });
    validUntil = Math.min(validUntil, quote.validUntil);
  }
  if (!amounts.length) return null;
  const { numerator, denominator } = addExactPriceAmounts(currency, amounts).minorUnits;
  const micros = (BigInt(numerator) * 10000n + BigInt(denominator) - 1n) / BigInt(denominator);
  if (micros < 1n || micros > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { micros: Number(micros), validUntil, prices };
}
