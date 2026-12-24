import { activeDsActor, taskActorSql, type TaskAuthority } from "../auth/store";
import type { ExactPriceAmount } from "../contracts/ds-pricing";
import type { PreparedCallSale, CallSaleScope } from "../ds-pricing/usage-sale";
import type { EligibilityActor } from "../ds-eligibility/store";
import type { FundedChatMetering } from "./chat";
import { commercialAgreement, walletOwnerEligible } from "./eligibility";
import { sharedSponsorBudgetFence, supplierBalanceFreshnessMs } from "../ds-tools/stock-fence";

export type FundedActivity = "tool" | "chat" | "supplier_call";

export interface FundedUsageScope {
  accountId: string;
  activity: FundedActivity;
  usageEventId: string;
}

export interface FundedHoldInput extends Omit<FundedUsageScope, "accountId"> {
  operationKey: string;
  quoteDigest: string;
  maximum: ExactPriceAmount;
  expiresAt: number;
  priceVersionIds?: readonly string[];
  chatMetering?: FundedChatMetering;
  supplierStock?: SupplierStock;
  replenishTestFunds?: true;
  supplierCall?: Omit<CallSaleScope, "accountId"> & {
    requestId: string; sourceId: string; authorizationId: string; sale: PreparedCallSale;
    thinking?: string | null;
    consent?: { revision: number; automatic: boolean; giftEligible: boolean; termsVersion?: string };
  };
}

export interface SupplierStock {
  observedAt: number;
  lanes: readonly { currency: "CNY" | "USD"; balanceMicros: string; reservedMicros: number }[];
}

export interface FundedReservation {
  id: string;
  expiresAt: number;
}

export type FundedReserveResult = { status: "reserved"; reservation: FundedReservation }
  | { status: "authorization_required" | "balance_insufficient" | "budget_insufficient" | "supplier_balance_insufficient"
    | "wallet_unavailable" | "idempotency_conflict" };

export interface FundedSettlement {
  id: string;
  chargedMicros: string;
}

export interface FundedWalletView {
  currency: "CNY";
  balanceMicros: string;
  reservedMicros: string;
  availableMicros: string;
}

type WalletActor = Pick<EligibilityActor, "userId" | "tokenDigest"> & TaskAuthority;
type HoldState = "held" | "dispatched" | "unknown" | "released" | "settled";
type FundedUsageReference = Pick<FundedUsageScope, "activity" | "usageEventId"> & { reservationId: string };

interface HoldRow {
  id: string;
  operationKey: string;
  quoteDigest: string;
  quoteJson: string;
  maximumMicros: number;
  state: HoldState;
  expiresAt: number;
  releaseProof: string | null;
  evidenceDigest: string | null;
}

const maxMicros = 1_000_000_000_000_000n;
const key = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:/-]{1,256}$/u.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const quantity = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,255})$/u.test(value);
const activeActor = activeDsActor.replace("?2", "unixepoch()");
const readableActor = activeActor
  + " AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)"
  + " AND NOT EXISTS (SELECT 1 FROM ds_admin_deletions WHERE user_id=?3 AND restored_at IS NULL)";
function ownerAvailable(grouped: boolean, actor: WalletActor, activity: FundedUsageScope["activity"]) {
  const scope = activity === "supplier_call" ? actor : undefined;
  return grouped ? taskActorSql(scope).replaceAll("?2", "unixepoch()") + " AND " + walletOwnerEligible("?3")
    : readableActor + " AND EXISTS (SELECT 1 FROM users WHERE id=?3 AND status='active')";
}
// During staged rollout a 0053 database has only individual wallets. Once migrated,
// both readers and the write-side triggers use the effective owner's ledger.
function groupedWalletReady(db: D1Database) {
  return db.prepare("SELECT 1 AS ready FROM sqlite_schema WHERE type='view' AND name='ds_wallet_balances'")
    .first<number>("ready").then(ready => ready === 1);
}

function walletAmounts(grouped: boolean) {
  if (grouped) return "SELECT balance_micros,reserved_micros,available_micros FROM ds_wallet_balances WHERE owner_id=?3";
  return `SELECT balance_micros,reserved_micros,balance_micros-reserved_micros AS available_micros FROM
    (SELECT coalesce(sum(CASE credit_account WHEN 'prepaid_liability' THEN amount_micros ELSE -amount_micros END),0) AS balance_micros
     FROM ds_wallet_postings WHERE user_id=?3),
    (SELECT coalesce(sum(maximum_micros),0) AS reserved_micros FROM ds_wallet_holds
     WHERE user_id=?3 AND state IN ('held','dispatched','unknown'))`;
}
const columns = "id,operation_key AS operationKey,quote_digest AS quoteDigest,quote_json AS quoteJson,maximum_micros AS maximumMicros,"
  + "state,expires_at AS expiresAt,release_proof AS releaseProof,evidence_digest AS evidenceDigest";
const unixMillis = "CAST(round(unixepoch('subsec')*1000) AS INTEGER)";

function scopeValid(scope: Omit<FundedUsageScope, "accountId">) {
  return (scope.activity === "tool" || scope.activity === "chat" || scope.activity === "supplier_call") && key(scope.usageEventId);
}

function exactRatio(value: ExactPriceAmount) {
  if (!value?.currency || value.currency.code !== "CNY" || value.currency.minorUnitExponent !== 2
    || !quantity(value.minorUnits?.numerator) || !quantity(value.minorUnits?.denominator)) return null;
  const numerator = BigInt(value.minorUnits.numerator), denominator = BigInt(value.minorUnits.denominator);
  return denominator > 0n ? { numerator, denominator } : null;
}

/** Use the same CNY micro-unit quantum for both reservation and settlement. */
export function fundedAmountMicros(value: ExactPriceAmount): number | null {
  const ratio = exactRatio(value);
  if (!ratio) return null;
  const micros = (ratio.numerator * 10_000n + ratio.denominator - 1n) / ratio.denominator;
  return micros <= maxMicros ? Number(micros) : null;
}

export async function fundedEvidenceDigest(value: unknown) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function findHold(db: D1Database, scope: FundedUsageScope) {
  return db.prepare("SELECT " + columns + " FROM ds_wallet_holds WHERE user_id=? AND activity=? AND usage_event_id=?")
    .bind(scope.accountId, scope.activity, scope.usageEventId).first<HoldRow>();
}

export async function readFundedWallet(db: D1Database, actor: WalletActor): Promise<FundedWalletView | null> {
  try {
    const amounts = walletAmounts(await groupedWalletReady(db));
    const row = await db.prepare("SELECT cast(balance_micros AS TEXT) AS balanceMicros,cast(reserved_micros AS TEXT) AS reservedMicros,"
      + "cast(available_micros AS TEXT) AS availableMicros FROM (" + amounts + ") WHERE " + readableActor)
      .bind(actor.tokenDigest, null, actor.userId).first<Omit<FundedWalletView, "currency">>();
    return row && quantity(row.availableMicros) ? { currency: "CNY", ...row } : null;
  } catch {
    return null;
  }
}

/** Reserve only a current verified quote with its server-side authorization already checked. */
export async function reserveFundedUsage(db: D1Database, actor: WalletActor, input: FundedHoldInput): Promise<FundedReserveResult> {
  const maximumMicros = fundedAmountMicros(input.maximum);
  const current = Date.now();
  const versions = input.priceVersionIds ?? [];
  if (!maximumMicros || !scopeValid(input) || !key(input.operationKey) || !digest(input.quoteDigest)
    || !Number.isSafeInteger(input.expiresAt) || current >= input.expiresAt || versions.length > 24 || !versions.every(key)) {
    return { status: "authorization_required" };
  }
  const physical = input.supplierCall;
  const stock = input.supplierStock;
  if (input.activity === "supplier_call" && (!physical || !key(physical.authorizationId) || !key(physical.requestId)
    || !key(physical.sourceId) || physical.sale?.accountId !== actor.userId || physical.sale.quotedAt > current
    || physical.sale.validUntil < input.expiresAt || JSON.stringify(physical.sale.maximum) !== JSON.stringify(input.maximum))) {
    return { status: "authorization_required" };
  }
  if (stock && (!physical?.consent || physical.provider !== "deepseek" || !Number.isSafeInteger(stock.observedAt)
    || stock.observedAt > current || stock.observedAt + supplierBalanceFreshnessMs < input.expiresAt
    || !stock.lanes.length || stock.lanes.some(lane => !quantity(lane.balanceMicros) || BigInt(lane.balanceMicros) > maxMicros
      || !Number.isSafeInteger(lane.reservedMicros) || lane.reservedMicros < 1))) return { status: "authorization_required" };
  const quoteJson = JSON.stringify({ maximum: input.maximum, priceVersionIds: [...new Set(versions)].sort(),
    ...(input.activity === "supplier_call" ? { supplierCall: stock ? {
      ...physical, supplierBudget: { lanes: stock.lanes.map(({ currency, reservedMicros }) => ({ currency, reservedMicros })) },
    } : physical } : {}),
    ...(input.activity === "chat" && input.chatMetering ? { chatMetering: input.chatMetering } : {}) });
  const scope = { activity: input.activity, usageEventId: input.usageEventId, accountId: actor.userId };
  try {
    const grouped = await groupedWalletReady(db);
    const amounts = walletAmounts(grouped);
    const toolRequired = "(?5<>'tool' OR EXISTS (SELECT 1 FROM ds_tool_charge_events"
      + " WHERE id=?6 AND account_id=?3 AND state='reserving'))";
    const supplierStockFence = stock ? " AND " + sharedSponsorBudgetFence({ observedAt: "?12", lanes: "?13" }) : "";
    const noPriorHold = "NOT EXISTS (SELECT 1 FROM ds_wallet_holds WHERE (activity=?5 AND usage_event_id=?6) OR (user_id=?3 AND operation_key=?7))";
    const currentOwner = ownerAvailable(grouped, actor, input.activity) + " AND " + toolRequired + " AND ?11>" + unixMillis
      + " AND " + noPriorHold + supplierStockFence;
    const reservationInputs = [actor.tokenDigest, current, actor.userId, crypto.randomUUID(), input.activity, input.usageEventId,
      input.operationKey, input.quoteDigest, quoteJson, maximumMicros, input.expiresAt] as const;
    const stockInputs = stock ? [stock.observedAt, JSON.stringify(stock.lanes)] as const : [];
    const insert = db.prepare("INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,"
      + "quote_json,maximum_micros,created_at,expires_at)"
      + " SELECT ?4,?3,?5,?6,?7,?8,?9,?10,?2,?11 WHERE " + currentOwner
      + " AND (SELECT available_micros FROM (" + amounts + "))>=?10"
      + " RETURNING id,expires_at AS expiresAt")
      .bind(...reservationInputs, ...stockInputs);
    let inserted: FundedReservation | null;
    if (input.replenishTestFunds && grouped && physical?.consent?.termsVersion) {
      const evidence = await fundedEvidenceDigest(["test-reservation-credit", actor.userId, input.operationKey, input.quoteDigest]);
      const credit = db.prepare(`INSERT INTO ds_wallet_postings
        (id,user_id,kind,debit_account,credit_account,amount_micros,evidence_digest,created_at,operation_key,business_ref,actor_id,reason)
        SELECT 'test-reserve:'||?4,?3,'adjustment','wallet_adjustments','prepaid_liability',
          ?10-paid_available_micros-CASE WHEN ?15=1 THEN max(0,gift_available_micros) ELSE 0 END,
          ?14,?2,'test-reserve:'||?4,'test-reserve:'||?4,test.operator_id,'Automated test reservation funding'
        FROM ds_wallet_test_credits test JOIN ds_wallet_split_balances balance ON balance.owner_id=test.owner_id
        JOIN ds_wallet_spending_consent policy ON policy.user_id=test.owner_id
        WHERE test.owner_id=?3 AND ?5='supplier_call' AND ${currentOwner}
          AND ${commercialAgreement("?3")} AND policy.unlimited_budget=1 AND policy.revision=?16
          AND NOT EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role IN ('admin','super_admin'))
          AND paid_available_micros+CASE WHEN ?15=1 THEN max(0,gift_available_micros) ELSE 0 END < ?10`)
        .bind(...reservationInputs, ...(stock ? stockInputs : [null, null]), evidence,
          Number(physical.consent.giftEligible), physical.consent.revision);
      const [, result] = await db.batch<FundedReservation>([credit, insert]);
      inserted = result.results[0] ?? null;
    } else {
      inserted = await insert.first<FundedReservation>();
    }
    if (inserted) return { status: "reserved", reservation: inserted };
    const authorized = await db.prepare("SELECT 1 AS ok WHERE " + ownerAvailable(grouped, actor, input.activity))
      .bind(actor.tokenDigest, null, actor.userId).first<number>("ok");
    if (authorized !== 1) return { status: "authorization_required" };
    const existing = await findHold(db, scope);
    if (existing) {
      if (existing.operationKey !== input.operationKey || existing.quoteDigest !== input.quoteDigest
        || existing.quoteJson !== quoteJson || existing.maximumMicros !== maximumMicros) return { status: "idempotency_conflict" };
      if (existing.state !== "held" || existing.expiresAt <= Date.now() || existing.expiresAt > input.expiresAt) {
        return { status: "authorization_required" };
      }
      const reservation = { id: existing.id, expiresAt: existing.expiresAt };
      if (await verifyFundedHold(db, actor, { ...scope, reservationId: reservation.id })) return { status: "reserved", reservation };
      return { status: "authorization_required" };
    }
    const duplicate = await db.prepare("SELECT 1 AS duplicate FROM ds_wallet_holds WHERE user_id=? AND operation_key=?")
      .bind(actor.userId, input.operationKey).first<number>("duplicate");
    if (duplicate === 1) return { status: "idempotency_conflict" };
    if (stock) {
      const enough = await db.prepare("SELECT " + sharedSponsorBudgetFence({ observedAt: "?1", lanes: "?2" }) + " AS enough")
        .bind(stock.observedAt, JSON.stringify(stock.lanes)).first<number>("enough");
      if (enough !== 1) return { status: "supplier_balance_insufficient" };
    }
    return { status: "balance_insufficient" };
  } catch (error) {
    const message = String(error);
    if (/DS_WALLET_(?:NONCHARGEABLE|SPENDING_NOT_AUTHORIZED)/u.test(message)) return { status: "authorization_required" };
    if (message.includes("DS_WALLET_SPENDING_LIMIT")) return { status: "budget_insufficient" };
    if (message.includes("DS_WALLET_BALANCE_INSUFFICIENT")) return { status: "balance_insufficient" };
    return { status: "wallet_unavailable" };
  }
}

export async function verifyFundedHold(db: D1Database, actor: WalletActor, input: FundedUsageReference): Promise<boolean> {
  if (!scopeValid(input) || !key(input.reservationId)) return false;
  const grouped = await groupedWalletReady(db).catch(() => null);
  if (grouped === null) return false;
  return (await db.prepare("SELECT 1 AS ok FROM ds_wallet_holds WHERE user_id=?3 AND id=?4 AND activity=?5 AND usage_event_id=?6"
    + " AND state='held' AND expires_at>?2 AND expires_at>" + unixMillis + " AND " + ownerAvailable(grouped, actor, input.activity)
    + (grouped ? " AND NOT EXISTS(SELECT 1 FROM ds_wallet_nonchargeable_events WHERE user_id=?3 AND activity=?5 AND usage_event_id=?6)" : ""))
    .bind(actor.tokenDigest, Date.now(), actor.userId, input.reservationId, input.activity, input.usageEventId)
    .first<number>("ok").catch(() => null)) === 1;
}

/** The compare-and-set is the last wallet fence before calling the supplier. */
export async function claimFundedDispatch(db: D1Database, actor: WalletActor, input: FundedUsageReference,
  admission?: import("../ds-usage/calls").SupplierCallAdmission): Promise<boolean> {
  if (!scopeValid(input) || !key(input.reservationId)) return false;
  const grouped = await groupedWalletReady(db).catch(() => null);
  if (grouped === null) return false;
  // 0072 checks the supplier call, reservation identity and entire price lock
  // in ds_wallet_call_dispatch during the same compare-and-set.
  const sourceActive = input.activity === "supplier_call" ? "1" : "(EXISTS (SELECT 1 FROM ds_tool_charge_events t WHERE ?5='tool' AND t.id=?6 AND t.account_id=?3"
    + " AND t.state='dispatched' AND t.reservation_id=?4 AND t.deadline_at>?2) OR"
    + " EXISTS (SELECT 1 FROM ds_generation_events g WHERE ?5='chat' AND g.id=?6 AND g.user_id=?3"
    + " AND g.purpose='chat' AND g.outcome='started' AND g.stop_requested_at IS NULL AND g.lease_until>unixepoch()"
    + " AND (json_extract(quote_json,'$.chatMetering') IS NULL OR (g.provider='deepseek'"
    + " AND g.external_model_id=json_extract(quote_json,'$.chatMetering.model') AND g.attempts=1))))";
  const admissionFence = admission ? " AND EXISTS (" + admission.select.replace(/\?(\d+)/gu,
    (_, position: string) => "?" + (Number(position) + 6)) + ")" : "";
  return Boolean(await db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=max(created_at,?2)"
    + " WHERE user_id=?3 AND id=?4 AND activity=?5 AND usage_event_id=?6 AND state='held'"
    + " AND expires_at>?2 AND expires_at>" + unixMillis + " AND " + ownerAvailable(grouped, actor, input.activity) + " AND " + sourceActive
    + admissionFence + " RETURNING id")
    .bind(actor.tokenDigest, Date.now(), actor.userId, input.reservationId, input.activity, input.usageEventId, ...(admission?.bindings ?? []))
    .first().catch(() => null));
}

interface SettlementInput extends FundedUsageScope {
  reservationId: string;
  actual: ExactPriceAmount;
  evidenceDigest: string;
}

interface PostedSettlement extends FundedSettlement { evidenceDigest: string; exactSale: string | null }

const erasureDeferred = (error: unknown) => String(error).includes("DS_WALLET_ERASURE_PREPARED");

function rememberErasureCloseout(db: D1Database, holdId: string, legacy?: SettlementInput) {
  return db.prepare(`INSERT INTO ds_wallet_erasure_closeouts(hold_id,exact_sale_json,evidence_digest)
    VALUES(?,?,?) ON CONFLICT(hold_id) DO NOTHING`)
    .bind(holdId, legacy ? JSON.stringify(legacy.actual) : null, legacy?.evidenceDigest ?? null).run();
}

function postedSettlement(db: D1Database, input: SettlementInput, grouped: boolean) {
  return db.prepare("SELECT p.id,cast(p.amount_micros AS TEXT) AS chargedMicros,p.evidence_digest AS evidenceDigest,"
    + (grouped ? "p.exact_sale_json" : "NULL") + " AS exactSale FROM ds_wallet_postings p JOIN ds_wallet_holds h ON h.id=p.hold_id AND h.user_id=p.user_id"
    + " WHERE h.id=? AND h.user_id=? AND h.activity=? AND h.usage_event_id=?")
    .bind(input.reservationId, input.accountId, input.activity, input.usageEventId).first<PostedSettlement>();
}

/** Called with a server-verified meter receipt and the previously locked quote. */
export async function settleFundedUsage(db: D1Database, input: SettlementInput): Promise<FundedSettlement | null> {
  const actual = fundedAmountMicros(input.actual);
  const exact = exactRatio(input.actual);
  if (input.activity === "supplier_call" || !scopeValid(input) || !key(input.reservationId) || !digest(input.evidenceDigest) || actual === null || !exact) return null;
  try {
    const hold = await findHold(db, input);
    if (!hold || hold.id !== input.reservationId || actual > hold.maximumMicros) return null;
    const maximum = exactRatio(JSON.parse(hold.quoteJson).maximum);
    if (!maximum || exact.numerator * maximum.denominator > maximum.numerator * exact.denominator) return null;
    const grouped = await groupedWalletReady(db);
    const posted = await db.prepare("INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,hold_id,"
      + "evidence_digest,created_at" + (grouped ? ",exact_sale_json" : "")
      + ") SELECT ?1,user_id,'usage','prepaid_liability','usage_revenue',?2,id,?3,max(created_at,dispatched_at,"
      + unixMillis + ")" + (grouped ? ",?8" : "") + " FROM ds_wallet_holds WHERE id=?4 AND user_id=?5 AND activity=?6 AND usage_event_id=?7"
      + " AND state IN ('dispatched','unknown') AND maximum_micros>=?2"
      + " ON CONFLICT(hold_id) DO NOTHING RETURNING id,cast(amount_micros AS TEXT) AS chargedMicros")
      .bind("usage:" + hold.id, actual, input.evidenceDigest, hold.id, input.accountId, input.activity, input.usageEventId,
        ...(grouped ? [JSON.stringify(input.actual)] : []))
      .first<FundedSettlement>();
    if (posted) return posted;
    const previous = await postedSettlement(db, input, grouped);
    if (previous?.exactSale != null) {
      const original = exactRatio(JSON.parse(previous.exactSale));
      if (!original || exact.numerator * original.denominator !== original.numerator * exact.denominator) return null;
    }
    return previous && previous.evidenceDigest === input.evidenceDigest && previous.chargedMicros === String(actual)
      ? { id: previous.id, chargedMicros: previous.chargedMicros } : null;
  } catch (error) {
    if (erasureDeferred(error)) await rememberErasureCloseout(db, input.reservationId, input);
    return null;
  }
}

/** Settle a physical call exclusively from the current authoritative sale and meter
 * receipt. The D1 insert compares the evidence again before freezing and posting it. */
export async function settleFundedSupplierCall(db: D1Database, input: {
  accountId: string; usageEventId: string; reservationId: string;
}): Promise<FundedSettlement | null> {
  const { accountId, usageEventId, reservationId } = input;
  if (![accountId, usageEventId, reservationId].every(key)) return null;
  const args = [usageEventId, reservationId, accountId];
  const receipt = () => db.prepare(`SELECT s.posting_id AS id,cast(s.charged_micros AS TEXT) AS chargedMicros
    FROM ds_wallet_call_settlements s JOIN ds_wallet_postings p ON p.id=s.posting_id
    WHERE s.call_id=? AND s.hold_id=? AND p.user_id=?`).bind(...args).first<FundedSettlement>();
  const evidence = await db.prepare(`SELECT c.evidence_json AS evidence,c.calculated_json AS actual,
    json_extract(h.quote_json,'$.maximum') AS maximum FROM ds_wallet_calculated_calls c
    JOIN ds_wallet_holds h ON h.id=c.hold_id WHERE c.call_id=? AND c.hold_id=? AND c.account_id=?`)
    .bind(...args).first<{ evidence: string; actual: string; maximum: string }>();
  if (!evidence) return receipt();
  const sale: ExactPriceAmount = JSON.parse(evidence.actual);
  const exact = exactRatio(sale), maximum = exactRatio(JSON.parse(evidence.maximum));
  const micros = fundedAmountMicros(sale);
  if (micros === null || !exact || !maximum || exact.numerator * maximum.denominator > maximum.numerator * exact.denominator) return null;
  const hash = await fundedEvidenceDigest(evidence.evidence);
  try {
    const posted = await db.prepare(`INSERT INTO ds_wallet_call_settlements
    (call_id,hold_id,posting_id,evidence_json,evidence_digest,charged_micros)
    SELECT call_id,hold_id,'usage:'||hold_id,evidence_json,?5,?6 FROM ds_wallet_calculated_calls c
    WHERE call_id=?1 AND hold_id=?2 AND account_id=?3 AND evidence_json=?4
      AND NOT EXISTS (SELECT 1 FROM ds_wallet_call_settlements prev
        WHERE json_extract(prev.evidence_json,'$.provider')=json_extract(c.evidence_json,'$.provider')
          AND json_extract(prev.evidence_json,'$.supplierRequestId')=json_extract(c.evidence_json,'$.supplierRequestId'))
    RETURNING posting_id AS id,cast(charged_micros AS TEXT) AS chargedMicros`)
      .bind(...args, evidence.evidence, hash, micros).first<FundedSettlement>();
    return posted ?? receipt();
  } catch (error) {
    if (!erasureDeferred(error)) throw error;
    await rememberErasureCloseout(db, reservationId);
    return null;
  }
}

export async function reconcileWalletErasureCloseouts(db: D1Database, userId: string | null = null) {
  const available = await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ds_wallet_erasure_closeouts' AND type='table'").first();
  if (!available) return;
  const { results } = await db.prepare(`SELECT h.id AS reservationId,h.user_id AS accountId,h.activity,
      h.usage_event_id AS usageEventId,q.exact_sale_json AS legacySale,q.evidence_digest AS evidenceDigest
    FROM ds_wallet_erasure_closeouts q JOIN ds_wallet_holds h ON h.id=q.hold_id
    JOIN ds_wallet_owners o ON o.user_id=h.user_id
    WHERE (?1 IS NULL OR o.owner_id=(SELECT owner_id FROM ds_wallet_owners WHERE user_id=?1))
      AND NOT EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences f WHERE f.owner_id=o.owner_id)
    ORDER BY h.created_at,h.id LIMIT 32`).bind(userId).all<FundedUsageReference & {
      accountId: string; legacySale: string | null; evidenceDigest: string | null;
    }>();
  for (const { legacySale, evidenceDigest, ...scope } of results) {
    const posted = legacySale && evidenceDigest
      ? await settleFundedUsage(db, { ...scope, actual: JSON.parse(legacySale) as ExactPriceAmount, evidenceDigest })
      : await settleFundedSupplierCall(db, scope);
    if (posted) await db.prepare("DELETE FROM ds_wallet_erasure_closeouts WHERE hold_id=?").bind(scope.reservationId).run();
  }
}

interface ReleaseInput extends FundedUsageScope {
  reservationId?: string | null;
  proof: "not_dispatched" | "supplier_no_charge";
  evidenceDigest?: string;
}

export async function releaseFundedUsage(db: D1Database, input: ReleaseInput): Promise<boolean> {
  if (!scopeValid(input) || !key(input.accountId) || (input.reservationId != null && !key(input.reservationId))
    || (input.proof === "supplier_no_charge" ? !digest(input.evidenceDigest) : input.proof !== "not_dispatched")) return false;
  const allowed = input.proof === "not_dispatched" ? "state='held' AND dispatched_at IS NULL" : "state IN ('dispatched','unknown')";
  const evidence = input.proof === "supplier_no_charge" ? input.evidenceDigest! : null;
  try {
    const updated = await db.prepare("UPDATE ds_wallet_holds SET state='released',release_proof=?1,evidence_digest=?2,"
      + "finished_at=max(created_at,coalesce(dispatched_at,0)," + unixMillis + ") WHERE user_id=?3 AND activity=?4 AND usage_event_id=?5"
      + " AND (?6 IS NULL OR id=?6) AND " + allowed + " RETURNING id")
      .bind(input.proof, evidence, input.accountId, input.activity, input.usageEventId, input.reservationId ?? null).first();
    if (updated) return true;
    const previous = await findHold(db, input);
    if (!previous) return input.reservationId == null && input.proof === "not_dispatched";
    return (input.reservationId == null || previous.id === input.reservationId) && previous.state === "released"
      && previous.releaseProof === input.proof && previous.evidenceDigest === evidence;
  } catch {
    return false;
  }
}

export async function retainFundedUsage(db: D1Database, input: FundedUsageScope & { reservationId: string }): Promise<boolean> {
  if (!scopeValid(input) || !key(input.reservationId)) return false;
  try {
    const updated = await db.prepare("UPDATE ds_wallet_holds SET state='unknown' WHERE user_id=? AND activity=? AND usage_event_id=?"
      + " AND id=? AND state='dispatched' RETURNING id")
      .bind(input.accountId, input.activity, input.usageEventId, input.reservationId).first();
    if (updated) return true;
    const previous = await findHold(db, input);
    return previous?.id === input.reservationId && previous.state === "unknown";
  } catch {
    return false;
  }
}

export function walletSchemaReady(db: D1Database) {
  return db.prepare("SELECT 1 AS ready FROM sqlite_schema WHERE type='table' AND name='ds_wallet_postings'")
    .first<number>("ready").then(result => result === 1).catch(() => false);
}
