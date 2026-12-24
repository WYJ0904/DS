import { adminArgs } from "../ds-admin/actor";
import type { EligibilityActor } from "../ds-eligibility/store";
import { apiJson, readJsonObject } from "../http";
import { walletFinanceActor, walletFinanceTarget, walletFinancialStepUp } from "./authority";
import { fundedEvidenceDigest } from "./store";

const identifier = (value: unknown, maximum: number): value is string => typeof value === "string"
  && value.length > 0 && value.length <= maximum && /^[A-Za-z0-9._:/-]+$/u.test(value);
const error = (code: string, status: number) => apiJson({ error: code }, status);

export async function reconcileFailedWalletCall(request: Request, db: D1Database, actor: EligibilityActor, ownerId: string) {
  const input = await readJsonObject(request, 2048).catch(() => null);
  if (!input) return error("INVALID_REQUEST", 400);
  const { holdId, callId, operationId, resolution, caseReference, supplierEvidenceSha256 } = input;
  if (!identifier(holdId, 256) || !identifier(callId, 256) || !identifier(caseReference, 128)
    || typeof operationId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(operationId)
    || !(resolution === "supplier_no_charge" && Object.keys(input).length === 6
      && typeof supplierEvidenceSha256 === "string" && /^[0-9a-f]{64}$/u.test(supplierEvidenceSha256)
      && supplierEvidenceSha256 !== "0".repeat(64)
      || resolution === "customer_waiver" && Object.keys(input).length === 5 && !Object.hasOwn(input, "supplierEvidenceSha256"))) {
    return error("INVALID_REQUEST", 400);
  }

  const scope = [...adminArgs(actor), ownerId] as const;
  const authority = walletFinanceActor + " AND " + walletFinanceTarget("?4");
  const recent = await db.prepare("SELECT " + walletFinancialStepUp + " AS recent WHERE " + authority)
    .bind(...scope).first<number>("recent");
  if (recent === null) return error("WALLET_RECONCILIATION_DENIED", 403);
  if (recent !== 1) return error("RECENT_AUTHENTICATION_REQUIRED", 403);

  const vendorEvidence = resolution === "supplier_no_charge" ? supplierEvidenceSha256 as string : null;
  const hash = await fundedEvidenceDigest(["failed_wallet_call_v1", actor.userId, ownerId,
    holdId, callId, operationId, resolution, caseReference, vendorEvidence]);
  const args = [...scope, holdId, callId, operationId, resolution, caseReference, vendorEvidence, hash] as const;
  const [_, receipt] = await db.batch<{ holdId: string; callId: string; resolution: typeof resolution;
    releasedMicros: string; evidenceDigest: string; decidedAt: number }>([
    db.prepare("INSERT INTO ds_wallet_failed_call_decisions "
      + "(owner_id,hold_id,call_id,operation_id,resolution,case_reference,supplier_evidence_sha256,evidence_digest,operator_id) "
      + "SELECT ?4,?5,?6,?7,?8,?9,?10,?11,?3 FROM ds_wallet_failed_call_candidates q "
      + "WHERE q.owner_id=?4 AND q.hold_id=?5 AND q.call_id=?6 AND (?8='supplier_no_charge' OR q.can_waive=1) "
      + "AND NOT EXISTS (SELECT 1 FROM ds_wallet_failed_call_decisions WHERE hold_id=?5 OR call_id=?6 OR operation_id=?7) "
      + "AND " + authority + " AND " + walletFinancialStepUp).bind(...args),
    db.prepare("SELECT d.hold_id AS holdId,d.call_id AS callId,d.resolution,"
      + " CAST(h.maximum_micros AS TEXT) AS releasedMicros,d.evidence_digest AS evidenceDigest,d.decided_at AS decidedAt "
      + "FROM ds_wallet_failed_call_decisions d JOIN ds_wallet_holds h ON h.id=d.hold_id "
      + "WHERE d.owner_id=?4 AND d.hold_id=?5 AND d.call_id=?6 AND d.operation_id=?7 AND d.resolution=?8 "
      + "AND d.case_reference=?9 AND d.supplier_evidence_sha256 IS ?10 AND d.evidence_digest=?11 AND d.operator_id=?3 "
      + "AND h.evidence_digest=d.evidence_digest AND ((d.resolution='supplier_no_charge' AND h.state='released') "
      + "OR (d.resolution='customer_waiver' AND h.state='settled')) AND " + authority + " AND " + walletFinancialStepUp)
      .bind(...args),
  ]);
  return receipt.results[0] ? apiJson({ status: "released", ...receipt.results[0] }) : error("WALLET_RECONCILIATION_CONFLICT", 409);
}
