import { activeDsActor, taskActorSql, type TaskAuthority } from "../auth/store";
import { createToken, unixTime } from "../auth/tokens";
import type { VerifiedAerisGrant } from "../contracts/identity";
import type { MergeState } from "../contracts/ds-account-merge";

export interface EligibilityActor extends VerifiedAerisGrant, TaskAuthority {
  userId: string;
  tokenDigest: string;
}

interface Member {
  userId: string;
  subject: string;
  label: string;
  sessionVersion: number;
  securityVersion: number;
  valid: 0 | 1;
  role: "user" | "admin" | "super_admin";
}

export interface MergeEvidence {
  id: string;
  version: string;
  issuer: string;
  sandbox: string;
  state: MergeState;
  keepUserId: string;
  actorUserId: string;
  digest: string | null;
  audited: 0 | 1;
  reconciled: 0 | 1;
  synced: 0 | 1;
  members: Member[];
}

interface Snapshot {
  email: string | null;
  verifiedAt: string | null;
  declaration: 0 | 1 | null;
  terms: string | null;
  duplicates: string[];
  merges: MergeEvidence[];
  reservation: { key: string; owner: string } | null;
}

const mergeEvidence = `
  SELECT json_object(
    'id',j.id,'version',j.version,'issuer',j.issuer,'sandbox',j.sandbox_id,'state',j.state,
    'keepUserId',j.keep_user_id,'actorUserId',j.actor_user_id,'digest',j.aeris_receipt->>'$.digest',
    'audited',EXISTS (SELECT 1 FROM ds_account_merge_events e
      JOIN ds_account_merge_authorizations z ON z.id=e.authorization_id AND z.merge_id=e.merge_id
      JOIN ds_merge_preview_plans p ON p.id=z.preview_id
      WHERE e.merge_id=j.id AND e.revision=j.revision AND e.state='COMMITTED'
        AND z.id=j.current_authorization AND z.accepted_at IS NOT NULL
        AND p.user_id=j.actor_user_id AND p.actor_subject=j.actor_subject AND p.issuer=j.issuer
        AND p.snapshot_version=z.preview_version AND z.statement_version='ds_account_merge_execute_v1'),
    'reconciled',coalesce(j.aeris_receipt->>'$.state'='COMMITTED'
      AND json_type(j.aeris_receipt,'$.finance')='object'
      AND json_type(j.aeris_receipt,'$.membership')='object'
      AND json_type(j.aeris_receipt,'$.conflicts')='array'
      AND NOT EXISTS (SELECT 1 FROM json_each(j.aeris_receipt,'$.conflicts') c
        WHERE c.value->>'$.blocking'=1 AND c.value->>'$.state'<>'REVIEWED'),0),
    'synced',EXISTS (SELECT 1 FROM ds_eligibility_merge_sync t WHERE t.merge_id=j.id
      AND t.merge_version=j.version AND t.keep_user_id=j.keep_user_id AND t.aeris_digest=j.aeris_receipt->>'$.digest'),
    'members',json((SELECT json_group_array(json(member)) FROM (
      SELECT json_object('userId',m.user_id,'subject',m.subject,'label',m.label,
        'sessionVersion',m.session_version,'securityVersion',m.security_version,'role',coalesce(r.role,'user'),
        'valid',coalesce(i.user_id=m.user_id AND m.issuer=j.issuer AND member.status<>'suspended'
          AND t.sandbox_id=j.sandbox_id AND (m.user_id=j.keep_user_id OR (
            member.verified_email IS m.verified_email AND member.email_verified_at IS m.email_verified_at
            AND (j.state<>'COMMITTED' OR l.merge_id=j.id)
          )),0)) AS member
      FROM ds_account_merge_members m JOIN users member ON member.id=m.user_id
      LEFT JOIN aeris_identities i ON i.issuer=m.issuer AND i.subject=m.subject
      LEFT JOIN ds_account_merge_test_accounts t ON t.user_id=m.user_id
      LEFT JOIN ds_account_merge_locks l ON l.user_id=m.user_id
      LEFT JOIN ds_access_roles r ON r.user_id=m.user_id
      WHERE m.merge_id=j.id ORDER BY m.subject LIMIT 18
    )))
  ) AS evidence
  FROM ds_account_merge_members participation JOIN ds_account_merges j ON j.id=participation.merge_id
  WHERE participation.user_id=?3 AND j.state NOT IN ('COMPENSATED','CANCELLED')
    AND (j.state<>'PREPARED'
      OR EXISTS (SELECT 1 FROM ds_account_merge_authorizations z
        WHERE z.id=j.current_authorization AND z.merge_id=j.id AND z.expires_at>?2)
      OR EXISTS (SELECT 1 FROM ds_account_merge_locks l WHERE l.merge_id=j.id))
  ORDER BY j.changed_at DESC,j.id LIMIT 9
`;

// Reuse this single SQLite snapshot as a compare-and-set fence after the
// backchannel checks. A concurrent email, role, identity, or merge change
// cannot slip into a qualification write using the older evidence.
export const eligibilitySnapshotSql = `
  SELECT json_object('email',u.verified_email,'verifiedAt',u.email_verified_at,
    'declaration',a.declared_18_or_older,'terms',a.terms_version,
    'duplicates',json((SELECT json_group_array(id) FROM (
      SELECT d.id FROM users d
      WHERE d.id<>u.id AND d.email_verified_at IS NOT NULL AND d.email_verified_at<>''
        AND lower(trim(d.verified_email))=lower(trim(u.verified_email)) ORDER BY d.id LIMIT 145
    ))),
    'merges',json((SELECT json_group_array(json(evidence)) FROM (${mergeEvidence}))),
    'reservation',json((SELECT json_object('key',e.email_key,'owner',e.owner_user_id)
      FROM ds_eligibility_emails e WHERE e.normalized_email=lower(trim(u.verified_email))))) AS state
  FROM users u LEFT JOIN ds_age_attestation a ON a.user_id=u.id AND a.revoked_at IS NULL
  WHERE u.id=?3 AND ${activeDsActor}
`;

function args(actor: EligibilityActor) {
  return [actor.tokenDigest, unixTime(), actor.userId] as const;
}

export async function isEligibilityEnrolled(db: D1Database, userId: string, sandbox: string | undefined) {
  return Boolean(await db.prepare("SELECT 1 AS enrolled FROM ds_account_merge_test_accounts WHERE user_id=? AND sandbox_id=?")
    .bind(userId, sandbox ?? "").first());
}

export async function snapshot(db: D1Database, actor: EligibilityActor) {
  const raw = await db.prepare(taskActorSql(actor, eligibilitySnapshotSql)).bind(...args(actor)).first<string>("state");
  return raw ? { raw, data: JSON.parse(raw) as Snapshot } : null;
}

export async function hasEmailConflict(db: D1Database, email: string, userId: string | null) {
  return Boolean(await db.prepare(`
    SELECT 1 FROM ds_eligibility_emails WHERE normalized_email=?1 AND owner_user_id IS NOT ?2
    UNION ALL
    SELECT 1 FROM users WHERE id IS NOT ?2 AND email_verified_at IS NOT NULL AND email_verified_at<>''
      AND lower(trim(verified_email))=?1 LIMIT 1
  `).bind(email, userId).first());
}

export async function importVerifiedEmail(db: D1Database, actor: EligibilityActor, email: string, verifiedAt: string) {
  const result = await db.prepare(`
    UPDATE users SET verified_email=?4, email_verified_at=?5 WHERE id=?3 AND coalesce(email_verified_at,'')=''
      AND ${activeDsActor}
      AND NOT EXISTS (SELECT 1 FROM ds_eligibility_emails WHERE normalized_email=?4 AND owner_user_id<>?3)
      AND NOT EXISTS (SELECT 1 FROM users WHERE id<>?3 AND email_verified_at IS NOT NULL AND email_verified_at<>''
        AND lower(trim(verified_email))=?4)
  `).bind(...args(actor), email, verifiedAt).run();
  return result.meta.changes === 1;
}

export async function recordAttestation(db: D1Database, actor: EligibilityActor, termsVersion: string) {
  const current = "user_id=?3 AND revoked_at IS NULL";
  await db.batch([
    db.prepare(`UPDATE ds_age_attestation SET revoked_at=max(confirmed_at,?2)
      WHERE ${current} AND (declared_18_or_older<>1 OR terms_version IS NOT ?4) AND ${activeDsActor}`)
      .bind(...args(actor), termsVersion),
    db.prepare(`INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version,confirmed_at)
      SELECT ?3,1,?4,?2 WHERE ${activeDsActor} AND NOT EXISTS (SELECT 1 FROM ds_age_attestation WHERE ${current})`)
      .bind(...args(actor), termsVersion),
  ]);
}

export async function synchronize(db: D1Database, actor: EligibilityActor, raw: string, merges: MergeEvidence[]) {
  const evidence = JSON.stringify(merges.map(({ id, version, keepUserId, digest }) => ({ id, version, keepUserId, digest })));
  await db.prepare(`
    INSERT INTO ds_eligibility_merge_sync(merge_id,merge_version,keep_user_id,aeris_digest)
    SELECT value->>'$.id',value->>'$.version',value->>'$.keepUserId',value->>'$.digest'
    FROM json_each(?5) WHERE (${eligibilitySnapshotSql})=?4
    ON CONFLICT(merge_id) DO NOTHING
  `).bind(...args(actor), raw, evidence).run();
}

export async function claimEmail(db: D1Database, actor: EligibilityActor, raw: string, email: string, sourceMergeId: string | null) {
  await db.prepare(`
    INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id)
    SELECT ?5,?6,?3,?3 WHERE (${eligibilitySnapshotSql})=?4
    ON CONFLICT(normalized_email) DO UPDATE SET owner_user_id=?3,
      previous_owner_user_id=ds_eligibility_emails.owner_user_id,transfer_merge_id=?7
    WHERE ?7 IS NOT NULL AND ds_eligibility_emails.owner_user_id<>?3
      AND ds_eligibility_emails.transfer_merge_id IS NULL
      AND EXISTS (SELECT 1 FROM ds_account_merge_members m
        WHERE m.merge_id=?7 AND m.user_id=ds_eligibility_emails.owner_user_id)
  `).bind(...args(actor), raw, email, createToken(), sourceMergeId).run();
}

export function pastMerge(db: D1Database, actor: EligibilityActor) {
  return db.prepare(`SELECT j.id,j.version,j.state AS status,
      CASE WHEN j.keep_user_id=?3 THEN 'retained' ELSE 'source' END AS role, keeper.label AS keepUsername
    FROM ds_account_merge_members m JOIN ds_account_merges j ON j.id=m.merge_id
    JOIN ds_account_merge_members keeper ON keeper.merge_id=j.id AND keeper.user_id=j.keep_user_id
    WHERE m.user_id=?3 AND j.state IN ('COMPENSATED','CANCELLED') AND ${taskActorSql(actor)}
    ORDER BY j.changed_at DESC,j.id LIMIT 1`).bind(...args(actor))
    .first<{ id: string; version: string; status: MergeState; role: "retained" | "source"; keepUsername: string }>();
}

export function revocations(db: D1Database, ids: string[], keeper?: string) {
  return db.prepare(`SELECT r.grant_id AS grantId,r.issuer,r.subject,r.expires_at AS expiresAt
    FROM ds_eligibility_grant_revocations r JOIN ds_account_merges j ON j.id=r.merge_id
    WHERE r.revoked_at IS NULL AND r.expires_at>unixepoch() AND (
      r.merge_id IN (SELECT value FROM json_each(?1)) OR (j.keep_user_id=?2 AND j.state='COMPENSATED')
    ) ORDER BY r.expires_at LIMIT 17`).bind(JSON.stringify(ids), keeper ?? null).all<VerifiedAerisGrant>();
}

export function markRevoked(db: D1Database, grant: VerifiedAerisGrant) {
  return db.prepare("UPDATE ds_eligibility_grant_revocations SET revoked_at=unixepoch() WHERE grant_id=?")
    .bind(grant.grantId).run();
}

export async function relatedEmailKeys(db: D1Database, actor: EligibilityActor, raw: string, userIds: string[]) {
  const row = await db.prepare(`SELECT json_group_array(email_key) AS keys FROM (
    SELECT email_key FROM ds_eligibility_emails WHERE original_user_id IN (SELECT value FROM json_each(?5))
      OR owner_user_id IN (SELECT value FROM json_each(?5)) ORDER BY email_key
    ) HAVING (${taskActorSql(actor, eligibilitySnapshotSql)})=?4`).bind(...args(actor), raw, JSON.stringify(userIds))
    .first<string>("keys");
  return row ? JSON.parse(row) as string[] : null;
}
