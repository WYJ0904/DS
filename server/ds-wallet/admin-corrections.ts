import { adminArgs } from "../ds-admin/actor";
import type { EligibilityActor } from "../ds-eligibility/store";
import { apiJson, readJsonObject } from "../http";
import { walletAdjustmentActor, walletFinancialStepUp } from "./authority";
import { postWalletCorrection } from "./ledger";
import { fundedEvidenceDigest } from "./store";

const identifier = (value: unknown, maximum: number): value is string => typeof value === "string"
  && value.length > 0 && value.length <= maximum && /^[A-Za-z0-9._:/-]+$/u.test(value);
const error = (code: string, status: number) => apiJson({ error: code }, status);
const invalid = () => error("INVALID_REQUEST", 400);

export async function correctWalletUsage(request: Request, db: D1Database, actor: EligibilityActor, ownerId: string) {
  const input = await readJsonObject(request, 2048).catch(() => null);
  if (!input) return invalid();
  const { kind, sourcePostingId, operationId, caseReference, reason, amountMicros } = input;
  if ((kind !== "refund" && kind !== "reversal") || Object.keys(input).length !== (kind === "refund" ? 6 : 5)
    || !identifier(sourcePostingId, 256) || !identifier(caseReference, 128)
    || typeof operationId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(operationId)) return invalid();
  const decision = kind === "refund"
    ? (reason === "incorrect_debit" || reason === "duplicate_debit")
      && typeof amountMicros === "string" && /^[1-9][0-9]{0,15}$/u.test(amountMicros) ? { kind, reason, amountMicros } as const : null
    : reason === "correction_error" && !Object.hasOwn(input, "amountMicros") ? { kind, reason } as const : null;
  if (!decision) return invalid();

  const recent = await db.prepare(`SELECT ${walletFinancialStepUp} AS recent WHERE ${walletAdjustmentActor}`)
    .bind(...adminArgs(actor)).first<number>("recent");
  if (recent === null) return error("WALLET_ADJUSTMENT_DENIED", 403);
  if (recent !== 1) return error("RECENT_AUTHENTICATION_REQUIRED", 403);

  // The finance operator supplies the reviewed case reference. The server binds it
  // to the immutable DS usage/refund posting and prevents reusing the case.
  const businessRef = "wallet-usage-case:" + caseReference;
  const evidenceDigest = await fundedEvidenceDigest([businessRef, ownerId, sourcePostingId, decision]);
  const result = await postWalletCorrection(db, actor, { ...decision, ownerId, sourcePostingId,
    operationKey: "wallet-usage:" + operationId, businessRef, evidenceDigest }, "usage_only");
  switch (result.status) {
    case "posted": return apiJson(result);
    case "invalid": return invalid();
    case "denied_or_conflicting": return error("WALLET_ADJUSTMENT_DENIED", 403);
    case "insufficient_balance": return error("WALLET_BALANCE_INSUFFICIENT", 409);
    default: return error("WALLET_ADJUSTMENT_CONFLICT", 409);
  }
}
