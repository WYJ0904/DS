import type { AuthEnvironment } from "../auth/native-aeris";
import { authenticatedPayload, type AdminControlPurpose } from "../auth/aeris-payload";
import { apiJson, methodNotAllowed } from "../http";
import { handleTask74WalletAdjust } from "./task74-wallet";
import { handleTask74Config, getActiveDsTask74Config } from "./task74-config";

export type AdminControlEnvironment = AuthEnvironment & {
  DS_ADMIN_CONTROL_ENABLED?: string;
  DS_ADMIN_CONTROL_SECRET?: string;
  DS_OPERATIONS_SECRET?: string;
  DS_SHARED_WALLET_SECRET?: string;
  DS_SHARED_STORAGE_SECRET?: string;
  DS_ACCOUNT_ERASURE_SECRET?: string;
};

const unavailable = (code = "UNAVAILABLE", status = 503) => apiJson({ ok: false, error: code }, status);
const dayMs = 86_400_000;
const idPattern = /^[A-Za-z0-9._:/-]{1,128}$/u;

function decimalToMicros(amountText: unknown): number | null {
  if (typeof amountText !== "string") return null;
  const s = amountText.trim();
  if (!/^\d+(?:\.\d+)?$/u.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const padded = (frac + "000000").slice(0, 6);
  const extra = frac.slice(6);
  let micros = BigInt(whole) * 1_000_000n + BigInt(padded);
  if (extra && /[1-9]/u.test(extra)) micros += 1n;
  return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : null;
}

function classifyDsActivity(activity: unknown): string {
  const s = String(activity || "").toLowerCase();
  if (s.includes("embed") || s.includes("vector") || s.includes("retriev")) return "embedding";
  if (s.includes("vision") || s.includes("image") || s.includes("video") || s.includes("ocr")) return "vision";
  if (s.includes("speech") || s.includes("audio") || s.includes("tts") || s.includes("voice")) return "speech";
  if (s.includes("storage") || s.includes("file") || s.includes("upload")) return "storage";
  return "text";
}

function parsePage(value: unknown): number {
  const n = Number(value ?? 1);
  return Number.isSafeInteger(n) && n >= 1 && n <= 1000 ? n : 1;
}

function parseLimit(value: unknown, fallback = 25): number {
  const n = Number(value ?? fallback);
  return Number.isSafeInteger(n) && n >= 1 && n <= 100 ? n : fallback;
}

async function subjectDigest(secret: string, subject: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("task74-dedup:" + subject));
  return [...new Uint8Array(sig)].slice(0, 12).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function writeControlAudit(
  db: D1Database, purpose: string, action: string, actorSubject: string,
  targetType: string, targetId: string, success: boolean, meta: Record<string, unknown>, requestId: string,
) {
  await db.prepare(`INSERT INTO ds_task74_admin_audit
    (id,purpose,action,aeris_actor_subject,target_type,target_id,success,meta_json,request_id,created_at)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`)
    .bind(crypto.randomUUID(), purpose, action, actorSubject, targetType, targetId,
      success ? 1 : 0, JSON.stringify(meta), requestId, Date.now()).run();
}

async function handleRead(
  db: D1Database, env: AdminControlEnvironment, payload: Record<string, unknown> & { issuer: string; subject: string },
): Promise<Response> {
  const action = String(payload.action || "");
  const actorSubject = String(payload.actorSubject || "system").slice(0, 128);
  const requestId = String(payload.requestId || "").slice(0, 120);
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const page = parsePage(payload.page);
  const limit = parseLimit(payload.limit);
  const offset = (page - 1) * limit;

  if (action === "overview_dedup") {
    const startMs = Number(payload.startMs ?? nowMs - 30 * dayMs);
    const stopMs = Number(payload.stopMs ?? nowMs);
    const startSec = Math.floor(startMs / 1000);
    const stopSec = Math.floor(stopMs / 1000);
    const activeSubjects = await db.prepare(`
      SELECT DISTINCT coalesce(i.subject, g.user_id) AS subj
      FROM ds_generation_events g
      LEFT JOIN aeris_identities i ON i.user_id = g.user_id AND i.issuer = ?1
      WHERE g.started_at >= ?2 AND g.started_at < ?3
      LIMIT 5000
    `).bind(payload.issuer, startSec, stopSec).all<{ subj: string }>();
    const digests = await Promise.all(
      activeSubjects.results.map(r => subjectDigest(env.DS_ADMIN_CONTROL_SECRET!, r.subj)),
    );
    const wallet = await db.prepare(`
      WITH journal AS (
        SELECT m.owner_id,
          sum((j.amount_micros-j.gift_micros)*CASE j.credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END) paid,
          sum(j.gift_micros*CASE j.credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END) gift
        FROM ds_wallet_journal j JOIN ds_wallet_owners m ON m.user_id=j.user_id GROUP BY m.owner_id
      ), lots AS (
        SELECT owner_id, sum(remaining) total, sum(locked) held,
          sum(CASE WHEN expires_at<=?1 THEN remaining-locked ELSE 0 END) expired
        FROM ds_wallet_lot_funds GROUP BY owner_id
      )
      SELECT coalesce(sum(paid_micros),0) paidMicros,
        coalesce(sum(gift_micros),0) giftMicros,
        coalesce(sum(reserved_micros),0) reservedMicros,
        coalesce(sum(frozen_micros),0) frozenMicros,
        count(*) FILTER(WHERE paid_micros+gift_micros<>available_micros+reserved_micros
          OR min(paid_available_micros,gift_available_micros)<0
          OR b.paid_micros<>coalesce(j.paid,0)
          OR b.gift_micros+coalesce(l.expired,0)<>coalesce(j.gift,0)
          OR coalesce(l.total,0)<>coalesce(j.gift,0)
          OR coalesce(l.held,0)<>b.gift_reserved_micros) AS mismatches
      FROM ds_wallet_split_balances b LEFT JOIN journal j USING(owner_id) LEFT JOIN lots l USING(owner_id)
    `).bind(nowMs).first<Record<string, number>>();
    const counts = await db.prepare(`
      SELECT
        (SELECT count(*) FROM users) AS totalUsers,
        (SELECT count(*) FROM users WHERE created_at >= ?1 AND created_at < ?2) AS signups,
        (SELECT count(*) FROM ds_generation_events WHERE started_at >= ?3 AND started_at < ?4) AS generations,
        (SELECT count(*) FROM ds_wallet_holds WHERE state='unknown') AS unknownHolds,
        (SELECT coalesce(sum(maximum_micros),0) FROM ds_wallet_holds WHERE state='unknown') AS unknownAmountMicros,
        (SELECT count(*) FROM ds_abuse_reports WHERE resolved_at IS NULL) AS openAbuseReports,
        (SELECT count(*) FROM ds_supplier_calls WHERE started_at >= ?5 AND started_at < ?6 AND cost_amount IS NULL) AS unpricedCalls
    `).bind(new Date(startMs).toISOString(), new Date(stopMs).toISOString(), startSec, stopSec, startMs, stopMs)
      .first<Record<string, number>>();
    const config = await getActiveDsTask74Config(db, nowMs);
    return apiJson({
      ok: true,
      observedAt: nowMs,
      activeSubjectCount: activeSubjects.results.length,
      activeSubjectDigests: digests,
      wallet: wallet ?? { paidMicros: 0, giftMicros: 0, reservedMicros: 0, frozenMicros: 0, mismatches: 0 },
      counts: counts ?? {},
      activeConfig: config ? { versionNumber: config.versionNumber, configSha256: config.configSha256, connected: true, editable: true } : null,
    });
  }

  if (action === "users_list") {
    const q = typeof payload.query === "string" ? payload.query.trim() : "";
    const like = q ? `%${q}%` : null;
    const rows = await db.prepare(`
      SELECT u.id AS userId, i.subject AS aerisSubject, u.status, u.created_at AS createdAt,
        coalesce((SELECT r.role FROM ds_access_roles r WHERE r.user_id=u.id LIMIT 1), 'user') AS role,
        coalesce(b.paid_micros, 0) AS paidMicros,
        coalesce(b.gift_micros, 0) AS giftMicros,
        coalesce(b.reserved_micros, 0) AS reservedMicros,
        (SELECT count(*) FROM ds_sessions s WHERE s.user_id=u.id AND s.expires_at > ?1) AS activeSessions
      FROM users u
      LEFT JOIN aeris_identities i ON i.user_id=u.id AND i.issuer=?2
      LEFT JOIN ds_wallet_split_balances b ON b.owner_id=u.id
      WHERE u.id <> 'system:aeris-admin-control'
        AND (?3 IS NULL OR u.id LIKE ?3 OR i.subject LIKE ?3)
      ORDER BY u.created_at DESC LIMIT ?4 OFFSET ?5
    `).bind(nowSec, payload.issuer, like, limit, offset).all<Record<string, unknown>>();
    const total = await db.prepare(`
      SELECT count(*) AS n FROM users u
      LEFT JOIN aeris_identities i ON i.user_id=u.id AND i.issuer=?1
      WHERE u.id <> 'system:aeris-admin-control' AND (?2 IS NULL OR u.id LIKE ?2 OR i.subject LIKE ?2)
    `).bind(payload.issuer, like).first<number>("n") ?? 0;
    return apiJson({ ok: true, users: rows.results, total, page, limit });
  }

  if (action === "user_detail") {
    const targetSubject = String(payload.targetSubject || "");
    if (!idPattern.test(targetSubject)) return unavailable("INVALID_REQUEST", 400);
    const user = await db.prepare(`
      SELECT u.id AS userId, i.subject AS aerisSubject, u.status, u.created_at AS createdAt,
        coalesce((SELECT r.role FROM ds_access_roles r WHERE r.user_id=u.id LIMIT 1), 'user') AS role,
        (SELECT count(*) FROM ds_sessions s WHERE s.user_id=u.id AND s.expires_at > ?1) AS activeSessions,
        (SELECT count(*) FROM ds_abuse_reports ar WHERE ar.reporter_user_id=u.id) AS reportsSubmitted,
        EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences f WHERE f.owner_id=u.id) AS erasureFenced
      FROM users u
      LEFT JOIN aeris_identities i ON i.user_id=u.id AND i.issuer=?2
      WHERE i.subject=?3 OR u.id=?3 LIMIT 1
    `).bind(nowSec, payload.issuer, targetSubject).first<Record<string, unknown>>();
    if (!user) return unavailable("NOT_FOUND", 404);
    const uid = String(user.userId);
    const balance = await db.prepare(`
      SELECT paid_micros AS paidMicros, gift_micros AS giftMicros,
        reserved_micros AS reservedMicros, available_micros AS availableMicros,
        paid_available_micros AS paidAvailableMicros, gift_available_micros AS giftAvailableMicros,
        frozen_micros AS frozenMicros
      FROM ds_wallet_split_balances WHERE owner_id=?1
    `).bind(uid).first<Record<string, number>>();
    const restrictions = await db.prepare(`
      SELECT id, action, previous_status AS previousStatus, case_ref AS caseRef, created_at AS createdAt
      FROM ds_account_restrictions WHERE user_id=?1 ORDER BY id DESC LIMIT 10
    `).bind(uid).all<Record<string, unknown>>();
    const lots = await db.prepare(`
      SELECT id, initial, remaining, locked, expires_at AS expiresAt
      FROM ds_wallet_lot_funds WHERE owner_id=?1 ORDER BY expires_at ASC LIMIT 30
    `).bind(uid).all<Record<string, unknown>>();
    return apiJson({ ok: true, user, balance, restrictions: restrictions.results, giftLots: lots.results });
  }

  if (action === "wallet_overview") {
    const summary = await db.prepare(`
      SELECT coalesce(sum(paid_micros),0) paidMicros,
        coalesce(sum(gift_micros),0) giftMicros,
        coalesce(sum(reserved_micros),0) reservedMicros,
        coalesce(sum(frozen_micros),0) frozenMicros,
        coalesce(sum(paid_available_micros),0) paidAvailableMicros,
        coalesce(sum(gift_available_micros),0) giftAvailableMicros,
        count(*) AS walletAccounts
      FROM ds_wallet_split_balances
    `).first<Record<string, number>>();
    const pendingOrders = await db.prepare(`
      SELECT count(*) AS n FROM ds_recharge_order_flow
      WHERE cancelled_at IS NULL AND resolved_at IS NULL
        AND (payment_submitted_at IS NOT NULL OR disputed_at IS NOT NULL)
    `).first<number>("n") ?? 0;
    const unknownHolds = await db.prepare(`
      SELECT count(*) AS n, coalesce(sum(maximum_micros),0) AS amountMicros
      FROM ds_wallet_holds WHERE state='unknown'
    `).first<Record<string, number>>();
    const adjustments = await db.prepare(`
      SELECT id, operation_id AS operationId, posting_id AS postingId, target_subject AS targetSubject,
        product, fund_type AS fundType, direction, amount_micros AS amountMicros,
        gift_expires_at AS giftExpiresAt, source_posting_id AS sourcePostingId,
        reason, aeris_actor_username AS actorUsername, created_at AS createdAt
      FROM ds_task74_wallet_adjustments ORDER BY created_at DESC LIMIT ?1 OFFSET ?2
    `).bind(limit, offset).all<Record<string, unknown>>();
    return apiJson({ ok: true, summary, pendingOrders, unknownHolds, adjustments: adjustments.results });
  }

  if (action === "wallet_orders") {
    const rows = await db.prepare(`
      SELECT o.id AS orderId, o.user_id AS userId, i.subject AS aerisSubject,
        o.provider, o.amount_micros AS amountMicros, o.gift_bonus_micros AS giftBonusMicros,
        o.created_at AS createdAt,
        f.expires_at AS expiresAt, f.payment_submitted_at AS paymentSubmittedAt,
        f.paid_at AS paidAt, f.cancelled_at AS cancelledAt,
        f.dispute_reason AS disputeReason, f.resolution, f.resolved_at AS resolvedAt,
        EXISTS(SELECT 1 FROM ds_wallet_funding_receipts r WHERE r.order_id=o.id) AS funded
      FROM ds_wallet_orders o
      LEFT JOIN ds_recharge_order_flow f ON f.order_id=o.id
      LEFT JOIN aeris_identities i ON i.user_id=o.user_id AND i.issuer=?1
      ORDER BY o.created_at DESC LIMIT ?2 OFFSET ?3
    `).bind(payload.issuer, limit, offset).all<Record<string, unknown>>();
    return apiJson({ ok: true, orders: rows.results, page, limit });
  }

  if (action === "wallet_ledger") {
    const targetSubject = typeof payload.targetSubject === "string" && payload.targetSubject ? payload.targetSubject : null;
    const rows = await db.prepare(`
      SELECT j.product, j.id, j.user_id AS userId, j.kind,
        j.debit_account AS debitAccount, j.credit_account AS creditAccount,
        j.amount_micros AS amountMicros, j.gift_micros AS giftMicros,
        j.business, j.order_id AS orderId, j.operation_id AS operationId, j.created_at AS createdAt
      FROM ds_wallet_journal j
      LEFT JOIN aeris_identities i ON i.user_id=j.user_id AND i.issuer=?1
      WHERE (?2 IS NULL OR j.user_id=?2 OR i.subject=?2)
      ORDER BY j.created_at DESC, j.id DESC LIMIT ?3 OFFSET ?4
    `).bind(payload.issuer, targetSubject, limit, offset).all<Record<string, unknown>>();
    return apiJson({ ok: true, entries: rows.results, page, limit });
  }

  if (action === "wallet_reconciliation") {
    const unknownHolds = await db.prepare(`
      SELECT id AS holdId, user_id AS userId, activity, usage_event_id AS usageEventId,
        maximum_micros AS amountMicros, state, created_at AS createdAt, expires_at AS expiresAt
      FROM ds_wallet_holds WHERE state='unknown' ORDER BY created_at ASC LIMIT 50
    `).all<Record<string, unknown>>();
    const mismatches = await db.prepare(`
      WITH journal AS (
        SELECT m.owner_id,
          sum((j.amount_micros-j.gift_micros)*CASE j.credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END) paid,
          sum(j.gift_micros*CASE j.credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END) gift
        FROM ds_wallet_journal j JOIN ds_wallet_owners m ON m.user_id=j.user_id GROUP BY m.owner_id
      )
      SELECT b.owner_id AS ownerId, b.paid_micros AS paidMicros, coalesce(j.paid,0) AS journalPaid,
        b.gift_micros AS giftMicros, coalesce(j.gift,0) AS journalGift,
        b.reserved_micros AS reservedMicros
      FROM ds_wallet_split_balances b LEFT JOIN journal j USING(owner_id)
      WHERE b.paid_micros<>coalesce(j.paid,0)
        OR b.paid_micros+b.gift_micros<>b.available_micros+b.reserved_micros
      LIMIT 50
    `).all<Record<string, unknown>>();
    return apiJson({ ok: true, unknownHolds: unknownHolds.results, mismatches: mismatches.results });
  }

  if (action === "finance_summary") {
    const startMs = Number(payload.startMs ?? nowMs - 30 * dayMs);
    const stopMs = Number(payload.stopMs ?? nowMs);
    const journal = await db.prepare(`
      SELECT
        coalesce(sum(amount_micros) FILTER(WHERE kind='funding'),0) AS fundingCashMicros,
        coalesce(sum(amount_micros-gift_micros) FILTER(WHERE kind='usage' AND product='ds'),0) AS dsPaidUsageRevenueMicros,
        coalesce(sum(gift_micros) FILTER(WHERE kind='usage' AND product='ds'),0) AS dsGiftUsageMicros,
        coalesce(sum(amount_micros-gift_micros) FILTER(WHERE kind='usage' AND product='aeris'),0) AS aerisPaidUsageRevenueMicros,
        coalesce(sum(gift_micros) FILTER(WHERE kind='usage' AND product='aeris'),0) AS aerisGiftUsageMicros,
        coalesce(sum(amount_micros-gift_micros) FILTER(WHERE kind='refund'),0) AS paidRefundsMicros,
        coalesce(sum(gift_micros) FILTER(WHERE kind='refund'),0) AS giftRefundsMicros,
        coalesce(sum(gift_micros) FILTER(WHERE kind='adjustment' AND credit_account='prepaid_liability'),0) AS giftIssuedMicros,
        coalesce(sum(gift_micros) FILTER(WHERE kind='adjustment' AND debit_account='prepaid_liability'),0) AS giftClawedBackMicros,
        coalesce(sum(amount_micros-gift_micros) FILTER(WHERE kind='reversal' AND debit_account='usage_revenue'),0) AS paidUsageReversedMicros
      FROM ds_wallet_journal WHERE created_at >= ?1 AND created_at < ?2
    `).bind(startMs, stopMs).first<Record<string, number>>();
    const expiredGifts = await db.prepare(`
      SELECT coalesce(sum(max(0, remaining - locked)),0) AS expiredGiftMicros
      FROM ds_wallet_lot_funds WHERE expires_at >= ?1 AND expires_at < ?2
    `).bind(startMs, stopMs).first<number>("expiredGiftMicros") ?? 0;
    const liability = await db.prepare(`
      SELECT coalesce(sum(paid_micros),0) AS paidLiabilityMicros,
        coalesce(sum(gift_micros),0) AS giftLiabilityMicros,
        coalesce(sum(reserved_micros),0) AS reservedMicros
      FROM ds_wallet_split_balances
    `).first<Record<string, number>>();
    const supplierRows = await db.prepare(`
      SELECT c.id, c.provider, c.model, c.actual_model AS actualModel, c.activity, c.funding,
        c.status, c.evidence_state AS evidenceState, c.cost_amount AS costAmount, c.currency,
        c.started_at AS startedAt,
        r.amount AS reviewAmount, r.currency AS reviewCurrency,
        EXISTS(SELECT 1 FROM ds_access_roles ar WHERE ar.user_id = c.account_id
          AND ar.role IN ('admin','super_admin')) AS isAdminAccount
      FROM ds_supplier_calls c
      LEFT JOIN ds_supplier_call_reviews r ON r.call_id = c.id
      WHERE c.started_at >= ?1 AND c.started_at < ?2
      ORDER BY c.started_at ASC LIMIT 20000
    `).bind(startMs, stopMs).all<{
      id: string; provider: string; model: string | null; actualModel: string | null;
      activity: string; funding: string; status: string; evidenceState: string;
      costAmount: string | null; currency: string | null; startedAt: number;
      reviewAmount: string | null; reviewCurrency: string | null; isAdminAccount: number;
    }>();
    let totalCalls = 0;
    let measuredCalls = 0;
    let reviewedCalls = 0;
    let unpricedCalls = 0;
    let cnyPricedCalls = 0;
    let actualCnyMicros = 0;
    let actualUsdMicros = 0;
    let estimatedCnyMicros = 0;
    let estimatedUsdMicros = 0;
    let waivedActualCnyMicros = 0;
    let waivedActualUsdMicros = 0;
    let waivedCalls = 0;
    let freeCalls = 0;
    let freeActualCnyMicros = 0;
    let freeActualUsdMicros = 0;
    let unsupportedCurrencyCalls = 0;
    const byProvider: Record<string, { calls: number; actualCnyMicros: number; actualUsdMicros: number; unpricedCalls: number }> = {};
    const byModality: Record<string, { calls: number; actualCnyMicros: number; actualUsdMicros: number; unpricedCalls: number }> = {};
    const dailyCosts: Record<string, { actualCnyMicros: number; actualUsdMicros: number; unpricedCalls: number; calls: number }> = {};

    for (const row of supplierRows.results) {
      totalCalls += 1;
      const dayKey = new Date(row.startedAt + 8 * 3_600_000).toISOString().slice(0, 10);
      const prov = byProvider[row.provider] ??= { calls: 0, actualCnyMicros: 0, actualUsdMicros: 0, unpricedCalls: 0 };
      const modKey = classifyDsActivity(row.activity);
      const mod = byModality[modKey] ??= { calls: 0, actualCnyMicros: 0, actualUsdMicros: 0, unpricedCalls: 0 };
      const day = dailyCosts[dayKey] ??= { actualCnyMicros: 0, actualUsdMicros: 0, unpricedCalls: 0, calls: 0 };
      prov.calls += 1;
      mod.calls += 1;
      day.calls += 1;

      const rawAmount = row.costAmount ?? row.reviewAmount;
      const rawCurrency = (row.currency ?? row.reviewCurrency ?? "").toUpperCase();
      const micros = decimalToMicros(rawAmount);
      const isWaived = Boolean(row.isAdminAccount) || /staff|admin|waiv/iu.test(row.funding || "");
      const isFree = /free|grant|sponsor|trial/iu.test(row.funding || "");
      if (isWaived) waivedCalls += 1;
      else if (isFree) freeCalls += 1;

      if (micros === null || !rawCurrency) {
        unpricedCalls += 1;
        prov.unpricedCalls += 1;
        mod.unpricedCalls += 1;
        day.unpricedCalls += 1;
        continue;
      }
      if (row.costAmount !== null && row.evidenceState === "measured") measuredCalls += 1;
      else if (row.reviewAmount !== null) reviewedCalls += 1;

      const isActual = row.evidenceState === "measured" || row.reviewAmount !== null;
      if (rawCurrency === "CNY") {
        cnyPricedCalls += 1;
        if (isActual) {
          actualCnyMicros += micros;
          prov.actualCnyMicros += micros;
          mod.actualCnyMicros += micros;
          day.actualCnyMicros += micros;
          if (isWaived) waivedActualCnyMicros += micros;
          else if (isFree) freeActualCnyMicros += micros;
        } else {
          estimatedCnyMicros += micros;
        }
      } else if (rawCurrency === "USD") {
        if (isActual) {
          actualUsdMicros += micros;
          prov.actualUsdMicros += micros;
          mod.actualUsdMicros += micros;
          day.actualUsdMicros += micros;
          if (isWaived) waivedActualUsdMicros += micros;
          else if (isFree) freeActualUsdMicros += micros;
        } else {
          estimatedUsdMicros += micros;
        }
      } else {
        unsupportedCurrencyCalls += 1;
        unpricedCalls += 1;
        prov.unpricedCalls += 1;
        mod.unpricedCalls += 1;
        day.unpricedCalls += 1;
      }
    }

    const dailyRevenueRows = await db.prepare(`
      SELECT strftime('%Y-%m-%d', (created_at + 28800000) / 1000, 'unixepoch') AS day,
        coalesce(sum(amount_micros) FILTER(WHERE kind='funding'),0) AS fundingCashMicros,
        coalesce(sum(amount_micros-gift_micros) FILTER(WHERE kind='usage' AND product='ds'),0) AS dsPaidUsageMicros,
        coalesce(sum(amount_micros-gift_micros) FILTER(WHERE kind='usage' AND product='aeris'),0) AS aerisPaidUsageMicros,
        coalesce(sum(amount_micros-gift_micros) FILTER(WHERE kind='refund'),0) AS paidRefundsMicros
      FROM ds_wallet_journal WHERE created_at >= ?1 AND created_at < ?2
      GROUP BY day ORDER BY day ASC
    `).bind(startMs, stopMs).all<Record<string, unknown>>();

    const openaiBudget = await db.prepare(`
      SELECT id, enabled, granted_micros AS grantedMicros, monthly_budget_micros AS monthlyBudgetMicros,
        daily_budget_micros AS dailyBudgetMicros, confirmed_upstream_usage_micros AS confirmedUsageMicros,
        starts_at AS startsAt, ends_at AS endsAt, balance_verified_at AS balanceVerifiedAt
      FROM ds_openai_budget_periods ORDER BY starts_at DESC LIMIT 1
    `).first<Record<string, unknown>>();
    return apiJson({
      ok: true,
      range: { startMs, stopMs },
      journal: journal ?? {},
      expiredGiftMicros: expiredGifts,
      liability: liability ?? { paidLiabilityMicros: 0, giftLiabilityMicros: 0, reservedMicros: 0 },
      supplier: {
        totalCalls,
        measuredCalls,
        reviewedCalls,
        unpricedCalls,
        cnyPricedCalls,
        unsupportedCurrencyCalls,
        actualCnyMicros,
        actualUsdMicros,
        estimatedCnyMicros,
        estimatedUsdMicros,
        waivedCalls,
        waivedActualCnyMicros,
        waivedActualUsdMicros,
        freeCalls,
        freeActualCnyMicros,
        freeActualUsdMicros,
        byProvider,
        byModality,
        dailyCosts,
      },
      dailyRevenue: dailyRevenueRows.results,
      openaiBudget: openaiBudget ?? null,
    });
  }

  if (action === "ai_overview") {
    const startMs = Number(payload.startMs ?? nowMs - 30 * dayMs);
    const stopMs = Number(payload.stopMs ?? nowMs);
    const startSec = Math.floor(startMs / 1000);
    const stopSec = Math.floor(stopMs / 1000);
    const byModel = await db.prepare(`
      SELECT provider, model_id AS modelId, access_class AS accessClass, outcome, count(*) AS calls
      FROM ds_generation_events WHERE started_at >= ?1 AND started_at < ?2
      GROUP BY provider, model_id, access_class, outcome
      ORDER BY calls DESC LIMIT 100
    `).bind(startSec, stopSec).all<Record<string, unknown>>();
    const unpriced = await db.prepare(`
      SELECT count(*) AS n FROM ds_supplier_calls WHERE started_at >= ?1 AND started_at < ?2 AND cost_amount IS NULL
    `).bind(startMs, stopMs).first<number>("n") ?? 0;
    const models = await db.prepare(`
      SELECT id, provider, enabled, available, removed FROM ds_models WHERE removed=0 ORDER BY provider, id LIMIT 100
    `).all<Record<string, unknown>>();
    const openaiBudget = await db.prepare(`
      SELECT id, enabled, granted_micros AS grantedMicros, monthly_budget_micros AS monthlyBudgetMicros,
        daily_budget_micros AS dailyBudgetMicros, confirmed_upstream_usage_micros AS confirmedUsageMicros,
        starts_at AS startsAt, ends_at AS endsAt, balance_verified_at AS balanceVerifiedAt
      FROM ds_openai_budget_periods ORDER BY starts_at DESC LIMIT 1
    `).first<Record<string, unknown>>();
    return apiJson({ ok: true, byModel: byModel.results, unpricedCalls: unpriced, models: models.results, openaiBudget: openaiBudget ?? null });
  }

  if (action === "storage_overview") {
    const control = await db.prepare("SELECT enabled, issuer FROM ds_storage_control WHERE id=1").first<Record<string, unknown>>();
    const byDomain = await db.prepare(`
      SELECT domain, state, count(*) AS objects, coalesce(sum(bytes),0) AS bytes
      FROM ds_storage_operations GROUP BY domain, state
    `).all<Record<string, unknown>>();
    const pendingSync = await db.prepare("SELECT count(*) AS n FROM ds_storage_operations WHERE synced=0").first<number>("n") ?? 0;
    const evictions = await db.prepare(`
      SELECT count(*) AS total,
        count(*) FILTER(WHERE completed_at IS NULL) AS pending,
        count(*) FILTER(WHERE completed_at IS NOT NULL) AS completed
      FROM ds_storage_evictions
    `).first<Record<string, number>>();
    return apiJson({ ok: true, control: control ?? { enabled: 0 }, byDomain: byDomain.results, pendingSync, evictions: evictions ?? { total: 0, pending: 0, completed: 0 } });
  }

  if (action === "growth_overview") {
    const startMs = Number(payload.startMs ?? nowMs - 30 * dayMs);
    const stopMs = Number(payload.stopMs ?? nowMs);
    const startSec = Math.floor(startMs / 1000);
    const stopSec = Math.floor(stopMs / 1000);
    const signups = await db.prepare("SELECT count(*) AS n FROM users WHERE created_at >= ?1 AND created_at < ?2")
      .bind(new Date(startMs).toISOString(), new Date(stopMs).toISOString()).first<number>("n") ?? 0;
    const activeUsers = await db.prepare("SELECT count(DISTINCT user_id) AS n FROM ds_generation_events WHERE started_at >= ?1 AND started_at < ?2")
      .bind(startSec, stopSec).first<number>("n") ?? 0;
    return apiJson({ ok: true, range: { startMs, stopMs }, signups, activeUsers });
  }

  if (action === "moderation_queue") {
    const status = String(payload.status || "open");
    const rows = await db.prepare(`
      SELECT id, reporter_user_id AS reporterUserId, request_id AS requestId,
        description, created_at AS createdAt, resolved_at AS resolvedAt, resolved_by AS resolvedBy
      FROM ds_abuse_reports
      WHERE (?1='all') OR (?1='open' AND resolved_at IS NULL) OR (?1='resolved' AND resolved_at IS NOT NULL)
      ORDER BY created_at DESC LIMIT ?2 OFFSET ?3
    `).bind(status, limit, offset).all<Record<string, unknown>>();
    return apiJson({ ok: true, reports: rows.results, page, limit });
  }

  if (action === "recharge_order_detail") {
    const orderId = String(payload.orderId || "");
    if (!idPattern.test(orderId)) return unavailable("INVALID_REQUEST", 400);
    const order = await db.prepare(`
      SELECT o.id AS orderId, o.user_id AS userId, i.subject AS aerisSubject,
        o.provider, o.amount_micros AS amountMicros, o.gift_bonus_micros AS giftBonusMicros,
        o.operation_key AS operationKey, o.created_at AS createdAt,
        f.expires_at AS expiresAt, f.fixed_contract AS fixedContract, f.gift_minor_units AS giftMinorUnits,
        f.matching_code AS matchingCode, f.payment_evidence_sha256 AS paymentEvidenceSha256,
        f.payment_reference AS paymentReference, f.paid_at AS paidAt,
        f.payment_submitted_at AS paymentSubmittedAt, f.cancelled_at AS cancelledAt,
        f.dispute_reason AS disputeReason, f.dispute_note AS disputeNote, f.disputed_at AS disputedAt,
        f.resolution, f.resolution_note AS resolutionNote, f.resolved_at AS resolvedAt,
        f.resolution_reviewer_id AS reviewerId
      FROM ds_wallet_orders o
      LEFT JOIN ds_recharge_order_flow f ON f.order_id = o.id
      LEFT JOIN aeris_identities i ON i.user_id = o.user_id AND i.issuer = ?1
      WHERE o.id = ?2 LIMIT 1
    `).bind(payload.issuer, orderId).first<Record<string, unknown>>();
    if (!order) return unavailable("NOT_FOUND", 404);
    const receipts = await db.prepare(`
      SELECT id, provider, amount_micros AS amountMicros, created_at AS createdAt
      FROM ds_wallet_funding_receipts WHERE order_id = ?1 ORDER BY created_at DESC LIMIT 10
    `).bind(orderId).all<Record<string, unknown>>();
    return apiJson({ ok: true, order, receipts: receipts.results });
  }

  if (action === "audit_list") {
    const rows = await db.prepare(`
      SELECT id, purpose, action, aeris_actor_subject AS actorSubject,
        target_type AS targetType, target_id AS targetId, success, meta_json AS metaJson,
        request_id AS requestId, created_at AS createdAt
      FROM ds_task74_admin_audit ORDER BY created_at DESC LIMIT ?1 OFFSET ?2
    `).bind(limit, offset).all<Record<string, unknown>>();
    return apiJson({
      ok: true, page, limit,
      entries: rows.results.map(r => ({ ...r, success: Boolean(r.success), meta: JSON.parse(String(r.metaJson || "{}")) })),
    });
  }

  if (action === "support_inspect") {
    const targetSubject = String(payload.targetSubject || "");
    const scope = String(payload.scope || "");
    if (!idPattern.test(targetSubject)) return unavailable("INVALID_REQUEST", 400);
    if (scope !== "ds_session_diagnostics" && scope !== "file_metadata") {
      await writeControlAudit(db, "aeris-admin-read-v1", "support.inspect.denied", actorSubject, "support", targetSubject, false, { scope }, requestId);
      return unavailable("SCOPE_FORBIDDEN", 403);
    }
    const uid = await db.prepare("SELECT user_id FROM aeris_identities WHERE issuer=?1 AND subject=?2")
      .bind(payload.issuer, targetSubject).first<string>("user_id");
    if (!uid) return unavailable("NOT_FOUND", 404);
    await writeControlAudit(db, "aeris-admin-read-v1", "support.inspect", actorSubject, "support", targetSubject, true, { scope }, requestId);
    if (scope === "ds_session_diagnostics") {
      const sessions = await db.prepare(`
        SELECT count(*) AS totalActive, max(created_at) AS latestSessionAt, max(expires_at) AS latestExpiryAt
        FROM ds_sessions WHERE user_id=?1 AND expires_at > ?2
      `).bind(uid, nowSec).first<Record<string, unknown>>();
      const walletState = await db.prepare(`
        SELECT paid_micros AS paidMicros, gift_micros AS giftMicros, reserved_micros AS reservedMicros
        FROM ds_wallet_split_balances WHERE owner_id=?1
      `).bind(uid).first<Record<string, number>>();
      return apiJson({ ok: true, scope, redacted: true, sessions, walletState });
    }
    const files = await db.prepare(`
      SELECT domain, state, count(*) AS count, coalesce(sum(bytes),0) AS bytes
      FROM ds_storage_operations WHERE user_id=?1 GROUP BY domain, state
    `).bind(uid).all<Record<string, unknown>>();
    return apiJson({ ok: true, scope, redacted: true, fileMetadataSummary: files.results });
  }

  return unavailable("INVALID_ACTION", 400);
}

async function handleWrite(
  db: D1Database, payload: Record<string, unknown> & { issuer: string; subject: string },
): Promise<Response> {
  const action = String(payload.action || "");
  const actorSubject = String(payload.actorSubject || "system").slice(0, 128);
  const requestId = String(payload.requestId || "").slice(0, 120);

  if (action === "user_restrict" || action === "user_unrestrict") {
    const targetSubject = String(payload.targetSubject || "");
    const operationId = String(payload.operationId || "");
    const caseRef = String(payload.caseRef || "task74-admin").slice(0, 120);
    if (!idPattern.test(targetSubject) || !idPattern.test(operationId)) return unavailable("INVALID_REQUEST", 400);
    const user = await db.prepare(`
      SELECT u.id, u.status,
        EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id=u.id AND r.role='super_admin') AS isRoot
      FROM users u LEFT JOIN aeris_identities i ON i.user_id=u.id AND i.issuer=?1
      WHERE i.subject=?2 OR u.id=?2 LIMIT 1
    `).bind(payload.issuer, targetSubject).first<{ id: string; status: string; isRoot: number }>();
    if (!user) return unavailable("NOT_FOUND", 404);
    if (user.isRoot) return unavailable("ROOT_PROTECTED", 403);
    const restrictionAction = action === "user_restrict" ? "ban" : "unban";
    const previousStatus = action === "user_restrict"
      ? (user.status === "pending" ? "pending" : "active")
      : (await db.prepare("SELECT previous_status FROM ds_account_restrictions WHERE user_id=?1 ORDER BY id DESC LIMIT 1")
        .bind(user.id).first<string>("previous_status") || "active");
    try {
      await db.prepare(`
        INSERT INTO ds_account_restrictions(operation_id,user_id,action,previous_status,operator_ref,case_ref)
        VALUES(?1,?2,?3,?4,?5,?6)
      `).bind(operationId, user.id, restrictionAction, previousStatus, actorSubject, caseRef).run();
    } catch (error) {
      if (String(error).includes("PRIVILEGED_REVIEW_REQUIRED")) return unavailable("ROOT_PROTECTED", 403);
      if (String(error).includes("DS_RESTRICTION_OPERATION_EXISTS")) return apiJson({ ok: true, duplicate: true, operationId });
      if (String(error).includes("DS_RESTRICTION_STATE_CHANGED")) return unavailable("STATE_CONFLICT", 409);
      throw error;
    }
    await writeControlAudit(db, "aeris-admin-write-v1", action, actorSubject, "user", user.id, true, { operationId, caseRef }, requestId);
    return apiJson({ ok: true, userId: user.id, action: restrictionAction, operationId });
  }

  if (action === "user_revoke_sessions") {
    const targetSubject = String(payload.targetSubject || "");
    if (!idPattern.test(targetSubject)) return unavailable("INVALID_REQUEST", 400);
    const user = await db.prepare(`
      SELECT u.id, EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id=u.id AND r.role='super_admin') AS isRoot
      FROM users u LEFT JOIN aeris_identities i ON i.user_id=u.id AND i.issuer=?1
      WHERE i.subject=?2 OR u.id=?2 LIMIT 1
    `).bind(payload.issuer, targetSubject).first<{ id: string; isRoot: number }>();
    if (!user) return unavailable("NOT_FOUND", 404);
    if (user.isRoot && actorSubject !== targetSubject) return unavailable("ROOT_PROTECTED", 403);
    const result = await db.prepare("DELETE FROM ds_sessions WHERE user_id=?1").bind(user.id).run();
    await writeControlAudit(db, "aeris-admin-write-v1", action, actorSubject, "user", user.id, true, { revoked: result.meta?.changes ?? 0 }, requestId);
    return apiJson({ ok: true, userId: user.id, revokedSessions: result.meta?.changes ?? 0 });
  }

  if (action === "abuse_report_action") {
    const reportId = String(payload.reportId || "");
    if (!idPattern.test(reportId)) return unavailable("INVALID_REQUEST", 400);
    let actorUserId = await db.prepare("SELECT user_id FROM aeris_identities WHERE issuer=?1 AND subject=?2")
      .bind(payload.issuer, actorSubject).first<string>("user_id");
    if (!actorUserId) {
      actorUserId = "system:aeris-admin-control";
      await db.prepare("INSERT OR IGNORE INTO users(id,status) VALUES(?1,'active')").bind(actorUserId).run();
    }
    const result = await db.prepare(`
      UPDATE ds_abuse_reports SET resolved_at=unixepoch(), resolved_by=?2
      WHERE id=?1 AND resolved_at IS NULL
    `).bind(reportId, actorUserId).run();
    if (!result.meta?.changes) return unavailable("NOT_FOUND_OR_RESOLVED", 409);
    await writeControlAudit(db, "aeris-admin-write-v1", action, actorSubject, "abuse_report", reportId, true, {}, requestId);
    return apiJson({ ok: true, reportId, resolved: true });
  }

  if (action === "model_policy_update") {
    const modelId = String(payload.modelId || "");
    const enabled = payload.enabled === true ? 1 : payload.enabled === false ? 0 : null;
    if (!idPattern.test(modelId) || enabled === null) return unavailable("INVALID_REQUEST", 400);
    const res = await db.prepare("UPDATE ds_models SET enabled=?2 WHERE id=?1 AND removed=0").bind(modelId, enabled).run();
    if (!res.meta?.changes) return unavailable("NOT_FOUND", 404);
    await writeControlAudit(db, "aeris-admin-write-v1", action, actorSubject, "model", modelId, true, { enabled }, requestId);
    return apiJson({ ok: true, modelId, enabled: enabled === 1 });
  }

  if (action === "recharge_review") {
    const orderId = String(payload.orderId || "");
    const decision = String(payload.decision || "");
    const note = typeof payload.note === "string" ? payload.note.trim().slice(0, 500) : "";
    if (!idPattern.test(orderId) || !["resolve_dispute", "refund_required", "cancel"].includes(decision) || note.length < 3) {
      return unavailable("INVALID_REQUEST", 400);
    }
    let reviewerId = await db.prepare("SELECT user_id FROM aeris_identities WHERE issuer=?1 AND subject=?2")
      .bind(payload.issuer, actorSubject).first<string>("user_id");
    if (!reviewerId) {
      reviewerId = "system:aeris-admin-control";
      await db.prepare("INSERT OR IGNORE INTO users(id,status) VALUES(?1,'active')").bind(reviewerId).run();
    }
    const nowMs = Date.now();
    if (decision === "cancel") {
      const res = await db.prepare(`
        UPDATE ds_recharge_order_flow SET cancelled_at=?2
        WHERE order_id=?1 AND cancelled_at IS NULL AND paid_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM ds_wallet_funding_receipts r WHERE r.order_id=?1)
      `).bind(orderId, nowMs).run();
      if (!res.meta?.changes) return unavailable("STATE_CONFLICT", 409);
    } else {
      const resolution = decision === "refund_required" ? "refund_required" : "resolved";
      const res = await db.prepare(`
        UPDATE ds_recharge_order_flow
        SET resolution=?2, resolution_note=?3, resolved_at=?4, resolution_reviewer_id=?5
        WHERE order_id=?1 AND disputed_at IS NOT NULL AND resolved_at IS NULL
      `).bind(orderId, resolution, note, nowMs, reviewerId).run();
      if (!res.meta?.changes) return unavailable("STATE_CONFLICT", 409);
    }
    await writeControlAudit(db, "aeris-admin-write-v1", action, actorSubject, "recharge_order", orderId, true, { decision }, requestId);
    return apiJson({ ok: true, orderId, decision });
  }

  if (action === "reconciliation_resolve") {
    const holdId = String(payload.holdId || "");
    const resolution = String(payload.resolution || "");
    const evidenceDigest = String(payload.evidenceDigest || "");
    if (!idPattern.test(holdId) || resolution !== "release_no_charge" || !/^[0-9a-f]{64}$/u.test(evidenceDigest)) {
      return unavailable("INVALID_REQUEST", 400);
    }
    const nowMs = Date.now();
    const res = await db.prepare(`
      UPDATE ds_wallet_holds
      SET state='released', finished_at=?2, evidence_digest=?3, release_proof='supplier_no_charge'
      WHERE id=?1 AND state='unknown'
    `).bind(holdId, nowMs, evidenceDigest).run();
    if (!res.meta?.changes) return unavailable("NOT_FOUND_OR_STATE_CONFLICT", 409);
    await writeControlAudit(db, "aeris-admin-write-v1", action, actorSubject, "wallet_hold", holdId, true, { resolution, evidenceDigest }, requestId);
    return apiJson({ ok: true, holdId, state: "released" });
  }

  return unavailable("INVALID_ACTION", 400);
}

export async function aerisAdminControlRoute(request: Request, env: AdminControlEnvironment): Promise<Response> {
  if (env.DS_ADMIN_CONTROL_ENABLED !== "true" || !env.DB) return unavailable("NOT_FOUND", 404);
  if (request.method !== "POST") return methodNotAllowed("POST");
  const purposeHeader = request.headers.get("X-DS-Purpose") ?? "";
  const allowedPurposes: AdminControlPurpose[] = [
    "aeris-admin-read-v1",
    "aeris-admin-write-v1",
    "aeris-admin-wallet-adjust-v1",
    "aeris-admin-config-v1",
  ];
  if (!allowedPurposes.includes(purposeHeader as AdminControlPurpose)) return unavailable("FORBIDDEN", 403);
  const purpose = purposeHeader as AdminControlPurpose;
  const payload = await authenticatedPayload(request, env, purpose).catch(() => null);
  if (!payload) return unavailable("FORBIDDEN", 403);

  try {
    if (purpose === "aeris-admin-wallet-adjust-v1") return await handleTask74WalletAdjust(env.DB, payload);
    if (purpose === "aeris-admin-config-v1") {
      return await handleTask74Config(env.DB, payload);
    }
    if (purpose === "aeris-admin-read-v1") return await handleRead(env.DB, env, payload);
    return await handleWrite(env.DB, payload);
  } catch {
    return unavailable("INTERNAL_ERROR", 503);
  }
}
