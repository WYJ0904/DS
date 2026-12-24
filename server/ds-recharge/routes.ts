import { bonusQuote } from "./bonus";
import { commercialAdmissionEnabled, type AuthEnvironment } from "../auth/native-aeris";
import { rechargeFixedPresets, rechargeProviders, type RechargeMode } from "../contracts/ds-recharge";
import type { CollectionProvider } from "../contracts/billing";
import { adminArgs, adminContext, adminRequestAllowed, requireAdmin } from "../ds-admin/actor";
import { GenerationError } from "../ds-chat/providers";
import { requireHistoryActor } from "../ds-history/auth";
import { walletFinanceActor, walletFinancialStepUp } from "../ds-wallet/authority";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { dispatchRechargeReviewNotices, type RechargeNotificationEnvironment } from "./notifications";
import { attestPersonalCollectionCredit, paymentObject, publicCollectionCredit, qrObjectKey, readCollectionCredit, readPaymentUpload,
  storePaymentUpload, type PersonalStatement } from "./objects";
import {
  actionFields, createRecharge, currencyAmount, findOrder, hasRechargeAuthority, isProvider, orderKey, parseOrderQuery,
  readRechargePage, readTestReceivingCredit, reviewRecharge, saveRechargeChannel, updateOwnRecharge, visibleTestReceipt,
} from "./store";

export type RechargeEnvironment = AuthEnvironment & RechargeNotificationEnvironment & {
  DS_TASK29_RECHARGE_TEST?: string;
  DS_TASK29_RECHARGE_CANDIDATE?: string;
  DS_RECHARGE_COLLECTION_ENABLED?: string;
  DS_RECHARGE_PERSONAL_STATEMENT_ENABLED?: string;
  DS_RECHARGE_WECHAT_ENABLED?: string;
  DS_RECHARGE_ALIPAY_ENABLED?: string;
  DS_RECHARGE_WECHAT_RECEIVER_SHA256?: string;
  DS_RECHARGE_ALIPAY_RECEIVER_SHA256?: string;
  DS_CHAT_FILE_STAGING?: R2Bucket;
};
const error = (code: string, status: number) => apiJson({ error: code }, status);
const invalid = () => error("INVALID_REQUEST", 400);
const unavailable = () => error("NOT_FOUND", 404);

function personalStatement(body: Record<string, unknown>): PersonalStatement | null {
  const { statementAmountFen, statementReceivedAt, statementPaymentMemo } = body;
  if (!actionFields(body, ["orderId", "transactionReference", "confirmPersonalStatement", "statementAmountFen",
    "statementReceivedAt", "statementPaymentMemo"]) || body.confirmPersonalStatement !== true
    || !currencyAmount(statementAmountFen) || typeof statementReceivedAt !== "number"
    || !Number.isSafeInteger(statementReceivedAt) || statementReceivedAt <= 0 || statementReceivedAt > Date.now()
    || statementPaymentMemo !== null && !(typeof statementPaymentMemo === "string" && /^\d{6}$/u.test(statementPaymentMemo))) return null;
  return { minorUnits: statementAmountFen, receivedAt: statementReceivedAt, paymentMemo: statementPaymentMemo };
}

function rechargeMode(env: RechargeEnvironment, hostname: string, hasVerifiedChannel: boolean): RechargeMode | null {
  if ((env.DS_ENV === "local" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname)) || env.DS_ENV === "preview") {
    if (env.DS_TASK29_RECHARGE_CANDIDATE === "true" && env.DS_CHAT_FILE_STAGING) return "synthetic";
    if (env.DS_ENV === "local" && env.DS_TASK29_RECHARGE_TEST === "true") return "legacy";
  }
  if (env.DS_ENV === "production" && env.DS_RECHARGE_COLLECTION_ENABLED === "true"
    && env.DS_CHAT_FILE_STAGING && hasVerifiedChannel) return "collection";
  return null;
}

function orderReply(order: Awaited<ReturnType<typeof reviewRecharge>> | Awaited<ReturnType<typeof updateOwnRecharge>>) {
  if (order === "invalid") return invalid();
  if (order === "not_found") return error("RECHARGE_ORDER_NOT_FOUND", 404);
  if (order === "review_held") return error("RECHARGE_ORDER_REVIEW_HELD", 403);
  if (order === "unverified") return error("RECHARGE_RECEIPT_UNVERIFIED", 409);
  if (order === "conflict") return error("RECHARGE_CONFLICT", 409);
  return apiJson({ order });
}

export async function rechargeRoute(request: Request, env: RechargeEnvironment, staff: boolean,
  waitUntil?: (work: Promise<unknown>) => void) {
  const url = new URL(request.url);
  const receiverByProvider = {
    wechat_pay: env.DS_RECHARGE_WECHAT_RECEIVER_SHA256,
    alipay: env.DS_RECHARGE_ALIPAY_RECEIVER_SHA256,
  };
  const verifiedProviders = rechargeProviders.filter(provider => /^[0-9a-f]{64}$/u.test(receiverByProvider[provider] ?? ""));
  const mode = rechargeMode(env, url.hostname, verifiedProviders.length > 0);
  if (!mode) return unavailable();
  const enabledProviders: readonly CollectionProvider[] = mode === "collection"
    ? verifiedProviders.filter(provider => {
      const setting = provider === "wechat_pay" ? env.DS_RECHARGE_WECHAT_ENABLED : env.DS_RECHARGE_ALIPAY_ENABLED;
      return setting === undefined || setting === "true";
    }) : rechargeProviders;
  const personalStatementEnabled = mode === "collection" && env.DS_RECHARGE_PERSONAL_STATEMENT_ENABLED === "true";
  const bucket = env.DS_CHAT_FILE_STAGING;
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");

  try {
    if (staff && !await adminRequestAllowed(request)) return error("CSRF_REJECTED", 403);
    const auth = staff ? await requireAdmin(request, env) : await requireHistoryActor(request, env);
    if (auth instanceof Response) return auth;
    const { db, actor } = auth;
    if (!staff && mode === "collection" && commercialAdmissionEnabled(env)
      && await db.prepare("SELECT 1 FROM ds_wallet_test_credits WHERE owner_id=?").bind(actor.userId).first()) {
      return error("WALLET_TEST_ACCOUNT", 403);
    }
    if (staff) {
      if (request.headers.get("X-DS-Admin-Context") !== await adminContext(actor)) return error("ACCOUNT_CONTEXT_CHANGED", 409);
      if (!await hasRechargeAuthority(db, actor)) return error("BILLING_RECONCILE_REQUIRED", 403);
    }
    const notifyReviewers = () => {
      if (mode !== "legacy" && waitUntil && env.DS_RECHARGE_NOTIFICATIONS_ENABLED === "true") {
        waitUntil(dispatchRechargeReviewNotices(db, env, mode).catch(() => console.error("RECHARGE_NOTICE_DISPATCH_FAILED")));
      }
    };
    const receivingReader = mode === "collection" && bucket
      ? (provider: CollectionProvider, reference: string) => readCollectionCredit(db, actor, bucket,
        receiverByProvider[provider], provider, reference)
      : mode === "synthetic" ? (provider: "wechat_pay" | "alipay", reference: string) =>
        readTestReceivingCredit(db, actor, provider, reference, true) : undefined;

    if (request.method === "GET") {
      if (!staff && !await bodyIsEmpty(request)) return invalid();
      const query = url.searchParams;
      if (mode !== "legacy" && bucket && query.has("image")) {
        const orderId = query.get("orderId"), image = query.get("image");
        if (query.size !== 2 || !orderKey(orderId) || !(image === "payment_evidence" || image === "qr" && !staff)) return invalid();
        const objectKey = async () => {
          const order = await findOrder(db, actor, orderId, staff);
          if (order?.fixedContract !== 1) return null;
          if (image === "qr") return order.status === "pending_payment" && order.paymentEligible === 1
            && enabledProviders.includes(order.provider)
            ? qrObjectKey(mode, order.provider, order.minorUnits) : null;
          const key = order.paymentEvidenceKey;
          return key?.startsWith("recharge/" + mode + "/evidence/" + orderId + "/") ? key : null;
        };
        const key = await objectKey();
        const result = key && await paymentObject(bucket, key);
        if (result && await objectKey() === key) return result;
        if (result) await result.body?.cancel();
        return unavailable();
      }
      if (staff && mode === "legacy" && query.has("receiptRef")) {
        const provider = query.get("provider"), reference = query.get("receiptRef");
        if (query.size !== 2 || !isProvider(provider) || !orderKey(reference)) return invalid();
        return apiJson({ receipt: await visibleTestReceipt(db, actor, provider, reference) });
      }
      const filters = parseOrderQuery(query, staff);
      if (!filters) return invalid();
      const page = await readRechargePage(db, actor, filters, staff, mode, enabledProviders);
      if (!staff && mode !== "legacy" && page.channels.some(c => c.enabled)) {
        // A failed eligibility check must not hide order history or other recharge tiers.
        const offer = await bonusQuote(db, env, actor).catch(() => null);
        return apiJson({ ...page, bonusFen: offer ? offer.micros / 10_000 : null });
      }
      if (staff) notifyReviewers();
      return apiJson(staff && personalStatementEnabled ? { ...page, personalStatementProviders: verifiedProviders } : page);
    }
    if (url.search) return invalid();
    if (!staff && mode !== "legacy" && bucket && request.headers.get("Content-Type")?.toLowerCase().startsWith("multipart/form-data;")) {
      const upload = await readPaymentUpload(request);
      if (!upload || !orderKey(upload.body.orderId) || !orderKey(upload.body.transactionReference)
        || !Number.isSafeInteger(upload.body.paidAt) || upload.body.paidAt > Date.now()) return invalid();
      const orderId = upload.body.orderId;
      const original = await findOrder(db, actor, orderId, false);
      if (original?.fixedContract !== 1) return error("RECHARGE_ORDER_NOT_FOUND", 404);
      const evidence = await storePaymentUpload(bucket, mode, orderId, upload);
      try {
        const reply = orderReply(await updateOwnRecharge(db, actor, orderId, upload.body, evidence));
        if (reply.ok) notifyReviewers();
        return reply;
      } finally {
        // Preserve the winning upload on a retry or a concurrent claim.
        // If D1 is unavailable, leave reconciliation to the private-object maintenance process.
        const currentKey = await db.prepare("SELECT payment_evidence_key FROM ds_recharge_order_flow WHERE order_id=?")
          .bind(orderId).first<string>("payment_evidence_key").catch(() => undefined);
        if (currentKey !== undefined && currentKey !== evidence.key) await bucket.delete(evidence.key).catch(() => undefined);
      }
    }
    let body;
    try {
      body = await readJsonObject(request, 4096);
    } catch {
      return invalid();
    }
    if (!staff && body.action === "create") {
      try {
        if (mode !== "legacy" && bucket) {
          if (!isProvider(body.provider) || !currencyAmount(body.minorUnits)
            || !rechargeFixedPresets.some(value => value === body.minorUnits)) return invalid();
          if (!enabledProviders.includes(body.provider)
            || !await bucket.head(qrObjectKey(mode, body.provider, body.minorUnits))) return error("RECHARGE_CHANNEL_UNAVAILABLE", 409);
        }
        const order = await createRecharge(db, actor, body, mode, env);
        if (order === "invalid") return invalid();
        return order ? apiJson({ order }) : error("RECHARGE_CONFLICT", 409);
      } catch (cause) {
        if (String(cause).includes("DS_RECHARGE_CHANNEL_UNAVAILABLE")) return error("RECHARGE_CHANNEL_UNAVAILABLE", 409);
        throw cause;
      }
    }
    if (staff && body.action === "save_channel" && mode === "legacy") {
      if (!actionFields(body, ["channel"])) return invalid();
      const channel = await saveRechargeChannel(db, actor, body.channel);
      if (channel === "invalid") return invalid();
      return channel === "conflict" ? error("BILLING_RECONCILE_REQUIRED", 403) : apiJson({ channel });
    }
    if (staff && mode !== "legacy" && body.action === "lookup_receipt") {
      if (!actionFields(body, ["provider", "transactionReference"]) || !isProvider(body.provider)
        || !orderKey(body.transactionReference)) return invalid();
      const receipt = receivingReader ? publicCollectionCredit(await receivingReader(body.provider, body.transactionReference))
        : await visibleTestReceipt(db, actor, body.provider, body.transactionReference);
      return apiJson({ receipt });
    }
    if (!orderKey(body.orderId) || !staff && mode !== "legacy" && body.action === "submit_payment") return invalid();
    if (!staff) {
      const reply = orderReply(await updateOwnRecharge(db, actor, body.orderId, body));
      if (reply.ok && body.action === "report_matching_code") notifyReviewers();
      return reply;
    }
    if (mode !== "legacy") {
      const recent = await db.prepare(`SELECT ${walletFinancialStepUp} AS recent WHERE ${walletFinanceActor}`)
        .bind(...adminArgs(actor)).first<number>("recent");
      if (recent === null) return error("BILLING_RECONCILE_REQUIRED", 403);
      if (recent !== 1) return error("RECENT_AUTHENTICATION_REQUIRED", 403);
    }
    if (body.action === "confirm" && Object.hasOwn(body, "confirmPersonalStatement")) {
      if (!personalStatementEnabled || !bucket) return unavailable();
      const statement = personalStatement(body);
      if (!statement || !orderKey(body.transactionReference)) return invalid();
      const { orderId, transactionReference } = body;
      return orderReply(await reviewRecharge(db, actor, orderId, { action: "confirm", orderId, transactionReference },
        (provider, reference) => attestPersonalCollectionCredit(db, actor, bucket, receiverByProvider[provider],
          provider, reference, orderId, statement), walletFinancialStepUp));
    }
    return orderReply(await reviewRecharge(db, actor, body.orderId, body, receivingReader, walletFinancialStepUp));
  } catch (cause) {
    if (cause instanceof GenerationError) return error(cause.code, cause.status);
    if (String(cause).includes("DS_RECHARGE_REVIEW_CONFLICT")) return error("RECHARGE_CONFLICT", 409);
    console.error("RECHARGE_UNAVAILABLE", staff ? "admin" : "account", request.method);
    return error("RECHARGE_UNAVAILABLE", 503);
  }
}
