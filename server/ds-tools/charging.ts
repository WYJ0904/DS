import {
  addExactPriceAmounts, calculateQuotedSale, quoteDsMeter, type DsPriceQuote, type ExactPriceAmount, type PriceMeter,
  type PricingCurrency, type ReviewedPriceVersion, type SupplierCostEvidence,
} from "../contracts/ds-pricing";
import { normalizeModelUsage } from "../ds-usage/model-usage";
import { beginSupplierCall, finishSupplierCall, SupplierDispatchDenied, supplierIdentifier, type SupplierMeter } from "../ds-usage/calls";
import { deepSeekCurrency } from "../ds-pricing/deepseek";
import { loadCurrentReviewedPrices } from "../ds-pricing/store";
import { fundedAmountMicros, fundedEvidenceDigest } from "../ds-wallet/store";
import { beginAuthorizedWalletSupplierCall, finishWalletSupplierCall, releaseWalletSupplierCall, settleWalletSupplierCall,
  type WalletSupplierReservation } from "../ds-wallet/supplier-call";
import { createFundedToolWallet, type FundedToolWallet } from "../ds-wallet/tool-port";
import { finishUnbilledUsage, reserveUnbilledUsage } from "../ds-chat/account-usage";
import { GenerationError } from "../ds-chat/providers";
import { productionSupplierActorFence, productionSupplierToolReady, supplierBalanceFreshnessMs, type ProductionSupplierToolRuntime,
  type VerifiedSupplierBalance, type ProviderBalanceFailure,
  type SponsoredSupplierLane, type ProductionSponsoredToolRuntime, type ProductionAdminToolRuntime }
  from "./production-admission";
import { sharedSponsorBudgetFence, sharedSupplierBudgetFence, sponsoredGenerationHoldsReady } from "./stock-fence";

export { sharedSponsorBudgetFence, sharedSupplierBudgetFence, sponsoredGenerationHoldsReady } from "./stock-fence";

export type MeteredToolOperation = "search" | "read" | "ocr" | "vision" | "parse" | "video_frames" | "video_asr";

export const deepSeekStandaloneWebEndpoints = {
  search: "https://api.deepseek.com/v1/tools/search",
  read: "https://api.deepseek.com/v1/tools/fetch",
} as const;

export interface ToolChargeAttribution {
  accountId: string;
  key: string;
  operation: MeteredToolOperation;
  inputDigest: string;
  tokenHold?: number;
  requestId?: string;
}

export interface ToolMeterCap { meter: PriceMeter; maxUnits: string }
export interface ToolMeterUsage { meter: PriceMeter; units: string }

export type ToolDispatchOutcome<T> = (
  | { status: "measured"; value: T | null; usage: readonly ToolMeterUsage[]; supplierCost: SupplierCostEvidence; tokens?: number }
  /** Expected only with supplier evidence that the call was not billed, or if nothing was sent. */
  | { status: "no_charge"; value: T | null; supplierRequestId?: string }
  | { status: "unknown"; supplierRequestId?: string }) & { rawUsage?: Record<string, unknown>; actualModel?: string };

export interface ToolChargeAuthorization {
  accountId: string;
  id: string;
  expiresAt: number;
  currency: PricingCurrency;
  versions: readonly ReviewedPriceVersion[];
  maximumSaleMicros?: number;
}

interface ReservedMeter { quote: DsPriceQuote; maxUnits: string }

export interface ToolLockedPrice {
  meters: readonly ReservedMeter[];
  maximumSale: ExactPriceAmount;
  validUntil: number;
}

export interface ToolMeasuredUsage {
  meters: readonly (ToolMeterUsage & { priceVersionId: string; sale: ExactPriceAmount })[];
  sale: ExactPriceAmount;
  supplierCost: SupplierCostEvidence;
}

type ToolChargeDenial = "authorization_required" | "balance_insufficient" | "budget_insufficient" | "wallet_unavailable";

export type ToolChargeError = ToolChargeDenial | ProviderBalanceFailure | "BILLING_NOT_READY" | "TOOL_SCOPE_INVALID"
  | "TOOL_OPERATION_CONFLICT" | "TOOL_ALREADY_DISPATCHED" | "PRICE_UNVERIFIED"
  | "TOOL_CHARGE_RECORD_UNAVAILABLE" | "TOOL_USAGE_UNCONFIRMED" | "TOOL_SETTLEMENT_PENDING" | "FREE_MONTHLY_LIMIT";

interface ToolEventContext { usageEventId: string; reservationId?: string | null; price?: ToolLockedPrice; dispatchExpiresAt?: number }
class WalletToolDispatchDenied extends Error {
  constructor(readonly reason: ToolChargeError) { super(reason); }
}
export interface ToolDispatchContext extends ToolEventContext {
  /** Wrap only a separately metered supplier POST, after any local checks or free file transfer. */
  paidFetch(transport: typeof fetch): typeof fetch;
}

export interface ToolChargeReceipt {
  usageEventId: string;
  supplierRequestId: string | null;
  usage: readonly ToolMeterUsage[];
  state: "settled" | "no_charge" | "reconciliation_required";
}

export type MeteredToolResult<T> = { status: "complete"; value: T | null; receipt: ToolChargeReceipt }
  | { status: "blocked" | "duplicate" | "reconciliation_required"; reason: ToolChargeError };

interface ToolWalletEvent {
  accountId: string;
  operation: MeteredToolOperation;
  usageEventId: string;
}

interface ToolWalletAdmission extends ToolWalletEvent {
  authorizationId: string;
  authorizationExpiresAt: number;
  price: ToolLockedPrice;
  idempotencyKey: string;
}

interface ToolWalletReservation { id: string; expiresAt: number }

export interface ToolChargeWallet {
  /** Atomically enforce current authorization, balance, and all applicable account budgets. */
  reserve(admission: ToolWalletAdmission): Promise<{ status: "reserved"; reservation: ToolWalletReservation }
    | { status: ToolChargeDenial }>;
  verifyReservation(admission: ToolWalletAdmission & { reservationId: string }): Promise<boolean>;
  /** Idempotently close the original reserve key, even when its response did not arrive. */
  release(event: ToolWalletEvent & { reservationId: string | null; reserveIdempotencyKey: string; idempotencyKey: string }): Promise<void>;
  /** Idempotent settlement of actual usage within the held ceiling. */
  settle(event: ToolWalletEvent & { reservationId: string; usage: ToolMeasuredUsage; idempotencyKey: string }): Promise<{ id: string } | null>;
}

interface IsolatedToolChargingRuntime {
  mode: "isolated_mock";
  now?: () => number;
  /** Resolve fresh server-side account authorization and reviewed prices. */
  authorize(attribution: ToolChargeAttribution): Promise<ToolChargeAuthorization | null>;
  wallet: ToolChargeWallet;
}

interface AccountFundedToolRuntime extends Omit<IsolatedToolChargingRuntime, "mode" | "wallet"> {
  mode: "account_funded";
  db: D1Database;
  accountId: string;
  wallet: FundedToolWallet;
}

const fundedToolRuntimes = new WeakSet<AccountFundedToolRuntime>();
export type ToolChargingRuntime = IsolatedToolChargingRuntime | AccountFundedToolRuntime | ProductionSupplierToolRuntime;

function supplierRuntime(runtime: ToolChargingRuntime): runtime is ProductionSupplierToolRuntime {
  return runtime.mode === "production_admin_supplier" || runtime.mode === "production_platform_sponsored";
}

/** The caller resolves current account eligibility and explicit spending consent per operation. */
export function createAccountFundedToolRuntime(db: D1Database, actor: { userId: string; tokenDigest: string },
  authorizeSpend: (attribution: ToolChargeAttribution) => Promise<
    Pick<ToolChargeAuthorization, "id" | "expiresAt" | "maximumSaleMicros"> | null
  >): ToolChargingRuntime {
  const runtime: AccountFundedToolRuntime = Object.freeze({
    mode: "account_funded", db, accountId: actor.userId, wallet: createFundedToolWallet(db, actor),
    async authorize(attribution: ToolChargeAttribution) {
      if (attribution.accountId !== actor.userId) return null;
      const consent = await authorizeSpend(attribution);
      if (!consent || !Number.isSafeInteger(consent.maximumSaleMicros) || (consent.maximumSaleMicros ?? 0) < 1) return null;
      return { ...consent, accountId: actor.userId, versions: await loadCurrentReviewedPrices(db), currency: deepSeekCurrency };
    },
  });
  fundedToolRuntimes.add(runtime);
  return runtime;
}

export function toolChargingReady(runtime?: ToolChargingRuntime | null): runtime is ToolChargingRuntime {
  return runtime?.mode === "isolated_mock" || runtime != null && supplierRuntime(runtime) && productionSupplierToolReady(runtime)
    || runtime?.mode === "account_funded" && fundedToolRuntimes.has(runtime);
}

const pageServices = { ocr: "standalone_ocr", parse: "files" } as const;
const webServices = { search: "standalone_search", read: "standalone_fetch" } as const;
const visionTokenMeters = ["uncached_input", "cached_input", "output"] as const;
export const deepSeekAsrMaxSeconds = 120;
type VisionTokenMeter = (typeof visionTokenMeters)[number];

export function deepSeekToolMeter(operation: Exclude<MeteredToolOperation, "vision" | "video_frames">): PriceMeter {
  if (operation === "search" || operation === "read") {
    return { provider: "deepseek", model: null, service: webServices[operation], meter: "successful_requests", unit: "request" };
  }
  if (operation === "video_asr") return { provider: "deepseek", model: null, service: "standalone_asr", meter: "audio_duration", unit: "second" };
  return { provider: "deepseek", model: null, service: pageServices[operation], meter: "pages", unit: "page" };
}

/** DeepSeek ASR reports actual audio milliseconds and bills partial seconds as full seconds. */
export function deepSeekAsrUsage(durationMs: unknown): ToolMeterUsage | null {
  if (typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs < 1
    || durationMs > deepSeekAsrMaxSeconds * 1000) return null;
  return { meter: deepSeekToolMeter("video_asr"), units: String(Math.ceil(durationMs / 1000)) };
}

export function deepSeekVisionMeter(meter: VisionTokenMeter): PriceMeter {
  return { provider: "deepseek", model: "deepseek-flash", service: "chat_completions", meter, unit: "token" };
}

const stableId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:/-]{1,128}$/u.test(value);
const operationKey = /^[A-Za-z0-9._:/-]{1,256}$/u;
const unsigned = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/u.test(value);
const operations = new Set<MeteredToolOperation>(["search", "read", "ocr", "vision", "parse", "video_frames", "video_asr"]);
const denials = new Set<ToolChargeError>(["authorization_required", "balance_insufficient", "budget_insufficient", "wallet_unavailable",
  "DEEPSEEK_BALANCE_INSUFFICIENT", "DEEPSEEK_BALANCE_INVALID", "DEEPSEEK_BALANCE_UNAVAILABLE"]);
const meterKey = (meter: PriceMeter) => JSON.stringify([meter.provider, meter.service, meter.model, meter.meter, meter.unit]);
const checkKey = (value: unknown): value is ToolChargeAttribution => {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as ToolChargeAttribution;
  return stableId(candidate.accountId) && typeof candidate.key === "string" && operationKey.test(candidate.key)
    && operations.has(candidate.operation) && typeof candidate.inputDigest === "string" && /^[0-9a-f]{64}$/u.test(candidate.inputDigest);
};

function validCaps(operation: MeteredToolOperation, caps: readonly ToolMeterCap[]) {
  if (!caps.length || caps.length > visionTokenMeters.length || !caps.every(cap => cap?.meter && unsigned(cap.maxUnits) && cap.maxUnits !== "0")) return false;
  const keys = new Set(caps.map(cap => meterKey(cap.meter)));
  if (keys.size !== caps.length) return false;
  if (operation === "vision" || operation === "video_frames" || (operation === "parse" && caps.length === visionTokenMeters.length)) {
    return caps.length === visionTokenMeters.length && visionTokenMeters.every(name => keys.has(meterKey(deepSeekVisionMeter(name))));
  }
  if (caps.length !== 1 || !keys.has(meterKey(deepSeekToolMeter(operation)))) return false;
  if (operation === "search" || operation === "read") return caps[0].maxUnits === "1";
  if (operation === "video_asr") return BigInt(caps[0].maxUnits) <= BigInt(deepSeekAsrMaxSeconds);
  return BigInt(caps[0].maxUnits) <= 1_000n;
}

export function lockPrice(caps: readonly ToolMeterCap[], authorization: ToolChargeAuthorization, now: number): ToolLockedPrice | null {
  const meters: ReservedMeter[] = [];
  const amounts: ExactPriceAmount[] = [];
  for (const { meter, maxUnits } of caps) {
    const result = quoteDsMeter(authorization.versions, meter, authorization.currency, now);
    if (result.status !== "quoted") return null;
    const { quote } = result;
    if (quote.kind === "included") {
      const governing = caps.find(cap => meterKey(cap.meter) === meterKey(quote.billedInMeter));
      if (!governing || BigInt(governing.maxUnits) < BigInt(maxUnits)) return null;
    }
    const amount = calculateQuotedSale(quote, maxUnits);
    if (!amount) return null;
    meters.push({ quote, maxUnits });
    amounts.push(amount);
  }
  return { meters, maximumSale: addExactPriceAmounts(authorization.currency, amounts),
    validUntil: Math.min(...meters.map(meter => meter.quote.validUntil)) };
}

export function samePrice(saved: ToolLockedPrice, fresh: ToolLockedPrice) {
  const comparable = (price: ToolLockedPrice) => price.meters.map(({ quote, maxUnits }) => {
    const { quotedAt: _, ...tariff } = quote;
    return [tariff, maxUnits];
  });
  return JSON.stringify(comparable(saved)) === JSON.stringify(comparable(fresh));
}

function supplierCost(evidence: SupplierCostEvidence): SupplierCostEvidence | null {
  if (evidence?.status === "unconfirmed" && (evidence.supplierRequestId === null || stableId(evidence.supplierRequestId))) {
    return { status: evidence.status, supplierRequestId: evidence.supplierRequestId };
  }
  if (evidence?.status !== "confirmed" || !stableId(evidence.supplierRequestId) || !stableId(evidence.receiptId)) return null;
  const { currency, minorUnits } = evidence.actualCost ?? {};
  if (!currency || !minorUnits || (currency.code !== "CNY" && currency.code !== "USD") || currency.minorUnitExponent !== 2
    || typeof minorUnits.numerator !== "string" || !/^(0|[1-9][0-9]{0,127})$/u.test(minorUnits.numerator)
    || typeof minorUnits.denominator !== "string" || !/^[1-9][0-9]{0,127}$/u.test(minorUnits.denominator)) return null;
  return { status: evidence.status, supplierRequestId: evidence.supplierRequestId, receiptId: evidence.receiptId,
    actualCost: { currency: { code: currency.code, minorUnitExponent: 2 },
      minorUnits: { numerator: minorUnits.numerator, denominator: minorUnits.denominator } } };
}

export function measure(price: ToolLockedPrice, reported: readonly ToolMeterUsage[], costEvidence: SupplierCostEvidence): ToolMeasuredUsage | null {
  const cost = supplierCost(costEvidence);
  if (!cost || !Array.isArray(reported) || reported.length !== price.meters.length
    || !reported.every(item => item?.meter && unsigned(item.units))) return null;
  const unitsByMeter = new Map(reported.map(item => [meterKey(item.meter), item.units]));
  if (unitsByMeter.size !== reported.length) return null;
  const meters: ToolMeasuredUsage["meters"][number][] = [];
  for (const { quote, maxUnits } of price.meters) {
    const units = unitsByMeter.get(meterKey(quote.meter));
    if (units === undefined || BigInt(units) > BigInt(maxUnits)) return null;
    if (quote.kind === "included") {
      const parent = unitsByMeter.get(meterKey(quote.billedInMeter));
      if (parent === undefined || BigInt(parent) < BigInt(units)) return null;
    }
    const sale = calculateQuotedSale(quote, units);
    if (!sale) return null;
    meters.push({ meter: quote.meter, priceVersionId: quote.versionId, units, sale });
  }
  return { meters, sale: addExactPriceAmounts(price.maximumSale.currency, meters.map(meter => meter.sale)), supplierCost: cost };
}

type State = "reserving" | "reserved" | "dispatched" | "release_pending" | "settlement_pending"
  | "released" | "settled" | "denied" | "reconciliation_required";

interface ChargeRow {
  id: string;
  accountId: string;
  operation: MeteredToolOperation;
  requestDigest: string;
  state: State;
  reason: string | null;
  quoteJson: string;
  fundingMode: "admin_supplier" | "platform_sponsored" | "account_funded" | null;
  reservationId: string | null;
  providerRequestId: string | null;
  measuredJson: string | null;
  deadlineAt: number;
}

const columns = "id,account_id AS accountId,coalesce(activity,operation) AS operation,request_digest AS requestDigest,state,reason,quote_json AS quoteJson,"
  + "reservation_id AS reservationId,provider_request_id AS providerRequestId,measured_json AS measuredJson,deadline_at AS deadlineAt,"
  + "json_extract(quote_json,'$.fundingMode') AS fundingMode";
const ownerActive = "EXISTS (SELECT 1 FROM users WHERE id=?3 AND status='active')"
  + " AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
const ownerCanDispatch = (runtime: ToolChargingRuntime) => runtime.mode === "production_platform_sponsored"
  ? ownerActive.replace("status='active'", "status<>'suspended'")
  : ownerActive;
const dispatchDeadlineMs = 240_000;
const now = (runtime: ToolChargingRuntime) => runtime.now?.() ?? Date.now();
const event = (row: ChargeRow): ToolWalletEvent => ({ usageEventId: row.id, accountId: row.accountId, operation: row.operation });
const blocked = (reason: ToolChargeError): MeteredToolResult<never> => ({ status: "blocked", reason });
const duplicate = (reason: ToolChargeError): MeteredToolResult<never> => ({ status: "duplicate", reason });
const pending = (reason: ToolChargeError): MeteredToolResult<never> => ({ status: "reconciliation_required", reason });
const standaloneWebBasis = "standalone_web_v1";

function definitiveWebNoCharge(status: number | undefined, count: unknown) {
  return status === 200 ? count === 0 : status !== undefined && [400, 401, 402, 403, 404, 422, 429].includes(status);
}

async function releaseMeasuredWebFailure(db: D1Database, reservation: WalletSupplierReservation, operation: string,
  status: number | undefined, count: unknown, upstreamId: string | null | undefined) {
  const evidenceDigest = await fundedEvidenceDigest(JSON.stringify([reservation.usageEventId, operation, status, count, upstreamId]));
  return releaseWalletSupplierCall(db, reservation, { proof: "supplier_no_charge", evidenceDigest });
}

function readRow(db: D1Database, accountId: string, key: string) {
  return db.prepare("SELECT " + columns + " FROM ds_tool_charge_events WHERE account_id=? AND operation_key=?")
    .bind(accountId, key).first<ChargeRow>();
}

/** Read minimal accounting status after the caller has authorized the owning tool request. */
export async function toolChargeState(db: D1Database, accountId: string, key: string): Promise<"settled" | "unconfirmed" | "no_charge"> {
  if (!stableId(accountId) || typeof key !== "string" || !operationKey.test(key)) return "unconfirmed";
  try {
    const previous = await db.prepare("SELECT state FROM ds_tool_charge_events WHERE account_id=? AND operation_key=?")
      .bind(accountId, key).first<State>("state");
    const state = previous ?? await db.prepare("SELECT state FROM ds_unbilled_usage WHERE account_id=? AND operation_key=?")
      .bind(accountId, key).first<State>("state").catch(() => null);
    if (state === "settled") return "settled";
    return state === "dispatched" || state === "settlement_pending" || state === "reconciliation_required"
      ? "unconfirmed" : "no_charge";
  } catch {
    return "unconfirmed";
  }
}

function update(db: D1Database, row: ChargeRow, runtime: ToolChargingRuntime,
  valuesSql: string, values: (string | number | null)[], condition = "") {
  return db.prepare("UPDATE ds_tool_charge_events SET updated_at=max(updated_at,?1)," + valuesSql
    + " WHERE id=?2 AND account_id=?3 AND state=?4" + condition + " RETURNING " + columns)
    .bind(now(runtime), row.id, row.accountId, row.state, ...values).first<ChargeRow>();
}

async function authorize(runtime: Exclude<ToolChargingRuntime, {mode:"production_platform_sponsored"}>, attribution: ToolChargeAttribution) {
  const permission = await runtime.authorize(attribution).catch(() => null);
  if (!permission || permission.accountId !== attribution.accountId || !stableId(permission.id)
    || !Number.isSafeInteger(permission.expiresAt) || permission.expiresAt <= now(runtime)) return null;
  return permission;
}

function admissionFor(row: ChargeRow, permission: ToolChargeAuthorization, price: ToolLockedPrice): ToolWalletAdmission {
  return { ...event(row), authorizationId: permission.id, authorizationExpiresAt: permission.expiresAt, price, idempotencyKey: row.id + ":reserve" };
}

async function settle(db: D1Database, row: ChargeRow, runtime: ToolChargingRuntime): Promise<boolean> {
  if (!row.reservationId || !row.measuredJson) return false;
  const usage: ToolMeasuredUsage = JSON.parse(row.measuredJson);
  let receipt: { id: string } | null;
  if (runtime.mode === "production_platform_sponsored" && runtime.walletPaid) {
    const usageEventId = "tool_" + row.id;
    const reservationId = await db.prepare("SELECT c.reservation_id FROM ds_supplier_calls c JOIN ds_wallet_holds h"
      + " ON h.id=c.reservation_id AND h.usage_event_id=c.id AND h.activity='supplier_call'"
      + " WHERE c.id=? AND c.source_id=? AND c.account_id=? AND h.user_id=c.account_id AND c.funding='account_funded'")
      .bind(usageEventId, row.id, row.accountId).first<string>("reservation_id");
    receipt = reservationId
      ? await settleWalletSupplierCall(db, { usageEventId, reservationId, accountId: row.accountId }) : null;
  } else if (supplierRuntime(runtime)) {
    receipt = { id: (runtime.mode === "production_platform_sponsored" ? "sponsored-usage:" : "admin-usage:") + row.id };
  } else {
    receipt = await runtime.wallet.settle({ ...event(row), reservationId: row.reservationId, usage,
      idempotencyKey: row.id + ":settle" }).catch(() => null);
  }
  if (!receipt || !stableId(receipt.id)) return false;
  return Boolean(await update(db, row, runtime, "state='settled',reason=NULL,settlement_id=?5", [receipt.id]));
}

async function release(db: D1Database, row: ChargeRow, runtime: ToolChargingRuntime): Promise<boolean> {
  try {
    if (!supplierRuntime(runtime)) await runtime.wallet.release({
      ...event(row), reservationId: row.reservationId, reserveIdempotencyKey: row.id + ":reserve", idempotencyKey: row.id + ":release",
    });
  } catch {
    return false;
  }
  return Boolean(await update(db, row, runtime, "state='released'", []));
}

function chargeReceipt(row: ChargeRow, state: ToolChargeReceipt["state"], measured?: ToolMeasuredUsage): ToolChargeReceipt {
  return { usageEventId: row.id, supplierRequestId: row.providerRequestId, state,
    usage: (measured?.meters ?? []).map(({ meter, units }) => ({ meter, units })) };
}

async function recordOutcome<T>(db: D1Database, row: ChargeRow, runtime: ToolChargingRuntime, outcome: ToolDispatchOutcome<T>)
  : Promise<MeteredToolResult<T>> {
  const id = outcome.status === "measured" ? outcome.supplierCost?.supplierRequestId : outcome.supplierRequestId;
  const providerRequestId = stableId(id) ? id : null;
  if (row.providerRequestId && row.providerRequestId !== providerRequestId) return pending("TOOL_USAGE_UNCONFIRMED");
  if (outcome.status === "no_charge") {
    const releasing = await update(db, row, runtime, "state='release_pending',reason='supplier_no_charge',provider_request_id=?5", [providerRequestId]);
    return releasing && await release(db, releasing, runtime)
      ? { status: "complete", value: outcome.value, receipt: chargeReceipt(releasing, "no_charge") }
      : pending("TOOL_SETTLEMENT_PENDING");
  }
  const measurement = outcome.status === "measured" ? measure(JSON.parse(row.quoteJson), outcome.usage, outcome.supplierCost) : null;
  if (!measurement) {
    await update(db, row, runtime, "state='reconciliation_required',reason='supplier_usage_unconfirmed',provider_request_id=?5",
      [providerRequestId]);
    if (runtime.mode === "account_funded" && row.reservationId) {
      await runtime.wallet.retainDispatch({ ...event(row), reservationId: row.reservationId });
    }
    return pending("TOOL_USAGE_UNCONFIRMED");
  }
  const settling = await update(db, row, runtime, "state='settlement_pending',reason='settlement_pending',provider_request_id=?5,measured_json=?6",
    [providerRequestId, JSON.stringify(measurement)]);
  return settling && await settle(db, settling, runtime) && outcome.status === "measured"
    ? { status: "complete", value: outcome.value, receipt: chargeReceipt(settling, "settled", measurement) }
    : pending("TOOL_SETTLEMENT_PENDING");
}

async function reconcileRow<T>(db: D1Database, row: ChargeRow, runtime: ToolChargingRuntime,
  lookup?: (event: ToolWalletEvent, supplierRequestId: string | null) => Promise<ToolDispatchOutcome<T>>): Promise<MeteredToolResult<T>> {
  if (row.state === "settlement_pending") {
    return await settle(db, row, runtime) ? duplicate("TOOL_ALREADY_DISPATCHED") : pending("TOOL_SETTLEMENT_PENDING");
  }
  if (row.state === "release_pending") {
    return await release(db, row, runtime) ? duplicate("TOOL_ALREADY_DISPATCHED") : pending("TOOL_SETTLEMENT_PENDING");
  }
  // A Worker can stop between recording a finished response and closing its charge event.
  // Replay the receipt for this exact dispatch without contacting DeepSeek again.
  if (runtime.mode === "production_platform_sponsored" && runtime.walletPaid
    && (row.operation === "search" || row.operation === "read")
    && (row.state === "reconciliation_required" || row.state === "dispatched" && row.deadlineAt <= now(runtime))) {
    const receipt = await db.prepare(`SELECT c.id AS usageEventId,h.id AS reservationId,
      c.supplier_request_id AS upstreamId, json_extract(c.raw_usage_json,'$.http_status') AS httpStatus,
      json_extract(c.raw_usage_json,'$.result_count') AS resultCount,
      json_extract(c.raw_usage_json,'$.customer_sale_basis') AS saleBasis,
      json_extract(c.raw_usage_json,'$.no_charge_basis') AS noChargeBasis
      FROM ds_supplier_calls c JOIN ds_wallet_holds h ON h.id=c.reservation_id
        AND h.usage_event_id=c.id AND h.user_id=c.account_id AND h.activity='supplier_call'
      WHERE c.id='tool_'||?1 AND c.source_id=?1 AND c.account_id=?2 AND c.activity=?3
        AND c.provider='deepseek' AND c.funding='account_funded' AND c.finished_at>=c.started_at`)
      .bind(row.id, row.accountId, row.operation).first<Omit<WalletSupplierReservation, "accountId"> & {
        upstreamId: string | null; httpStatus: number; resultCount: number | null; saleBasis: string | null; noChargeBasis: string | null;
      }>();
    if (receipt?.saleBasis === standaloneWebBasis) {
      const outcome = await recordOutcome(db, row, runtime, { status: "measured", value: null,
        usage: [{ meter: deepSeekToolMeter(row.operation), units: "1" }],
        supplierCost: { status: "unconfirmed", supplierRequestId: receipt.upstreamId } });
      return outcome.status === "complete" ? duplicate("TOOL_ALREADY_DISPATCHED") : outcome;
    }
    if (receipt?.noChargeBasis === standaloneWebBasis && definitiveWebNoCharge(receipt.httpStatus, receipt.resultCount)) {
      const released = await releaseMeasuredWebFailure(db, { ...receipt, accountId: row.accountId }, row.operation,
        receipt.httpStatus, receipt.resultCount, receipt.upstreamId);
      if (released) {
        const outcome = await recordOutcome(db, row, runtime, { status: "no_charge", value: null,
          supplierRequestId: receipt.upstreamId ?? undefined });
        return outcome.status === "complete" ? duplicate("TOOL_ALREADY_DISPATCHED") : outcome;
      }
    }
  }
  if (row.deadlineAt <= now(runtime)) {
    if (row.state === "reserving" || row.state === "reserved") {
      const expired = await update(db, row, runtime, "state='release_pending',reason='reservation_expired'", []);
      return expired ? reconcileRow<T>(db, expired, runtime) : pending("TOOL_SETTLEMENT_PENDING");
    }
    if (row.state === "dispatched") {
      const uncertain = await update(db, row, runtime, "state='reconciliation_required',reason='supplier_usage_unconfirmed'", []);
      if (uncertain?.reservationId && runtime.mode === "account_funded") {
        await runtime.wallet.retainDispatch({ ...event(uncertain), reservationId: uncertain.reservationId });
      }
      return uncertain ? reconcileRow(db, uncertain, runtime, lookup) : pending("TOOL_USAGE_UNCONFIRMED");
    }
  }
  if (row.state === "reconciliation_required") {
    if (!lookup) return pending("TOOL_USAGE_UNCONFIRMED");
    const outcome = await lookup(event(row), row.providerRequestId).catch(() => ({ status: "unknown" }) as const);
    return recordOutcome(db, row, runtime, outcome);
  }
  if (row.state === "denied" && denials.has(row.reason as ToolChargeError)) return blocked(row.reason as ToolChargeError);
  return duplicate("TOOL_ALREADY_DISPATCHED");
}

async function scopeDigest(attribution: ToolChargeAttribution, caps: readonly ToolMeterCap[]) {
  const scope = JSON.stringify([attribution.operation, attribution.inputDigest, caps.map(cap => [meterKey(cap.meter), cap.maxUnits])]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
}

function sortedCaps(caps: readonly ToolMeterCap[]) {
  return [...caps].sort((a, b) => meterKey(a.meter).localeCompare(meterKey(b.meter)));
}

function matchingFunding(row: ChargeRow, runtime: ToolChargingRuntime) {
  return row.fundingMode === fundingFor(runtime);
}

function fundingFor(runtime: ToolChargingRuntime): ChargeRow["fundingMode"] {
  if (runtime.mode === "production_platform_sponsored") return runtime.walletPaid ? "account_funded" : "platform_sponsored";
  if (runtime.mode === "production_admin_supplier") return "admin_supplier";
  return runtime.mode === "account_funded" ? "account_funded" : null;
}

async function sameScope(db: D1Database, row: ChargeRow, digest: string, runtime: ToolChargingRuntime) {
  return row.requestDigest === digest && matchingFunding(row, runtime)
    ? reconcileRow<never>(db, row, runtime) : blocked("TOOL_OPERATION_CONFLICT");
}

async function recordToolCall<T>(db: D1Database, runtime: ToolChargingRuntime, attribution: ToolChargeAttribution,
  caps: readonly ToolMeterCap[], context: ToolEventContext,
  send: (context: ToolDispatchContext) => Promise<ToolDispatchOutcome<T>>): Promise<ToolDispatchOutcome<T>> {
  const id = "tool_" + context.usageEventId;
  const model = caps[0].meter.model;
  const paid = runtime.mode === "production_platform_sponsored" && context.dispatchExpiresAt !== undefined
    ? runtime.walletPaid : undefined;
  const call = { id, accountId: attribution.accountId, sourceId: context.usageEventId,
    requestId: attribution.requestId ?? (runtime.mode === "production_platform_sponsored" ? runtime.unbilled?.parentRequestId : undefined)
      ?? attribution.key,
    provider: "deepseek" as const, model, activity: attribution.operation, ...(model ? { thinking: "disabled" } : {}),
  };
  const saleCaps = caps.map(({ meter, maxUnits }) => ({ meter, units: maxUnits }));
  let dispatched = false;
  let walletReservation: WalletSupplierReservation | undefined;
  let walletDenial: WalletToolDispatchDenied | undefined;
  let admissionDenied = false;
  let signal: AbortSignal | null | undefined;
  let httpStatus: number | undefined;
  let standaloneWebResponse = false;
  let headerId: string | undefined;
  let supplierCredential: string | undefined;
  const paidFetch = (transport: typeof fetch): typeof fetch => async (input, init) => {
    if (dispatched || walletDenial) throw new GenerationError("TOOL_ALREADY_DISPATCHED", 409);
    signal = init?.signal;
    signal?.throwIfAborted();
    supplierCredential = new Headers(init?.headers).get("Authorization")?.replace(/^Bearer\s+/iu, "");
    if (runtime.mode === "production_platform_sponsored" && paid) {
      const lockedSale = paid.lockedSales?.[attribution.operation];
      if (!lockedSale) {
        walletDenial = new WalletToolDispatchDenied("PRICE_UNVERIFIED");
        throw walletDenial;
      }
      const recheck = async () => Boolean(context.dispatchExpiresAt && context.dispatchExpiresAt > now(runtime))
        && await runtime.checkEligibility(attribution)
        && (!paid.checkEligibility || await paid.checkEligibility(attribution));
      const reserved = await beginAuthorizedWalletSupplierCall(db, runtime.actor, call, saleCaps, {
        env: paid.env, policy: paid.policy, signal: signal ?? new AbortController().signal, recheck, lockedSale,
        giftEligible: paid.giftEligible,
      }).catch(error => {
        admissionDenied = error instanceof SupplierDispatchDenied;
        throw error;
      });
      if (reserved.status !== "dispatched") {
        let reason: ToolChargeError;
        switch (reserved.status) {
          case "price_unverified": reason = "PRICE_UNVERIFIED"; break;
          case "supplier_balance_insufficient": reason = "DEEPSEEK_BALANCE_INSUFFICIENT"; break;
          case "idempotency_conflict": reason = "TOOL_OPERATION_CONFLICT"; break;
          default: reason = reserved.status;
        }
        walletDenial = new WalletToolDispatchDenied(reason);
        throw walletDenial;
      }
      walletReservation = reserved.reservation;
    } else {
      const sponsoredScope = runtime.mode === "production_platform_sponsored" ? runtime.unbilled : undefined;
      const funding = sponsoredScope ? (sponsoredScope.scope ? "free" : "unbilled") : fundingFor(runtime) ?? "synthetic";
      await beginSupplierCall(db, { ...call, reservationId: context.reservationId ?? undefined, funding, saleCaps }).catch(error => {
        admissionDenied = error instanceof SupplierDispatchDenied;
        throw error;
      });
    }
    dispatched = true;
    const response = await transport(input, init);
    httpStatus = response.status;
    const operation = attribution.operation;
    standaloneWebResponse = (operation === "search" || operation === "read") && input === deepSeekStandaloneWebEndpoints[operation]
      && init?.method === "POST" && init.redirect === "manual" && !response.redirected;
    const requestId = supplierIdentifier(response.headers.get("x-request-id"), [supplierCredential ?? ""]);
    if (requestId && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(requestId)) headerId = requestId;
    return response;
  };
  const finish = (result: Parameters<typeof finishSupplierCall>[2]) => walletReservation
    ? finishWalletSupplierCall(db, walletReservation, result) : finishSupplierCall(db, id, result);
  let outcome: ToolDispatchOutcome<T>;
  try {
    outcome = await send({ ...context, paidFetch });
  } catch (error) {
    if (walletDenial) throw walletDenial;
    if (!dispatched && admissionDenied) return { status: "no_charge", value: null };
    if (dispatched) await finish({ status: signal?.aborted ? "canceled" : "failed",
      requestId: headerId, rawUsage: httpStatus === undefined ? undefined : { http_status: httpStatus } });
    if (paid && !dispatched) return { status: "no_charge", value: null };
    throw error;
  }
  if (walletDenial) throw walletDenial;
  if (paid && !dispatched && outcome.status !== "no_charge") return { status: "no_charge", value: null };
  // Some transport adapters convert rejected fetches into unknown receipts.
  // A policy denial from the atomic admission happened before transport.
  if (!dispatched && admissionDenied) return { status: "no_charge", value: null };
  if (dispatched) {
    const measured = outcome.status === "measured" && (!paid || (context.price && measure(context.price, outcome.usage, outcome.supplierCost)));
    const meters: SupplierMeter[] | undefined = measured && outcome.status === "measured" ? outcome.usage.map(({ meter, units }) => {
      const quote = context.price?.meters.find(item => meterKey(item.quote.meter) === meterKey(meter))?.quote;
      return { meter: meter.meter, unit: meter.unit, units, priceVersionId: paid ? undefined : quote?.versionId,
        includedIn: quote?.kind === "included" ? quote.billedInMeter.meter : undefined };
    }) : undefined;
    // Included counters describe activity but cannot become another charge.
    const normalized = model && outcome.rawUsage ? normalizeModelUsage("deepseek", outcome.rawUsage) : null;
    if (meters && normalized) meters.push(...normalized.meters.filter(item => item.includedIn));
    const secrets = [supplierCredential ?? ""];
    const requestId = supplierIdentifier(outcome.status === "measured" ? outcome.supplierCost.supplierRequestId : outcome.supplierRequestId,
      secrets) ?? headerId;
    const resultCount = outcome.rawUsage?.result_count;
    const verifiedWebSale = standaloneWebResponse && measured && httpStatus === 200
      && typeof resultCount === "number" && Number.isInteger(resultCount) && resultCount > 0 && resultCount <= 50;
    const verifiedWebNoCharge = standaloneWebResponse && outcome.status === "no_charge" && definitiveWebNoCharge(httpStatus, resultCount);
    await finish({ status: measured ? "completed" : signal?.aborted ? "canceled" : "failed", requestId,
      rawUsage: { ...outcome.rawUsage, http_status: httpStatus,
        ...(verifiedWebSale ? { customer_sale_basis: standaloneWebBasis }
          : verifiedWebNoCharge ? { no_charge_basis: standaloneWebBasis } : {}) },
      actualModel: supplierIdentifier(outcome.actualModel, secrets), meters,
      tokens: outcome.status === "measured" ? outcome.tokens ?? normalized?.tokens : undefined, incomplete: normalized?.incomplete });
    if (walletReservation && verifiedWebNoCharge) {
      if (await releaseMeasuredWebFailure(db, walletReservation, attribution.operation, httpStatus, resultCount, requestId)) return outcome;
    }
    // Lost responses and other ambiguous outcomes retain their financial exposure.
    if (paid && !measured) return { status: "unknown", supplierRequestId: requestId ?? undefined };
  }
  return outcome;
}

/** Call only after an authorized result-cache lookup misses. This entrypoint can send at most once for a key. */
export async function runMeteredTool<T>(
  db: D1Database, attribution: ToolChargeAttribution, runtime: ToolChargingRuntime | null | undefined,
  caps: readonly ToolMeterCap[], send: (context: ToolDispatchContext) => Promise<ToolDispatchOutcome<T>>,
): Promise<MeteredToolResult<T>> {
  if (!toolChargingReady(runtime) || runtime.mode !== "isolated_mock" && runtime.db !== db) return blocked("BILLING_NOT_READY");
  if (!checkKey(attribution) || !validCaps(attribution.operation, caps)) return blocked("TOOL_SCOPE_INVALID");
  const dispatch = (context: ToolEventContext) => recordToolCall(db, runtime, attribution, caps, context, send);
  if (runtime.mode === "production_platform_sponsored" && runtime.unbilled) {
    if (runtime.walletPaid) {
      if (!await runtime.checkEligibility(attribution)) return blocked("authorization_required");
      const previous = await readRow(db, attribution.accountId, attribution.key);
      if (previous) return sameScope(db, previous, await scopeDigest(attribution, sortedCaps(caps)), runtime);
    }
    const free = await runUnbilledTool(db, attribution, runtime, runtime.unbilled, caps, dispatch);
    if (!runtime.walletPaid || free.status !== "blocked" || free.reason !== "FREE_MONTHLY_LIMIT") return free;
  }
  const ordered = sortedCaps(caps);
  const digest = await scopeDigest(attribution, ordered);
  try {
    let permission: ToolChargeAuthorization | null = null;
    let sponsorPrices: readonly SponsoredLockedPrice[] | undefined;
    if (runtime.mode === "production_platform_sponsored") {
      if (!await runtime.checkEligibility(attribution)) return blocked("authorization_required");
    } else {
      permission = await authorize(runtime, attribution);
      if (!permission) return blocked("authorization_required");
    }
    const previous = await readRow(db, attribution.accountId, attribution.key);
    if (previous) return await sameScope(db, previous, digest, runtime);
    if (runtime.mode === "production_platform_sponsored") {
      if (!await sponsoredGenerationHoldsReady(db)) return blocked("BILLING_NOT_READY");
      const prepared = await runtime.prepareSupplier(attribution);
      if (prepared.status !== "ready") return blocked(prepared.status === "price_unverified" ? "PRICE_UNVERIFIED" : prepared.status);
      sponsorPrices = lockSponsoredPrices(prepared.lanes, ordered, now(runtime)) ?? undefined;
      if (!sponsorPrices?.length) return blocked("PRICE_UNVERIFIED");
      permission = prepared.lanes[0].authorization;
    }
    if (!permission) return blocked("authorization_required");
    let price: ToolLockedPrice | null;
    try { price = sponsorPrices?.[0].quote ?? lockPrice(ordered, permission, now(runtime)); }
    catch { return blocked("PRICE_UNVERIFIED"); }
    if (!price) return blocked("PRICE_UNVERIFIED");
    const start = now(runtime);
    const activity = attribution.operation === "video_frames" || attribution.operation === "video_asr" ? attribution.operation : null;
    const baseOperation = activity === "video_frames" ? "vision" : activity === "video_asr" ? "parse" : attribution.operation;
    const fundingMode = fundingFor(runtime);
    if (runtime.mode === "account_funded" && !withinFundedConsent(price, permission)) return blocked("budget_insufficient");
    const reserved = await db.prepare("INSERT INTO ds_tool_charge_events(id,operation_key,account_id,operation,request_digest,"
      + "state,authorization_id,quote_json,created_at,deadline_at,updated_at,activity)"
      + " SELECT ?1,?2,?3,?4,?5,'reserving',?6,?7,?8,?9,?8,?10 WHERE " + ownerCanDispatch(runtime)
      + " ON CONFLICT(account_id,operation_key) DO NOTHING RETURNING " + columns)
      .bind(crypto.randomUUID(), attribution.key, attribution.accountId, baseOperation, digest, permission.id,
        JSON.stringify(fundingMode ? { ...price, fundingMode } : price),
        start, start + dispatchDeadlineMs, activity).first<ChargeRow>();
    if (!reserved) {
      const existing = await readRow(db, attribution.accountId, attribution.key);
      return existing ? sameScope(db, existing, digest, runtime) : blocked("authorization_required");
    }
    const execution = runtime.mode === "production_platform_sponsored"
      ? reserveSponsoredToolAndDispatch(db, reserved, runtime, attribution, permission, sponsorPrices ?? [], dispatch)
      : runtime.mode === "production_admin_supplier"
        ? reserveProductionAndDispatch(db, reserved, runtime, attribution, permission, price, ordered, dispatch)
        : reserveAndDispatch(db, reserved, runtime, attribution, permission, price, ordered, dispatch);
    return await execution.catch(() => pending("TOOL_SETTLEMENT_PENDING"));
  } catch {
    return blocked("TOOL_CHARGE_RECORD_UNAVAILABLE");
  }
}

async function runUnbilledTool<T>(db: D1Database, attribution: ToolChargeAttribution, runtime: ProductionSponsoredToolRuntime,
  scope: NonNullable<ProductionSponsoredToolRuntime["unbilled"]>, caps: readonly ToolMeterCap[],
  dispatch: (context: ToolEventContext) => Promise<ToolDispatchOutcome<T>>): Promise<MeteredToolResult<T>> {
  if (!await runtime.checkEligibility(attribution)) return blocked("authorization_required");
  const tokens = (meters: readonly ToolMeterUsage[]) => meters.reduce((total, item) =>
    item.meter.unit === "token" ? total + Number(item.units) : total, 0);
  let usageEventId: string;
  try {
    const tokenCap = (name: string) => Number(caps.find(item => item.meter.unit === "token" && item.meter.meter === name)?.maxUnits ?? 0);
    const tokenHold = attribution.tokenHold
      ?? Math.max(tokenCap("input"), tokenCap("uncached_input"), tokenCap("cached_input")) + tokenCap("output");
    usageEventId = await reserveUnbilledUsage(db, runtime.actor, { ...scope, activity: attribution.operation,
      key: attribution.key, model: caps[0].meter.model ?? undefined, tokenHold, provider: "deepseek" });
  } catch (error) {
    if (error instanceof GenerationError && error.code === "FREE_MONTHLY_LIMIT") return blocked(error.code);
    if (error instanceof GenerationError && error.code === "DUPLICATE_REQUEST") return duplicate("TOOL_ALREADY_DISPATCHED");
    return blocked("TOOL_CHARGE_RECORD_UNAVAILABLE");
  }
  try {
    const outcome = await dispatch({ usageEventId });
    if (outcome.status === "measured") {
      const supplierRequestId = outcome.supplierCost.supplierRequestId;
      const evidence = { tokens: outcome.tokens ?? tokens(outcome.usage), usage: outcome.usage,
        supplierCost: outcome.supplierCost, supplierRequestId };
      let settled = false;
      try { settled = (await finishUnbilledUsage(db, usageEventId, "settled", evidence)).meta.changes === 1; } catch { /* reconcile below */ }
      if (!settled) {
        await finishUnbilledUsage(db, usageEventId, "reconciliation_required", evidence).catch(() => undefined);
        if (attribution.operation !== "search" && attribution.operation !== "read") return pending("TOOL_USAGE_UNCONFIRMED");
      }
      return { status: "complete", value: outcome.value,
        receipt: { state: settled ? "settled" : "reconciliation_required", usageEventId, supplierRequestId, usage: outcome.usage } };
    }
    if (outcome.status === "no_charge") {
      await finishUnbilledUsage(db, usageEventId, "released", { supplierRequestId: outcome.supplierRequestId });
      return { status: "complete", value: outcome.value,
        receipt: { state: "no_charge", usageEventId, supplierRequestId: outcome.supplierRequestId ?? null, usage: [] } };
    }
    await finishUnbilledUsage(db, usageEventId, "reconciliation_required", { supplierRequestId: outcome.supplierRequestId });
  } catch {
    await finishUnbilledUsage(db, usageEventId, "reconciliation_required").catch(() => undefined);
  }
  return pending("TOOL_USAGE_UNCONFIRMED");
}

function withinFundedConsent(price: ToolLockedPrice, consent: ToolChargeAuthorization) {
  const maximumMicros = fundedAmountMicros(price.maximumSale);
  return maximumMicros !== null && maximumMicros > 0 && maximumMicros <= (consent.maximumSaleMicros ?? 0);
}

async function reserveAndDispatch<T>(
  db: D1Database, row: ChargeRow, runtime: IsolatedToolChargingRuntime | AccountFundedToolRuntime, attribution: ToolChargeAttribution,
  permission: ToolChargeAuthorization, price: ToolLockedPrice, caps: readonly ToolMeterCap[],
  dispatch: (context: ToolEventContext) => Promise<ToolDispatchOutcome<T>>,
): Promise<MeteredToolResult<T>> {
  const admission = admissionFor(row, permission, price);
  const result = await runtime.wallet.reserve(admission).catch(() => null);
  if (result && result.status !== "reserved" && denials.has(result.status)) {
    await update(db, row, runtime, "state='denied',reason=?5", [result.status]);
    return blocked(result.status);
  }
  const reservation = result?.status === "reserved" ? result.reservation : null;
  if (!reservation || !stableId(reservation.id) || !Number.isSafeInteger(reservation.expiresAt)) {
    return releaseBeforeDispatch(db, row, runtime, "wallet_unavailable");
  }
  const held = await update(db, row, runtime, "state='reserved',reservation_id=?5,reservation_expires_at=?6",
    [reservation.id, reservation.expiresAt]);
  if (!held) return pending("TOOL_SETTLEMENT_PENDING");
  const verified = await runtime.wallet.verifyReservation({ ...admission, reservationId: reservation.id }).catch(() => false);
  const fresh = verified ? await authorize(runtime, attribution) : null;
  const freshPrice = fresh && lockPrice(caps, fresh, now(runtime));
  if (!fresh || fresh.id !== permission.id) {
    return releaseBeforeDispatch(db, held, runtime, "authorization_required");
  }
  if (!freshPrice || !samePrice(price, freshPrice)) return releaseBeforeDispatch(db, held, runtime, "PRICE_UNVERIFIED");
  if (runtime.mode === "account_funded" && !withinFundedConsent(freshPrice, fresh)) {
    return releaseBeforeDispatch(db, held, runtime, "budget_insufficient");
  }
  const expires = Math.min(permission.expiresAt, fresh.expiresAt, reservation.expiresAt, price.validUntil, held.deadlineAt);
  if (expires <= now(runtime)) return releaseBeforeDispatch(db, held, runtime, "authorization_required");
  const dispatched = await update(db, held, runtime, "state='dispatched',deadline_at=?5", [now(runtime) + dispatchDeadlineMs, expires],
    " AND ?1<?6 AND " + ownerActive,
  );
  if (!dispatched) return releaseBeforeDispatch(db, held, runtime, "authorization_required");
  if (runtime.mode === "account_funded"
    && !await runtime.wallet.claimDispatch({ ...event(held), reservationId: reservation.id })) {
    return releaseBeforeDispatch(db, dispatched, runtime, "authorization_required");
  }
  const outcome = await dispatch({ usageEventId: dispatched.id, reservationId: dispatched.reservationId, price: JSON.parse(dispatched.quoteJson) }).catch(() => ({ status: "unknown" }) as const);
  return recordOutcome(db, dispatched, runtime, outcome);
}

const utcDayMs = 86_400_000;
const currentUtcDay = "(unixepoch()/86400)*86400000";
export function supplierMicros(price: ToolLockedPrice): number | null {
  const amounts = price.meters.flatMap(({ quote, maxUnits }) => quote.kind === "priced" ? [{
    currency: quote.currency,
    minorUnits: { numerator: String(BigInt(quote.officialMinorUnitsPerUnit.numerator) * BigInt(maxUnits)),
      denominator: quote.officialMinorUnitsPerUnit.denominator },
  }] : []);
  const total = addExactPriceAmounts(price.maximumSale.currency, amounts);
  const { numerator, denominator } = total.minorUnits;
  const scale = BigInt(denominator);
  const micros = (BigInt(numerator) * 10_000n + scale - 1n) / scale;
  return micros > 0n && micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : null;
}

export interface SponsoredLockedPrice {
  readonly quote: ToolLockedPrice;
  readonly observed: VerifiedSupplierBalance;
}

export interface SponsoredExposureLane {
  readonly currency: PricingCurrency["code"];
  readonly balanceMicros: string;
  readonly reservedMicros: number;
}

export function lockSponsoredPrices(lanes: readonly SponsoredSupplierLane[], caps: readonly ToolMeterCap[], at: number) {
  const locked: SponsoredLockedPrice[] = [];
  for (const lane of lanes) {
    if (lane.authorization.currency.code !== lane.observed.currency) return null;
    let quote: ToolLockedPrice | null;
    try { quote = lockPrice(caps, lane.authorization, at); }
    catch { return null; }
    if (!quote) return null;
    locked.push({ quote, observed: lane.observed });
  }
  return locked.length ? locked : null;
}

export function sameSponsoredPrices(first: readonly SponsoredLockedPrice[], second: readonly SponsoredLockedPrice[]) {
  return first.length === second.length && first.every((item, i) => item.observed.currency === second[i].observed.currency
    && samePrice(item.quote, second[i].quote));
}

export function sponsoredExposureLanes(prices: readonly SponsoredLockedPrice[], ceiling: (price: ToolLockedPrice) => number | null = supplierMicros) {
  const result: SponsoredExposureLane[] = [];
  for (const { quote, observed } of prices) {
    const reservedMicros = ceiling(quote);
    if (reservedMicros === null || !Number.isSafeInteger(reservedMicros) || reservedMicros < 0) return null;
    result.push({ currency: observed.currency, balanceMicros: observed.balanceMicros, reservedMicros });
  }
  return result.length ? result : null;
}

export function sponsorBudgetAudit(prices: readonly SponsoredLockedPrice[], lanes: readonly SponsoredExposureLane[]) {
  return {
    // The first quote is the normalized usage container. Each possible
    // denomination remains explicit and the vendor's actual debit is unconfirmed.
    ...prices[0].quote,
    quoteAlternatives: prices.slice(1).map(item => item.quote),
    supplierBudget: { lanes: lanes.map(({ currency, reservedMicros }, i) => ({
      currency, reservedMicros, balanceVerifiedAt: prices[i].observed.observedAt,
    })) },
  };
}

async function reserveSponsoredToolAndDispatch<T>(
  db: D1Database, row: ChargeRow, runtime: ProductionSponsoredToolRuntime, attribution: ToolChargeAttribution,
  permission: ToolChargeAuthorization, prices: readonly SponsoredLockedPrice[],
  dispatch: (context: ToolEventContext) => Promise<ToolDispatchOutcome<T>>,
): Promise<MeteredToolResult<T>> {
  const deny = async (reason: ToolChargeError) => {
    await update(db, row, runtime, "state='denied',reason=?5", [reason]);
    return blocked(reason);
  };
  const lanes = sponsoredExposureLanes(prices);
  if (!lanes) return deny("PRICE_UNVERIFIED");
  if (lanes.some(lane => BigInt(lane.balanceMicros) < BigInt(lane.reservedMicros))) return deny("DEEPSEEK_BALANCE_INSUFFICIENT");
  if (!await runtime.checkEligibility(attribution)) return deny("authorization_required");

  const observedAt = prices[0].observed.observedAt;
  const expires = Math.min(permission.expiresAt, row.deadlineAt, observedAt + supplierBalanceFreshnessMs,
    ...prices.map(item => item.quote.validUntil));
  if (expires <= now(runtime)) return deny("DEEPSEEK_BALANCE_UNAVAILABLE");
  const audit = { ...sponsorBudgetAudit(prices, lanes), fundingMode: fundingFor(runtime) };
  const exposure = sharedSponsorBudgetFence({ observedAt: "?10", lanes: "?11" });
  const held = await update(db, row, runtime, "state='reserved',quote_json=?5,reservation_id=?6,reservation_expires_at=?7",
    [JSON.stringify(audit), "supplier-hold:" + row.id, expires, runtime.actor.tokenDigest, runtime.eligibilityFence, observedAt,
      JSON.stringify(lanes)],
    " AND ?1<?7 AND " + ownerCanDispatch(runtime) + " AND " + productionSupplierActorFence(runtime, "?8", "?9")
    + " AND " + exposure,
  );
  if (!held) return deny("DEEPSEEK_BALANCE_INSUFFICIENT");
  const dispatched = await update(db, held, runtime, "state='dispatched',deadline_at=?5",
    [now(runtime) + dispatchDeadlineMs, expires, runtime.actor.tokenDigest, runtime.eligibilityFence],
    " AND ?1<?6 AND " + ownerCanDispatch(runtime) + " AND " + productionSupplierActorFence(runtime, "?7", "?8"),
  );
  if (!dispatched) return releaseBeforeDispatch(db, held, runtime, "authorization_required");
  try {
    const outcome = await dispatch({ usageEventId: dispatched.id, reservationId: dispatched.reservationId,
      price: JSON.parse(dispatched.quoteJson), dispatchExpiresAt: expires });
    return recordOutcome(db, dispatched, runtime, outcome);
  } catch (error) {
    if (error instanceof WalletToolDispatchDenied) return releaseBeforeDispatch(db, dispatched, runtime, error.reason);
    return recordOutcome(db, dispatched, runtime, { status: "unknown" });
  }
}

async function reserveProductionAndDispatch<T>(
  db: D1Database, row: ChargeRow, runtime: ProductionAdminToolRuntime, attribution: ToolChargeAttribution,
  permission: ToolChargeAuthorization, price: ToolLockedPrice, caps: readonly ToolMeterCap[],
  dispatch: (context: ToolEventContext) => Promise<ToolDispatchOutcome<T>>,
): Promise<MeteredToolResult<T>> {
  const deny = async (reason: ToolChargeError) => {
    await update(db, row, runtime, "state='denied',reason=?5", [reason]);
    return blocked(reason);
  };
  const includeGeneration = await sponsoredGenerationHoldsReady(db);
  const reserveMicros = supplierMicros(price);
  if (reserveMicros === null) return deny("PRICE_UNVERIFIED");
  if (reserveMicros > runtime.policy.singleMicros) return deny("budget_insufficient");
  const verified = await runtime.verifySupplierBalance();
  if (verified.status !== "verified") return deny(verified.status);
  if (verified.currency !== permission.currency.code) return deny("PRICE_UNVERIFIED");
  if (BigInt(verified.balanceMicros) < BigInt(reserveMicros)) return deny("balance_insufficient");

  const fresh = await authorize(runtime, attribution);
  if (!fresh || fresh.id !== permission.id) return deny("authorization_required");
  const freshPrice = lockPrice(caps, fresh, now(runtime));
  if (!freshPrice || !samePrice(price, freshPrice)) return deny("PRICE_UNVERIFIED");
  const day = Math.floor(now(runtime) / utcDayMs) * utcDayMs;
  const expires = Math.min(permission.expiresAt, fresh.expiresAt, price.validUntil, row.deadlineAt,
    verified.observedAt + supplierBalanceFreshnessMs, day + utcDayMs);
  if (expires <= now(runtime)) return deny("wallet_unavailable");

  const currency = verified.currency;
  const audit = {
    ...price, fundingMode: fundingFor(runtime), supplierBudget: { currency, reservedMicros: reserveMicros,
      balanceVerifiedAt: verified.observedAt },
  };
  // Both sponsor modes count unresolved liabilities. The uncapped path uses
  // only the live supplier balance and recently settled race exposure.
  const exposure = sharedSupplierBudgetFence({
    day: "?12", daily: "?9",
    currency: "?13", balance: "?10", ceiling: "?11", includeGeneration,
  });
  const held = await update(db, row, runtime, "state='reserved',quote_json=?5,reservation_id=?6,reservation_expires_at=?7",
    [JSON.stringify(audit), "supplier-hold:" + row.id, expires, runtime.actor.tokenDigest,
      runtime.policy.dailyMicros, verified.balanceMicros, reserveMicros,
      day, currency, runtime.eligibilityFence],
    " AND ?1<?7 AND ?12=" + currentUtcDay + " AND " + ownerCanDispatch(runtime)
    + " AND " + productionSupplierActorFence(runtime, "?8", "?14") + " AND " + exposure,
  );
  if (!held) return deny("budget_insufficient");
  const dispatched = await update(db, held, runtime, "state='dispatched',deadline_at=?5",
    [now(runtime) + dispatchDeadlineMs, expires, runtime.actor.tokenDigest, day, runtime.eligibilityFence],
    " AND ?1<?6 AND ?8=" + currentUtcDay + " AND " + ownerCanDispatch(runtime)
    + " AND " + productionSupplierActorFence(runtime, "?7", "?9"),
  );
  if (!dispatched) return releaseBeforeDispatch(db, held, runtime, "authorization_required");
  const outcome = await dispatch({ usageEventId: dispatched.id, reservationId: dispatched.reservationId, price: JSON.parse(dispatched.quoteJson) }).catch(() => ({ status: "unknown" }) as const);
  return recordOutcome(db, dispatched, runtime, outcome);
}

async function releaseBeforeDispatch(db: D1Database, row: ChargeRow, runtime: ToolChargingRuntime, reason: ToolChargeError) {
  const releasing = await update(db, row, runtime, "state='release_pending',reason=?5", [reason]);
  return releasing && await release(db, releasing, runtime) ? blocked(reason) : pending("TOOL_SETTLEMENT_PENDING");
}

/** Use only from an internal reconciliation path with an authoritative provider receipt lookup. */
export async function reconcileMeteredTool<T>(
  db: D1Database, attribution: ToolChargeAttribution, runtime: ToolChargingRuntime | null | undefined,
  caps: readonly ToolMeterCap[], lookup?: (event: ToolWalletEvent, supplierRequestId: string | null) => Promise<ToolDispatchOutcome<T>>,
): Promise<MeteredToolResult<T>> {
  if (!toolChargingReady(runtime) || runtime.mode !== "isolated_mock" && runtime.db !== db) return blocked("BILLING_NOT_READY");
  if (!checkKey(attribution) || !validCaps(attribution.operation, caps)) return blocked("TOOL_SCOPE_INVALID");
  try {
    const row = await readRow(db, attribution.accountId, attribution.key);
    if (!row) return blocked("TOOL_CHARGE_RECORD_UNAVAILABLE");
    const digest = await scopeDigest(attribution, sortedCaps(caps));
    if (digest !== row.requestDigest || !matchingFunding(row, runtime)) return blocked("TOOL_OPERATION_CONFLICT");
    if ((supplierRuntime(runtime) && !await runtime.checkEligibility(attribution))
      || (runtime.mode === "account_funded" && runtime.accountId !== attribution.accountId)) return blocked("authorization_required");
    return await reconcileRow(db, row, runtime, lookup);
  } catch {
    return pending("TOOL_SETTLEMENT_PENDING");
  }
}

/** Reassociate a protected result only after validating its exact original charge scope. */
export async function readToolChargeReceipt(db: D1Database, attribution: ToolChargeAttribution,
  caps: readonly ToolMeterCap[]): Promise<ToolChargeReceipt | null> {
  if (!checkKey(attribution) || !validCaps(attribution.operation, caps)) return null;
  try {
    const row = await readRow(db, attribution.accountId, attribution.key);
    if (!row || row.requestDigest !== await scopeDigest(attribution, sortedCaps(caps))) return null;
    if (row.state === "settled" && row.measuredJson) return chargeReceipt(row, "settled", JSON.parse(row.measuredJson));
    return row.state === "released" && row.reason === "supplier_no_charge" ? chargeReceipt(row, "no_charge") : null;
  } catch {
    return null;
  }
}
