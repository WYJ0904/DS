import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import { normalizeEmail } from "../ds-email/policy";
import type { OwnershipAttempt, OwnershipStatus } from "../contracts/ds-ownership";
import type { VerifiedAerisGrant } from "../contracts/identity";
import { attemptLifetime, attemptLimit, ownershipPurpose, proofLifetime, type OwnershipProof } from "./provider";

export interface OwnershipActor extends VerifiedAerisGrant {
  userId: string;
  tokenDigest: string;
}

export interface Contact {
  email: string;
  verifiedAt: string;
}

export const openAttempt = "state IN ('checking_password', 'mfa', 'checking_mfa')";
export const activeContact = `${activeDsActor} AND EXISTS (
  SELECT 1 FROM users WHERE id = ?3 AND email_verified_at = ?4 AND lower(trim(verified_email)) = ?5
)`;
const proofOwner = "session_digest = ?1 AND user_id = ?3 AND issuer = ?4 AND actor_subject = ?5 AND actor_grant = ?6";
const proofLive = "expires_at > ?2 AND revoked_at IS NULL AND consumed_at IS NULL";

export interface ProofRow {
  id: string;
  targetSubject: string;
  label: string;
  expiresAt: number;
  revokedAt: number | null;
  consumedAt: number | null;
}

export function isLiveProof(row: ProofRow, now: number) {
  return row.revokedAt === null && row.consumedAt === null && row.expiresAt > now;
}

const sessionArgs = (actor: OwnershipActor, now = unixTime()) => [actor.tokenDigest, now, actor.userId] as const;
const proofArgs = (actor: OwnershipActor, now = unixTime()) =>
  [...sessionArgs(actor, now), actor.issuer, actor.subject, actor.grantId] as const;
export const contactArgs = (actor: OwnershipActor, contact: Contact, now = unixTime()) =>
  [...sessionArgs(actor, now), contact.verifiedAt, contact.email] as const;

export async function readContact(db: D1Database, actor: OwnershipActor) {
  const row = await db.prepare(`SELECT verified_email AS email, email_verified_at AS verifiedAt
    FROM users WHERE id = ?3 AND ${activeDsActor}`).bind(...sessionArgs(actor)).first<Contact>();
  if (!row) return undefined;
  const email = normalizeEmail(row.email);
  return email && row.verifiedAt ? { email, verifiedAt: row.verifiedAt } : null;
}

export async function readAttempt(db: D1Database, actor: OwnershipActor): Promise<OwnershipAttempt | null> {
  const now = unixTime();
  return db.prepare(`SELECT id, method, expires_at AS expiresAt,
    CASE WHEN expires_at <= ?2 AND ${openAttempt} THEN 'expired' ELSE state END AS state
    FROM ds_ownership_attempts WHERE session_digest = ?1 AND user_id = ?3 AND flow = 'ownership' AND ${activeDsActor}
    ORDER BY rowid DESC LIMIT 1`).bind(...sessionArgs(actor, now)).first<OwnershipAttempt>();
}

export async function beginAttempt(
  db: D1Database, actor: OwnershipActor, contact: Contact, id: string, flow: "ownership" | "review" | "reauth" = "ownership",
  reviewId: string | null = null,
) {
  const now = unixTime();
  const expiry = Math.min(now + attemptLifetime, actor.expiresAt);
  if (expiry <= now) return false;
  const result = await db.batch([
    db.prepare(`DELETE FROM ds_ownership_attempts WHERE id IN (
      SELECT id FROM ds_ownership_attempts WHERE created_at <= ? ORDER BY created_at LIMIT 100
    )`).bind(now - 7 * 86400),
    db.prepare(`UPDATE ds_ownership_attempts SET state = 'expired'
      WHERE session_digest = ? AND expires_at <= ? AND ${openAttempt}`).bind(actor.tokenDigest, now),
    db.prepare(`INSERT INTO ds_ownership_attempts(id, user_id, session_digest, email_verified_at, created_at, expires_at, state, flow, review_id)
      SELECT ?6, ?3, ?1, ?4, ?2, ?7, 'checking_password', ?10, ?11
      WHERE ${activeContact}
        AND (SELECT count(*) FROM ds_ownership_attempts WHERE user_id = ?3 AND created_at > ?8) < ?9
      ON CONFLICT DO NOTHING`).bind(...contactArgs(actor, contact, now), id, expiry, now - proofLifetime, attemptLimit, flow, reviewId),
  ]);
  return result[2].meta.changes === 1;
}

type CheckingState = "checking_password" | "checking_mfa";
type StoredFactor = OwnershipAttempt["method"];

export async function nextAttempt(
  db: D1Database, actor: OwnershipActor, contact: Contact, id: string,
  from: CheckingState | "mfa", to: CheckingState | "mfa" | "blocked", method: StoredFactor, expiry: number,
) {
  return db.prepare(`UPDATE ds_ownership_attempts SET state = ?8, method = ?9, expires_at = min(expires_at, ?10)
    WHERE id = ?6 AND session_digest = ?1 AND user_id = ?3 AND email_verified_at = ?4
      AND state = ?7 AND expires_at > ?2 AND ${activeContact}
    RETURNING id, state, method, expires_at AS expiresAt`)
    .bind(...contactArgs(actor, contact), id, from, to, method, expiry).first<OwnershipAttempt>();
}

export async function cancelAttempt(db: D1Database, actor: OwnershipActor, id: string) {
  await db.prepare(`UPDATE ds_ownership_attempts SET state = 'cancelled'
    WHERE session_digest = ?1 AND user_id = ?3 AND id = ?4 AND ${openAttempt} AND expires_at > ?2 AND ${activeDsActor}`)
    .bind(...sessionArgs(actor), id).run();
}

// SQL placeholders are supplied by the owning statements. No address enters SQL as text.
export function matchedTarget(email: string, contactMatches: string) {
  return `(target.id IS NULL OR target.status != 'suspended')
    AND CASE WHEN coalesce(target.email_verified_at, '') = '' OR coalesce(target.verified_email, '') = ''
      THEN ${contactMatches} = 1 ELSE lower(trim(target.verified_email)) = ${email} END`;
}

export async function recordProof(
  db: D1Database, actor: OwnershipActor, contact: Contact, id: string, from: CheckingState, proof: OwnershipProof,
) {
  // A target with its own verified DS email must match that address. An unmapped
  // target (or one without DS email verification) can match via its Aeris proof.
  const row = await db.prepare(`INSERT INTO ds_ownership_proofs(
      id, attempt_id, user_id, session_digest, actor_grant, issuer, actor_subject, target_subject,
      label, purpose, method, target_session_version, target_security_version, issued_at, expires_at
    ) SELECT ?8, a.id, ?3, ?1, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19
    FROM ds_ownership_attempts a
    LEFT JOIN aeris_identities i ON i.issuer = ?10 AND i.subject = ?12
    LEFT JOIN users target ON target.id = i.user_id
    WHERE a.id = ?6 AND a.state = ?7 AND a.session_digest = ?1 AND a.user_id = ?3 AND a.email_verified_at = ?4
      AND a.expires_at > ?2 AND ?19 > ?2 AND ${activeContact}
      AND ${matchedTarget("?5", "?20")}
      AND (a.flow = 'ownership' OR (a.flow = 'reauth' AND EXISTS (
        SELECT 1 FROM ds_ownership_review_cases r
        WHERE r.id = a.review_id AND r.session_digest = ?1 AND r.user_id = ?3 AND r.actor_grant = ?9
          AND r.issuer = ?10 AND r.target_subject = ?12 AND r.expires_at > ?2 AND r.revoked_at IS NULL
      )))
    ON CONFLICT DO NOTHING RETURNING id`).bind(...contactArgs(actor, contact), id, from, proof.id, actor.grantId,
    actor.issuer, actor.subject, proof.targetSubject, proof.label, ownershipPurpose, proof.method,
    proof.sessionVersion, proof.securityVersion, proof.issuedAt, proof.expiresAt, Number(proof.contactMatches)).first();
  return row !== null;
}

export async function readProofs(db: D1Database, actor: OwnershipActor) {
  const result = await db.prepare(`SELECT id, target_subject AS targetSubject, label, expires_at AS expiresAt,
      revoked_at AS revokedAt, consumed_at AS consumedAt
    FROM ds_ownership_proofs WHERE ${proofOwner} AND ${activeDsActor}
    ORDER BY issued_at DESC, rowid DESC LIMIT 32`).bind(...proofArgs(actor)).all<ProofRow>();
  return result.results;
}

export async function revokeProofs(db: D1Database, actor: OwnershipActor, ids: string[]) {
  if (ids.length === 0) return;
  await db.prepare(`UPDATE ds_ownership_proofs SET revoked_at = max(?2, issued_at)
    WHERE ${proofOwner} AND ${proofLive} AND ${activeDsActor}
      AND id IN (${ids.map(() => "?").join(", ")})`).bind(...proofArgs(actor), ...ids).run();
}

export function summarizeProof(row: ProofRow, active: Set<string>, now: number): OwnershipStatus["proofs"][number] {
  const base = { id: row.id, expiresAt: row.expiresAt };
  if (row.revokedAt !== null) return { ...base, state: "revoked" };
  if (row.consumedAt !== null) return { ...base, state: "consumed" };
  if (row.expiresAt <= now) return { ...base, state: "expired" };
  if (!active.has(row.id)) throw new Error("Unchecked ownership proof");
  return { ...base, state: "verified", label: row.label };
}
