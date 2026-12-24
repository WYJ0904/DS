import { apiJson } from "../http";
import { fundedEvidenceDigest } from "../ds-wallet/store";
import { ensureSharedWalletAccount, inspectSharedWalletIdentity } from "../ds-wallet/shared-init";
import { getActiveDsTask74Config } from "./task74-config";

export type WalletAdjustInput = Record<string, unknown> & { issuer: string; subject: string };

const idPattern = /^[A-Za-z0-9._:/-]{1,128}$/u;
const maxAmountMicros = 1_000_000_000_000;
const minGiftTtlMs = 86_400_000;
const maxGiftTtlMs = 3_650 * 86_400_000;
const defaultGiftTtlMs = 90 * 86_400_000;
const serviceActorId = "system:aeris-admin-control";
const clock = "CAST(round(unixepoch('subsec')*1000) AS INTEGER)";

const err = (code: string, status = 400, detail?: string, extra?: Record<string, unknown>) =>
  apiJson({ ok: false, error: code, ...(detail ? { detail } : {}), ...extra }, status);

export function parseGiftExpiryMs(raw: unknown): { ok: true; value: number | null } | { ok: false } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? { ok: true, value: raw } : { ok: false };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null };
    if (/^\d{1,16}$/u.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) && n > 0 ? { ok: true, value: n } : { ok: false };
    }
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(trimmed);
    if (dateOnly) {
      const [, y, m, d] = dateOnly;
      const ms = Date.UTC(Number(y), Number(m) - 1, Number(d), 23, 59, 59, 999);
      const check = new Date(ms);
      if (check.getUTCFullYear() !== Number(y) || check.getUTCMonth() !== Number(m) - 1 || check.getUTCDate() !== Number(d)) {
        return { ok: false };
      }
      return { ok: true, value: ms };
    }
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(trimmed)) {
      const ms = Date.parse(trimmed);
      return Number.isFinite(ms) && Number.isSafeInteger(ms) && ms > 0 ? { ok: true, value: ms } : { ok: false };
    }
  }
  return { ok: false };
}

async function resolveDefaultGiftExpiryDays(db: D1Database): Promise<number> {
  try {
    const active = await getActiveDsTask74Config(db);
    const recharge = active?.config?.recharge as Record<string, unknown> | undefined;
    const days = Number(recharge?.defaultGiftExpiryDays);
    if (Number.isSafeInteger(days) && days >= 1 && days <= 3650) return days;
  } catch {
    // Fall back to baseline 90 days if config table unavailable.
  }
  return 90;
}

async function resolveTarget(db: D1Database, issuer: string, targetSubject: string) {
  const row = await db.prepare(`
    SELECT i.user_id AS userId, m.owner_id AS ownerId, u.status AS status,
      EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id IN (i.user_id, m.owner_id)
        AND r.role IN ('admin','super_admin')) AS isPrivileged,
      EXISTS(SELECT 1 FROM ds_admin_deletions d WHERE d.user_id IN (i.user_id, m.owner_id)
        AND d.restored_at IS NULL) AS isDeleted,
      EXISTS(SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id IN (i.user_id, m.owner_id)) AS isMergeLocked,
      EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences f WHERE f.owner_id = m.owner_id) AS isErasureFenced,
      EXISTS(SELECT 1 FROM ds_account_erasures e WHERE e.issuer=?1 AND e.subject=?2) AS isErased,
      EXISTS(SELECT 1 FROM ds_wallet_test_credits t JOIN ds_wallet_owners x ON x.user_id=t.owner_id
        WHERE x.owner_id=m.owner_id) AS isTestRestricted
    FROM aeris_identities i
    JOIN ds_wallet_owners m ON m.user_id = i.user_id
    JOIN users u ON u.id = m.owner_id
    WHERE i.issuer = ?1 AND i.subject = ?2
  `).bind(issuer, targetSubject).first<{
    userId: string; ownerId: string; status: string;
    isPrivileged: number; isDeleted: number; isMergeLocked: number; isErasureFenced: number;
    isErased: number; isTestRestricted: number;
  }>();
  return row;
}

async function readBalance(db: D1Database, ownerId: string) {
  return db.prepare(`
    SELECT paid_micros AS paidMicros, gift_micros AS giftMicros,
      balance_micros AS balanceMicros, reserved_micros AS reservedMicros,
      available_micros AS availableMicros, paid_available_micros AS paidAvailableMicros,
      gift_available_micros AS giftAvailableMicros, gift_reserved_micros AS giftReservedMicros,
      frozen_micros AS frozenMicros
    FROM ds_wallet_split_balances WHERE owner_id = ?1
  `).bind(ownerId).first<Record<string, number>>();
}

async function resolveLedgerActor(db: D1Database, issuer: string, actorSubject: string): Promise<string> {
  const mapped = await db.prepare("SELECT user_id FROM aeris_identities WHERE issuer=?1 AND subject=?2")
    .bind(issuer, actorSubject).first<string>("user_id");
  if (mapped) return mapped;
  await db.prepare("INSERT OR IGNORE INTO users(id,status) VALUES(?1,'active')").bind(serviceActorId).run();
  return serviceActorId;
}

async function writeAudit(
  db: D1Database, action: string, actorSubject: string, targetId: string,
  success: boolean, meta: Record<string, unknown>, requestId: string,
) {
  await db.prepare(`INSERT INTO ds_task74_admin_audit
    (id,purpose,action,aeris_actor_subject,target_type,target_id,success,meta_json,request_id,created_at)
    VALUES(?1,'aeris-admin-wallet-adjust-v1',?2,?3,'wallet_adjustment',?4,?5,?6,?7,?8)`)
    .bind(crypto.randomUUID(), action, actorSubject, targetId, success ? 1 : 0,
      JSON.stringify(meta), requestId, Date.now()).run();
}

function validateTargetEligibility(
  target: Awaited<ReturnType<typeof resolveTarget>>,
  targetSubject: string,
  actorSubject: string,
): Response | null {
  if (!target) return err("TARGET_NOT_FOUND", 404, "Shared wallet not initialized", { walletInitialized: false, sharedSubjectStatus: "missing" });
  if (targetSubject === actorSubject) return err("SELF_ADJUSTMENT_DENIED", 403);
  if (target.isPrivileged) return err("PRIVILEGED_TARGET_DENIED", 403);
  if (target.status === "suspended" || target.isDeleted || target.isErased) return err("TARGET_UNAVAILABLE", 409);
  if (target.userId !== target.ownerId) return err("IDENTITY_CONFLICT", 409);
  if (target.isMergeLocked) return err("TARGET_MERGE_LOCKED", 409);
  if (target.isErasureFenced) return err("TARGET_ERASURE_FENCED", 409);
  if (target.isTestRestricted) return err("TEST_ACCOUNT_RESTRICTED", 409);
  return null;
}

export async function handleTask74WalletAdjust(db: D1Database, payload: WalletAdjustInput): Promise<Response> {
  const action = String(payload.action || "");
  const actorSubject = String(payload.actorSubject || "");
  const actorUsername = String(payload.actorUsername || actorSubject).slice(0, 128);
  const actorRole = payload.actorRole === "super_admin" ? "super_admin" : "admin";
  const requestId = String(payload.requestId || "").slice(0, 120);
  if (!idPattern.test(actorSubject)) return err("INVALID_ACTOR", 400);

  if (action === "status") {
    const targetSubject = String(payload.targetSubject || "");
    if (!idPattern.test(targetSubject)) return err("INVALID_REQUEST", 400);
    const state = await inspectSharedWalletIdentity(db, payload.issuer, targetSubject);
    return apiJson({ ok: true, ...state });
  }

  if (action === "initialize") {
    const targetSubject = String(payload.targetSubject || "");
    if (!idPattern.test(targetSubject)) return err("INVALID_REQUEST", 400);
    const state = await ensureSharedWalletAccount(db, {
      issuer: payload.issuer,
      subject: targetSubject,
      source: "admin_init",
      initializedBy: actorSubject,
    });
    const ok = state.walletInitialized && state.walletEligible;
    await writeAudit(db, "wallet.init", actorSubject, targetSubject, ok, {
      created: state.created, sharedSubjectStatus: state.sharedSubjectStatus, errorCode: state.errorCode,
    }, requestId);
    if (!ok) {
      return err(state.errorCode || "TARGET_UNAVAILABLE", state.sharedSubjectStatus === "erased" || state.sharedSubjectStatus === "deleted" || state.sharedSubjectStatus === "suspended" ? 409 : 400, undefined, {
        walletInitialized: state.walletInitialized,
        walletEligible: state.walletEligible,
        sharedSubjectStatus: state.sharedSubjectStatus,
        flags: state.flags,
      });
    }
    return apiJson({ ok: true, ...state });
  }

  if (action === "lookup") {
    const operationId = String(payload.operationId || "");
    if (!idPattern.test(operationId)) return err("INVALID_REQUEST", 400);
    const existing = await db.prepare(`
      SELECT a.*,
        (SELECT r.posting_id FROM ds_task74_wallet_adjustments r
          WHERE r.source_posting_id = a.posting_id AND r.direction = 'reversal' LIMIT 1) AS reversedByPostingId,
        (SELECT r.operation_id FROM ds_task74_wallet_adjustments r
          WHERE r.source_posting_id = a.posting_id AND r.direction = 'reversal' LIMIT 1) AS reversedByOperationId
      FROM ds_task74_wallet_adjustments a WHERE a.operation_id = ?1
    `).bind(operationId).first<Record<string, unknown>>();
    if (!existing) {
      return apiJson({ ok: true, found: false, operationId });
    }
    const balanceCurrent = await readBalance(db, String(existing.owner_id));
    return apiJson({
      ok: true,
      found: true,
      operationId,
      postingId: existing.posting_id,
      ownerId: existing.owner_id,
      targetSubject: existing.target_subject,
      product: existing.product,
      fundType: existing.fund_type,
      direction: existing.direction,
      amountMicros: existing.amount_micros,
      currency: existing.currency,
      paidMicros: existing.fund_type === "paid" ? existing.amount_micros : 0,
      giftMicros: existing.fund_type === "gift" ? existing.amount_micros : 0,
      giftLotId: existing.fund_type === "gift" && existing.direction === "credit" ? `grant:${existing.posting_id}` : null,
      giftExpiresAt: existing.gift_expires_at,
      sourcePostingId: existing.source_posting_id,
      sourceRef: existing.source_ref,
      reason: existing.reason,
      actorSubject: existing.aeris_actor_subject,
      actorUsername: existing.aeris_actor_username,
      actorRole: existing.aeris_actor_role,
      evidenceDigest: existing.evidence_digest,
      createdAt: existing.created_at,
      reversedByPostingId: existing.reversedByPostingId ?? null,
      reversedByOperationId: existing.reversedByOperationId ?? null,
      balanceAfter: balanceCurrent,
    });
  }

  if (action === "preview") {
    const targetSubject = String(payload.targetSubject || "");
    const fundType = String(payload.fundType || "");
    const direction = String(payload.direction || "");
    const amountMicros = Number(payload.amountMicros);
    const parsedExpiry = parseGiftExpiryMs(payload.giftExpiresAt);
    if (!idPattern.test(targetSubject)
      || (fundType !== "paid" && fundType !== "gift")
      || (direction !== "credit" && direction !== "debit")
      || !Number.isSafeInteger(amountMicros) || amountMicros <= 0 || amountMicros > maxAmountMicros) {
      return err("INVALID_REQUEST", 400);
    }
    if (!parsedExpiry.ok) return err("INVALID_GIFT_EXPIRY", 400);
    const nowMs = Date.now();
    let giftExpiresAt: number | null = null;
    if (fundType === "gift" && direction === "credit") {
      if (parsedExpiry.value !== null) {
        giftExpiresAt = parsedExpiry.value;
      } else {
        const defaultDays = await resolveDefaultGiftExpiryDays(db);
        giftExpiresAt = nowMs + defaultDays * 86_400_000;
      }
      if (!Number.isSafeInteger(giftExpiresAt) || giftExpiresAt < nowMs + minGiftTtlMs || giftExpiresAt > nowMs + maxGiftTtlMs) {
        return err("INVALID_GIFT_EXPIRY", 400);
      }
    } else if (parsedExpiry.value !== null) {
      return err("INVALID_GIFT_EXPIRY", 400);
    }

    let target = await resolveTarget(db, payload.issuer, targetSubject);
    if (!target && payload.initializeIfMissing === true && targetSubject !== actorSubject) {
      await ensureSharedWalletAccount(db, {
        issuer: payload.issuer,
        subject: targetSubject,
        source: "admin_init",
        initializedBy: actorSubject,
      });
      target = await resolveTarget(db, payload.issuer, targetSubject);
    }
    if (!target) {
      const state = await inspectSharedWalletIdentity(db, payload.issuer, targetSubject);
      return err(state.flags.erased ? "TARGET_UNAVAILABLE" : "TARGET_NOT_FOUND", state.flags.erased ? 409 : 404, "Shared wallet missing", {
        walletInitialized: state.walletInitialized,
        walletEligible: state.walletEligible,
        sharedSubjectStatus: state.sharedSubjectStatus,
        errorCode: state.errorCode,
      });
    }
    const blocked = validateTargetEligibility(target, targetSubject, actorSubject);
    if (blocked) return blocked;
    const balance = await readBalance(db, target.ownerId);
    if (!balance) return err("TARGET_WALLET_MISSING", 404);
    const lots = await db.prepare(`
      SELECT id, initial, remaining, locked, expires_at AS expiresAt
      FROM ds_wallet_lot_funds WHERE owner_id=?1 ORDER BY expires_at ASC, id ASC LIMIT 50
    `).bind(target.ownerId).all<Record<string, unknown>>();
    const activeHolds = await db.prepare(`
      SELECT 'ds' AS product, id, maximum_micros AS amountMicros, state, expires_at AS expiresAt
        FROM ds_wallet_effective_holds WHERE user_id IN (SELECT user_id FROM ds_wallet_owners WHERE owner_id=?1)
      UNION ALL
      SELECT 'aeris' AS product, id, maximum AS amountMicros, state, expires_at AS expiresAt
        FROM ds_wallet_current WHERE user_id=?1 AND state IN ('reserved','dispatched')
    `).bind(target.ownerId).all<Record<string, unknown>>();
    const available = fundType === "paid" ? balance.paidAvailableMicros : balance.giftAvailableMicros;
    const sufficient = direction === "credit" || available >= amountMicros;
    const projectedAfter = {
      paidMicros: balance.paidMicros + (fundType === "paid" ? (direction === "credit" ? amountMicros : -amountMicros) : 0),
      giftMicros: balance.giftMicros + (fundType === "gift" ? (direction === "credit" ? amountMicros : -amountMicros) : 0),
      paidAvailableMicros: balance.paidAvailableMicros + (fundType === "paid" ? (direction === "credit" ? amountMicros : -amountMicros) : 0),
      giftAvailableMicros: balance.giftAvailableMicros + (fundType === "gift" ? (direction === "credit" ? amountMicros : -amountMicros) : 0),
    };
    return apiJson({
      ok: true,
      ownerId: target.ownerId,
      targetSubject,
      eligible: sufficient,
      errorCode: sufficient ? null : "INSUFFICIENT_FUNDS",
      giftExpiresAt,
      balanceBefore: balance,
      projectedAfter,
      giftLots: lots.results,
      activeHolds: activeHolds.results,
    });
  }

  if (action === "execute") {
    const operationId = String(payload.operationId || "");
    const targetSubject = String(payload.targetSubject || "");
    const product = String(payload.product || "shared");
    const fundType = String(payload.fundType || "");
    const direction = String(payload.direction || "");
    const amountMicros = Number(payload.amountMicros);
    const currency = String(payload.currency || "CNY");
    const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
    const sourceRef = typeof payload.sourceRef === "string" ? payload.sourceRef.trim().slice(0, 160) : "";
    const stepupVerifiedAt = typeof payload.stepupVerifiedAt === "string" ? payload.stepupVerifiedAt : new Date().toISOString();
    const parsedExpiry = parseGiftExpiryMs(payload.giftExpiresAt);

    if (!idPattern.test(operationId) || !idPattern.test(targetSubject)
      || !["aeris", "ds", "shared"].includes(product)
      || (fundType !== "paid" && fundType !== "gift")
      || (direction !== "credit" && direction !== "debit")
      || currency !== "CNY"
      || !Number.isSafeInteger(amountMicros) || amountMicros <= 0 || amountMicros > maxAmountMicros
      || reason.length < 5 || reason.length > 500) {
      return err("INVALID_REQUEST", 400);
    }
    if (!parsedExpiry.ok) return err("INVALID_GIFT_EXPIRY", 400);

    // Check existing record BEFORE computing default expiry so idempotent retries never drift.
    const existing = await db.prepare(`
      SELECT * FROM ds_task74_wallet_adjustments WHERE operation_id = ?1
    `).bind(operationId).first<Record<string, unknown>>();
    if (existing) {
      const existingGiftExpiry = existing.gift_expires_at === null || existing.gift_expires_at === undefined
        ? null : Number(existing.gift_expires_at);
      const requestedGiftExpiry = parsedExpiry.value;
      const matchesCore = existing.target_subject === targetSubject
        && existing.product === product
        && existing.fund_type === fundType
        && existing.direction === direction
        && Number(existing.amount_micros) === amountMicros
        && existing.currency === currency
        && String(existing.source_ref || "") === sourceRef
        && String(existing.reason || "") === reason
        && String(existing.aeris_actor_subject || "") === actorSubject
        && (requestedGiftExpiry === null
          ? existingGiftExpiry === null || (fundType === "gift" && direction === "credit")
          : existingGiftExpiry === requestedGiftExpiry);
      if (!matchesCore) {
        await writeAudit(db, "wallet.adjust.conflict", actorSubject, operationId, false, { targetSubject }, requestId);
        return err("CONFLICT", 409);
      }
      const balanceAfter = await readBalance(db, String(existing.owner_id));
      return apiJson({
        ok: true,
        duplicate: true,
        operationId,
        postingId: existing.posting_id,
        ownerId: existing.owner_id,
        product: existing.product,
        fundType: existing.fund_type,
        direction: existing.direction,
        amountMicros: existing.amount_micros,
        currency: existing.currency,
        paidMicros: existing.fund_type === "paid" ? existing.amount_micros : 0,
        giftMicros: existing.fund_type === "gift" ? existing.amount_micros : 0,
        giftLotId: existing.fund_type === "gift" && existing.direction === "credit" ? `grant:${existing.posting_id}` : null,
        giftExpiresAt: existingGiftExpiry,
        evidenceDigest: existing.evidence_digest,
        balanceAfter,
      });
    }

    const nowMs = Date.now();
    let giftExpiresAt: number | null = null;
    if (fundType === "gift" && direction === "credit") {
      if (parsedExpiry.value !== null) {
        giftExpiresAt = parsedExpiry.value;
      } else {
        const defaultDays = await resolveDefaultGiftExpiryDays(db);
        giftExpiresAt = nowMs + (defaultDays * 86_400_000 || defaultGiftTtlMs);
      }
      if (!Number.isSafeInteger(giftExpiresAt) || giftExpiresAt < nowMs + minGiftTtlMs || giftExpiresAt > nowMs + maxGiftTtlMs) {
        return err("INVALID_GIFT_EXPIRY", 400);
      }
    } else if (parsedExpiry.value !== null) {
      return err("INVALID_GIFT_EXPIRY", 400);
    }

    const evidenceDigest = await fundedEvidenceDigest([
      "task74-wallet-adjust", operationId, payload.issuer, targetSubject, product,
      fundType, direction, amountMicros, currency, giftExpiresAt, sourceRef, reason, actorSubject,
    ]);

    const target = await resolveTarget(db, payload.issuer, targetSubject);
    const blocked = validateTargetEligibility(target, targetSubject, actorSubject);
    if (blocked) {
      await writeAudit(db, "wallet.adjust.denied", actorSubject, targetSubject, false, { operationId }, requestId);
      return blocked;
    }

    const ownerId = target!.ownerId;
    const balanceBefore = await readBalance(db, ownerId);
    if (!balanceBefore) return err("TARGET_WALLET_MISSING", 404);
    if (direction === "debit") {
      const avail = fundType === "paid" ? balanceBefore.paidAvailableMicros : balanceBefore.giftAvailableMicros;
      if (avail < amountMicros) {
        await writeAudit(db, "wallet.adjust.insufficient", actorSubject, targetSubject, false, { operationId, fundType, amountMicros, avail }, requestId);
        return err("INSUFFICIENT_FUNDS", 409);
      }
    }

    const ledgerActorId = await resolveLedgerActor(db, payload.issuer, actorSubject);
    const postingId = `t74adj:${operationId}`;
    const businessRef = `task74-adjust:${operationId}`;
    const debitAccount = direction === "credit" ? "wallet_adjustments" : "prepaid_liability";
    const creditAccount = direction === "credit" ? "prepaid_liability" : "wallet_adjustments";
    const giftMicros = fundType === "gift" ? amountMicros : 0;

    try {
      const statements: D1PreparedStatement[] = [];
      if (fundType === "gift" && direction === "credit" && giftExpiresAt !== null) {
        statements.push(db.prepare(
          "INSERT INTO ds_task74_gift_lot_terms(posting_id,expires_at) VALUES(?1,?2)",
        ).bind(postingId, giftExpiresAt));
      }
      statements.push(db.prepare(`
        INSERT INTO ds_wallet_postings(
          id, user_id, kind, debit_account, credit_account, amount_micros,
          operation_key, business_ref, actor_id, reason, evidence_digest, created_at, gift_micros
        )
        SELECT ?1, u.id, 'adjustment', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ${clock}, ?10
        FROM users u
        JOIN ds_wallet_split_balances b ON b.owner_id = u.id
        WHERE u.id = ?11
          AND u.status <> 'suspended'
          AND NOT EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences f WHERE f.owner_id = u.id)
          AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id = u.id)
          AND NOT EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id = u.id AND r.role IN ('admin','super_admin'))
          AND (?3 = 'prepaid_liability'
            OR (?10 = 0 AND b.paid_available_micros >= ?4)
            OR (?10 > 0 AND b.gift_available_micros >= ?4))
      `).bind(postingId, debitAccount, creditAccount, amountMicros,
        `task74:${operationId}`, businessRef, ledgerActorId, reason, evidenceDigest, giftMicros, ownerId));

      statements.push(db.prepare(`
        INSERT INTO ds_task74_wallet_adjustments(
          id, operation_id, posting_id, owner_id, target_subject, product, fund_type, direction,
          amount_micros, currency, gift_expires_at, source_posting_id, source_ref, reason,
          aeris_actor_subject, aeris_actor_username, aeris_actor_role, stepup_verified_at,
          evidence_digest, request_id, created_at
        )
        SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,'CNY',?10,NULL,?11,?12,?13,?14,?15,?16,?17,?18,${clock}
        WHERE EXISTS(SELECT 1 FROM ds_wallet_postings WHERE id = ?3)
      `).bind(crypto.randomUUID(), operationId, postingId, ownerId, targetSubject, product, fundType, direction,
        amountMicros, giftExpiresAt, sourceRef, reason, actorSubject, actorUsername, actorRole,
        stepupVerifiedAt, evidenceDigest, requestId));

      const results = await db.batch(statements);
      const adjResult = results.at(-1);
      if (!adjResult?.meta?.changes) {
        return err("INSUFFICIENT_FUNDS", 409);
      }
      await writeAudit(db, "wallet.adjust.execute", actorSubject, postingId, true,
        { operationId, targetSubject, product, fundType, direction, amountMicros, giftExpiresAt }, requestId);
      const balanceAfter = await readBalance(db, ownerId);
      return apiJson({
        ok: true,
        duplicate: false,
        operationId,
        postingId,
        ownerId,
        product,
        fundType,
        direction,
        amountMicros,
        paidMicros: fundType === "paid" ? amountMicros : 0,
        giftMicros,
        giftLotId: fundType === "gift" && direction === "credit" ? `grant:${postingId}` : null,
        giftExpiresAt,
        evidenceDigest,
        balanceBefore,
        balanceAfter,
      });
    } catch (error) {
      const msg = String(error);
      if (msg.includes("DS_WALLET_BALANCE_INSUFFICIENT")) return err("INSUFFICIENT_FUNDS", 409);
      if (msg.includes("UNIQUE constraint") || msg.includes("DS_WALLET_POSTING_IMMUTABLE")) return err("CONFLICT", 409);
      throw error;
    }
  }

  if (action === "reverse") {
    const operationId = String(payload.operationId || "");
    const sourcePostingId = String(payload.sourcePostingId || "");
    const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
    const stepupVerifiedAt = typeof payload.stepupVerifiedAt === "string" ? payload.stepupVerifiedAt : new Date().toISOString();
    if (!idPattern.test(operationId) || !idPattern.test(sourcePostingId) || reason.length < 5 || reason.length > 500) {
      return err("INVALID_REQUEST", 400);
    }

    const src = await db.prepare(`
      SELECT p.*, a.target_subject, a.product, a.fund_type, a.owner_id,
        (SELECT r.posting_id FROM ds_task74_wallet_adjustments r
          WHERE r.source_posting_id = p.id AND r.direction = 'reversal' LIMIT 1) AS existingReversalPostingId,
        (SELECT r.operation_id FROM ds_task74_wallet_adjustments r
          WHERE r.source_posting_id = p.id AND r.direction = 'reversal' LIMIT 1) AS existingReversalOperationId,
        u.status AS userStatus,
        EXISTS(SELECT 1 FROM ds_access_roles ar WHERE ar.user_id IN (p.user_id, coalesce(a.owner_id, p.user_id))
          AND ar.role IN ('admin','super_admin')) AS isPrivileged,
        EXISTS(SELECT 1 FROM ds_admin_deletions d WHERE d.user_id IN (p.user_id, coalesce(a.owner_id, p.user_id))
          AND d.restored_at IS NULL) AS isDeleted,
        EXISTS(SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id IN (p.user_id, coalesce(a.owner_id, p.user_id))) AS isMergeLocked,
        EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences f WHERE f.owner_id = coalesce(a.owner_id, p.user_id)) AS isErasureFenced,
        EXISTS(SELECT 1 FROM ds_account_erasures e WHERE e.user_id IN (p.user_id, coalesce(a.owner_id, p.user_id))) AS isErased
      FROM ds_wallet_postings p
      LEFT JOIN ds_task74_wallet_adjustments a ON a.posting_id = p.id
      LEFT JOIN users u ON u.id = coalesce(a.owner_id, p.user_id)
      WHERE p.id = ?1
    `).bind(sourcePostingId).first<{
      id: string; user_id: string; kind: string; debit_account: string; credit_account: string;
      amount_micros: number; gift_micros: number; target_subject: string | null;
      product: string | null; fund_type: string | null; owner_id: string | null;
      existingReversalPostingId: string | null; existingReversalOperationId: string | null;
      userStatus: string | null; isPrivileged: number; isDeleted: number; isMergeLocked: number;
      isErasureFenced: number; isErased: number;
    }>();
    if (!src) return err("SOURCE_NOT_FOUND", 404);
    if (src.kind !== "adjustment") return err("SOURCE_NOT_REVERSIBLE", 409);

    const targetSubject = src.target_subject || src.user_id;
    const ownerRow = await db.prepare("SELECT owner_id FROM ds_wallet_owners WHERE user_id=?1")
      .bind(src.user_id).first<string>("owner_id");
    const ownerId = src.owner_id || ownerRow || src.user_id;
    const fundType = src.fund_type || (src.gift_micros > 0 ? "gift" : "paid");
    const product = src.product || "shared";

    const evidenceDigest = await fundedEvidenceDigest([
      "task74-wallet-reverse", operationId, sourcePostingId, reason, actorSubject,
    ]);
    const existing = await db.prepare("SELECT * FROM ds_task74_wallet_adjustments WHERE operation_id=?1")
      .bind(operationId).first<Record<string, unknown>>();
    if (existing) {
      if (existing.direction !== "reversal"
        || existing.source_posting_id !== sourcePostingId
        || String(existing.reason || "") !== reason
        || String(existing.aeris_actor_subject || "") !== actorSubject
        || existing.evidence_digest !== evidenceDigest) {
        await writeAudit(db, "wallet.adjust.reverse.conflict", actorSubject, operationId, false, { sourcePostingId }, requestId);
        return err("CONFLICT", 409);
      }
      const balanceAfter = await readBalance(db, String(existing.owner_id));
      return apiJson({
        ok: true, duplicate: true, operationId, postingId: existing.posting_id,
        sourcePostingId, ownerId, fundType, direction: "reversal",
        amountMicros: existing.amount_micros,
        paidMicros: existing.fund_type === "paid" ? existing.amount_micros : 0,
        giftMicros: existing.fund_type === "gift" ? existing.amount_micros : 0,
        evidenceDigest, balanceAfter,
      });
    }

    if (src.existingReversalPostingId) {
      return err("ALREADY_REVERSED", 409, "Original adjustment already reversed", {
        existingReversalPostingId: src.existingReversalPostingId,
        existingReversalOperationId: src.existingReversalOperationId,
      });
    }
    if (targetSubject === actorSubject) return err("SELF_ADJUSTMENT_DENIED", 403);
    if (src.isPrivileged) return err("PRIVILEGED_TARGET_DENIED", 403);
    if (src.userStatus === "suspended" || src.isDeleted || src.isErased) return err("TARGET_UNAVAILABLE", 409);
    if (src.isMergeLocked) return err("TARGET_MERGE_LOCKED", 409);
    if (src.isErasureFenced) return err("TARGET_ERASURE_FENCED", 409);

    const ledgerActorId = await resolveLedgerActor(db, payload.issuer, actorSubject);
    const postingId = `t74rev:${operationId}`;
    try {
      const results = await db.batch([
        db.prepare(`
          INSERT INTO ds_wallet_postings(
            id, user_id, kind, debit_account, credit_account, amount_micros,
            source_posting_id, operation_key, business_ref, actor_id, reason, evidence_digest, created_at, gift_micros
          )
          SELECT ?1, p.user_id, 'reversal', p.credit_account, p.debit_account, p.amount_micros,
            p.id, ?2, ?3, ?4, ?5, ?6, ${clock}, p.gift_micros
          FROM ds_wallet_postings p
          JOIN ds_wallet_split_balances b ON b.owner_id = ?7
          WHERE p.id = ?8
            AND p.kind = 'adjustment'
            AND NOT EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences f WHERE f.owner_id = ?7)
            AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id = ?7)
            AND NOT EXISTS(SELECT 1 FROM ds_access_roles ar WHERE ar.user_id = ?7 AND ar.role IN ('admin','super_admin'))
            AND NOT EXISTS(SELECT 1 FROM ds_task74_wallet_adjustments r WHERE r.source_posting_id = p.id AND r.direction = 'reversal')
            AND (p.credit_account <> 'prepaid_liability'
              OR (p.gift_micros = 0 AND b.paid_available_micros >= p.amount_micros)
              OR (p.gift_micros > 0 AND b.gift_available_micros >= p.amount_micros))
        `).bind(postingId, `task74:${operationId}`, `task74-rev:${operationId}`,
          ledgerActorId, reason, evidenceDigest, ownerId, sourcePostingId),
        db.prepare(`
          INSERT INTO ds_task74_wallet_adjustments(
            id, operation_id, posting_id, owner_id, target_subject, product, fund_type, direction,
            amount_micros, currency, gift_expires_at, source_posting_id, source_ref, reason,
            aeris_actor_subject, aeris_actor_username, aeris_actor_role, stepup_verified_at,
            evidence_digest, request_id, created_at
          )
          SELECT ?1,?2,?3,?4,?5,?6,?7,'reversal',?8,'CNY',NULL,?9,'',?10,?11,?12,?13,?14,?15,?16,${clock}
          WHERE EXISTS(SELECT 1 FROM ds_wallet_postings WHERE id = ?3)
        `).bind(crypto.randomUUID(), operationId, postingId, ownerId, targetSubject, product, fundType,
          src.amount_micros, sourcePostingId, reason, actorSubject, actorUsername, actorRole,
          stepupVerifiedAt, evidenceDigest, requestId),
      ]);
      if (!results.at(-1)?.meta?.changes) {
        const dupRev = await db.prepare(
          "SELECT posting_id FROM ds_task74_wallet_adjustments WHERE source_posting_id=?1 AND direction='reversal' LIMIT 1",
        ).bind(sourcePostingId).first<string>("posting_id");
        if (dupRev) return err("ALREADY_REVERSED", 409, "Original adjustment already reversed", { existingReversalPostingId: dupRev });
        return err("INSUFFICIENT_FUNDS", 409);
      }
      await writeAudit(db, "wallet.adjust.reverse", actorSubject, postingId, true,
        { operationId, sourcePostingId, amountMicros: src.amount_micros }, requestId);
      const balanceAfter = await readBalance(db, ownerId);
      return apiJson({
        ok: true, duplicate: false, operationId, postingId, sourcePostingId, ownerId,
        fundType, direction: "reversal", amountMicros: src.amount_micros,
        paidMicros: fundType === "paid" ? src.amount_micros : 0,
        giftMicros: fundType === "gift" ? src.amount_micros : 0,
        evidenceDigest, balanceAfter,
      });
    } catch (error) {
      const msg = String(error);
      if (msg.includes("DS_WALLET_BALANCE_INSUFFICIENT")) return err("INSUFFICIENT_FUNDS", 409);
      if (/DS_WALLET_(REFUND|REVERSAL)_UNSUPPORTED/u.test(msg)) return err("SOURCE_CONFLICT", 409);
      if (msg.includes("UNIQUE constraint")) return err("CONFLICT", 409);
      throw error;
    }
  }

  return err("INVALID_ACTION", 400);
}
