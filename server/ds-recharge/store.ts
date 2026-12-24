import { bonusQuote, type BonusEnv } from "./bonus";
import { activeDsActor } from "../auth/store";
import { adminArgs } from "../ds-admin/actor";
import { walletFinanceActor, walletFinanceTarget } from "../ds-wallet/authority";
import { ordinaryRechargeOwner } from "../ds-wallet/eligibility";
import { createWalletOrder, reviewWalletOrder, type ReadReceivingCredit } from "../ds-wallet/orders";
import type { CollectionProvider } from "../contracts/billing";
import {
  rechargeProviders, rechargeStatuses, rechargeDisputeReasons, rechargeFixedPresets,
  type AdminRechargeOrder, type RechargeChannel, type RechargeDisputeReason,
  type RechargeMode, type RechargeOrder, type RechargeResolution, type RechargeStatus, type TestReceivingRecord,
} from "../contracts/ds-recharge";
import type { EligibilityActor as Actor } from "../ds-eligibility/store";
type ChannelRow = Omit<RechargeChannel, "enabled" | "presets"> & { enabled: number; presets: string };
type OrderRow = Omit<AdminRechargeOrder, "amount" | "payment" | "dispute" | "resolution" | "review" | "fixedContract" | "reviewAvailable"> & {
  creditConfirmed: number;
  minorUnits: number;
  matchingCode: string | null;
  matchingReportedAt: number | null;
  evidenceRequestedAt: number | null;
  paymentEvidenceKey: string | null;
  paymentEvidenceSha256: string | null;
  fixedContract: number;
  giftMinorUnits: number;
  paymentEligible: number;
  reviewAvailable: number;
  paymentReference: string | null;
  paidAt: number | null;
  disputeReason: RechargeDisputeReason | null;
  disputeNote: string | null;
  outcome: RechargeResolution | null;
  resolutionNote: string | null;
  reviewerId: string | null;
  reviewedAt: number | null;
  verificationDigest: string | null;
  receivedAt: number | null;
};
type ReceiptRow = TestReceivingRecord & { receivingAccountDigest: string; verificationDigest: string; paymentMemo: string | null };
type OrderQuery = {
  status: RechargeStatus | "all";
  orderId: string | null;
  accountId: string | null;
  provider: CollectionProvider | null;
  minorUnits: number | null;
  from: number | null;
  to: number | null;
  cursor: { createdAt: number; id: string } | null;
};

export const orderKey = (value: unknown, max = 128): value is string =>
  typeof value === "string" && value.length <= max && /^[a-zA-Z0-9._:/-]+$/u.test(value);
export const isProvider = (value: unknown): value is CollectionProvider =>
  value === "wechat_pay" || value === "alipay";
export const currencyAmount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100_000_000_000;
const timestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
const compactText = (value: unknown, max: number) =>
  typeof value === "string" && value.trim().length <= max && !/\p{Cc}/u.test(value.replaceAll(/[\t\r\n]/gu, ""))
    ? value.trim() : null;

export function actionFields(body: Record<string, unknown>, fields: string[]) {
  return Object.keys(body).length === fields.length + 1 && fields.every(key => Object.hasOwn(body, key));
}

export function parseOrderQuery(search: URLSearchParams, staff: boolean): OrderQuery | null {
  const allowed = staff ? ["cursor", "status", "orderId", "accountId", "provider", "minorUnits", "from", "to"] : ["cursor"];
  if ([...search.keys()].some(key => !allowed.includes(key) || search.getAll(key).length !== 1)) return null;
  const status = search.get("status") ?? (staff && !search.has("orderId") ? "pending_review" : "all");
  const orderId = search.get("orderId"), accountId = search.get("accountId"), provider = search.get("provider");
  const rawAmount = search.get("minorUnits"), rawFrom = search.get("from"), rawTo = search.get("to");
  const minorUnits = rawAmount === null ? null : Number(rawAmount);
  const from = rawFrom === null ? null : Number(rawFrom), to = rawTo === null ? null : Number(rawTo);
  if (!(status === "all" || rechargeStatuses.some(value => value === status))
    || (orderId !== null && !orderKey(orderId)) || (accountId !== null && !orderKey(accountId))
    || (provider !== null && !isProvider(provider)) || (minorUnits !== null && !currencyAmount(minorUnits))
    || (from !== null && !timestamp(from)) || (to !== null && !timestamp(to))
    || (from !== null && to !== null && from > to)) return null;
  const rawCursor = search.get("cursor");
  let cursor: OrderQuery["cursor"] = null;
  if (rawCursor !== null) {
    const match = /^([0-9]+)\/([a-zA-Z0-9._:/-]{1,128})$/u.exec(rawCursor);
    if (!match || !timestamp(Number(match[1]))) return null;
    cursor = { createdAt: Number(match[1]), id: match[2] };
  }
  return { status: status as OrderQuery["status"], orderId, accountId, provider, minorUnits, from, to, cursor };
}

const ownerActor = `${activeDsActor}
  AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)
  AND NOT EXISTS(SELECT 1 FROM ds_admin_deletions WHERE user_id=?3 AND restored_at IS NULL)`;
const ownerOrder = `m.owner_id=?3 AND ${ownerActor}`;
// An obligation can outlast the owner's access and current role. Current finance
// reviewers can see it without acquiring permission to change its ledger state.
const staffOrder = `f.order_id IS NOT NULL AND m.owner_id<>?3 AND ${walletFinanceActor}`;
const staffWritable = `${staffOrder} AND ${walletFinanceTarget("m.owner_id")}`;
const pageSize = 20;

function orderRows(db: D1Database, actor: Actor, query: OrderQuery, staff: boolean, limit: number) {
  return db.prepare(`WITH results AS (
    SELECT h.id,h.provider,h.amount_micros/10000 AS minorUnits,h.created_at AS createdAt,m.owner_id AS accountId,
      h.state='confirmed' AS creditConfirmed,
      CASE WHEN f.disputed_at IS NOT NULL AND f.resolved_at IS NULL THEN 'disputed'
        WHEN h.state<>'pending_review' OR f.order_id IS NULL THEN h.state
        WHEN f.cancelled_at IS NOT NULL THEN 'cancelled'
        WHEN f.resolved_at IS NOT NULL THEN 'cancelled'
        WHEN f.payment_submitted_at IS NOT NULL OR f.matching_reported_at IS NOT NULL THEN 'pending_review'
        WHEN f.expires_at<=?4 THEN 'expired' ELSE 'pending_payment' END AS status,
      COALESCE(f.fixed_contract,0) AS fixedContract,COALESCE(f.gift_minor_units,0) AS giftMinorUnits,
      ${ordinaryRechargeOwner("m.owner_id")} AS paymentEligible,
      ${walletFinanceTarget("m.owner_id")} AS reviewAvailable,
      f.matching_code AS matchingCode,f.matching_reported_at AS matchingReportedAt,f.evidence_requested_at AS evidenceRequestedAt,
      f.payment_evidence_key AS paymentEvidenceKey,f.payment_evidence_sha256 AS paymentEvidenceSha256,
      f.expires_at AS expiresAt,f.payment_reference AS paymentReference,f.paid_at AS paidAt,
      f.payment_submitted_at AS paymentSubmittedAt,f.cancelled_at AS cancelledAt,
      f.dispute_reason AS disputeReason,f.dispute_note AS disputeNote,f.disputed_at AS disputedAt,
      f.resolution AS outcome,f.resolution_note AS resolutionNote,f.resolved_at AS resolvedAt,
      f.resolution_reviewer_id AS resolutionReviewerId,f.instructions,
      CASE WHEN c.enabled=1 THEN f.qr_variant END AS qrVariant,
      v.reason AS rejectionReason,v.reviewer_user_id AS reviewerId,v.reviewed_at AS reviewedAt,
      v.verification_digest AS verificationDigest,v.received_at AS receivedAt
    FROM ds_wallet_order_history h JOIN ds_wallet_owners m ON m.user_id=h.user_id
    LEFT JOIN ds_recharge_order_flow f ON f.order_id=h.id
    LEFT JOIN ds_recharge_channels c ON c.provider=h.provider
    LEFT JOIN ds_wallet_order_reviews v ON v.order_id=h.id
    WHERE ${staff ? staffOrder : ownerOrder}
      AND (?5 IS NULL OR h.id=?5) AND (?6 IS NULL OR m.owner_id=?6)
      AND (?7 IS NULL OR h.provider=?7) AND (?8 IS NULL OR h.amount_micros=?8*10000)
      AND (?9 IS NULL OR h.created_at>=?9) AND (?10 IS NULL OR h.created_at<=?10)
      AND (?11 IS NULL OR (h.created_at,h.id)<(?11,?12))
  ) SELECT * FROM results WHERE (?13='all' OR status=?13) ORDER BY createdAt DESC,id DESC LIMIT ?14`)
    .bind(...adminArgs(actor), Date.now(), query.orderId, query.accountId, query.provider, query.minorUnits,
      query.from, query.to, query.cursor?.createdAt ?? null, query.cursor?.id ?? null, query.status, limit);
}

function publicOrder(row: OrderRow): RechargeOrder {
  const pending = row.status === "pending_payment";
  const payable = pending && row.paymentEligible === 1;
  return {
    id: row.id, provider: row.provider, amount: { currency: "CNY", minorUnits: row.minorUnits },
    status: row.status, ...(row.status === "disputed" && row.creditConfirmed === 1 ? { credited: true } : {}),
    createdAt: row.createdAt, expiresAt: row.expiresAt,
    payment: row.paymentReference !== null && row.paidAt !== null ? { transactionReference: row.paymentReference, paidAt: row.paidAt } : null,
    dispute: row.disputeReason !== null && row.disputeNote !== null ? { reason: row.disputeReason, note: row.disputeNote } : null,
    resolution: row.outcome !== null && row.resolutionNote !== null ? { outcome: row.outcome, note: row.resolutionNote } : null,
    rejectionReason: row.rejectionReason, instructions: row.instructions, qrVariant: payable ? row.qrVariant : null,
    giftMinorUnits: row.giftMinorUnits, matchingCode: pending && !payable ? null : row.matchingCode,
    reportedMatchingCode: row.matchingReportedAt !== null,
    hasPrivateQr: row.fixedContract === 1 && payable, hasPaymentEvidence: row.paymentEvidenceKey !== null,
    fixedContract: row.fixedContract === 1,
    requiresPaymentEvidence: row.evidenceRequestedAt !== null && row.paymentEvidenceKey === null,
    canSubmitPayment: pending || row.fixedContract === 1 && row.paymentEvidenceKey === null && row.resolvedAt === null
      && (row.status === "disputed" || row.status === "pending_review" && row.matchingReportedAt !== null && row.reviewerId === null),
    canCorrectPaymentReference: row.fixedContract === 1 && row.disputedAt !== null && row.resolvedAt === null
      && row.reviewerId === null && row.paymentReference !== null && row.paymentEvidenceKey !== null,
    canCancel: pending, canDispute: row.expiresAt !== null && row.disputedAt === null,
  };
}
function adminOrder(row: OrderRow): AdminRechargeOrder {
  return { ...publicOrder(row), accountId: row.accountId, reviewAvailable: row.reviewAvailable === 1, paymentSubmittedAt: row.paymentSubmittedAt,
    cancelledAt: row.cancelledAt, disputedAt: row.disputedAt, resolutionReviewerId: row.resolutionReviewerId,
    resolvedAt: row.resolvedAt, review: row.reviewerId !== null && row.reviewedAt !== null ? {
      reviewerId: row.reviewerId, reviewedAt: row.reviewedAt, verificationDigest: row.verificationDigest, receivedAt: row.receivedAt,
    } : null,
  };
}

function channel(row: ChannelRow): RechargeChannel {
  return { ...row, enabled: row.enabled === 1, presets: JSON.parse(row.presets) as number[] };
}

export async function readRechargePage(db: D1Database, actor: Actor, query: OrderQuery, staff: boolean, mode: RechargeMode,
  enabledProviders: readonly CollectionProvider[]) {
  const channelsQuery = db.prepare(`SELECT provider,enabled,qr_variant AS qrVariant,instructions,presets,
    custom_min AS customMin,custom_max AS customMax,validity_minutes AS validityMinutes FROM ds_recharge_channels
    WHERE ${staff ? walletFinanceActor : `enabled=1 AND ${ownerActor} AND ${ordinaryRechargeOwner("?3")}`}
    ORDER BY provider`).bind(...adminArgs(actor));
  const canPay = db.prepare(`SELECT 1 AS payable WHERE ${ownerActor} AND ${ordinaryRechargeOwner("?3")}`).bind(...adminArgs(actor));
  const [configured, orders, payment] = await db.batch<ChannelRow | OrderRow | { payable: number }>([
    channelsQuery, orderRows(db, actor, query, staff, pageSize + 1), canPay,
  ]);
  const channels = (configured.results as ChannelRow[]).map(channel);
  const rows = orders.results as OrderRow[];
  const last = rows[pageSize - 1];
  return {
    mode,
    channels: mode !== "legacy" ? rechargeProviders.map(provider => ({
      provider, enabled: enabledProviders.includes(provider) && (staff || payment.results.length > 0),
      presets: [...rechargeFixedPresets], customMin: null, customMax: null,
      validityMinutes: 1440, qrVariant: "a", instructions: "",
    } satisfies RechargeChannel)) : staff ? rechargeProviders.map(provider => channels.find(item => item.provider === provider) ?? {
      provider, enabled: false, presets: [], customMin: null, customMax: null, validityMinutes: 30, qrVariant: "a", instructions: "",
    } satisfies RechargeChannel) : channels,
    orders: rows.slice(0, pageSize).map(row => {
      if (staff) return adminOrder(row);
      const order = publicOrder(row);
      return mode !== "legacy" && !enabledProviders.includes(order.provider) ? { ...order, hasPrivateQr: false } : order;
    }),
    nextCursor: rows.length > pageSize ? `${last.createdAt}/${last.id}` : null,
  };
}

export async function findOrder(db: D1Database, actor: Actor, orderId: string, staff: boolean) {
  return orderRows(db, actor, { status: "all", orderId, accountId: null, provider: null, minorUnits: null,
    from: null, to: null, cursor: null }, staff, 1).first<OrderRow>();
}

export async function hasRechargeAuthority(db: D1Database, actor: Actor) {
  return await db.prepare(`SELECT 1 AS allowed WHERE ${walletFinanceActor}`).bind(...adminArgs(actor)).first("allowed") === 1;
}

export async function createRecharge(db: D1Database, actor: Actor, body: Record<string, unknown>, mode: RechargeMode, env: BonusEnv) {
  const expected = body.expectedGiftFen;
  const fields = ["provider", "minorUnits", "operationKey"];
  if (expected !== undefined) {
    if (mode === "legacy" || body.minorUnits !== rechargeFixedPresets.at(-1) || !Number.isSafeInteger(expected)) return "invalid";
    fields.push("expectedGiftFen");
  }
  if (!actionFields(body, fields) || !isProvider(body.provider)
    || !currencyAmount(body.minorUnits) || !orderKey(body.operationKey, mode === "legacy" ? 119 : 117)) return "invalid";
  const fixed = mode !== "legacy";
  if (fixed && !rechargeFixedPresets.some(value => value === body.minorUnits)) return "invalid";
  const input = { provider: body.provider, amount: { currency: "CNY" as const, minorUnits: body.minorUnits },
    idempotencyKey: (fixed ? "recharge-b:" : "recharge:") + body.operationKey };
  const promotion = fixed && body.minorUnits === rechargeFixedPresets.at(-1) ? "fixed_888_recharge_bonus" : undefined;
  if (promotion) {
    // Reconnect to the original order before consulting current membership or pricing.
    const prior = await db.prepare("SELECT id FROM ds_wallet_orders WHERE user_id=? AND operation_key=?")
      .bind(actor.userId, input.idempotencyKey).first<string>("id");
    if (prior) {
      const row = await findOrder(db, actor, prior, false);
      return row && row.provider === input.provider && row.minorUnits === input.amount.minorUnits ? publicOrder(row) : null;
    }
  }
  const quote = promotion ? await bonusQuote(db, env, actor) : undefined;
  if (quote && (expected ?? 11200) !== quote.micros / 10000) return null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const result = await createWalletOrder(db, actor, input, promotion, "ordinary_only", quote);
      const row = result && await findOrder(db, actor, result.id, false);
      return row ? publicOrder(row) : null;
    } catch (cause) {
      if (!fixed || !String(cause).includes("DS_RECHARGE_CODE_COLLISION") || attempt === 4) throw cause;
    }
  }
  return null;
}

type FlowUpdate = { update: string; guard: string; values: (string | number)[] };
export type PaymentEvidence = { key: string; sha256: string };

function ownerUpdate(body: Record<string, unknown>, evidence?: PaymentEvidence): FlowUpdate | null {
  switch (body.action) {
    case "correct_payment_reference":
      if (!actionFields(body, ["orderId", "transactionReference"]) || !orderKey(body.transactionReference)) return null;
      return { update: "payment_reference=?6",
        guard: `f.fixed_contract=1 AND f.disputed_at IS NOT NULL AND f.resolved_at IS NULL
          AND f.payment_evidence_key IS NOT NULL AND f.payment_reference<>?6
          AND NOT EXISTS(SELECT 1 FROM ds_wallet_order_reviews WHERE order_id=o.id)`,
        values: [body.transactionReference] };
    case "submit_payment":
      if (!actionFields(body, ["orderId", "paidAt", "transactionReference"]) || !timestamp(body.paidAt)
        || !orderKey(body.transactionReference)) return null;
      return { update: "paid_at=?6,payment_reference=?7,payment_submitted_at=?5"
          + (evidence ? ",payment_evidence_key=?8,payment_evidence_sha256=?9" : ""),
        guard: `f.payment_submitted_at IS NULL AND
          ${evidence ? "f.fixed_contract=1 AND f.resolved_at IS NULL" : "f.fixed_contract=0"}
          AND ((f.cancelled_at IS NULL AND f.disputed_at IS NULL AND (f.expires_at>?5 OR f.matching_reported_at IS NOT NULL))
            ${evidence ? "OR f.disputed_at IS NOT NULL" : ""})
          AND ?6 BETWEEN (o.created_at/60000)*60000 AND ?5
          AND NOT EXISTS (SELECT 1 FROM ds_wallet_order_reviews WHERE order_id=o.id)`,
        values: [body.paidAt, body.transactionReference, ...(evidence ? [evidence.key, evidence.sha256] : [])] };
    case "report_matching_code":
      return actionFields(body, ["orderId", "matchingCodeRecorded"]) && body.matchingCodeRecorded === true ? {
        update: "matching_reported_at=?5",
        guard: `f.matching_code IS NOT NULL AND f.matching_reported_at IS NULL AND f.payment_submitted_at IS NULL
          AND f.cancelled_at IS NULL AND f.disputed_at IS NULL AND f.expires_at>?5
          AND NOT EXISTS (SELECT 1 FROM ds_wallet_order_reviews WHERE order_id=o.id)`,
        values: [],
      } : null;
    case "cancel":
      return actionFields(body, ["orderId"]) ? { update: "cancelled_at=?5",
        guard: `f.payment_submitted_at IS NULL AND f.matching_reported_at IS NULL
          AND f.cancelled_at IS NULL AND f.disputed_at IS NULL AND f.expires_at>?5
          AND NOT EXISTS (SELECT 1 FROM ds_wallet_order_reviews WHERE order_id=o.id)`,
        values: [] } : null;
    case "dispute": {
      const note = compactText(body.note, 500);
      if (!actionFields(body, ["orderId", "reason", "note"]) || !note || typeof body.reason !== "string"
        || !rechargeDisputeReasons.some(reason => reason === body.reason)) return null;
      return { update: "dispute_reason=?6,dispute_note=?7,disputed_at=?5", guard: "f.disputed_at IS NULL",
        values: [body.reason, note] };
    }
    default:
      return null;
  }
}

async function updateFlow(db: D1Database, actor: Actor, orderId: string, change: FlowUpdate, staff: boolean) {
  const result = await db.prepare(`UPDATE ds_recharge_order_flow AS f SET ${change.update}
    WHERE f.order_id=?4 AND EXISTS(SELECT 1 FROM ds_wallet_orders o JOIN ds_wallet_owners m ON m.user_id=o.user_id
      WHERE o.id=f.order_id AND ${staff ? staffWritable : ownerOrder} AND ${change.guard})`)
    .bind(...adminArgs(actor), orderId, Date.now(), ...change.values).run();
  return result.meta.changes === 1;
}

export async function updateOwnRecharge(db: D1Database, actor: Actor, orderId: string,
  body: Record<string, unknown>, evidence?: PaymentEvidence) {
  const change = ownerUpdate(body, evidence);
  if (!change) return "invalid";
  const updated = await updateFlow(db, actor, orderId, change, false);
  const row = await findOrder(db, actor, orderId, false);
  if (!row) return "not_found";
  const result = publicOrder(row);
  if (updated) return result;
  switch (body.action) {
    case "cancel": return row.cancelledAt !== null ? result : "conflict";
    case "report_matching_code": return row.matchingReportedAt !== null ? result : "conflict";
    case "submit_payment":
      return row.paidAt === body.paidAt && row.paymentReference === body.transactionReference
        && row.paymentEvidenceSha256 === (evidence?.sha256 ?? null) ? result : "conflict";
    case "correct_payment_reference":
      return row.paymentReference === body.transactionReference ? result : "conflict";
    default: return row.disputeReason === body.reason && row.disputeNote === change.values[1] ? result : "conflict";
  }
}

function channelInput(input: unknown): RechargeChannel | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = input as Record<string, unknown>;
  const instructions = compactText(value.instructions, 500);
  if (Object.keys(value).length !== 8 || !isProvider(value.provider) || typeof value.enabled !== "boolean"
    || (value.qrVariant !== "a" && value.qrVariant !== "b") || instructions === null
    || !Array.isArray(value.presets) || value.presets.length > 12 || !value.presets.every(currencyAmount)
    || new Set(value.presets).size !== value.presets.length
    || !(value.customMin === null && value.customMax === null
      || currencyAmount(value.customMin) && currencyAmount(value.customMax) && value.customMin <= value.customMax)
    || typeof value.validityMinutes !== "number" || !Number.isSafeInteger(value.validityMinutes)
    || value.validityMinutes < 1 || value.validityMinutes > 1440
    || value.enabled && (!instructions || !value.presets.length && value.customMin === null)) return null;
  return { provider: value.provider, enabled: value.enabled, qrVariant: value.qrVariant, instructions, presets: value.presets,
    customMin: value.customMin, customMax: value.customMax, validityMinutes: value.validityMinutes };
}

export async function saveRechargeChannel(db: D1Database, actor: Actor, input: unknown) {
  const item = channelInput(input);
  if (!item) return "invalid";
  const result = await db.prepare(`INSERT INTO ds_recharge_channels(provider,enabled,qr_variant,instructions,presets,custom_min,custom_max,validity_minutes)
    SELECT ?4,?5,?6,?7,?8,?9,?10,?11 WHERE ${walletFinanceActor}
    ON CONFLICT(provider) DO UPDATE SET enabled=excluded.enabled,qr_variant=excluded.qr_variant,instructions=excluded.instructions,
      presets=excluded.presets,custom_min=excluded.custom_min,custom_max=excluded.custom_max,validity_minutes=excluded.validity_minutes`)
    .bind(...adminArgs(actor), item.provider, Number(item.enabled), item.qrVariant, item.instructions,
      JSON.stringify(item.presets), item.customMin, item.customMax, item.validityMinutes).run();
  return result.meta.changes === 1 ? item : "conflict";
}

async function readTestReceipt(db: D1Database, actor: Actor, provider: CollectionProvider, transactionReference: string) {
  if (!transactionReference.startsWith("DSTEST-")) return null;
  return db.prepare(`SELECT r.provider,r.transaction_reference AS transactionReference,r.matched_order_id AS matchedOrderId,
    r.minor_units AS minorUnits,r.received_at AS receivedAt,r.receiving_account_digest AS receivingAccountDigest,
    r.verification_digest AS verificationDigest,r.payment_memo AS paymentMemo FROM ds_recharge_test_receiving_records r
    JOIN ds_wallet_orders o ON o.id=r.matched_order_id JOIN ds_wallet_owners m ON m.user_id=o.user_id
    JOIN ds_recharge_order_flow f ON f.order_id=o.id
    WHERE r.provider=?4 AND r.transaction_reference=?5 AND ${staffOrder}`)
    .bind(...adminArgs(actor), provider, transactionReference).first<ReceiptRow>();
}

export function matchesReceivingEvidence(order: Pick<OrderRow, "fixedContract" | "provider" | "minorUnits" | "paymentReference"
  | "matchingReportedAt" | "matchingCode" | "expiresAt" | "disputedAt">, record: {
  provider: CollectionProvider; minorUnits: number; transactionReference: string; paymentMemo: unknown; receivedAt: number;
}) {
  return order.fixedContract === 1 && order.provider === record.provider && order.minorUnits === record.minorUnits
    && Number.isSafeInteger(record.receivedAt) && (order.disputedAt !== null || order.expiresAt !== null && record.receivedAt <= order.expiresAt)
    && (order.paymentReference === record.transactionReference
      || order.matchingReportedAt !== null && order.matchingCode === record.paymentMemo);
}

export async function readTestReceivingCredit(db: D1Database, actor: Actor, provider: CollectionProvider,
  reference: string, fixed: boolean) {
  const receipt = await readTestReceipt(db, actor, provider, reference);
  if (!receipt || !timestamp(receipt.receivedAt)) return null;
  if (fixed) {
    const order = await findOrder(db, actor, receipt.matchedOrderId, true);
    if (!order || !matchesReceivingEvidence(order, receipt)) return null;
  }
  return { source: "receiving_account_statement", direction: "credit", state: "settled", provider,
    transactionReference: reference, matchedOrderId: receipt.matchedOrderId,
    receivedAmount: { currency: "CNY", minorUnits: receipt.minorUnits }, receivedAt: new Date(receipt.receivedAt).toISOString(),
    receivingAccountDigest: receipt.receivingAccountDigest, verificationDigest: receipt.verificationDigest
  } as const;
}

export async function visibleTestReceipt(db: D1Database, actor: Actor, provider: CollectionProvider, reference: string) {
  const receipt = await readTestReceipt(db, actor, provider, reference);
  if (!receipt) return null;
  const { transactionReference, matchedOrderId, minorUnits, receivedAt } = receipt;
  return { provider, transactionReference, matchedOrderId, minorUnits, receivedAt } satisfies TestReceivingRecord;
}

export async function reviewRecharge(db: D1Database, actor: Actor, orderId: string, body: Record<string, unknown>,
  receivingCredit?: ReadReceivingCredit, stepUp = "1") {
  const order = await findOrder(db, actor, orderId, true);
  if (!order) return "not_found";
  if (order.reviewAvailable !== 1) return "review_held";
  if (body.action === "request_evidence") {
    if (!actionFields(body, ["orderId"])) return "invalid";
    const updated = await updateFlow(db, actor, orderId, {
      update: "evidence_requested_at=?5",
      guard: "f.fixed_contract=1 AND f.evidence_requested_at IS NULL AND f.matching_reported_at IS NOT NULL"
        + " AND f.payment_evidence_key IS NULL AND f.resolved_at IS NULL"
        + " AND NOT EXISTS (SELECT 1 FROM ds_wallet_order_reviews WHERE order_id=o.id) AND " + stepUp,
      values: [],
    }, true);
    const row = await findOrder(db, actor, orderId, true);
    return row && (updated || row.evidenceRequestedAt !== null) ? adminOrder(row) : "conflict";
  }
  if (body.action === "resolve_dispute") {
    const note = compactText(body.note, 500);
    if (!actionFields(body, ["orderId", "outcome", "note"]) || !note
      || (body.outcome !== "resolved" && body.outcome !== "refund_required")) return "invalid";
    const updated = await updateFlow(db, actor, orderId, {
      update: "resolution=?6,resolution_note=?7,resolved_at=?5,resolution_reviewer_id=?3",
      guard: `f.disputed_at IS NOT NULL AND f.resolved_at IS NULL AND ${stepUp}`, values: [body.outcome, note],
    }, true);
    const row = await findOrder(db, actor, orderId, true);
    return row && (updated || row.outcome === body.outcome && row.resolutionNote === note && row.resolutionReviewerId === actor.userId)
      ? adminOrder(row) : "conflict";
  }
  if (!order.reviewerId && order.status !== "pending_review" && order.status !== "disputed") return "conflict";
  let reviewed;
  if (body.action === "reject") {
    const reason = compactText(body.reason, 500);
    if (!actionFields(body, ["orderId", "reason"]) || !reason) return "invalid";
    reviewed = await reviewWalletOrder(db, actor, { status: "rejected", orderId, reason });
  } else if (body.action === "confirm") {
    if (!actionFields(body, ["orderId", "transactionReference"]) || !orderKey(body.transactionReference)) return "invalid";
    const transactionReference = body.transactionReference;
    reviewed = await reviewWalletOrder(db, actor, { status: "confirmed", orderId, transactionReference },
      receivingCredit ?? ((provider, reference) => readTestReceivingCredit(db, actor, provider, reference, false)),
      order.fixedContract === 1 ? { paymentReference: order.paymentReference } : undefined);
    if (!reviewed && !order.reviewerId) return "unverified";
  } else return "invalid";
  const row = reviewed && await findOrder(db, actor, orderId, true);
  return row ? adminOrder(row) : "conflict";
}
