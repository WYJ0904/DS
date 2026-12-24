import { rechargeEvidenceMaxBytes, type RechargeMode, type TestReceivingRecord } from "../contracts/ds-recharge";
import type { CollectionProvider } from "../contracts/billing";
import type { EligibilityActor } from "../ds-eligibility/store";
import { boundedBuffer } from "../ds-files/deepseek";
import { validHistoricalImage } from "../ds-history-import/image-validation";
import { apiHeaders, readJsonObject } from "../http";
import type { ReceivingAccountCredit } from "../ds-wallet/orders";
import { findOrder, matchesReceivingEvidence, type PaymentEvidence } from "./store";

const imageFormats = { "image/png": "png", "image/jpeg": "jpeg" } as const;
type ImageMime = keyof typeof imageFormats;
const imageMime = (value: string | undefined): value is ImageMime => value === "image/png" || value === "image/jpeg";
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const hexDigest = async (value: BufferSource) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", value))].map(byte => byte.toString(16).padStart(2, "0")).join("");
const receivingObjectKey = (provider: CollectionProvider, transactionDigest: string) =>
  "recharge/collection/receiving/" + provider + "/" + transactionDigest + ".json";

export type PersonalStatement = { minorUnits: number; receivedAt: number; paymentMemo: string | null };

export function qrObjectKey(mode: RechargeMode, provider: CollectionProvider, minorUnits: number) {
  return "recharge/" + mode + "/qr/" + (provider === "wechat_pay" ? "wechat" : "alipay/" + minorUnits);
}

export async function paymentObject(bucket: R2Bucket, key: string) {
  const object = await bucket.get(key);
  const contentType = object?.httpMetadata?.contentType;
  if (!object || !imageMime(contentType) || object.size <= 0 || object.size > rechargeEvidenceMaxBytes) return null;
  return new Response(object.body, { headers: { ...apiHeaders, "Content-Type": contentType,
    "Content-Security-Policy": "default-src 'none'; sandbox", "Cross-Origin-Resource-Policy": "same-origin" } });
}

export async function readPaymentUpload(request: Request) {
  const contentType = request.headers.get("Content-Type");
  if (!contentType?.toLowerCase().startsWith("multipart/form-data;")) return null;
  const payload = await boundedBuffer(request.body, rechargeEvidenceMaxBytes + 4096);
  let form: FormData;
  try {
    form = await new Response(payload, { headers: { "Content-Type": contentType } }).formData();
  } catch {
    return null;
  }
  const screenshot = form.get("evidence");
  const orderId = form.get("orderId"), transactionReference = form.get("transactionReference"), rawPaidAt = form.get("paidAt");
  if ([...form.keys()].length !== 4 || !(screenshot instanceof File) || screenshot.size > rechargeEvidenceMaxBytes
    || !imageMime(screenshot.type) || typeof rawPaidAt !== "string" || !/^[0-9]{1,16}$/u.test(rawPaidAt)) return null;
  const bytes = new Uint8Array(await screenshot.arrayBuffer());
  if (!validHistoricalImage(imageFormats[screenshot.type], bytes.length, bytes, bytes.subarray(-12))) return null;
  return { body: { action: "submit_payment", orderId, transactionReference, paidAt: Number(rawPaidAt) },
    bytes, mime: screenshot.type };
}

export async function storePaymentUpload(bucket: R2Bucket, mode: RechargeMode, orderId: string,
  upload: NonNullable<Awaited<ReturnType<typeof readPaymentUpload>>>): Promise<PaymentEvidence> {
  const key = "recharge/" + mode + "/evidence/" + orderId + "/" + crypto.randomUUID();
  const sha256 = await hexDigest(upload.bytes);
  await bucket.put(key, upload.bytes, { httpMetadata: { contentType: upload.mime }, sha256 });
  return { key, sha256 };
}

export async function readCollectionCredit(db: D1Database, actor: EligibilityActor, bucket: R2Bucket,
  receiverDigest: string | undefined, provider: CollectionProvider, transactionReference: string): Promise<ReceivingAccountCredit | null> {
  if (!isDigest(receiverDigest)) return null;
  const transactionDigest = await hexDigest(new TextEncoder().encode(transactionReference));
  const object = await bucket.get(receivingObjectKey(provider, transactionDigest));
  if (!object || object.size > 4096) return null;
  let record: Record<string, unknown>;
  try {
    record = await readJsonObject(new Response(object.body, { headers: { "Content-Type": "application/json" } }), 4096);
  } catch {
    return null;
  }
  if (record.source !== "receiving_account_statement" || record.direction !== "credit" || record.state !== "settled"
    || record.provider !== provider || record.transactionReference !== transactionReference
    || record.receivingAccountDigest !== receiverDigest || !isDigest(record.verificationDigest)
    || typeof record.matchedOrderId !== "string" || typeof record.minorUnits !== "number"
    || !Number.isSafeInteger(record.minorUnits) || typeof record.receivedAt !== "string") return null;
  const order = await findOrder(db, actor, record.matchedOrderId, true);
  if (!order || !matchesReceivingEvidence(order, { provider, minorUnits: record.minorUnits, transactionReference,
    paymentMemo: record.paymentMemo, receivedAt: Date.parse(record.receivedAt) })) return null;
  return { source: "receiving_account_statement", direction: "credit", state: "settled", provider,
    transactionReference, matchedOrderId: record.matchedOrderId, receivedAt: record.receivedAt,
    receivedAmount: { currency: "CNY", minorUnits: record.minorUnits }, receivingAccountDigest: receiverDigest,
    verificationDigest: record.verificationDigest };
}

// Only the finance review route can attest a settled credit observed in the receiving account's own statement.
export async function attestPersonalCollectionCredit(db: D1Database, actor: EligibilityActor, bucket: R2Bucket,
  receivingAccountDigest: string | undefined, provider: CollectionProvider, transactionReference: string, orderId: string,
  statement: PersonalStatement): Promise<ReceivingAccountCredit | null> {
  if (!isDigest(receivingAccountDigest) || provider === "alipay" && statement.paymentMemo !== null) return null;
  const order = await findOrder(db, actor, orderId, true);
  if (!order || !matchesReceivingEvidence(order, { ...statement, provider, transactionReference })
    || order.paymentReference !== null && order.paymentReference !== transactionReference
    || Math.floor(statement.receivedAt / 1000) < Math.floor(order.createdAt / 1000)) return null;

  const encoder = new TextEncoder();
  const transactionDigest = await hexDigest(encoder.encode(transactionReference));
  // A manual statement cannot override an independently imported record for this transaction.
  if (await bucket.head(receivingObjectKey(provider, transactionDigest))) {
    return readCollectionCredit(db, actor, bucket, receivingAccountDigest, provider, transactionReference);
  }

  const receivedAt = new Date(statement.receivedAt).toISOString();
  const evidence = JSON.stringify({ source: "reviewer_attested_personal_statement", direction: "credit", state: "settled",
    provider, receivingAccountDigest, transactionDigest, matchedOrderId: orderId, reviewerId: actor.userId,
    receivedAt, currency: "CNY", minorUnits: statement.minorUnits, paymentMemo: statement.paymentMemo });
  const bytes = encoder.encode(evidence);
  const verificationDigest = await hexDigest(bytes);
  const key = "recharge/collection/manual-receiving/" + verificationDigest + ".json";
  // The immutable observation is distinct from the original statement import. The atomic ledger review references its digest.
  const stored = await bucket.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" }, sha256: verificationDigest,
    httpMetadata: { contentType: "application/json" } });
  if (!stored) {
    const existing = await bucket.get(key);
    if (!existing || existing.size !== bytes.length || await existing.text() !== evidence) return null;
  }
  return { source: "receiving_account_statement", direction: "credit", state: "settled", provider, transactionReference,
    matchedOrderId: orderId, receivedAt, receivedAmount: { currency: "CNY", minorUnits: statement.minorUnits },
    receivingAccountDigest, verificationDigest };
}

export function publicCollectionCredit(credit: ReceivingAccountCredit | null): TestReceivingRecord | null {
  if (!credit) return null;
  const receivedAt = Date.parse(credit.receivedAt);
  return Number.isSafeInteger(receivedAt) ? { provider: credit.provider, transactionReference: credit.transactionReference,
    matchedOrderId: credit.matchedOrderId, minorUnits: credit.receivedAmount.minorUnits, receivedAt } : null;
}
