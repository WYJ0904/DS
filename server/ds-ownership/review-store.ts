import { activeDsActor } from "../auth/store";
import { isOpaqueToken, unixTime } from "../auth/tokens";
import { reviewStates, type OwnershipReview, type OwnershipReviewStatus, type ReviewState } from "../contracts/ds-ownership-review";
import { activeContact, contactArgs, matchedTarget, openAttempt, type Contact, type OwnershipActor } from "./store";

type ReviewAttempt = NonNullable<OwnershipReviewStatus["attempt"]>;
interface LocalReview extends Pick<OwnershipReview, "id" | "requestedAt" | "expiresAt"> {
  scope: string;
  revokedAt: number | null;
}

const args = (actor: OwnershipActor) => [actor.tokenDigest, unixTime(), actor.userId, actor.grantId, actor.issuer] as const;
const owner = "session_digest = ?1 AND user_id = ?3 AND actor_grant = ?4 AND issuer = ?5";

export async function readReviewAttempt(db: D1Database, actor: OwnershipActor) {
  return db.prepare(`SELECT id, flow, review_id AS reviewId, method, expires_at AS expiresAt,
      CASE WHEN expires_at <= ?2 AND ${openAttempt} THEN 'expired' ELSE state END AS state
    FROM ds_ownership_attempts WHERE session_digest = ?1 AND user_id = ?3 AND flow != 'ownership'
      AND ${activeDsActor} ORDER BY rowid DESC LIMIT 1`).bind(actor.tokenDigest, unixTime(), actor.userId).first<ReviewAttempt>();
}

export async function localReviews(db: D1Database, actor: OwnershipActor) {
  return (await db.prepare(`SELECT id, scope_digest AS scope, requested_at AS requestedAt, expires_at AS expiresAt, revoked_at AS revokedAt
    FROM ds_ownership_review_cases WHERE ${owner} AND ${activeDsActor}
    ORDER BY requested_at DESC, rowid DESC LIMIT 32`).bind(...args(actor)).all<LocalReview>()).results;
}

export async function liveReview(db: D1Database, actor: OwnershipActor, id: string, scope: string) {
  return db.prepare(`SELECT id FROM ds_ownership_review_cases WHERE ${owner} AND ${activeDsActor}
    AND id = ?6 AND scope_digest = ?7 AND expires_at > ?2 AND revoked_at IS NULL`)
    .bind(...args(actor), id, scope).first();
}

export async function closeReview(db: D1Database, actor: OwnershipActor, id: string) {
  return db.prepare(`UPDATE ds_ownership_review_cases SET revoked_at = max(?2, requested_at)
    WHERE ${owner} AND ${activeDsActor} AND id = ?6 AND expires_at > ?2 AND revoked_at IS NULL
    RETURNING scope_digest AS scope`).bind(...args(actor), id).first<{ scope: string }>();
}

export async function recordReview(
  db: D1Database, actor: OwnershipActor, contact: Contact, scope: string,
  attempt: string, checking: "checking_password" | "checking_mfa", review: OwnershipReview, subject: string, matches: boolean,
) {
  const row = await db.prepare(`INSERT INTO ds_ownership_review_cases(
      id, attempt_id, user_id, session_digest, scope_digest, actor_grant, issuer, target_subject, requested_at, expires_at
    ) SELECT ?8, a.id, ?3, ?1, ?9, ?10, ?11, ?12, ?13, ?14
    FROM ds_ownership_attempts a
    LEFT JOIN aeris_identities i ON i.issuer = ?11 AND i.subject = ?12
    LEFT JOIN users target ON target.id = i.user_id
    WHERE a.id = ?6 AND a.state = ?7 AND a.flow = 'review' AND a.session_digest = ?1 AND a.user_id = ?3
      AND a.email_verified_at = ?4 AND a.expires_at > ?2 AND ?14 > ?2 AND ${activeContact}
      AND ${matchedTarget("?5", "?15")}
    ON CONFLICT DO NOTHING RETURNING id`).bind(...contactArgs(actor, contact), attempt, checking, review.id, scope,
    actor.grantId, actor.issuer, subject, review.requestedAt, review.expiresAt, Number(matches)).first();
  return row !== null;
}

const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function parseReview(input: unknown): OwnershipReview | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { id, state, requestedAt, expiresAt, approvalExpiresAt } = input as Record<string, unknown>;
  if (!isOpaqueToken(id) || !reviewStates.includes(state as ReviewState)
    || !integer(requestedAt) || !integer(expiresAt) || expiresAt <= requestedAt
    || (approvalExpiresAt !== null && (!integer(approvalExpiresAt) || approvalExpiresAt > expiresAt))
    || (state === "APPROVED_FOR_REAUTH" && approvalExpiresAt === null)) return null;
  return { id, state: state as ReviewState, requestedAt, expiresAt, approvalExpiresAt };
}
