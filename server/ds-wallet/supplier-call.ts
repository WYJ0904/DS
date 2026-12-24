import type { EligibilityActor } from "../ds-eligibility/store";
import type { TaskAuthority } from "../auth/store";
import { narrowCallSale, type CallSaleCap, type PreparedCallSale } from "../ds-pricing/usage-sale";
import { beginSupplierCall, finishSupplierCall, openAiResponseServiceTier, supplierIdentifier,
  type SupplierCallAdmission, type SupplierCallResult } from "../ds-usage/calls";
import { claimFundedDispatch, releaseFundedUsage, reserveFundedUsage, retainFundedUsage, settleFundedSupplierCall,
  verifyFundedHold, type FundedReserveResult, type FundedSettlement, type SupplierStock } from "./store";
import { supplierBalanceFreshnessMs } from "../ds-tools/stock-fence";
import { unlimitedWalletTestAccount } from "./test-account";
import { bindWalletSupplierQuote, quoteWalletSupplierCall, type WalletSupplierCall, type WalletSupplierQuote } from "./supplier-quote";
import type { WalletSpendingEnvironment, WalletSpendingPolicy } from "./spending";

type Actor = Pick<EligibilityActor, "userId" | "tokenDigest"> & TaskAuthority;
export interface WalletSupplierReservation {
  accountId: string;
  usageEventId: string;
  reservationId: string;
}

/** A server-verified paid authorization for a single physical call. The public
 * price preview and its claim in Task 26 do not supply this evidence. */
export interface WalletSupplierAuthorization {
  purpose: "wallet_debit";
  id: string;
  accountId: string;
  callId: string;
  requestId: string;
  quoteDigest: string;
  quotedAt: number;
  expiresAt: number;
}

type SpendConsent = { revision: number; automatic: boolean; giftEligible: boolean; termsVersion?: string };

function fundedScope(reservation: WalletSupplierReservation) {
  return { ...reservation, activity: "supplier_call" as const };
}

export async function reserveWalletSupplierCall(db: D1Database, actor: Actor, call: WalletSupplierCall,
  caps: readonly CallSaleCap[], approval: WalletSupplierAuthorization): Promise<FundedReserveResult> {
  const now = Date.now();
  if (approval?.purpose !== "wallet_debit" || approval.accountId !== call.accountId || actor.userId !== call.accountId
    || approval.callId !== call.id || approval.requestId !== call.requestId || !supplierIdentifier(approval.id)
    || !Number.isSafeInteger(approval.quotedAt) || !Number.isSafeInteger(approval.expiresAt)
    || approval.quotedAt > now || approval.expiresAt <= now) return { status: "authorization_required" };
  const quote = await quoteWalletSupplierCall(db, call, caps, approval.quotedAt);
  if (!quote?.sale.maximum || quote.digest !== approval.quoteDigest || quote.sale.validUntil <= now) {
    return { status: "authorization_required" };
  }
  return reserveWalletCall(db, actor, call, quote, approval.id, approval.expiresAt);
}

function reserveWalletCall(db: D1Database, actor: Actor, call: WalletSupplierCall, quote: WalletSupplierQuote,
  authorizationId: string, expiresAt: number, consent?: SpendConsent, supplierStock?: SupplierStock,
  replenishTestFunds?: true): Promise<FundedReserveResult> {
  const { requestId, sourceId, provider, model, activity, thinking } = call;
  if (!quote.sale.maximum) return Promise.resolve({ status: "authorization_required" });
  return reserveFundedUsage(db, actor, {
    activity: "supplier_call", usageEventId: call.id, operationKey: "call:" + call.id,
    quoteDigest: quote.digest, maximum: quote.sale.maximum, expiresAt: Math.min(quote.sale.validUntil, expiresAt),
    supplierStock,
    replenishTestFunds,
    supplierCall: { requestId, sourceId, provider, model, activity, authorizationId, sale: quote.sale,
      ...(thinking == null ? {} : { thinking }), ...(consent ? { consent } : {}) },
  });
}

/** Business entry points call this after their own provider and capability checks.
 * The hold and final compare-and-set both check the current consent revision in D1. */
export async function beginAuthorizedWalletSupplierCall(db: D1Database, actor: Actor, call: WalletSupplierCall,
  caps: readonly CallSaleCap[], options: {
    env: WalletSpendingEnvironment;
    policy: WalletSpendingPolicy;
    automatic?: boolean;
    giftEligible: boolean;
    lockedSale?: PreparedCallSale;
    supplierStock?: SupplierStock;
    recheck?: () => Promise<boolean>;
    admission?: SupplierCallAdmission;
    unboundedSupplierMeters?: true;
    supplierCaps?: readonly CallSaleCap[];
    signal: AbortSignal;
  }): Promise<{ status: "dispatched"; reservation: WalletSupplierReservation }
    | Exclude<FundedReserveResult, { status: "reserved" }> | { status: "price_unverified" }> {
  const { env, policy, lockedSale, signal, supplierStock, recheck } = options;
  const automatic = options.automatic === true;
  if (env.DS_WALLET_CHARGING_ENABLED !== "true" || !policy.enabled || actor.userId !== call.accountId
    || (automatic && (env.DS_WALLET_AUTOMATIC_CHARGING_ENABLED !== "true" || !policy.automatic))) {
    return { status: "authorization_required" };
  }
  signal.throwIfAborted();
  const now = Date.now();
  const reduced = lockedSale ? await narrowCallSale(db, lockedSale, caps) : null;
  const quote = lockedSale ? (reduced && await bindWalletSupplierQuote(call, reduced, now)) : await quoteWalletSupplierCall(db, call, caps, now);
  if (!quote) return { status: "price_unverified" };
  const expiry = Math.min(now + 60_000, supplierStock ? supplierStock.observedAt + supplierBalanceFreshnessMs : Infinity);
  const held = await reserveWalletCall(db, actor, call, quote, "consent:" + policy.revision + ":" + call.id,
    expiry, { revision: policy.revision, automatic, giftEligible: options.giftEligible,
      ...(policy.termsVersion ? { termsVersion: policy.termsVersion } : {}) }, supplierStock,
    unlimitedWalletTestAccount(env, actor.userId) ? policy.unlimitedTestFunds : undefined);
  if (held.status !== "reserved") return held;
  const reservation = { accountId: actor.userId, usageEventId: call.id, reservationId: held.reservation.id };
  let dispatched = false;
  try {
    if (recheck && !await recheck()) return { status: "authorization_required" };
    signal.throwIfAborted();
    dispatched = await claimWalletSupplierCall(db, actor, reservation, options.admission,
      options.unboundedSupplierMeters, options.supplierCaps);
    if (dispatched) return { status: "dispatched", reservation };
    return { status: "authorization_required" };
  } finally {
    if (!dispatched && await releaseWalletSupplierCall(db, reservation, { proof: "not_dispatched" })) {
      // Claim records the candidate before the compare-and-set. Close it when
      // the wallet proved it could never reach the physical supplier.
      await finishSupplierCall(db, call.id, { status: "canceled", incomplete: true, notDispatched: true });
    }
  }
}

/** The caller may perform transport only after this compare-and-set succeeds. */
export async function claimWalletSupplierCall(db: D1Database, actor: Actor, reservation: WalletSupplierReservation,
  admission?: SupplierCallAdmission, unboundedSupplierMeters?: true, supplierCaps?: readonly CallSaleCap[]) {
  if (actor.userId !== reservation.accountId || !await verifyFundedHold(db, actor, fundedScope(reservation))) return false;
  const { accountId, usageEventId, reservationId } = reservation;
  const locked = await db.prepare(`SELECT json_extract(quote_json,'$.supplierCall') AS quote FROM ds_wallet_holds
    WHERE id=? AND user_id=? AND activity='supplier_call' AND usage_event_id=? AND state='held'`)
    .bind(reservationId, accountId, usageEventId).first<string>("quote");
  if (!locked) return false;
  const { requestId, sourceId, provider, model, activity, thinking, sale } =
    JSON.parse(locked) as Omit<WalletSupplierCall, "id" | "accountId"> & { sale: PreparedCallSale };
  try {
    const recorded = await beginSupplierCall(db, { id: usageEventId, accountId, requestId, sourceId, provider, model, activity, thinking,
      funding: "account_funded", reservationId, sale, admission, unboundedSupplierMeters, supplierCaps });
    if (!recorded) return false;
  } catch (error) {
    // If recording dispatch raced or its response was lost, recheck the same row in the claim below.
    const started = await db.prepare("SELECT 1 FROM ds_supplier_calls WHERE id=? AND account_id=? AND reservation_id=?")
      .bind(usageEventId, accountId, reservationId).first();
    if (!started) throw error;
    if (admission) return false;
  }
  return claimFundedDispatch(db, actor, fundedScope(reservation), admission);
}

export function retainWalletSupplierCall(db: D1Database, reservation: WalletSupplierReservation) {
  return retainFundedUsage(db, fundedScope(reservation));
}

/** Supplier-no-charge evidence must already be independently verified by the caller. */
export function releaseWalletSupplierCall(db: D1Database, reservation: WalletSupplierReservation,
  proof: { proof: "not_dispatched" } | { proof: "supplier_no_charge"; evidenceDigest: string }) {
  return releaseFundedUsage(db, { ...fundedScope(reservation), ...proof });
}

/** Read a durable measurement and calculate the wallet closeout. Missing or invalid evidence retains the hold. */
export async function settleWalletSupplierCall(db: D1Database, reservation: WalletSupplierReservation): Promise<FundedSettlement | null> {
  const settled = await settleFundedSupplierCall(db, reservation);
  if (!settled) await retainWalletSupplierCall(db, reservation);
  return settled;
}

/** Invoked with the authoritative supplier response from the business service. This method does no transport. */
export async function finishWalletSupplierCall(db: D1Database, reservation: WalletSupplierReservation,
  result: Omit<SupplierCallResult, "settlementId">): Promise<FundedSettlement | null> {
  const { usageEventId, accountId, reservationId } = reservation;
  const provider = await db.prepare(`SELECT c.provider FROM ds_wallet_holds h JOIN ds_supplier_calls c ON c.id=h.usage_event_id
    WHERE h.id=? AND h.user_id=? AND h.activity='supplier_call' AND h.usage_event_id=?
    AND h.state IN ('dispatched','unknown','settled') AND c.account_id=h.user_id
    AND c.funding='account_funded' AND c.reservation_id=h.id`)
    .bind(reservationId, accountId, usageEventId).first<string>("provider");
  if (!provider) return null;
  const serviceTier = provider === "openai" ? openAiResponseServiceTier(result.serviceTier) : null;
  await finishSupplierCall(db, usageEventId, { ...result, settlementId: undefined, serviceTier,
    standardTier: serviceTier === "default" || serviceTier === "standard" });
  return settleWalletSupplierCall(db, reservation);
}
