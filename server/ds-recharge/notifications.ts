import type { CollectionProvider } from "../contracts/billing";
import { rechargeFixedPresets } from "../contracts/ds-recharge";
import { normalizeEmail } from "../ds-email/policy";

export const rechargeReviewEmailEndpoint = "https://ds-email.internal/recharge-review";
const rechargeReviewAerisEndpoint = "https://aeris-notifications.internal/ds/recharge-review";
const reviewPath = "/admin";
const orderIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const retryDelay = 5 * 60_000;
const deliveryTimeout = 8_000;

type Channel = "email" | "aeris";
type DeliveryState = "retry" | "accepted" | "unknown";
type ReviewNotice = { orderId: string; provider: CollectionProvider; paidFen: number; giftFen: number };
type Operator = { userId: string; email: string | null; aerisSubject: string | null };
export type RechargeNotificationEnvironment = {
  DS_RECHARGE_NOTIFICATIONS_ENABLED?: string;
  DS_RECHARGE_REVIEW_EMAIL_RECIPIENTS?: string;
  DS_EMAIL_DELIVERY?: Fetcher;
  DS_RECHARGE_REVIEW_AERIS?: Fetcher;
  AERIS_ISSUER?: string;
};

export function rechargeEmailAllowlist(value: string | undefined) {
  return new Set((value ?? "").split(",").map(normalizeEmail).filter((email): email is string => email !== null));
}

export function readRechargeReviewNotice(body: Record<string, unknown>): ReviewNotice | null {
  const { orderId, provider, paidFen, giftFen } = body;
  if (typeof orderId !== "string" || !orderIdPattern.test(orderId)
    || !(provider === "wechat_pay" || provider === "alipay")
    || typeof paidFen !== "number" || !rechargeFixedPresets.some(tier => tier === paidFen)
    || typeof giftFen !== "number" || (paidFen === rechargeFixedPresets.at(-1) ? !Number.isSafeInteger(giftFen) || giftFen < 0 || giftFen > 100_000_000_000 : giftFen !== 0)) return null;
  return { orderId, provider, paidFen, giftFen };
}

const activeOperator = "u.status='active' AND r.role IN ('admin','super_admin') AND r.billing_reconcile=1"
  + " AND NOT EXISTS (SELECT 1 FROM ds_admin_deletions d WHERE d.user_id=u.id AND d.restored_at IS NULL)"
  + " AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks m WHERE m.user_id=u.id)";
const pendingReview = "f.resolved_at IS NULL AND NOT EXISTS (SELECT 1 FROM ds_wallet_order_reviews v WHERE v.order_id=e.order_id)";

async function sendReviewNotice(binding: Fetcher, endpoint: string, body: object): Promise<DeliveryState> {
  try {
    const response = await binding.fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(deliveryTimeout) });
    await response.body?.cancel();
    return response.status === 204 ? "accepted" : response.status === 503 ? "retry" : "unknown";
  } catch {
    // A transport failure can happen after the downstream service has accepted the notice.
    return "unknown";
  }
}

async function dispatchReviewNotice(db: D1Database, notice: ReviewNotice, operator: Operator, channel: Channel,
  address: string, issuer: string, deliver: () => Promise<DeliveryState>, now: number) {
  const recipient = channel === "email" ? "u.verified_email=?5 AND u.email_verified_at IS NOT NULL"
    : "EXISTS (SELECT 1 FROM aeris_identities a WHERE a.user_id=u.id AND a.issuer=?6 AND a.subject=?5)";
  const claim = db.prepare(`INSERT INTO ds_recharge_review_deliveries(order_id,operator_id,channel,state,attempted_at)
    SELECT e.order_id,u.id,?3,'sending',?4 FROM ds_recharge_review_events e
    JOIN ds_recharge_order_flow f ON f.order_id=e.order_id
    JOIN users u ON u.id=?2 JOIN ds_access_roles r ON r.user_id=u.id
    WHERE e.order_id=?1 AND ${pendingReview} AND ${activeOperator} AND ${recipient}
    ON CONFLICT(order_id,operator_id,channel) DO UPDATE SET state='sending',attempted_at=excluded.attempted_at,retry_at=NULL
    WHERE ds_recharge_review_deliveries.state='retry' AND ds_recharge_review_deliveries.retry_at<=excluded.attempted_at`);
  const parameters = [notice.orderId, operator.userId, channel, now, address] as const;
  const lock = await (channel === "email" ? claim.bind(...parameters) : claim.bind(...parameters, issuer)).run();
  if (lock.meta.changes !== 1) return;
  const state = await deliver();
  await db.prepare(`UPDATE ds_recharge_review_deliveries SET state=?5,retry_at=?6
    WHERE order_id=?1 AND operator_id=?2 AND channel=?3 AND attempted_at=?4 AND state='sending'`)
    .bind(notice.orderId, operator.userId, channel, now, state, state === "retry" ? now + retryDelay : null).run();
}

export async function dispatchRechargeReviewNotices(db: D1Database, env: RechargeNotificationEnvironment,
  stage: "synthetic" | "collection", now = Date.now()) {
  if (env.DS_RECHARGE_NOTIFICATIONS_ENABLED !== "true") return;
  const allowlist = new Set([...rechargeEmailAllowlist(env.DS_RECHARGE_REVIEW_EMAIL_RECIPIENTS)]
    .filter(email => stage === "collection" || email.endsWith(".test")));
  const mail = allowlist.size > 0 ? env.DS_EMAIL_DELIVERY : undefined;
  const issuer = env.AERIS_ISSUER ?? "";
  const aeris = issuer && (stage === "collection" || issuer !== "https://thewyj.uk")
    ? env.DS_RECHARGE_REVIEW_AERIS : undefined;
  if (!mail && !aeris) return;

  // A Worker may stop after the destination receives a notice. Keep that
  // uncertain delivery out of automatic retries.
  await db.prepare("UPDATE ds_recharge_review_deliveries SET state='unknown' WHERE state='sending' AND attempted_at<?")
    .bind(now - 60_000).run();
  const recipients = await db.prepare(`SELECT u.id AS userId,u.verified_email AS email,
    (SELECT CASE WHEN count(*)=1 THEN max(a.subject) END FROM aeris_identities a WHERE a.user_id=u.id AND a.issuer=?) AS aerisSubject
    FROM ds_access_roles r JOIN users u ON u.id=r.user_id WHERE ${activeOperator} ORDER BY u.id`).bind(issuer).all<Operator>();
  const notices = await db.prepare(`SELECT e.order_id AS orderId,o.provider,o.amount_micros/10000 AS paidFen,f.gift_minor_units AS giftFen
    FROM ds_recharge_review_events e JOIN ds_recharge_order_flow f ON f.order_id=e.order_id
    JOIN ds_wallet_orders o ON o.id=e.order_id WHERE ${pendingReview}
    AND EXISTS (SELECT 1 FROM ds_access_roles r JOIN users u ON u.id=r.user_id WHERE ${activeOperator}
      AND ((?1=1 AND u.email_verified_at IS NOT NULL AND lower(u.verified_email) IN (SELECT value FROM json_each(?2))
        AND NOT EXISTS (SELECT 1 FROM ds_recharge_review_deliveries d WHERE d.order_id=e.order_id AND d.operator_id=u.id
          AND d.channel='email' AND (d.state<>'retry' OR d.retry_at>?4)))
      OR (?3<>'' AND (SELECT count(*) FROM aeris_identities a WHERE a.user_id=u.id AND a.issuer=?3)=1
        AND NOT EXISTS (SELECT 1 FROM ds_recharge_review_deliveries d WHERE d.order_id=e.order_id AND d.operator_id=u.id
          AND d.channel='aeris' AND (d.state<>'retry' OR d.retry_at>?4)))))
    ORDER BY e.created_at LIMIT 8`).bind(Number(Boolean(mail)), JSON.stringify([...allowlist]), aeris ? issuer : "", now).all<ReviewNotice>();
  for (const notice of notices.results) {
    for (const operator of recipients.results) {
      const email = normalizeEmail(operator.email);
      if (mail && email && allowlist.has(email)) {
        await dispatchReviewNotice(db, notice, operator, "email", email, issuer, () =>
          sendReviewNotice(mail, rechargeReviewEmailEndpoint, { email, ...notice }), now);
      }
      if (aeris && operator.aerisSubject) {
        await dispatchReviewNotice(db, notice, operator, "aeris", operator.aerisSubject, issuer, () =>
          sendReviewNotice(aeris, rechargeReviewAerisEndpoint + (stage === "synthetic" ? "/synthetic" : ""), { eventId: "ds-recharge-review:" + notice.orderId,
            recipient: { issuer, subject: operator.aerisSubject }, reviewPath, ...notice }), now);
      }
    }
  }
}
