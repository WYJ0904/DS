import type { AuthenticatedUser, DsAgeAttestation, VerifiedAerisGrant } from "../contracts/identity";
import { createToken, digest, loginLifetime, recentAuthenticationLifetime, sessionIdleLifetime, unixTime } from "./tokens";

export async function authSchemaReady(db: D1Database, formal: boolean): Promise<boolean> {
  const row = await db.prepare(
    "SELECT COUNT(*) AS count FROM d1_migrations WHERE name IN (?, ?, ?, ?, ?)",
  ).bind("0002_require_memory_role_key.sql", "0003_aeris_sso.sql", "0004_ds_age_attestation.sql",
    formal ? "0013_ds_account_restrictions.sql" : null, "0040_ds_session_idle.sql").first<{ count: number }>();
  return row?.count === (formal ? 5 : 4);
}

export async function beginLogin(
  db: D1Database,
  browserDigest: string,
  sessionDigest: string | null,
) {
  const state = createToken();
  const binding = createToken();
  const stateDigest = await digest(state);
  const now = unixTime();
  await db.batch([
    db.prepare(`
      DELETE FROM ds_login_transactions WHERE state_digest IN (
        SELECT state_digest FROM ds_login_transactions WHERE expires_at <= ? ORDER BY expires_at LIMIT 100
      )
    `).bind(now),
    db.prepare(`
      DELETE FROM ds_sessions WHERE token_digest IN (
        SELECT token_digest FROM ds_sessions
        WHERE coalesce(grant_expires_at, expires_at) <= ? ORDER BY expires_at LIMIT 100
      )
    `).bind(now),
    db.prepare(`
      INSERT INTO ds_login_transactions (
        state_digest, browser_digest, code_verifier, browser_session_digest, replace_session_digest, expires_at
      ) VALUES (?1, ?2, ?3, ?4, (
        SELECT token_digest FROM ds_sessions WHERE token_digest = ?4 AND revoked_at IS NULL AND expires_at > ?6
      ), ?5)
      ON CONFLICT (browser_digest) DO UPDATE SET
        state_digest = excluded.state_digest,
        code_verifier = excluded.code_verifier,
        browser_session_digest = excluded.browser_session_digest,
        replace_session_digest = excluded.replace_session_digest,
        expires_at = excluded.expires_at,
        claimed_at = NULL
    `).bind(stateDigest, browserDigest, binding, sessionDigest, now + loginLifetime, now),
  ]);
  return state;
}

export async function claimLogin(
  db: D1Database,
  stateDigest: string,
  browserDigest: string,
  sessionDigest: string | null,
) {
  return db.prepare(`
    UPDATE ds_login_transactions SET claimed_at = ?4
    WHERE state_digest = ?1 AND browser_digest = ?2 AND browser_session_digest IS ?3
      AND claimed_at IS NULL AND expires_at > ?4
    RETURNING code_verifier AS binding
  `).bind(stateDigest, browserDigest, sessionDigest, unixTime()).first<{ binding: string }>();
}

export async function releaseLogin(db: D1Database, stateDigest: string): Promise<void> {
  await db.prepare("UPDATE ds_login_transactions SET claimed_at = NULL WHERE state_digest = ?").bind(stateDigest).run();
}

export async function discardLogin(db: D1Database, stateDigest: string): Promise<void> {
  await db.prepare("DELETE FROM ds_login_transactions WHERE state_digest = ?").bind(stateDigest).run();
}

// Recheck the transaction after the backchannel call. Logout, another sign-in, expiry
// or concurrent replacement of the previous browser session can make the claim stale.
const validClaim = `
  EXISTS (
    SELECT 1 FROM ds_login_transactions AS tx
    WHERE tx.state_digest = ?1 AND tx.claimed_at IS NOT NULL AND tx.expires_at > ?2
      AND (tx.replace_session_digest IS NULL OR EXISTS (
        SELECT 1 FROM ds_sessions AS prior
        WHERE prior.token_digest = tx.replace_session_digest
          AND prior.revoked_at IS NULL AND prior.expires_at > ?2
      ))
  )
`;

export async function establishSession(db: D1Database, stateDigest: string, grant: VerifiedAerisGrant) {
  const token = createToken();
  const tokenDigest = await digest(token);
  const userId = crypto.randomUUID();
  const now = unixTime();
  if (grant.expiresAt <= now) {
    await discardLogin(db, stateDigest);
    return null;
  }
  const { issuer, subject, grantId, expiresAt, sourceExpiresAt } = grant;
  const effectiveExpiresAt = Math.min(expiresAt, now + sessionIdleLifetime);
  const newIdentity = `
    ${validClaim} AND NOT EXISTS (SELECT 1 FROM aeris_identities WHERE issuer = ?3 AND subject = ?4)
  `;

  // D1 executes the batch in a single transaction. The mapping and session cannot
  // be partially written, and concurrent first logins observe the same identity.
  const results = await db.batch([
    db.prepare(`INSERT INTO users (id) SELECT ?5 WHERE ${newIdentity}`)
      .bind(stateDigest, now, issuer, subject, userId),
    db.prepare(`INSERT INTO aeris_identities (issuer, subject, user_id) SELECT ?3, ?4, ?5 WHERE ${newIdentity}`)
      .bind(stateDigest, now, issuer, subject, userId),
    db.prepare(`
      INSERT INTO ds_sessions (
        token_digest, user_id, issuer, subject, grant_id, created_at, expires_at, grant_source_expires_at, grant_expires_at
      )
      SELECT ?5, i.user_id, i.issuer, i.subject, ?6, ?2, ?7, ?8, ?9
      FROM aeris_identities AS i JOIN users AS u ON u.id = i.user_id
      WHERE i.issuer = ?3 AND i.subject = ?4 AND u.status != 'suspended' AND ${validClaim}
    `).bind(stateDigest, now, issuer, subject, tokenDigest, grantId, effectiveExpiresAt,
      sourceExpiresAt ?? null, sourceExpiresAt === undefined ? null : expiresAt),
    db.prepare(`
      UPDATE ds_sessions SET revoked_at = ?2
      WHERE token_digest = (SELECT replace_session_digest FROM ds_login_transactions WHERE state_digest = ?1)
        AND EXISTS (SELECT 1 FROM ds_sessions WHERE token_digest = ?3)
    `).bind(stateDigest, now, tokenDigest),
    db.prepare("DELETE FROM ds_login_transactions WHERE state_digest = ?").bind(stateDigest),
  ]);
  return results[2].meta.changes === 1 ? { token, expiresAt: effectiveExpiresAt } : null;
}

interface LocalSession extends AuthenticatedUser, VerifiedAerisGrant {
  authenticatedAt: number;
  effectiveExpiresAt: number;
  eligibility: "email_verification_required" | "ineligible";
  attestation: DsAgeAttestation;
}

const sessionJoins = `
  FROM ds_sessions AS s
  JOIN aeris_identities AS i ON i.issuer = s.issuer AND i.subject = s.subject AND i.user_id = s.user_id
  JOIN users AS u ON u.id = s.user_id
`;

const activeSession = `
  WHERE s.token_digest = ?1 AND s.revoked_at IS NULL AND s.expires_at > ?2 AND u.status != 'suspended'
`;

export const activeDsActor = `EXISTS (SELECT 1 ${sessionJoins} ${activeSession} AND s.user_id = ?3)`;
const taskGrant = activeSession.replace("s.expires_at > ?2", "coalesce(s.grant_expires_at, s.expires_at) > ?2");
const activeTaskActor = `EXISTS (SELECT 1 ${sessionJoins} ${taskGrant} AND s.user_id = ?3)`;

// Only the scheduler marks a task actor, after revalidating the existing
// Aeris grant through the trusted provider. Browser authorization is separate.
export const scheduledGrant = Symbol("scheduledGrant");
export interface TaskAuthority { readonly [scheduledGrant]?: true }

export function taskActorSql(actor?: TaskAuthority, sql = activeDsActor) {
  return actor?.[scheduledGrant] ? sql.replaceAll(activeDsActor, activeTaskActor) : sql;
}

export const recentDsAuthentication = `EXISTS (
  SELECT 1 FROM ds_sessions WHERE token_digest=?1 AND created_at>=?2-${recentAuthenticationLifetime}
)`;

export function readSession(db: D1Database, tokenDigest: string) {
  return readLocalSession(db, tokenDigest, activeSession);
}

export function readTaskGrant(db: D1Database, tokenDigest: string) {
  return readLocalSession(db, tokenDigest, taskGrant);
}

async function readLocalSession(db: D1Database, tokenDigest: string, fence: string): Promise<LocalSession | null> {
  const row = await db.prepare(`
    SELECT s.user_id AS userId, s.issuer, s.subject, s.grant_id AS grantId, s.created_at AS authenticatedAt,
      coalesce(s.grant_expires_at, s.expires_at) AS expiresAt,
      s.grant_source_expires_at AS sourceExpiry, s.expires_at AS effectiveExpiresAt,
      CASE WHEN u.email_verified_at IS NULL OR u.email_verified_at = '' OR trim(u.verified_email) = ''
        THEN 'email_verification_required'
        ELSE 'ineligible'
      END AS eligibility,
      a.declared_18_or_older AS declaration,
      a.terms_version AS termsVersion
    ${sessionJoins}
    LEFT JOIN ds_age_attestation AS a ON a.user_id = u.id AND a.revoked_at IS NULL
    ${fence}
  `).bind(tokenDigest, unixTime()).first<Omit<LocalSession, "attestation"> & {
    sourceExpiry: number | null;
    declaration: 0 | 1 | null;
    termsVersion: string | null;
  }>();
  if (!row) return null;
  const { sourceExpiry, declaration, termsVersion, ...session } = row;
  return {
    ...session,
    ...(sourceExpiry === null ? {} : { sourceExpiresAt: sourceExpiry }),
    attestation: { declared18OrOlder: declaration === 1, acceptedTermsVersion: termsVersion },
  };
}

export async function recordSessionActivity(
  db: D1Database, tokenDigest: string, session: LocalSession, grant: VerifiedAerisGrant,
): Promise<LocalSession | null> {
  const now = unixTime();
  const activityAt = "max(coalesce(last_activity_at, created_at), ?2)";
  const grantExpiry = "max(coalesce(grant_expires_at, expires_at), ?4)";
  const renewal = await db.prepare(`
    UPDATE ds_sessions
    SET last_activity_at = ${activityAt},
        expires_at = min(${grantExpiry}, ${activityAt} + ?6),
        grant_source_expires_at = coalesce(grant_source_expires_at, ?5),
        grant_expires_at = CASE WHEN ?5 IS NOT NULL THEN ${grantExpiry} END
    WHERE token_digest = ?1 AND ${activeDsActor}
      AND (grant_source_expires_at IS NULL OR grant_source_expires_at IS ?5)
  `).bind(tokenDigest, now, session.userId, grant.expiresAt, grant.sourceExpiresAt ?? null, sessionIdleLifetime).run();
  return renewal.meta.changes === 1 ? readSession(db, tokenDigest) : null;
}

export async function logout(
  db: D1Database,
  tokenDigest: string | null,
  browserDigest: string | null,
): Promise<void> {
  await db.batch([
    db.prepare("UPDATE ds_sessions SET revoked_at = ? WHERE token_digest = ? AND revoked_at IS NULL")
      .bind(unixTime(), tokenDigest),
    db.prepare(`
      DELETE FROM ds_login_transactions
      WHERE (browser_digest = ?1 AND browser_session_digest IS ?2) OR replace_session_digest = ?2
    `).bind(browserDigest, tokenDigest),
  ]);
}

export async function revokeOtherSessions(db: D1Database, actor: AuthenticatedUser, tokenDigest: string): Promise<void> {
  await db.prepare(`
    UPDATE ds_sessions SET revoked_at = ?2
    WHERE user_id = ?3 AND token_digest != ?1 AND revoked_at IS NULL AND coalesce(grant_expires_at, expires_at) > ?2
      AND ${activeDsActor}
  `).bind(tokenDigest, unixTime(), actor.userId).run();
}
