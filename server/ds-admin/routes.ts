import type { AuthEnvironment } from "../auth/native-aeris";
import { accountContext } from "../auth/native-routes";
import { digest, isOpaqueToken, recentAuthenticationLifetime, unixTime } from "../auth/tokens";
import type { EligibilityActor } from "../ds-eligibility/store";
import { apiJson, methodNotAllowed, readJsonObject } from "../http";
import { readWalletAudit } from "../ds-wallet/audit";
import { correctWalletUsage } from "../ds-wallet/admin-corrections";
import { reconcileFailedWalletCall } from "../ds-wallet/admin-reconciliation";
import { inviteRefundsAdminRoute, type InviteEnvironment } from "../ds-wallet/invite-refunds";
import { grantWalletTestCredit, testCreditAvailable } from "../ds-wallet/test-credit";
import { postWalletCorrection } from "../ds-wallet/ledger";
import { fundedEvidenceDigest } from "../ds-wallet/store";
import { activeAdmin, adminArgs, adminContext, adminRequestAllowed, adminSession, readAdminRole } from "./actor";
import { walletAdjustmentActor, walletFinancialStepUp } from "../ds-wallet/authority";
import { bindOwner, flushGrantRevocations, listUsers, ownerBindingOpen, readUser, recordAdminAction, type AdminAction } from "./store";

interface AdminEnvironment extends AuthEnvironment, InviteEnvironment {
  DS_OWNER_BOOTSTRAP_ISSUER?: string;
  DS_OWNER_BOOTSTRAP_SUBJECT?: string;
  DS_OWNER_BOOTSTRAP_CODE_HASH?: string;
  DS_OWNER_BOOTSTRAP_EXPIRES_AT?: string;
  DS_WALLET_CHARGING_ENABLED?: string;
  DS_WALLET_TEST_ACCOUNT_IDS?: string;
}

function bootstrapMode(env: AdminEnvironment, actor: EligibilityActor) {
  const { DS_OWNER_BOOTSTRAP_ISSUER: issuer, DS_OWNER_BOOTSTRAP_SUBJECT: subject,
    DS_OWNER_BOOTSTRAP_CODE_HASH: hash, DS_OWNER_BOOTSTRAP_EXPIRES_AT: expiresAt } = env;
  const identityConfigured = issuer !== undefined || subject !== undefined;
  if (identityConfigured && (!issuer || !subject || issuer !== actor.issuer || subject !== actor.subject)) return null;
  if (hash !== undefined) {
    return isOpaqueToken(hash) && expiresAt && /^[0-9]{10}$/.test(expiresAt) && Number(expiresAt) > unixTime()
      ? "code" : null;
  }
  return identityConfigured ? "identity" : null;
}

function equalHash(a: string, b: string) {
  const encoder = new TextEncoder();
  return crypto.subtle.timingSafeEqual(encoder.encode(a), encoder.encode(b));
}

const error = (code: string, status: number) => apiJson({ error: code }, status);
const invalid = () => error("INVALID_REQUEST", 400);
const allowedActions: readonly string[] = ["profile", "disable", "enable", "ban", "unban", "delete", "restore", "retry_revocations"];
const keyAllowed = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(value);

function parseParams(url: URL) {
  const keys = [...url.searchParams.keys()];
  if (!keys.every(key => key === "q" || key === "page") || new Set(keys).size !== keys.length) return null;
  const query = (url.searchParams.get("q") ?? "").trim();
  const page = url.searchParams.get("page") ?? "1";
  if (query.length > 120 || !/^[1-9][0-9]{0,3}$/.test(page)) return null;
  return { query, page: Number(page) };
}

export async function adminRoute(request: Request, env: AdminEnvironment, path: string) {
  const reading = request.method === "GET";
  const status = path === "/api/admin/session";
  const bootstrap = path === "/api/admin/bootstrap";
  const users = path === "/api/admin/users";
  const roles = path === "/api/admin/roles";
  const userId = /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,120})$/.exec(path)?.[1];
  const walletOwner = /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,120})\/wallet$/.exec(path)?.[1];
  const walletGiftOwner = /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,120})\/wallet\/gifts$/.exec(path)?.[1];
  const walletCorrectionOwner = /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,120})\/wallet\/usage-corrections$/.exec(path)?.[1];
  const correctionsEnabled = env.DS_WALLET_CHARGING_ENABLED === "true";
  const walletReconciliationOwner = /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,120})\/wallet\/failed-call-reconciliations$/.exec(path)?.[1];
  const testCreditTarget = (id: string) => correctionsEnabled
    && env.DS_WALLET_TEST_ACCOUNT_IDS?.split(",").some(candidate => candidate.trim() === id) === true;
  const inviteRefunds = path === "/api/admin/wallet/invite-refunds";
  const inviteRefundsReplay = path === "/api/admin/wallet/invite-refunds/replay";
  const testOwner = /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,120})\/wallet\/test-credit$/.exec(path)?.[1];
  if (!(status || bootstrap || users || roles || userId || walletOwner || walletGiftOwner
    || inviteRefunds || inviteRefundsReplay
    || walletCorrectionOwner && correctionsEnabled || walletReconciliationOwner || testOwner && testCreditTarget(testOwner))) {
    return error("NOT_FOUND", 404);
  }
  const methods = status || users || walletOwner || inviteRefunds ? ["GET"] : bootstrap || walletGiftOwner || walletCorrectionOwner || walletReconciliationOwner || inviteRefundsReplay || testOwner ? ["POST"] : ["GET", "POST"];
  if (!methods.includes(request.method)) return methodNotAllowed(methods.join(", "));
  const url = new URL(request.url);
  if (url.search && !(reading && (users || roles || walletOwner || inviteRefunds))) return invalid();
  if (!await adminRequestAllowed(request)) return error("CSRF_REJECTED", 403);

  try {
    const session = await adminSession(request, env);
    if (session instanceof Response) return session;
    const { actor: identity, db, adapter } = session;
    const entryContext = status ? request.headers.get("X-DS-Account-Context") : null;
    if (entryContext !== null && entryContext !== await accountContext(identity.tokenDigest)) {
      return error("ACCOUNT_CONTEXT_CHANGED", 409);
    }
    const role = await readAdminRole(db, identity);
    if (status) {
      if (entryContext !== null) return role ? apiJson({ role }) : error("ADMIN_REQUIRED", 403);
      if (role) {
        const walletReady = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='ds_wallet_owners'").first();
        const grants = walletReady ? await db.prepare(`SELECT billing_adjust AS adjust,billing_reconcile AS reconcile
          FROM ds_access_roles WHERE user_id=?3 AND role=?4 AND ${activeAdmin}`)
          .bind(...adminArgs(identity), role).first<{ adjust: number; reconcile: number }>() : null;
        return apiJson({ role, context: await adminContext(identity),
          finance: { wallet: grants?.adjust === 1 || grants?.reconcile === 1, export: role === "super_admin" && grants?.reconcile === 1 } });
      }
      const mode = bootstrapMode(env, identity);
      if (mode && await ownerBindingOpen(db, identity)) {
        const profile = await adapter.call("profile", {}, { grant: identity.grantId });
        const username = profile.data.username;
        if (profile.status === 200 && typeof username === "string" && username.length > 0 && username.length <= 120) {
          return apiJson({ error: "ADMIN_REQUIRED", ownerSetup: mode, context: await adminContext(identity), username }, 403);
        }
      }
      return error("ADMIN_REQUIRED", 403);
    }

    if (bootstrap) {
      const mode = bootstrapMode(env, identity);
      if (role || !mode || !await ownerBindingOpen(db, identity)) return error("ADMIN_REQUIRED", 403);
      if (request.headers.get("X-DS-Admin-Context") !== await adminContext(identity)) return error("ACCOUNT_CONTEXT_CHANGED", 409);
      const input = await readJsonObject(request, 192).catch(() => null);
      if (!input) return invalid();
      if (mode === "code") {
        if (Object.keys(input).length !== 1 || !isOpaqueToken(input.code)) return invalid();
        const hash = env.DS_OWNER_BOOTSTRAP_CODE_HASH;
        if (!hash || !equalHash(await digest(input.code), hash)) return error("OWNER_CODE_INVALID", 403);
      } else if (Object.keys(input).length !== 0) return invalid();
      if (!await bindOwner(db, identity)) return error("OWNER_BINDING_UNAVAILABLE", 409);
      return apiJson({ role: "super_admin", context: await adminContext(identity) });
    }

    if (!role) return error("ADMIN_REQUIRED", 403);
    if (roles && role !== "super_admin") return error("SUPER_ADMIN_REQUIRED", 403);
    const actor = { ...identity, role };
    const context = request.headers.get("X-DS-Admin-Context");
    if ((!reading || context !== null) && context !== await adminContext(actor)) {
      return error("ACCOUNT_CONTEXT_CHANGED", 409);
    }
    if (reading && (users || roles)) {
      const params = parseParams(url);
      if (!params) return invalid();
      return apiJson(await listUsers(db, actor, params.query, params.page, roles));
    }
    if (reading && userId) {
      const target = await readUser(db, actor, userId);
      return target ? apiJson({ user: target }) : error("USER_NOT_FOUND", 404);
    }
    if (walletOwner) {
      const params = parseParams(url);
      if (!params || url.searchParams.has("q")) return invalid();
      const audit = await readWalletAudit(db, actor, walletOwner, params.page);
      if (!audit) return error("WALLET_AUDIT_FORBIDDEN", 403);
      const canGrantTestCredit = audit.canAdjust && testCreditTarget(walletOwner) && await testCreditAvailable(db, actor, walletOwner);
      return apiJson({ ...audit, canCorrect: correctionsEnabled && audit.canAdjust, ...(canGrantTestCredit ? { canGrantTestCredit: true } : {}) });
    }
    if (inviteRefunds || inviteRefundsReplay) return inviteRefundsAdminRoute(request, db, env, actor, path);
    if (testOwner && testCreditTarget(testOwner)) return grantWalletTestCredit(request, db, actor, testOwner);
    if (walletCorrectionOwner) return correctWalletUsage(request, db, actor, walletCorrectionOwner);
    if (walletReconciliationOwner) return reconcileFailedWalletCall(request, db, actor, walletReconciliationOwner);
    if (walletGiftOwner) {
      const input = await readJsonObject(request, 3072).catch(() => null);
      const { operationId, amountMicros, direction } = input ?? {};
      const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
      if (!input || Object.keys(input).length !== 4 || typeof operationId !== "string"
        || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(operationId)
        || typeof amountMicros !== "string" || !/^[1-9][0-9]{0,15}$/u.test(amountMicros)
        || BigInt(amountMicros) > 1_000_000_000_000_000n || BigInt(amountMicros) % 10_000n !== 0n
        || (direction !== "credit" && direction !== "debit") || !reason || reason.length > 500
        || /\p{Cc}/u.test(reason)) return invalid();
      const authority = await db.prepare(`SELECT ${walletFinancialStepUp} AS recent WHERE ${walletAdjustmentActor}`)
        .bind(...adminArgs(actor)).first<number>("recent");
      if (authority === null) return error("WALLET_ADJUSTMENT_DENIED", 403);
      if (authority !== 1) return error("RECENT_AUTHENTICATION_REQUIRED", 403);
      const operationKey = "gift:" + operationId;
      const evidenceDigest = await fundedEvidenceDigest([actor.userId, walletGiftOwner, operationKey, amountMicros, direction, reason]);
      const receipt = await postWalletCorrection(db, actor, {
        kind: "gift", ownerId: walletGiftOwner, amountMicros, direction, reason,
        operationKey, businessRef: operationKey, evidenceDigest,
      });
      switch (receipt.status) {
        case "posted": return apiJson(receipt);
        case "invalid": return invalid();
        case "insufficient_balance": return error("WALLET_GIFT_INSUFFICIENT", 409);
        case "denied_or_conflicting": return error("WALLET_ADJUSTMENT_DENIED", 403);
        default: return error("WALLET_ADJUSTMENT_CONFLICT", 409);
      }
    }

    const input = await readJsonObject(request, 512).catch(() => null);
    if (!input || typeof input.action !== "string") return invalid();
    const { action } = input;
    const fields = Object.keys(input);
    let targetId = userId;
    let displayName: string | null = null;
    if (roles) {
      if (fields.length !== 2 || !keyAllowed(input.userId) || (action !== "grant_admin" && action !== "revoke_admin")) return invalid();
      targetId = input.userId;
    } else {
      if (!allowedActions.includes(action)) return invalid();
      if (action === "profile") {
        if (fields.length !== 2 || typeof input.displayName !== "string") return invalid();
        const name = input.displayName.trim();
        if (name.length > 80 || /\p{Cc}/u.test(name)) return invalid();
        displayName = name || null;
      } else if (fields.length !== 1) return invalid();
    }
    if (!targetId || targetId === actor.userId) return error("PRIVILEGED_REVIEW_REQUIRED", 403);
    const target = await readUser(db, actor, targetId);
    if (!target) return error("USER_NOT_FOUND", 404);
    if (target.role === "super_admin" || (!roles && target.role === "admin" && action !== "retry_revocations")) {
      return error("PRIVILEGED_REVIEW_REQUIRED", 403);
    }
    if (roles && unixTime() - identity.authenticatedAt > recentAuthenticationLifetime) {
      return error("RECENT_AUTHENTICATION_REQUIRED", 403);
    }
    if (action !== "retry_revocations"
      && !await recordAdminAction(db, actor, targetId, action as AdminAction, displayName)) {
      return error("DS_ADMIN_STATE_CHANGED", 409);
    }
    if (["disable", "ban", "delete", "grant_admin", "revoke_admin", "retry_revocations"].includes(action)) {
      await flushGrantRevocations(db, adapter, actor, targetId);
    }
    const user = await readUser(db, actor, targetId);
    return user ? apiJson({ user }) : error("DS_ADMIN_STATE_CHANGED", 409);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (message.includes("PRIVILEGED_REVIEW_REQUIRED")) return error("PRIVILEGED_REVIEW_REQUIRED", 403);
    if (message.includes("ADMIN_REQUIRED")) return error("ADMIN_REQUIRED", 403);
    if (["DS_RESTRICTION_STATE_CHANGED", "DS_ADMIN_STATE_CHANGED", "DS_ADMIN_RESTORE_REQUIRED"]
      .some(code => message.includes(code))) return error("DS_ADMIN_STATE_CHANGED", 409);
    console.error(JSON.stringify({ event: "ds_admin_unavailable" }));
    return error("ADMIN_UNAVAILABLE", 503);
  }
}
