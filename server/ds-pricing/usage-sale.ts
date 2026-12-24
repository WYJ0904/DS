import type { ContextBudget } from "../ds-context/budget";
import type { ResolvedModel } from "../ds-models/store";
import { addExactPriceAmounts, type ExactPriceAmount, type PriceMeter } from "../contracts/ds-pricing";
import type { ModelProvider } from "../contracts/ds-models";
import type { SupplierCallResult } from "../ds-usage/calls";
import { publicScopes } from "./authorities";
import { loadPriceBook } from "./catalog-store";
import { canonicalDeepSeekPriceModel, deepSeekCurrency, priceScopeKey, samePriceMeter } from "./deepseek";
import { quoteCnySale, replayCnyVersions, type CnyQuoteReference } from "./quote";
import { normalizeCallSaleMeters } from "./usage-meters";

export interface CallSaleCap {
  meter: PriceMeter;
  units: string;
  estimateUnits?: string;
}

export interface CallSaleLine {
  reference: CnyQuoteReference;
  units: string | null;
  amount: ExactPriceAmount | null;
}

export interface PreparedCallSale {
  accountId: string;
  quotedAt: number;
  validUntil: number;
  lines: CallSaleLine[];
  estimated: ExactPriceAmount | null;
  maximum: ExactPriceAmount | null;
}

const inputAlternatives = new Set(["uncached_input", "cached_input", "cache_write"]);

function sharedInputLines<T extends { reference: CnyQuoteReference; units: string | null }>(lines: readonly T[]) {
  const input = lines.filter(line => line.reference.meter.model !== null
    && line.reference.meter.unit === "token" && inputAlternatives.has(line.reference.meter.meter));
  const limit = input[0]?.units;
  return input.length > 1 && limit != null && input.every(line => line.units === limit) ? input : [];
}

function exceedsAmount(amount: ExactPriceAmount, ceiling: ExactPriceAmount) {
  const value = amount.minorUnits;
  const limit = ceiling.minorUnits;
  return BigInt(value.numerator) * BigInt(limit.denominator) > BigInt(limit.numerator) * BigInt(value.denominator);
}

function maximumLineAmount(lines: readonly CallSaleLine[]) {
  const input = new Set(sharedInputLines(lines));
  const amounts: ExactPriceAmount[] = [];
  let largestInput: ExactPriceAmount | undefined;
  for (const line of lines) {
    if (!line.amount) continue;
    if (!input.has(line)) {
      amounts.push(line.amount);
      continue;
    }
    if (!largestInput || exceedsAmount(line.amount, largestInput)) largestInput = line.amount;
  }
  if (largestInput) amounts.push(largestInput);
  return addExactPriceAmounts(deepSeekCurrency, amounts);
}

/** Reduce a confirmed ceiling to the bounds of the fitted physical request,
 * keeping the confirmed price and FX versions for every meter. */
export async function narrowCallSale(db: D1Database, sale: PreparedCallSale, caps: readonly CallSaleCap[]): Promise<PreparedCallSale | null> {
  if (!caps.length || !sale.maximum) return null;
  const book = await loadPriceBook(db, sale.quotedAt);
  const quantities = new Map(caps.map(cap => [priceScopeKey(cap.meter), cap.units]));
  if (quantities.size !== caps.length) return null;
  const lines: CallSaleLine[] = [];
  for (const line of sale.lines) {
    const key = priceScopeKey(line.reference.meter);
    const quantity = quantities.get(key);
    if (quantity === undefined) {
      if (line.units === null) lines.push(line);
      continue;
    }
    if (!units(quantity) || line.units === null || BigInt(quantity) > BigInt(line.units)) return null;
    const replay = replayCnyVersions(book.versions, book.fx, line.reference, quantity);
    if (replay.status === "blocked") return null;
    quantities.delete(key);
    lines.push({ reference: line.reference, units: quantity, amount: replay.amount });
  }
  if (quantities.size || !lines.some(line => line.amount !== null)) return null;
  const maximum = maximumLineAmount(lines);
  if (exceedsAmount(maximum, sale.maximum)) return null;
  return { accountId: sale.accountId, quotedAt: sale.quotedAt, validUntil: sale.validUntil, lines,
    estimated: null, maximum };
}

export interface CallSaleScope {
  accountId: string;
  provider: ModelProvider;
  model: string | null;
  activity: string;
}

const units = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,63})$/u.test(value);
const standaloneServices: Record<string, string> = {
  read: "standalone_fetch", search: "standalone_search", parse: "files", ocr: "standalone_ocr",
  voice_asr: "standalone_asr", video_asr: "standalone_asr", voice_tts: "standalone_tts",
};

export function callSaleScopes(call: Pick<CallSaleScope, "provider" | "model" | "activity">) {
  if (call.model === null) {
    return publicScopes.map(scope => scope.meter).filter(meter => meter.provider === call.provider && meter.model === null
      && meter.service === standaloneServices[call.activity]);
  }
  const model = call.provider === "deepseek" ? canonicalDeepSeekPriceModel(call.model) : call.model;
  return publicScopes.map(scope => scope.meter).filter(meter => meter.provider === call.provider && meter.model === model);
}

export function modelSaleCaps(model: Pick<ResolvedModel, "provider" | "externalId">,
  budget: Pick<ContextBudget, "inputCeiling" | "outputTokens">,
  estimate?: { inputTokens: number; outputTokens: number }): CallSaleCap[] {
  const scopes = callSaleScopes({ provider: model.provider, model: model.externalId, activity: "chat" });
  return scopes.filter(meter => ["cached_input", "uncached_input", "cache_write", "output"].includes(meter.meter)
    // Implicit writes are included in uncached input and have no separate planned quantity.
    && (meter.meter !== "cache_write" || model.provider === "openai"))
    .map(meter => ({
      meter, units: String(meter.meter === "output" ? budget.outputTokens : budget.inputCeiling),
      ...(estimate ? { estimateUnits: String(meter.meter === "output" ? Math.min(estimate.outputTokens, budget.outputTokens)
        : meter.meter === "uncached_input" ? Math.min(estimate.inputTokens, budget.inputCeiling) : 0) } : {}),
    }));
}

export function voiceSaleCaps(activity: "voice_asr" | "voice_tts", units: number): CallSaleCap[] {
  return callSaleScopes({ provider: "deepseek", model: null, activity }).map(meter => ({
    meter, units: String(units), estimateUnits: String(units),
  }));
}

type Book = Awaited<ReturnType<typeof loadPriceBook>>;

function buildCallSale(book: Book, accountId: string, meters: readonly PriceMeter[], at: number,
  caps?: ReadonlyMap<string, CallSaleCap>): PreparedCallSale | null {
  const lines: CallSaleLine[] = [];
  const estimates: ExactPriceAmount[] = [];
  let validUntil = Infinity;
  for (const meter of meters) {
    const cap = caps?.get(priceScopeKey(meter));
    const result = quoteCnySale(book.versions, book.fx, meter, cap?.units ?? "0", at);
    if (result.status === "blocked") {
      if (cap) return null;
      continue;
    }
    const { price, fx } = result.lock;
    if (caps && !cap && (price.kind !== "included" || !caps.has(priceScopeKey(price.billedInMeter)))) continue;
    if (cap && price.kind === "included" && !caps?.has(priceScopeKey(price.billedInMeter))) return null;
    const reference: CnyQuoteReference = { meter, quotedAt: at, priceVersion: price.versionId, fxVersion: fx?.id ?? null,
      billedPriceVersion: price.kind === "included" ? price.billedPriceVersionId : null };
    lines.push({ reference, units: cap?.units ?? null, amount: cap ? result.amount : null });
    validUntil = Math.min(validUntil, result.lock.validUntil);
    if (cap) {
      if (cap.estimateUnits !== undefined) {
        const estimate = quoteCnySale(book.versions, book.fx, meter, cap.estimateUnits, at);
        if (estimate.status === "blocked") return null;
        estimates.push(estimate.amount);
      }
    }
  }
  if (!lines.length) return null;
  return { accountId, quotedAt: at, validUntil, lines,
    maximum: caps ? maximumLineAmount(lines) : null,
    estimated: caps && estimates.length === caps.size ? addExactPriceAmounts(deepSeekCurrency, estimates) : null };
}

/** Called with server-derived quantity caps before consent. All supplied lines must be quotable. */
export async function prepareCallSale(db: D1Database, accountId: string, caps: readonly CallSaleCap[], at = Date.now()) {
  if (!caps.length || caps.length > 64 || caps.some(cap => !units(cap.units) || cap.estimateUnits !== undefined
    && (!units(cap.estimateUnits) || BigInt(cap.estimateUnits) > BigInt(cap.units)))) return null;
  const byKey = new Map(caps.map(cap => [priceScopeKey(cap.meter), cap]));
  if (byKey.size !== caps.length || caps.some(cap => !publicScopes.some(({ meter }) => samePriceMeter(cap.meter, meter)))) return null;
  const [first] = caps;
  if (caps.some(cap => cap.meter.provider !== first.meter.provider || cap.meter.service !== first.meter.service
    || cap.meter.model !== first.meter.model)) return null;
  const meters = publicScopes.map(scope => scope.meter).filter(meter => meter.provider === first.meter.provider
    && meter.service === first.meter.service && meter.model === first.meter.model);
  return buildCallSale(await loadPriceBook(db, at), accountId, meters, at, byKey);
}

/** Free or platform-funded calls lock only available versions; missing prices leave their sale pending. */
export async function observeCallSale(db: D1Database, call: CallSaleScope, at: number) {
  const meters = callSaleScopes(call);
  if (!meters.length) return null;
  // A price read failure leaves an unpriced, unbilled dispatch eligible for the existing free path.
  const book = await loadPriceBook(db, at).catch(() => null);
  return book ? buildCallSale(book, call.accountId, meters, at) : null;
}

/** A confirmed quote belongs to exactly this account and physical model or tool service. */
export function callSaleMatches(sale: PreparedCallSale, call: CallSaleScope, at: number) {
  const scopes = callSaleScopes(call);
  return sale.accountId === call.accountId && sale.lines.length > 0 && sale.maximum !== null && sale.quotedAt <= at && at < sale.validUntil
    && sale.lines.every(line => line.reference.quotedAt === sale.quotedAt && scopes.some(scope => samePriceMeter(scope, line.reference.meter)));
}

export interface MeasuredSaleLine {
  reference: CnyQuoteReference;
  units: string;
  amount: ExactPriceAmount;
}

interface CompletedSale {
  state: "calculated" | "reconciliation_required";
  reason: "NO_LOCKED_PRICE" | "USAGE_UNVERIFIED" | "METER_UNVERIFIED" | "LOCKED_PRICE_UNVERIFIED" | "CAP_EXCEEDED" | null;
  amount: ExactPriceAmount | null;
  lines: MeasuredSaleLine[] | null;
}

const pending = (reason: NonNullable<CompletedSale["reason"]>): CompletedSale =>
  ({ state: "reconciliation_required", reason, amount: null, lines: null });

export async function calculateCallSale(db: D1Database, call: CallSaleScope, result: SupplierCallResult,
  lines: readonly CallSaleLine[], quotedAt: number): Promise<CompletedSale> {
  if (!lines.length) return pending("NO_LOCKED_PRICE");
  if (result.incomplete || (!result.meters?.length && result.submittedTtsCharacters === undefined)) {
    return pending("USAGE_UNVERIFIED");
  }
  const quantities = normalizeCallSaleMeters(call, result, lines);
  if (!quantities?.length) return pending("METER_UNVERIFIED");
  // Keep the terminal supplier evidence even when the historical price book cannot be read.
  const book = await loadPriceBook(db, quotedAt).catch(() => null);
  if (!book) return pending("LOCKED_PRICE_UNVERIFIED");
  const measured: MeasuredSaleLine[] = [];
  let exceedsCap = false;
  for (const { meter, units: quantity } of quantities) {
    const line = lines.find(item => samePriceMeter(item.reference.meter, meter));
    if (!line || line.reference.quotedAt !== quotedAt || !units(quantity)
      || measured.some(item => samePriceMeter(item.reference.meter, meter))) return pending("METER_UNVERIFIED");
    const replayed = replayCnyVersions(book.versions, book.fx, line.reference, quantity);
    if (replayed.status === "blocked") return pending("LOCKED_PRICE_UNVERIFIED");
    if (line.units !== null && BigInt(quantity) > BigInt(line.units)) exceedsCap = true;
    measured.push({ reference: line.reference, units: quantity, amount: replayed.amount });
  }
  const sharedInput = sharedInputLines(lines);
  const sharedLimit = sharedInput[0]?.units;
  if (sharedLimit != null) {
    const inputUnits = measured.filter(item => sharedInput.some(line => samePriceMeter(line.reference.meter, item.reference.meter)))
      .reduce((total, item) => total + BigInt(item.units), 0n);
    if (inputUnits > BigInt(sharedLimit)) exceedsCap = true;
  }
  return { state: exceedsCap ? "reconciliation_required" : "calculated", reason: exceedsCap ? "CAP_EXCEEDED" : null,
    amount: addExactPriceAmounts(deepSeekCurrency, measured.map(item => item.amount)), lines: measured };
}
