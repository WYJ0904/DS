import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import type { DsEmailStatus } from "../contracts/ds-email";
import type { AuthenticatedUser } from "../contracts/identity";
import { emailCodeLifetime, emailMaxAttempts } from "./policy";

export interface EmailActor extends AuthenticatedUser {
  tokenDigest: string;
}

interface Reservation {
  id: string;
  email: string;
  targetDigest: string;
  mac: string;
  replaces: string | null;
}

const openChallenge = "consumed_at IS NULL AND cancelled_at IS NULL";
const sendLimits = [
  { seconds: 60, count: 1 },
  { seconds: 15 * 60, count: 3 },
  { seconds: 24 * 60 * 60, count: 8 },
];

function nextSendAt(column: "user_id" | "destination_digest", parameter: string): string {
  // The oldest of the N most recent attempts determines when each limit clears.
  return `MAX(${sendLimits.map(({ seconds, count }) => `COALESCE((
    SELECT created_at + ${seconds} FROM ds_email_send_events WHERE ${column} = ${parameter}
    ORDER BY created_at DESC LIMIT 1 OFFSET ${count - 1}
  ), 0)`).join(", ")})`;
}

const accountSendAt = nextSendAt("user_id", "?3");

export async function readEmailStatus(db: D1Database, actor: EmailActor): Promise<Omit<DsEmailStatus, "context"> | null> {
  const serverTime = unixTime();
  const row = await db.prepare(`
    SELECT u.verified_email AS verifiedEmail, u.email_verified_at AS verifiedAt,
      c.challenge_id AS challengeId, c.target_email AS targetEmail, c.expires_at AS expiresAt,
      ${emailMaxAttempts} - c.failed_attempts AS attemptsLeft, ${accountSendAt} AS resendAt,
      CASE WHEN c.expires_at <= ?2 THEN 'expired'
        WHEN c.failed_attempts >= ${emailMaxAttempts} THEN 'exhausted'
        WHEN e.state = 'sent' THEN 'pending'
        ELSE 'sending' END AS state
    FROM users AS u
    LEFT JOIN ds_email_challenges AS c ON c.user_id = u.id AND c.consumed_at IS NULL AND c.cancelled_at IS NULL
    LEFT JOIN ds_email_send_events AS e ON e.challenge_id = c.challenge_id
    WHERE u.id = ?3 AND ${activeDsActor}
  `).bind(actor.tokenDigest, serverTime, actor.userId).first<{
    verifiedEmail: string | null;
    verifiedAt: string | null;
    challengeId: string | null;
    targetEmail: string;
    expiresAt: number;
    attemptsLeft: number;
    resendAt: number;
    state: NonNullable<DsEmailStatus["challenge"]>["state"];
  }>();
  if (!row) return null;
  return {
    userId: actor.userId,
    verified: row.verifiedEmail?.trim() && row.verifiedAt ? { email: row.verifiedEmail, verifiedAt: row.verifiedAt } : null,
    challenge: row.challengeId ? {
      id: row.challengeId, email: row.targetEmail, expiresAt: row.expiresAt,
      attemptsLeft: row.attemptsLeft, state: row.state,
    } : null,
    serverTime,
    resendAt: row.resendAt,
  };
}

export function destinationSendAt(db: D1Database, targetDigest: string) {
  return db.prepare(`SELECT ${nextSendAt("destination_digest", "?1")} AS retryAt`).bind(targetDigest).first<number>("retryAt");
}

export async function reserveEmail(db: D1Database, actor: EmailActor, input: Reservation): Promise<boolean> {
  const now = unixTime();
  const result = await db.batch([
    db.prepare(`
      INSERT INTO ds_email_send_events (event_id, user_id, destination_digest, created_at, state)
      SELECT ?4, id, ?5, ?2, 'pending' FROM users
      WHERE id = ?3 AND (verified_email IS NOT ?6 OR email_verified_at IS NULL)
        AND (SELECT challenge_id FROM ds_email_challenges WHERE user_id = ?3 AND ${openChallenge}) IS ?7
        AND ?2 >= ${accountSendAt} AND ?2 >= ${nextSendAt("destination_digest", "?5")}
        AND ${activeDsActor}
    `).bind(actor.tokenDigest, now, actor.userId, input.id, input.targetDigest, input.email, input.replaces),
    db.prepare(`
      UPDATE ds_email_challenges SET cancelled_at = MAX(created_at, ?1)
      WHERE user_id = ?2 AND ${openChallenge} AND EXISTS (SELECT 1 FROM ds_email_send_events WHERE event_id = ?3)
    `).bind(now, actor.userId, input.id),
    db.prepare(`
      INSERT INTO ds_email_challenges
        (challenge_id, user_id, target_email, target_digest, purpose, code_mac, prior_verified_email,
          prior_verified_at, created_at, expires_at)
      SELECT ?1, id, ?2, ?3, CASE WHEN email_verified_at IS NULL THEN 'verify' ELSE 'replace' END,
        ?4, verified_email, email_verified_at, ?5, ?6
      FROM users WHERE id = ?7 AND EXISTS (SELECT 1 FROM ds_email_send_events WHERE event_id = ?1)
    `).bind(input.id, input.email, input.targetDigest, input.mac, now, now + emailCodeLifetime, actor.userId),
    db.prepare("UPDATE ds_email_send_events SET challenge_id = event_id WHERE event_id = ?").bind(input.id),
  ]);
  return result[0].meta.changes === 1;
}

export async function settleDelivery(db: D1Database, challengeId: string, delivered: boolean): Promise<void> {
  const state = delivered ? "sent" : "failed";
  await db.batch([
    db.prepare("UPDATE ds_email_send_events SET state = ?1 WHERE event_id = ?2 AND state = 'pending'").bind(state, challengeId),
    db.prepare(`
      UPDATE ds_email_challenges SET cancelled_at = MAX(created_at, ?1)
      WHERE challenge_id = ?2 AND ${openChallenge}
        AND EXISTS (SELECT 1 FROM ds_email_send_events WHERE event_id = ?2 AND state = 'failed')
    `).bind(unixTime(), challengeId),
  ]);
}

export async function readChallengeMac(db: D1Database, userId: string, challengeId: string) {
  return db.prepare(`
    SELECT target_email AS email, code_mac AS mac FROM ds_email_challenges
    WHERE challenge_id = ?1 AND user_id = ?2 AND ${openChallenge}
  `).bind(challengeId, userId).first<{ email: string; mac: string }>();
}

export async function recordConfirmation(db: D1Database, actor: EmailActor, challengeId: string, correct: boolean, requireUnique = false) {
  // Consuming the challenge invokes the D1 trigger that updates the DS user.
  const update = correct ? "consumed_at = ?2" : "failed_attempts = failed_attempts + 1";
  return db.prepare(`
    UPDATE ds_email_challenges SET ${update}
    WHERE user_id = ?3 AND challenge_id = ?4 AND ${openChallenge}
      AND expires_at > ?2 AND failed_attempts < ${emailMaxAttempts}
      AND EXISTS (
        SELECT 1 FROM ds_email_send_events AS e
        WHERE e.challenge_id = ?4 AND e.user_id = ?3 AND e.state = 'sent'
          AND e.destination_digest = ds_email_challenges.target_digest
      )
      AND EXISTS (
        SELECT 1 FROM users AS u WHERE u.id = ?3
          AND u.verified_email IS ds_email_challenges.prior_verified_email
          AND u.email_verified_at IS ds_email_challenges.prior_verified_at
      )
      AND (?5=0 OR (
        NOT EXISTS (SELECT 1 FROM ds_eligibility_emails e WHERE e.normalized_email=ds_email_challenges.target_email
          AND e.owner_user_id<>?3)
        AND NOT EXISTS (SELECT 1 FROM users d WHERE d.id<>?3 AND d.email_verified_at IS NOT NULL AND d.email_verified_at<>''
          AND lower(trim(d.verified_email))=ds_email_challenges.target_email)
      ))
      AND ${activeDsActor}
    RETURNING failed_attempts AS failedAttempts
  `).bind(actor.tokenDigest, unixTime(), actor.userId, challengeId, Number(correct && requireUnique)).first<{ failedAttempts: number }>();
}

export async function cancelChallenge(db: D1Database, actor: EmailActor, challengeId: string): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE ds_email_challenges SET cancelled_at = MAX(created_at, ?2)
    WHERE user_id = ?3 AND challenge_id = ?4 AND ${openChallenge} AND ${activeDsActor}
  `).bind(actor.tokenDigest, unixTime(), actor.userId, challengeId).run();
  return result.meta.changes === 1;
}
