import { rechargeBonusFen, rechargeFixedPresets } from "../contracts/ds-recharge";
import { adminArgs, type AdminActor } from "../ds-admin/actor";
import { uuidPattern } from "../ds-history/store";
import { apiJson, readJsonObject } from "../http";
import { walletAdjustmentActor, walletFinanceTarget, walletFinancialStepUp } from "./authority";
import { fundedEvidenceDigest } from "./store";

const paidMicros = rechargeFixedPresets[rechargeFixedPresets.length - 1] * 10_000;
const giftMicros = rechargeBonusFen * 10_000;
const eligible = `${walletAdjustmentActor} AND ${walletFinanceTarget("?4")}
  AND EXISTS (SELECT 1 FROM ds_wallet_owners WHERE user_id=?4 AND owner_id=?4)
  AND NOT EXISTS (SELECT 1 FROM ds_wallet_owners WHERE owner_id=?4 AND user_id<>?4)
  AND NOT EXISTS (SELECT 1 FROM ds_wallet_funding_receipts WHERE user_id=?4)`;

export async function testCreditAvailable(db: D1Database, actor: AdminActor, ownerId: string) {
  return await db.prepare(`SELECT 1 WHERE ${eligible}
    AND NOT EXISTS (SELECT 1 FROM ds_wallet_test_credits WHERE owner_id=?4)`)
    .bind(...adminArgs(actor), ownerId).first() !== null;
}

export async function grantWalletTestCredit(request: Request, db: D1Database, actor: AdminActor, ownerId: string) {
  const input = await readJsonObject(request, 256).catch(() => null);
  const operationId = input?.operationId;
  if (!input || Object.keys(input).length !== 1 || typeof operationId !== "string" || !uuidPattern.test(operationId)) {
    return apiJson({ error: "INVALID_REQUEST" }, 400);
  }
  const context = [...adminArgs(actor), ownerId] as const;
  const recent = await db.prepare(`SELECT ${walletFinancialStepUp} AS recent WHERE ${eligible}`)
    .bind(...context).first<number>("recent");
  if (recent === null) return apiJson({ error: "WALLET_TEST_CREDIT_DENIED" }, 403);
  if (recent !== 1) return apiJson({ error: "RECENT_AUTHENTICATION_REQUIRED" }, 403);
  const args = [...context, operationId] as const;
  const evidence = await Promise.all(["paid", "gift"].map(source =>
    fundedEvidenceDigest(["task38-wallet-test", ownerId, actor.userId, operationId, source])));
  const authorized = `owner_id=?4 AND operation_id=?5 AND operator_id=?3 AND ${eligible} AND ${walletFinancialStepUp}`;
  const [, , receipt] = await db.batch([
    db.prepare(`INSERT INTO ds_wallet_test_credits(owner_id,operation_id,operator_id,paid_micros,gift_micros,created_at)
      SELECT ?4,?5,?3,?6,?7,CAST(round(unixepoch('subsec')*1000) AS INTEGER)
      WHERE ${eligible} AND ${walletFinancialStepUp}
        AND NOT EXISTS (SELECT 1 FROM ds_wallet_test_credits WHERE operation_id=?5 AND owner_id<>?4)
      ON CONFLICT(owner_id) DO NOTHING`).bind(...args, paidMicros, giftMicros),
    db.prepare(`WITH parts(source) AS (VALUES('paid'),('gift'))
      INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
        evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros)
      SELECT 'test-credit:'||operation_id||':'||source,owner_id,'adjustment','wallet_adjustments','prepaid_liability',
        CASE source WHEN 'paid' THEN paid_micros ELSE gift_micros END,
        CASE source WHEN 'paid' THEN ?6 ELSE ?7 END,created_at,
        'test-credit:'||operation_id||':'||source,'test-credit:'||operation_id||':'||source,operator_id,
        'DS Task 38 controlled test funds',CASE source WHEN 'gift' THEN gift_micros ELSE 0 END
      FROM ds_wallet_test_credits CROSS JOIN parts WHERE ${authorized}
        AND NOT EXISTS (SELECT 1 FROM ds_wallet_postings p WHERE p.id='test-credit:'||operation_id||':'||source)`)
      .bind(...args, ...evidence),
    db.prepare(`SELECT operation_id AS operationId,CAST(paid_micros AS TEXT) AS paidMicros,CAST(gift_micros AS TEXT) AS giftMicros
      FROM ds_wallet_test_credits WHERE ${authorized} AND
        (SELECT count(*) FROM ds_wallet_postings WHERE id IN ('test-credit:'||operation_id||':paid','test-credit:'||operation_id||':gift'))=2`)
      .bind(...args),
  ]);
  return receipt.results[0] ? apiJson(receipt.results[0]) : apiJson({ error: "WALLET_TEST_CREDIT_CONFLICT" }, 409);
}
