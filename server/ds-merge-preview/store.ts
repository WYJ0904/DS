import { activeDsActor } from "../auth/store";
import { createToken, unixTime } from "../auth/tokens";
import type { MergePreviewPlan } from "../contracts/ds-merge-preview";
import type { OwnershipActor } from "../ds-ownership/store";

export const statementVersion = "ds_merge_preview_v1";
export const statement = "我确认这份预览中的保留账户、来源账户及配置选择。此确认书仅记录预览，账户、历史记录、权益、权限和资金继续保留在原账户。正式合户需要后续独立审批与验证。";
export const maxSources = 16;
const open = "'DRAFT','ACKNOWLEDGED','CONFIRMED'";
const limit = 8;
const planWindowSeconds = 600;
const owner = "session_digest=?1 AND user_id=?3 AND actor_grant=?4 AND issuer=?5 AND actor_subject=?6";
const ownerArgs = (actor: OwnershipActor, now = unixTime()) =>
  [actor.tokenDigest, now, actor.userId, actor.grantId, actor.issuer, actor.subject] as const;
const selection = `id, state, expires_at AS expiresAt, snapshot_version AS snapshotVersion, privilege_block AS privilegeBlock,
  source_keys AS sourceKeys, proof_refs AS proofRefs, keep_key AS keepAccountKey, config_key AS configAccountKey,
  statement_version AS statementVersion`;

function proofGuard(refs: string) {
  return `(
    SELECT count(*) FROM ds_ownership_proofs p
    WHERE p.id IN (SELECT value FROM json_each(${refs}))
      AND p.session_digest=?1 AND p.user_id=?3 AND p.actor_grant=?4 AND p.issuer=?5 AND p.actor_subject=?6
      AND p.purpose='ds_account_ownership_v1'
      AND p.expires_at>?2 AND p.revoked_at IS NULL AND p.consumed_at IS NULL
  )=json_array_length(${refs})`;
}

export interface PlanChoice {
  sourceAccountKeys: string[];
  keepAccountKey: string;
  configAccountKey: string;
}

export interface PlanEvidence extends PlanChoice {
  proofRefs: string[];
  snapshotVersion: string;
  privilegeBlock: boolean;
  expiresAt: number;
  risks: string[];
}

export interface PlanRow {
  id: string;
  state: MergePreviewPlan["state"];
  expiresAt: number;
  snapshotVersion: string;
  statementVersion: string;
  sourceKeys: string;
  proofRefs: string;
  keepAccountKey: string;
  configAccountKey: string;
  privilegeBlock: 0 | 1;
}

export function planChoice(row: PlanRow): PlanChoice {
  return { sourceAccountKeys: JSON.parse(row.sourceKeys) as string[], keepAccountKey: row.keepAccountKey, configAccountKey: row.configAccountKey };
}

export async function readPlan(db: D1Database, actor: OwnershipActor, id: string | null = null) {
  return db.prepare(`SELECT ${selection} FROM ds_merge_preview_plans WHERE ${owner} AND ${activeDsActor}
    AND (?7 IS NULL OR id=?7) ORDER BY rowid DESC LIMIT 1`).bind(...ownerArgs(actor), id).first<PlanRow>();
}

export async function createPlan(db: D1Database, actor: OwnershipActor, evidence: PlanEvidence) {
  const now = unixTime();
  if (evidence.expiresAt <= now) return null;
  const results = await db.batch([
    db.prepare(`UPDATE ds_merge_preview_plans SET state='EXPIRED',changed_at=max(?2,changed_at)
      WHERE ${owner} AND ${activeDsActor} AND expires_at<=?2 AND state IN (${open})`).bind(...ownerArgs(actor, now)),
    db.prepare(`INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,
      source_keys,proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,created_at,changed_at,expires_at)
      SELECT ?7,?3,?1,?4,?5,?6,?8,?9,?10,?11,?12,?13,?14,?2,?2,?15
      WHERE ${activeDsActor} AND ${proofGuard("?9")}
        AND (SELECT count(*) FROM ds_merge_preview_plans WHERE user_id=?3 AND created_at>?16) < ?17
      ON CONFLICT DO NOTHING RETURNING ${selection}`).bind(...ownerArgs(actor, now), createToken(),
      JSON.stringify(evidence.sourceAccountKeys), JSON.stringify(evidence.proofRefs), evidence.keepAccountKey, evidence.configAccountKey,
      evidence.snapshotVersion, statementVersion, Number(evidence.privilegeBlock),
      Math.min(evidence.expiresAt, now + planWindowSeconds), now - planWindowSeconds, limit),
  ]);
  return results[1].results[0] as PlanRow | undefined ?? null;
}

export async function planCreationLimited(db: D1Database, actor: OwnershipActor) {
  const row = await db.prepare(`SELECT count(*) AS count FROM ds_merge_preview_plans WHERE user_id=? AND created_at>?`)
    .bind(actor.userId, unixTime() - planWindowSeconds).first<{ count: number }>();
  return (row?.count ?? 0) >= limit;
}

export async function advancePlan(
  db: D1Database, actor: OwnershipActor, row: PlanRow, next: "ACKNOWLEDGED" | "CONFIRMED",
) {
  return db.prepare(`UPDATE ds_merge_preview_plans SET state=?10,changed_at=max(?2,changed_at)
    WHERE ${owner} AND ${activeDsActor} AND id=?7 AND snapshot_version=?8 AND state=?9 AND expires_at>?2
      AND statement_version=?11 AND ${proofGuard("proof_refs")}
      AND (?10!='CONFIRMED' OR privilege_block=0)
    RETURNING ${selection}`).bind(...ownerArgs(actor), row.id, row.snapshotVersion, row.state, next, statementVersion).first<PlanRow>();
}

export async function closePlan(db: D1Database, actor: OwnershipActor, id: string, next: "CANCELLED" | "REVOKED") {
  return db.prepare(`UPDATE ds_merge_preview_plans SET state=?8,changed_at=max(?2,changed_at)
    WHERE ${owner} AND ${activeDsActor} AND id=?7 AND expires_at>?2
      AND ((?8='CANCELLED' AND state IN ('DRAFT','ACKNOWLEDGED','NEEDS_REAUTHENTICATION')) OR (?8='REVOKED' AND state='CONFIRMED'))
    RETURNING ${selection}`).bind(...ownerArgs(actor), id, next).first<PlanRow>();
}
