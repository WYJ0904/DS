import { balanceEndpoint, balanceRow } from "../ds-billing/deepseek-balance";
import { formalDsOrigin } from "../auth/native-aeris";
import { scheduledGrant, taskActorSql, type TaskAuthority } from "../auth/store";
import { activeAdmin } from "../ds-admin/actor";
import type { FreeScope } from "../ds-chat/quota";
import { commercialEligibilityTerms, dsUsagePolicy, formalEligibilityTerms, type DsUsageQualification } from "../contracts/ds-eligibility";
import { eligibilitySnapshotSql } from "../ds-eligibility/store";
import { loadCurrentReviewedPrices } from "../ds-pricing/store";
import { loadOfficialDeepSeekPrices } from "../ds-pricing/sync";
import type { PreparedCallSale } from "../ds-pricing/usage-sale";
import type { PricingCurrency, ReviewedPriceVersion } from "../contracts/ds-pricing";
import { directWalletCharging, type WalletSpendingEnvironment, type WalletSpendingPolicy } from "../ds-wallet/spending";
import { readJsonObject } from "../http";
import type { MeteredToolOperation, ToolChargeAttribution, ToolChargeAuthorization } from "./charging";
import { supplierBalanceFreshnessMs } from "./stock-fence";

export { supplierBalanceFreshnessMs } from "./stock-fence";

export interface ProductionAdminToolEnvironment {
  DS_TERMS_VERSION?: string;
  DS_ENV?: string;
  DS_AUTH_ORIGIN?: string;
  DS_ADMIN_REAL_TOOLS_ENABLED?: string;
  DS_PLATFORM_SPONSORED_TOOLS_ENABLED?: string;
  DS_PLATFORM_USAGE_ONLY?: string;
  DS_ADMIN_REAL_TOOLS_POLICY?: string;
  DB?: D1Database;
}

export interface ProductionAdminToolPolicy {
  readonly currency: PricingCurrency;
  /** Legacy administrator maximum supplier liability for one actual tool call, in currency micros. */
  readonly singleMicros: number;
  /** Legacy administrator installation-wide UTC-day liability, including outstanding holds. */
  readonly dailyMicros: number;
  readonly reviewedPrices: readonly ReviewedPriceVersion[];
}

interface RealToolActor extends TaskAuthority {
  userId: string;
  tokenDigest: string;
}

interface ProductionSupplierToolInput {
  env: ProductionAdminToolEnvironment;
  requestOrigin: string;
  actor: RealToolActor;
  apiKey: string;
  requested: boolean;
  consented: boolean;
  fetcher?: typeof fetch;
  now?: () => number;
}

interface ProductionAdminToolInput extends ProductionSupplierToolInput {
  actor: RealToolActor & { role: "admin" | "super_admin" };
}

interface ProductionSponsoredToolInput extends ProductionSupplierToolInput {
  usage: DsUsageQualification;
  eligibilitySnapshot: string;
  pricingFetcher?: typeof fetch;
  staff?: boolean;
  unbilled?: { scope: FreeScope | null; parentRequestId?: string };
}

export interface VerifiedSupplierBalance {
  status: "verified";
  observedAt: number;
  /** Exact integer micros, transported as a decimal string. */
  balanceMicros: string;
  currency: PricingCurrency["code"];
}

type LegacyBalanceFailure = "balance_insufficient" | "wallet_unavailable";
type SupplierBalanceObservation = VerifiedSupplierBalance | { status: LegacyBalanceFailure };
export type ProviderBalanceFailure = "DEEPSEEK_BALANCE_UNAVAILABLE" | "DEEPSEEK_BALANCE_INVALID" | "DEEPSEEK_BALANCE_INSUFFICIENT";
export interface SponsoredSupplierLane {
  authorization: ToolChargeAuthorization;
  observed: VerifiedSupplierBalance;
}
export type SponsoredSupplierPreparation =
  | { status: "ready"; lanes: readonly SponsoredSupplierLane[] }
  | { status: "authorization_required" | "price_unverified" | ProviderBalanceFailure };

type Scope = Pick<ToolChargeAttribution, "accountId">;
type SupplierRuntimeMode = "production_admin_supplier" | "production_platform_sponsored";

interface ProductionSupplierBase {
  readonly db: D1Database;
  readonly actor: Readonly<RealToolActor>;
  readonly eligibilityFence: string | null;
  readonly now: () => number;
  checkEligibility(attribution: Scope): Promise<boolean>;
  verifiesCredential(key: string): boolean;
}

export interface ProductionAdminToolRuntime extends ProductionSupplierBase {
  readonly mode: "production_admin_supplier";
  readonly policy: ProductionAdminToolPolicy;
  authorize(attribution: Scope): Promise<ToolChargeAuthorization | null>;
  verifySupplierBalance(): Promise<SupplierBalanceObservation>;
}

export interface WalletPaidToolOptions {
  env: WalletSpendingEnvironment;
  policy: WalletSpendingPolicy;
  giftEligible: boolean;
  freeFirst?: true;
  lockedSales?: Readonly<Partial<Record<MeteredToolOperation, PreparedCallSale>>>;
  checkEligibility?(attribution: ToolChargeAttribution): Promise<boolean>;
}

export interface ProductionSponsoredToolRuntime extends ProductionSupplierBase {
  readonly mode: "production_platform_sponsored";
  readonly staff: boolean;
  readonly unbilled?: ProductionSponsoredToolInput["unbilled"];
  readonly walletPaid?: Readonly<WalletPaidToolOptions>;
  prepareSupplier(attribution: Scope): Promise<SponsoredSupplierPreparation>;
}

export type ProductionSupplierToolRuntime = ProductionAdminToolRuntime | ProductionSponsoredToolRuntime;

const productionRuntimes = new WeakSet<ProductionSupplierToolRuntime>();
const maxPolicyBytes = 65_536;
const legacyMaxAtomicMicros = 1_000_000_000_000;

const authorizationWindowMs = 120_000;

const fields = ["currency", "singleMicros", "dailyMicros", "reviewedPrices"];

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function positiveLegacyMicros(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= legacyMaxAtomicMicros;
}

function formalToolEnv(env: ProductionAdminToolEnvironment) {
  return env.DS_ENV === "production" && env.DS_AUTH_ORIGIN === formalDsOrigin && Boolean(env.DB);
}

export function productionSponsoredToolEnabled(env: ProductionAdminToolEnvironment): boolean {
  return formalToolEnv(env) && (env.DS_PLATFORM_USAGE_ONLY === "true" || env.DS_PLATFORM_SPONSORED_TOOLS_ENABLED === "true");
}

export function readProductionAdminToolPolicy(env: ProductionAdminToolEnvironment): ProductionAdminToolPolicy | null {
  if (!formalToolEnv(env) || env.DS_ADMIN_REAL_TOOLS_ENABLED !== "true" || env.DS_PLATFORM_SPONSORED_TOOLS_ENABLED === "true") return null;
  const raw = env.DS_ADMIN_REAL_TOOLS_POLICY;
  if (!raw || new TextEncoder().encode(raw).byteLength > maxPolicyBytes) return null;
  try {
    const policy = record(JSON.parse(raw));
    if (!policy || Object.keys(policy).length !== fields.length || fields.some(field => !Object.hasOwn(policy, field))) return null;
    const { currency, singleMicros, dailyMicros, reviewedPrices } = policy;
    if ((currency !== "USD" && currency !== "CNY") || !positiveLegacyMicros(singleMicros) || !positiveLegacyMicros(dailyMicros)
      || singleMicros > dailyMicros || !Array.isArray(reviewedPrices) || !reviewedPrices.length
      || reviewedPrices.length > 64 || !reviewedPrices.every(item => record(item))) return null;
    return { currency: { code: currency, minorUnitExponent: 2 }, singleMicros, dailyMicros,
      reviewedPrices: reviewedPrices as ReviewedPriceVersion[] };
  } catch {
    return null;
  }
}

async function fetchSupplierBalance(apiKey: string, legacyCurrency: PricingCurrency["code"] | null, fetcher: typeof fetch,
  now: () => number): Promise<{ status: "verified"; balances: VerifiedSupplierBalance[] } | { status: ProviderBalanceFailure }> {
  const observedAt = now();
  try {
    const response = await fetcher(balanceEndpoint, {
      method: "GET", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(5_000),
      headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
    });
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status === 402 ? "DEEPSEEK_BALANCE_INSUFFICIENT" : "DEEPSEEK_BALANCE_UNAVAILABLE" };
    }
    const payload = await readJsonObject(response, 8_192).catch(() => null);
    if (payload?.is_available === false) return { status: "DEEPSEEK_BALANCE_INSUFFICIENT" };
    if (!payload) return { status: "DEEPSEEK_BALANCE_INVALID" };
    if (payload.is_available !== true || !Array.isArray(payload.balance_infos) || payload.balance_infos.length < 1 || payload.balance_infos.length > 4) {
      return { status: "DEEPSEEK_BALANCE_INVALID" };
    }
    if (!Number.isSafeInteger(observedAt) || observedAt > now() || now() - observedAt >= supplierBalanceFreshnessMs) {
      return { status: "DEEPSEEK_BALANCE_UNAVAILABLE" };
    }
    const selected = legacyCurrency === null ? payload.balance_infos
      : payload.balance_infos.filter(item => record(item)?.currency === legacyCurrency);
    const entries = selected.map(balanceRow);
    if (!entries.length || entries.some(item => !item) || new Set(entries.map(item => item?.currency)).size !== entries.length) {
      return { status: "DEEPSEEK_BALANCE_INVALID" };
    }
    const available = entries.filter(item => item && item.total > 0n);
    if (!available.length) return { status: "DEEPSEEK_BALANCE_INSUFFICIENT" };
    // DeepSeek documents two denominations, but no cross-currency priority.
    // Each positive denomination is a separate possible debit, never a sum.
    const balances = available.flatMap(item => {
      if (!item) return [];
      const { currency, total } = item;
      const amount = legacyCurrency !== null && total > BigInt(legacyMaxAtomicMicros) ? BigInt(legacyMaxAtomicMicros) : total;
      return [{ status: "verified" as const, observedAt, currency, balanceMicros: amount.toString() }];
    }).sort((a, b) => a.currency.localeCompare(b.currency));
    return { status: "verified", balances };
  } catch {
    return { status: "DEEPSEEK_BALANCE_UNAVAILABLE" };
  }
}

/** Preserve the verified supplier stock contract on an explicitly authorized paid request. */
export function withWalletPaidTools(runtime: ProductionSponsoredToolRuntime, options: WalletPaidToolOptions): ProductionSponsoredToolRuntime | null {
  if (!productionSupplierToolReady(runtime) || runtime.staff || options.env.DS_WALLET_CHARGING_ENABLED !== "true"
    || !options.policy.enabled || options.policy.revision < 1 || !options.lockedSales) return null;
  const paid: ProductionSponsoredToolRuntime = Object.freeze({
    ...runtime, unbilled: options.freeFirst ? runtime.unbilled : undefined, walletPaid: Object.freeze({ ...options }),
  });
  productionRuntimes.add(paid);
  return paid;
}

export function productionSupplierToolReady(runtime: ProductionSupplierToolRuntime) {
  return productionRuntimes.has(runtime);
}

/** Bind the actor user ID at ?3 and the verified eligibility snapshot at eligibilityParameter. */
export function productionSupplierActorFence(runtime: { readonly mode: SupplierRuntimeMode; readonly staff?: boolean; readonly actor?: TaskAuthority },
  tokenParameter: string, eligibilityParameter: string) {
  const identitySql = (sql: string) => sql.replaceAll("?1", tokenParameter).replaceAll("?2", "unixepoch()");
  return runtime.mode === "production_platform_sponsored"
    ? "(" + identitySql(taskActorSql(runtime.actor, eligibilitySnapshotSql)) + ")=" + eligibilityParameter
      + (runtime.staff ? " AND " + identitySql(taskActorSql(runtime.actor, activeAdmin)) : "")
    : identitySql(activeAdmin) + " AND " + eligibilityParameter + " IS NULL";
}

function supplierRuntimeBase<Mode extends SupplierRuntimeMode>(input: ProductionSupplierToolInput, mode: Mode,
  eligibilityFence: string | null, staff = false) {
  const { env, requestOrigin, requested, consented, actor, apiKey } = input;
  if (!env.DB || requestOrigin !== formalDsOrigin || requested !== true || consented !== true
    || !/^[a-zA-Z0-9_-]{43}$/u.test(actor.tokenDigest) || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(actor.userId)
    || typeof apiKey !== "string" || !/^[!-~]{8,512}$/u.test(apiKey)) return null;
  const db = env.DB;
  const actorFence = Object.freeze({ userId: actor.userId, tokenDigest: actor.tokenDigest,
    ...(mode === "production_platform_sponsored" && actor[scheduledGrant] ? { [scheduledGrant]: true as const } : {}) });
  const now = input.now ?? Date.now;
  const fetcher = input.fetcher ?? fetch;
  const authorization = { accountId: actorFence.userId,
    id: (mode === "production_platform_sponsored" ? "platform-sponsor:" : "admin-supplier:") + crypto.randomUUID(),
    expiresAt: now() + authorizationWindowMs };
  const base = {
    mode, db, actor: actorFence, now, eligibilityFence, staff,
    async checkEligibility(attribution: Scope) {
      if (attribution.accountId !== actorFence.userId || authorization.expiresAt <= now()) return false;
      const fence = productionSupplierActorFence({ mode, staff, actor: actorFence }, "?1", "?2");
      const active = await db.prepare("SELECT 1 AS active WHERE " + fence
        + " AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)")
        .bind(actorFence.tokenDigest, eligibilityFence, actorFence.userId).first<number>("active").catch(() => null);
      return active === 1;
    },
    verifiesCredential(key: string) { return key === apiKey; },
  };
  return { base, fetcher, authorization };
}

export function createProductionAdminToolCharging(input: ProductionAdminToolInput): ProductionAdminToolRuntime | null {
  if (input.actor.role !== "admin" && input.actor.role !== "super_admin") return null;
  const policy = readProductionAdminToolPolicy(input.env);
  if (!policy) return null;
  const setup = supplierRuntimeBase(input, "production_admin_supplier", null);
  if (!setup) return null;
  const { base, authorization, fetcher } = setup;
  const runtime: ProductionAdminToolRuntime = {
    ...base, policy,
    async authorize(attribution) {
      return await base.checkEligibility(attribution)
        ? { ...authorization, currency: policy.currency, versions: policy.reviewedPrices } : null;
    },
    async verifySupplierBalance() {
      const result = await fetchSupplierBalance(input.apiKey, policy.currency.code, fetcher, base.now);
      if (result.status === "verified" && result.balances.length === 1) return result.balances[0];
      return { status: result.status === "DEEPSEEK_BALANCE_INSUFFICIENT" ? "balance_insufficient" : "wallet_unavailable" };
    },
  };
  productionRuntimes.add(runtime);
  return Object.freeze(runtime);
}

export function createProductionSponsoredToolCharging(input: ProductionSponsoredToolInput): ProductionSponsoredToolRuntime | null {
  const { actor, usage, eligibilitySnapshot } = input;
  if (!productionSponsoredToolEnabled(input.env) || usage?.policy?.version !== dsUsagePolicy.version
    || usage.userKey !== "ds-user-v1:" + actor.userId || !/^[A-Za-z0-9_-]{43}$/u.test(usage.emailKey)
    || typeof eligibilitySnapshot !== "string" || new TextEncoder().encode(eligibilitySnapshot).byteLength > maxPolicyBytes) return null;
  try {
    const snapshot = record(JSON.parse(eligibilitySnapshot));
    const reservation = record(snapshot?.reservation);
    if (!snapshot || !reservation || reservation.owner !== actor.userId || reservation.key !== usage.emailKey
      || snapshot.declaration !== 1
      || snapshot.terms !== (directWalletCharging(input.env) ? commercialEligibilityTerms.version : formalEligibilityTerms.version)
      || typeof snapshot.verifiedAt !== "string" || !snapshot.verifiedAt || typeof snapshot.email !== "string" || !snapshot.email) return null;
  } catch {
    return null;
  }
  const setup = supplierRuntimeBase(input, "production_platform_sponsored", eligibilitySnapshot, input.staff === true);
  if (!setup) return null;
  const { base, authorization, fetcher } = setup;
  const perRequestPrices = new Map<PricingCurrency["code"], readonly ReviewedPriceVersion[]>();
  const runtime: ProductionSponsoredToolRuntime = {
    ...base, unbilled: base.staff ? undefined : input.unbilled,
    async prepareSupplier(attribution) {
      if (!await base.checkEligibility(attribution)) return { status: "authorization_required" };
      const snapshot = await fetchSupplierBalance(input.apiKey, null, fetcher, base.now);
      if (snapshot.status !== "verified") return snapshot;
      const lanes = await Promise.all(snapshot.balances.map(async observed => {
        let versions: readonly ReviewedPriceVersion[] = await loadCurrentReviewedPrices(base.db, base.now(), observed.currency).catch(() => []);
        if (!versions.length) {
          const recent = perRequestPrices.get(observed.currency);
          if (recent?.length && recent.every(version => version.effectiveFrom <= base.now() && version.effectiveUntil > base.now())) {
            versions = recent;
          } else {
            versions = await loadOfficialDeepSeekPrices(observed.currency, input.pricingFetcher, base.now).catch(() => []);
            if (versions.length) perRequestPrices.set(observed.currency, versions);
          }
        }
        const currency = { code: observed.currency, minorUnitExponent: 2 as const };
        return { observed, authorization: { ...authorization, versions, currency } };
      }));
      if (lanes.some(lane => !lane.authorization.versions.length)) return { status: "price_unverified" };
      if (!await base.checkEligibility(attribution)) return { status: "authorization_required" };
      if (lanes.some(lane => base.now() - lane.observed.observedAt >= supplierBalanceFreshnessMs)) return { status: "DEEPSEEK_BALANCE_UNAVAILABLE" };
      return { status: "ready", lanes };
    },
  };
  productionRuntimes.add(runtime);
  return Object.freeze(runtime);
}
