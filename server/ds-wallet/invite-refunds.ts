import { adminArgs, type AdminActor } from "../ds-admin/actor";
import { providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { base64Url, createToken, isOpaqueToken, unixTime } from "../auth/tokens";
import { apiJson, readJsonObject } from "../http";
import { walletAuditActor, walletFinanceActor, walletFinancialStepUp } from "./authority";

export type InviteEnvironment = Partial<AuthEnvironment> & {
  DS_INVITE_EVENTS_ENABLED?: string;
  DS_INVITE_EVENTS_SECRET?: string;
  DS_SHARED_WALLET_SECRET?: string;
  DS_SHARED_STORAGE_SECRET?: string;
  DS_ACCOUNT_ERASURE_SECRET?: string;
  DS_OPERATIONS_SECRET?: string;
};

export interface InviteDeliveryReport {
  attempted: number;
  revoked: number;
  alreadyReversed: number;
  review: number;
  retry: number;
}

export interface DeliverOptions {
  forceRetry?: boolean;
  limit?: number;
}

export type InviteDeliveryFilter = "all" | "pending" | "retry" | "review";

export interface InviteDeliveryCounts {
  pending: number;
  retry: number;
  review: number;
  revoked: number;
  alreadyReversed: number;
}

export interface InviteDeliveryItem {
  operationId: string;
  eventId: string;
  outcome: "pending" | "retry" | "review";
  attempts: number;
  retryAt: number;
  refundedAt: string;
  updatedAt: string | null;
}

type Refund = { id: string; subject: string; amount: number; refundedAt: number };
type Outcome = "revoked" | "already_reversed" | "review" | "retry";
type DeliveryRow = {
  id: string;
  refundedAt: number;
  outcome: "retry" | "review" | null;
  attempts: number | null;
  retryAt: number | null;
  updatedAt: number | null;
};

const encoder = new TextEncoder();
const OP_ID_RE = /^[a-zA-Z0-9._:-]{8,80}$/u;
const SUBJECT_RE = /^[a-zA-Z0-9._:-]{1,128}$/u;
const STATUS_FILTERS = new Set<string>(["all", "pending", "retry", "review"]);

function resolveIssuer(env: InviteEnvironment) {
  let originUrl: URL;
  try {
    if (!env.DS_AUTH_ORIGIN) throw new Error("missing");
    originUrl = new URL(env.DS_AUTH_ORIGIN);
  } catch {
    throw Error("DS_INVITE_CONFIGURATION");
  }
  const config = providerConfig(env as AuthEnvironment, originUrl);
  if (!config || config.endpoint !== config.issuer) throw Error("DS_INVITE_CONFIGURATION");
  return config;
}

export function resolveInviteConfig(env: InviteEnvironment) {
  const config = resolveIssuer(env);
  const secret = env.DS_INVITE_EVENTS_SECRET;
  if (!isOpaqueToken(secret)
    || [config.clientSecret, env.DS_SHARED_STORAGE_SECRET, env.DS_SHARED_WALLET_SECRET,
      env.DS_ACCOUNT_ERASURE_SECRET, env.DS_OPERATIONS_SECRET].includes(secret)) {
    throw Error("DS_INVITE_CONFIGURATION");
  }
  return { config, secret };
}

async function send(row: Refund, issuer: string, origin: string, client: string, key: CryptoKey): Promise<Outcome> {
  const eventId = "wallet-refund:" + row.id;
  if (!Number.isSafeInteger(row.amount) || row.amount <= 0 || !Number.isSafeInteger(row.refundedAt)
    || !OP_ID_RE.test(row.id) || !SUBJECT_RE.test(row.subject)) return "review";
  const body = JSON.stringify({
    version: "invites.v1", action: "wallet_refund", eventId, operationId: row.id, subject: row.subject,
    state: "refunded", confirmed: true, originalMicros: row.amount, refundMicros: row.amount,
    refundedAt: new Date(row.refundedAt).toISOString(),
  });
  const timestamp = String(unixTime());
  const nonce = createToken();
  const proof = await crypto.subtle.sign("HMAC", key, encoder.encode([
    "ds-native-v1", issuer, origin, client, timestamp, nonce, body,
  ].join("\n")));
  const response = await fetch(issuer + "/api/internal/ds-invites/v1", {
    method: "POST", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(8000), body,
    headers: { "Content-Type": "application/json", "X-DS-Client": client, "X-DS-Time": timestamp,
      "X-DS-Nonce": nonce, "X-DS-Proof": base64Url(new Uint8Array(proof)) },
  });
  if (response.status !== 200 || response.redirected) return "retry";
  const receipt = await response.json<Record<string, unknown>>();
  if (receipt?.ok !== true || receipt.version !== "invites.v1" || receipt.eventId !== eventId) return "retry";
  if ((receipt.outcome === "not_found" || receipt.outcome === "partial_refund_review")
    && receipt.reconcileRequired === true) return "review";
  if (receipt.state !== "reversed" || receipt.reconcileRequired
    || !Number.isSafeInteger(receipt.saleSeq) || Number(receipt.saleSeq) <= 0) return "retry";
  return receipt.outcome === "revoked" || receipt.outcome === "already_reversed" ? receipt.outcome : "retry";
}

// Only read committed, full paid membership refunds. No browser data enters the event.
export async function deliverInviteRefunds(
  db: D1Database,
  env: InviteEnvironment,
  operationId?: string,
  options?: DeliverOptions,
): Promise<InviteDeliveryReport> {
  const report: InviteDeliveryReport = { attempted: 0, revoked: 0, alreadyReversed: 0, review: 0, retry: 0 };
  if (env.DS_INVITE_EVENTS_ENABLED !== "true") return report;
  const { config, secret } = resolveInviteConfig(env);
  const limit = Math.min(20, Math.max(1, Number.isSafeInteger(options?.limit) ? Number(options?.limit) : 8));
  const forceRetry = options?.forceRetry ? 1 : 0;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const { results } = await db.prepare(`SELECT o.id,o.subject,a.amount,a.created_at refundedAt
    FROM ds_wallet_actions a JOIN ds_wallet_operations o ON o.id=a.operation_id
    LEFT JOIN ds_wallet_invite_deliveries r ON r.operation_id=o.id
    WHERE a.state='refunded' AND o.business='membership' AND o.gift=0 AND a.amount=o.maximum AND a.amount>0
      AND o.issuer=?1 AND o.order_id=o.id AND o.quote_id='membership.v1:'||o.id
      AND (?2 IS NULL OR o.id=?2) AND (r.operation_id IS NULL OR (r.outcome='retry' AND (?3=1 OR r.retry_at<=unixepoch())))
    ORDER BY coalesce(r.retry_at,0),a.seq LIMIT ?4`).bind(config.issuer, operationId ?? null, forceRetry, limit).all<Refund>();
  for (const row of results) {
    const outcome = await send(row, config.issuer, config.origin, config.clientId, key)
      .catch(() => "retry" as const);
    await db.prepare(`INSERT INTO ds_wallet_invite_deliveries(operation_id,outcome,attempts,retry_at,updated_at)
      VALUES(?1,?2,1,CASE WHEN ?2='retry' THEN unixepoch()+60 ELSE 0 END,unixepoch())
      ON CONFLICT(operation_id) DO UPDATE SET outcome=excluded.outcome,attempts=attempts+1,
        retry_at=excluded.retry_at,updated_at=excluded.updated_at WHERE outcome='retry'`)
      .bind(row.id, outcome).run();
    report.attempted++;
    if (outcome === "revoked") report.revoked++;
    else if (outcome === "already_reversed") report.alreadyReversed++;
    else if (outcome === "review") report.review++;
    else report.retry++;
    if (outcome === "retry" || outcome === "review") {
      console.warn(JSON.stringify({ event: "ds_invite_refund_delivery", outcome }));
    }
  }
  return report;
}

// Non-PII operational query for pending, retryable, and review-required refund deliveries.
export async function readInviteRefundDeliveries(
  db: D1Database,
  env: InviteEnvironment,
  options: { status?: InviteDeliveryFilter; limit?: number } = {},
): Promise<{ counts: InviteDeliveryCounts; items: InviteDeliveryItem[] }> {
  const config = resolveIssuer(env);
  const status: InviteDeliveryFilter = options.status ?? "all";
  const limit = Math.min(50, Math.max(1, Number.isSafeInteger(options.limit) ? Number(options.limit) : 20));
  const filterClause = status === "pending"
    ? "r.operation_id IS NULL"
    : status === "retry"
      ? "r.outcome='retry'"
      : status === "review"
        ? "r.outcome='review'"
        : "(r.operation_id IS NULL OR r.outcome IN ('retry','review'))";
  const [countRes, itemRes] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT
        coalesce(sum(CASE WHEN r.operation_id IS NULL THEN 1 ELSE 0 END),0) AS pending,
        coalesce(sum(CASE WHEN r.outcome='retry' THEN 1 ELSE 0 END),0) AS retry,
        coalesce(sum(CASE WHEN r.outcome='review' THEN 1 ELSE 0 END),0) AS review,
        coalesce(sum(CASE WHEN r.outcome='revoked' THEN 1 ELSE 0 END),0) AS revoked,
        coalesce(sum(CASE WHEN r.outcome='already_reversed' THEN 1 ELSE 0 END),0) AS alreadyReversed
      FROM ds_wallet_actions a JOIN ds_wallet_operations o ON o.id=a.operation_id
      LEFT JOIN ds_wallet_invite_deliveries r ON r.operation_id=o.id
      WHERE a.state='refunded' AND o.business='membership' AND o.gift=0 AND a.amount=o.maximum AND a.amount>0
        AND o.issuer=?1 AND o.order_id=o.id AND o.quote_id='membership.v1:'||o.id`).bind(config.issuer),
    db.prepare(`SELECT o.id,a.created_at refundedAt,r.outcome,r.attempts,r.retry_at retryAt,r.updated_at updatedAt
      FROM ds_wallet_actions a JOIN ds_wallet_operations o ON o.id=a.operation_id
      LEFT JOIN ds_wallet_invite_deliveries r ON r.operation_id=o.id
      WHERE a.state='refunded' AND o.business='membership' AND o.gift=0 AND a.amount=o.maximum AND a.amount>0
        AND o.issuer=?1 AND o.order_id=o.id AND o.quote_id='membership.v1:'||o.id
        AND ${filterClause}
      ORDER BY coalesce(r.retry_at,0),a.seq LIMIT ?2`).bind(config.issuer, limit),
  ]);
  const rawCounts = (countRes.results[0] ?? {}) as Record<string, number>;
  const counts: InviteDeliveryCounts = {
    pending: Number(rawCounts.pending ?? 0),
    retry: Number(rawCounts.retry ?? 0),
    review: Number(rawCounts.review ?? 0),
    revoked: Number(rawCounts.revoked ?? 0),
    alreadyReversed: Number(rawCounts.alreadyReversed ?? 0),
  };
  const items: InviteDeliveryItem[] = (itemRes.results as unknown as DeliveryRow[]).map(row => ({
    operationId: row.id,
    eventId: "wallet-refund:" + row.id,
    outcome: row.outcome ?? "pending",
    attempts: Number(row.attempts ?? 0),
    retryAt: Number(row.retryAt ?? 0),
    refundedAt: new Date(row.refundedAt).toISOString(),
    updatedAt: row.updatedAt === null ? null : new Date(row.updatedAt * 1000).toISOString(),
  }));
  return { counts, items };
}

export async function inviteRefundsAdminRoute(
  request: Request,
  db: D1Database,
  env: InviteEnvironment,
  actor: AdminActor,
  path: string,
): Promise<Response> {
  const err = (code: string, status: number) => apiJson({ error: code }, status);
  try {
    if (path === "/api/admin/wallet/invite-refunds") {
      if (request.method !== "GET") return err("METHOD_NOT_ALLOWED", 405);
      const url = new URL(request.url);
      const keys = [...url.searchParams.keys()];
      if (new Set(keys).size !== keys.length || keys.some(k => k !== "status" && k !== "limit")) {
        return err("INVALID_REQUEST", 400);
      }
      const rawStatus = url.searchParams.get("status") ?? "all";
      const rawLimit = url.searchParams.get("limit") ?? "20";
      if (!STATUS_FILTERS.has(rawStatus) || !/^[1-9][0-9]?$/u.test(rawLimit) || Number(rawLimit) > 50) {
        return err("INVALID_REQUEST", 400);
      }
      const allowed = await db.prepare(`SELECT 1 AS ok WHERE ${walletAuditActor}`)
        .bind(...adminArgs(actor)).first<number>("ok");
      if (allowed !== 1) return err("WALLET_AUDIT_FORBIDDEN", 403);
      const summary = await readInviteRefundDeliveries(db, env, {
        status: rawStatus as InviteDeliveryFilter,
        limit: Number(rawLimit),
      });
      return apiJson({ ok: true, enabled: env.DS_INVITE_EVENTS_ENABLED === "true", ...summary });
    }
    if (path === "/api/admin/wallet/invite-refunds/replay") {
      if (request.method !== "POST") return err("METHOD_NOT_ALLOWED", 405);
      const input = await readJsonObject(request, 512).catch(() => null);
      if (!input || Object.keys(input).some(k => k !== "operationId" && k !== "forceRetry")) {
        return err("INVALID_REQUEST", 400);
      }
      const operationId = input.operationId;
      const { forceRetry = false } = input;
      if ((operationId !== undefined && (typeof operationId !== "string" || !OP_ID_RE.test(operationId)))
        || typeof forceRetry !== "boolean") {
        return err("INVALID_REQUEST", 400);
      }
      const recent = await db.prepare(`SELECT ${walletFinancialStepUp} AS recent WHERE ${walletFinanceActor}`)
        .bind(...adminArgs(actor)).first<number>("recent");
      if (recent === null) return err("WALLET_RECONCILIATION_DENIED", 403);
      if (recent !== 1) return err("RECENT_AUTHENTICATION_REQUIRED", 403);
      if (env.DS_INVITE_EVENTS_ENABLED !== "true") return err("INVITE_EVENTS_DISABLED", 503);
      const report = await deliverInviteRefunds(db, env, operationId as string | undefined, { forceRetry });
      const { counts } = await readInviteRefundDeliveries(db, env, { status: "all", limit: 1 });
      console.info(JSON.stringify({
        event: "ds_invite_refund_replay",
        actorRole: actor.role,
        scoped: Boolean(operationId),
        ...report,
      }));
      return apiJson({ ok: true, ...report, counts });
    }
    return err("NOT_FOUND", 404);
  } catch (cause) {
    if (cause instanceof Error && cause.message === "DS_INVITE_CONFIGURATION") {
      return err("DS_INVITE_CONFIGURATION", 503);
    }
    console.error(JSON.stringify({ event: "ds_invite_refund_admin_unavailable" }));
    return err("ADMIN_UNAVAILABLE", 503);
  }
}
