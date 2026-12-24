import type { DsUsageActivity } from "../contracts/ds-usage";
import type { MemoryModelTask } from "../ds-memory/model-cost";
import type { ExactPriceAmount } from "../contracts/ds-pricing";
import { formatCnyAmount } from "../ds-pricing/quote";
import { callSaleMatches, prepareCallSale, type CallSaleCap, type CallSaleScope,
  type PreparedCallSale } from "../ds-pricing/usage-sale";
import { supplierIdentifier } from "../ds-usage/calls";
import { fundedAmountMicros, fundedEvidenceDigest } from "./store";

/** One physical supplier dispatch. A retried business request can have several call IDs. */
export interface WalletSupplierCall extends CallSaleScope {
  id: string;
  requestId: string;
  sourceId: string;
  activity: DsUsageActivity | MemoryModelTask;
  thinking?: string | null;
}

export interface WalletSupplierQuote {
  sale: PreparedCallSale;
  digest: string;
  maximumMicros: string;
}

export function formatWalletDebitCeiling(amount: ExactPriceAmount): string {
  const micros = fundedAmountMicros(amount);
  if (micros === null) throw new Error("WALLET_QUOTE_AMOUNT_INVALID");
  return formatCnyAmount({ currency: amount.currency, minorUnits: { numerator: String(micros), denominator: "10000" } });
}

/** Obtain a quote with server-derived quantities before requesting authorization for a debit. */
export async function quoteWalletSupplierCall(db: D1Database, call: WalletSupplierCall,
  caps: readonly CallSaleCap[], at = Date.now()): Promise<WalletSupplierQuote | null> {
  const sale = await prepareCallSale(db, call.accountId, caps, at);
  return sale ? bindWalletSupplierQuote(call, sale, at) : null;
}

/** Bind an existing server-issued sale to a specific physical dispatch. */
export async function bindWalletSupplierQuote(call: WalletSupplierCall,
  sale: PreparedCallSale, at: number): Promise<WalletSupplierQuote | null> {
  if (![call.id, call.accountId, call.requestId, call.sourceId].every(value => supplierIdentifier(value))
    || call.id.startsWith("legacy_") || !Number.isSafeInteger(at)) return null;
  if (!sale.maximum || !callSaleMatches(sale, call, at)) return null;
  const maximumMicros = fundedAmountMicros(sale.maximum);
  if (!maximumMicros) return null;
  const digest = await fundedEvidenceDigest(["wallet-call-quote-v1", call.id, call.accountId,
    call.requestId, call.sourceId, call.activity, call.provider, call.model, call.thinking ?? null, sale]);
  return { sale, digest, maximumMicros: String(maximumMicros) };
}
