import { encodeCursor, giftBatches, statementHistory } from "./read";
import type { WalletEntry } from "../contracts/ds-wallet";
import { authenticatedPayload } from "../auth/aeris-payload";
import type { AuthEnvironment } from "../auth/native-aeris";
import { apiJson, methodNotAllowed } from "../http";
import { sharedWalletOwnerEligible } from "./eligibility";
import { ensureSharedWalletAccount, inspectSharedWalletIdentity, type WalletInitSource } from "./shared-init";
import type { WalletSpendingEnvironment } from "./spending";
import { deliverInviteRefunds, type InviteEnvironment } from "./invite-refunds";

type Environment = AuthEnvironment & WalletSpendingEnvironment & InviteEnvironment & {
  DS_SHARED_WALLET_ENABLED?: string;
  DS_SHARED_WALLET_SECRET?: string;
  DS_ACCOUNT_ERASURE_SECRET?: string;
};
type Input = Record<string, unknown> & { issuer: string; subject: string };
const validId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9._:/-]{1,128}$/u.test(v);
const money = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 1_000_000_000_000_000;
const failure = (error: string, extra?: Record<string, unknown>) =>
  apiJson({ ok: false, error, retryable: error === "UNAVAILABLE", ...extra });
const clock = "CAST(round(unixepoch('subsec')*1000) AS INTEGER)";

// Repeat identity, ownership and lifecycle checks in the actual money statement.
// The SSO subject is scoped to its issuer. No user-supplied account ID is accepted.
export const sharedOwner = `SELECT m.owner_id FROM aeris_identities i JOIN ds_wallet_owners m ON m.user_id=i.user_id
  WHERE i.issuer=?1 AND i.subject=?2 AND i.user_id=m.owner_id AND ${sharedWalletOwnerEligible("m.owner_id")}
  AND NOT EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences WHERE owner_id=m.owner_id)
  AND NOT EXISTS(SELECT 1 FROM ds_account_erasures e WHERE e.issuer=?1 AND e.subject=?2)
  AND NOT EXISTS(SELECT 1 FROM ds_wallet_test_credits t JOIN ds_wallet_owners x ON x.user_id=t.owner_id
    WHERE x.owner_id=m.owner_id)`;
const scope = `id=?3 AND issuer=?1 AND subject=?2 AND user_id=(${sharedOwner})`;
const resolution = new Map([["dispatch", "dispatched"], ["settle", "settled"],
  ["release", "released"], ["refund", "refunded"]]);

function terms(p: Input) {
  const { business, orderId, amountMicros, quoteId, expiresAt, modelId, thinking } = p;
  if (!validId(orderId) || !validId(quoteId)) return null;
  if (p.action === "membership") {
    const credits = p.credits ?? [];
    if (business !== "membership" || !Array.isArray(credits) || credits.length > 24
      || (!money(amountMicros) && !(amountMicros === 0 && credits.length))) return null;
    const sources = new Set<string>();
    let credit = 0;
    const items = [];
    for (const item of credits) {
      if (!validId(item?.sourceId) || !/^(?:direct|wallet):.+$/u.test(item.sourceId)
        || !money(item.amountMicros) || sources.has(item.sourceId)) return null;
      sources.add(item.sourceId);
      credit += item.amountMicros;
      items.push({ sourceId: item.sourceId, amountMicros: item.amountMicros });
    }
    if (credit && !money(credit)) return null;
    return { business, orderId, amountMicros, quoteId, expiresAt: null, credit, credits: items, allowGift: false };
  }
  if (p.action !== "reserve" || !money(amountMicros) || !Number.isSafeInteger(expiresAt)
    || typeof expiresAt !== "number" || expiresAt > Date.now() + 86_400_000 || p.credits !== undefined
    || (business !== "resource" && business !== "expansion" && business !== "model")) return null;
  if (business === "model" ? !validId(modelId) || !validId(thinking) : modelId !== undefined || thinking !== undefined) return null;
  return { business, orderId, amountMicros, quoteId, expiresAt, modelId, thinking, credit: 0,
    allowGift: business !== "model" || (modelId === "deepseek-flash" && thinking === "off") };
}

async function execute(db: D1Database, p: Input, notify: (id: string) => void) {
  const { issuer, subject, operationId, action } = p;
  if (!validId(subject)) return failure("INVALID");

  if (action === "wallet_status") {
    const state = await inspectSharedWalletIdentity(db, issuer, subject);
    return apiJson({ ok: true, ...state });
  }

  if (action === "initialize") {
    const rawSource = String(p.source || "wallet_access");
    const source: WalletInitSource = rawSource === "wallet_business" || rawSource === "admin_init"
      ? rawSource : "wallet_access";
    const initializedBy = validId(p.initializedBy) ? p.initializedBy : subject;
    const state = await ensureSharedWalletAccount(db, { issuer, subject, source, initializedBy });
    if (!state.walletInitialized || !state.walletEligible) {
      return failure(state.errorCode === "ACCOUNT_ERASED" || state.errorCode === "TARGET_DELETED"
        || state.errorCode === "TARGET_SUSPENDED" || state.errorCode === "IDENTITY_CONFLICT"
        || state.errorCode === "MERGE_LOCKED" || state.errorCode === "ERASURE_FENCED"
        || state.errorCode === "TEST_ACCOUNT_RESTRICTED" || state.errorCode === "DS_ONBOARDING_PENDING"
        ? "FORBIDDEN" : "UNAVAILABLE", {
        reason: state.errorCode,
        walletInitialized: state.walletInitialized,
        walletEligible: state.walletEligible,
        sharedSubjectStatus: state.sharedSubjectStatus,
        flags: state.flags,
      });
    }
    return apiJson({ ok: true, ...state });
  }

  if (p.autoInit === true && (action === "statement" || action === "balance" || action === "reserve" || action === "membership")) {
    const initSource: WalletInitSource = action === "statement" || action === "balance" ? "wallet_access" : "wallet_business";
    const state = await ensureSharedWalletAccount(db, { issuer, subject, source: initSource, initializedBy: subject });
    if (!state.walletInitialized || !state.walletEligible) {
      return failure("FORBIDDEN", {
        reason: state.errorCode,
        walletInitialized: state.walletInitialized,
        walletEligible: state.walletEligible,
        sharedSubjectStatus: state.sharedSubjectStatus,
      });
    }
  }

  if (action === "statement") {
    const { filter, cursor, giftAfter } = p;
    if (typeof filter !== "string" || typeof cursor !== "string" || cursor.length > 4096 ||
      typeof giftAfter !== "number" || !Number.isSafeInteger(giftAfter) || giftAfter < 0) return failure("INVALID");
    const owner = await db.prepare(sharedOwner).bind(issuer, subject).first<string>("owner_id");
    if (!owner) {
      const state = await inspectSharedWalletIdentity(db, issuer, subject);
      return failure("FORBIDDEN", {
        reason: state.errorCode,
        walletInitialized: state.walletInitialized,
        walletEligible: state.walletEligible,
        sharedSubjectStatus: state.sharedSubjectStatus,
      });
    }
    // Check the issuer mapping and every access fence again in the same batch as both projections.
    const totals = db.prepare(`SELECT paid_micros paidMicros,gift_micros giftMicros,
      available_micros availableMicros,reserved_micros reservedMicros,frozen_micros frozenMicros,
      paid_available_micros paidAvailableMicros,gift_available_micros giftAvailableMicros
      FROM ds_wallet_split_balances WHERE owner_id=(${sharedOwner}) AND owner_id=?3`).bind(issuer, subject, owner);
    const gifts = giftBatches(db, owner, giftAfter);
    const [balance, history, lots] = await db.batch<Record<string, unknown>>([totals, statementHistory(db, owner, filter, cursor), gifts]);
    const row = balance.results[0];
    if (!row) return failure("FORBIDDEN");
    if (!Object.values(row).every(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
      return failure("UNAVAILABLE");
    }
    const records = history.results.slice(0, 20) as unknown as WalletEntry[];
    const identity = await inspectSharedWalletIdentity(db, issuer, subject);
    return apiJson({ ok: true, ...row, currency: "CNY", records, giftLots: lots.results.slice(0, 20),
      walletInitialized: identity.walletInitialized, walletEligible: identity.walletEligible,
      sharedSubjectStatus: identity.sharedSubjectStatus, errorCode: identity.errorCode,
      nextCursor: history.results.length > 20 ? encodeCursor(records[19]) : null,
      nextGiftAfter: lots.results.length > 20 ? lots.results[19].expiresAt : null });
  }
  if (action === "balance") {
    const balance = await db.prepare(`SELECT paid_micros paidMicros,gift_micros giftMicros,reserved_micros reservedMicros,
      available_micros availableMicros,paid_available_micros paidAvailableMicros,gift_available_micros giftAvailableMicros,
      coalesce((SELECT min(l.expires_at) FROM ds_wallet_lot_funds l WHERE l.owner_id=b.owner_id
        AND l.remaining>l.locked AND l.expires_at>${clock}),0) nextGiftExpiry
      FROM ds_wallet_split_balances b WHERE owner_id=(${sharedOwner})`).bind(issuer, subject).first<Record<string, number>>();
    if (!balance) {
      const state = await inspectSharedWalletIdentity(db, issuer, subject);
      return failure("FORBIDDEN", {
        reason: state.errorCode,
        walletInitialized: state.walletInitialized,
        walletEligible: state.walletEligible,
        sharedSubjectStatus: state.sharedSubjectStatus,
      });
    }
    if (!Object.values(balance).every(v => Number.isSafeInteger(v) && v >= 0)) return failure("UNAVAILABLE");
    return apiJson({ ok: true, ...balance });
  }
  if (!validId(operationId) || typeof action !== "string") return failure("INVALID");
  const args = [issuer, subject, operationId];
  const statements = [];
  let request: string | undefined;
  const next = resolution.get(action);
  if (action === "reserve" || action === "membership") {
    const t = terms(p);
    if (!t) return failure("INVALID");
    request = JSON.stringify(t);
    statements.push(db.prepare(`INSERT INTO ds_wallet_operations
      (id,user_id,issuer,subject,order_id,business,quote_id,request_json,maximum,gift,credit,created_at,expires_at)
      SELECT ?3,owner_id,?1,?2,?4,?5,?6,?7,?8,CASE WHEN ?9 THEN min(?8,gift_available_micros) ELSE 0 END,
        ?10,${clock},?11 FROM ds_wallet_split_balances
      WHERE owner_id=(${sharedOwner}) AND NOT EXISTS(SELECT 1 FROM ds_wallet_operations WHERE id=?3)`)
      .bind(...args, t.orderId, t.business, t.quoteId, request, t.amountMicros, Number(t.allowGift), t.credit, t.expiresAt));
  } else if (next) {
    if (action === "settle" && !money(p.amountMicros)) return failure("INVALID");
    statements.push(db.prepare(`INSERT INTO ds_wallet_actions(operation_id,state,amount,created_at)
      SELECT id,?4,coalesce(?5,amount),${clock} FROM ds_wallet_current WHERE ${scope}
        AND NOT EXISTS(SELECT 1 FROM ds_wallet_actions WHERE operation_id=?3 AND state=?4)`)
      .bind(...args, next, action === "settle" ? p.amountMicros : action === "release" ? 0 : null));
  } else if (action !== "status") return failure("INVALID");

  statements.push(db.prepare(`SELECT id operationId,order_id orderId,business,quote_id quoteId,state,
    amount amountMicros,min(amount,gift) giftMicros,amount-min(amount,gift) paidMicros,credit creditMicros,
    expires_at expiresAt,request_json original FROM ds_wallet_current WHERE ${scope}`).bind(...args));
  const result = await db.batch<Record<string, unknown>>(statements);
  const row = result.at(-1)?.results[0];
  if (!row) return failure(request ? "FORBIDDEN" : "NOT_FOUND");
  if ((request && row.original !== request) || (action === "settle" && p.amountMicros !== row.amountMicros)) {
    return failure("CONFLICT");
  }
  const { original: _original, ...receipt } = row;
  if (action === "refund" && row.state === "refunded" && row.business === "membership") notify(operationId);
  return apiJson({ ok: true, ...receipt });
}

export async function sharedWalletRoute(request: Request, env: Environment, waitUntil?: (task: Promise<unknown>) => void) {
  if (env.DS_SHARED_WALLET_ENABLED !== "true") return apiJson({ error: "NOT_FOUND" }, 404);
  if (request.method !== "POST") return methodNotAllowed("POST");
  const input = await authenticatedPayload(request, env, "ds-shared-wallet-v1").catch(() => null);
  if (!input) return apiJson({ error: "FORBIDDEN" }, 403);
  const db = env.DB;
  if (!db || (["reserve", "membership", "dispatch"].includes(String(input.action))
    && env.DS_WALLET_CHARGING_ENABLED !== "true")) return failure("UNAVAILABLE");
  try {
    return await execute(db, input, id => {
      if (!waitUntil || env.DS_INVITE_EVENTS_ENABLED !== "true") return;
      waitUntil(deliverInviteRefunds(db, env, id).catch(() => console.warn("DS_INVITE_REFUND_RETRY")));
    });
  } catch (error) {
    if (/DS_WALLET_BALANCE_INSUFFICIENT/u.test(String(error))) return failure("INSUFFICIENT_FUNDS");
    if (/DS_WALLET_CONFLICT|UNIQUE constraint failed/u.test(String(error))) return failure("CONFLICT");
    return failure("UNAVAILABLE");
  }
}
