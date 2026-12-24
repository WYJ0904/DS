import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import { checkCode, codeMac, createEmailCode, destinationDigest, emailKey } from "../ds-email/crypto";
import { deliveryUrl, emailCodeLifetime, emailMaxAttempts, isEmailCode, normalizeEmail, productionDeliveryUrl } from "../ds-email/policy";
import { hasEmailConflict, type EligibilityActor } from "../ds-eligibility/store";
import { apiHeaders, apiJson } from "../http";
import { createToken, digest, isOpaqueToken, readCookie, setCookie, unixTime } from "./tokens";
import { type AerisAdapter, type AuthEnvironment } from "./native-aeris";
import { activeDsActor } from "./store";

export type RegistrationEnvironment = AuthEnvironment & { DS_EMAIL_HMAC_KEY?: string; DS_EMAIL_DELIVERY?: Fetcher };

const registerCookie = "__Host-ds-registration";
const error = (code: string, status: number) => apiJson({ error: code }, status);
const unavailable = () => error("DS_EMAIL_DELIVERY_UNAVAILABLE", 503);
const invalid = () => error("INVALID_REQUEST", 400);
const expired = () => error("DS_EMAIL_CODE_EXPIRED", 410);

export function deleteExpiredRegistrationEvents(db: D1Database, now: number) {
  return db.prepare(`DELETE FROM ds_registration_email WHERE id IN (
    SELECT id FROM ds_registration_email WHERE created_at<=? ORDER BY created_at LIMIT 100
  )`).bind(now - 86400);
}

export async function sendRegistrationCode(
  request: Request, env: RegistrationEnvironment, db: D1Database, input: Record<string, unknown>, ip: string,
) {
  if (Object.keys(input).length !== 1) return invalid();
  const email = normalizeEmail(input.email);
  if (!email) return error("DS_EMAIL_INVALID_ADDRESS", 400);
  const formal = env.DS_ENV === "production";
  const delivery = env.DS_EMAIL_DELIVERY;
  const key = env.DS_EMAIL_HMAC_KEY !== env.AERIS_CLIENT_SECRET && await emailKey(env.DS_EMAIL_HMAC_KEY);
  if (!delivery || !key || (formal && env.DS_EMAIL_VERIFICATION_ENABLED !== "true")) return unavailable();

  const incoming = readCookie(request, registerCookie);
  const browser = isOpaqueToken(incoming) ? incoming : createToken();
  const browserDigest = await digest(browser);
  const id = createToken();
  const code = createEmailCode();
  const [targetDigest, mac, group] = await Promise.all([
    destinationDigest(key, email), codeMac(key, id, browserDigest, email, code),
    ip && destinationDigest(key, "registration-network:" + ip),
  ]);
  const now = unixTime();
  const expiresAt = now + emailCodeLifetime;
  const results = await db.batch([
    deleteExpiredRegistrationEvents(db, now),
    db.prepare(`
      INSERT INTO ds_registration_email(id,browser_digest,destination_digest,address_group,code_mac,created_at,expires_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7
      WHERE (SELECT count(*) FROM ds_registration_email WHERE browser_digest=?2 AND created_at>?6-60)=0
        AND (SELECT count(*) FROM ds_registration_email WHERE destination_digest=?3 AND created_at>?6-60)=0
        AND (SELECT count(*) FROM ds_registration_email WHERE destination_digest=?3 AND created_at>?6-900)<3
        AND (SELECT count(*) FROM ds_registration_email WHERE destination_digest=?3 AND created_at>?6-86400)<8
        AND (?4='' OR (SELECT count(*) FROM ds_registration_email WHERE address_group=?4 AND created_at>?6-900)<12)
        AND NOT EXISTS (SELECT 1 FROM ds_registration_email WHERE browser_digest=?2 AND claimed_at>?6-60
          AND completed_at IS NULL AND cancelled=0)
    `).bind(id, browserDigest, targetDigest, group, mac, now, expiresAt),
  ]);
  if (results[1].meta.changes !== 1) return apiJson({ error: "DS_EMAIL_RATE_LIMITED" }, 429, { ...apiHeaders, "Retry-After": "60" });

  let accepted = false;
  try {
    const response = await delivery.fetch(formal ? productionDeliveryUrl : deliveryUrl, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, code }), redirect: "manual", signal: AbortSignal.timeout(8000),
    });
    accepted = response.status === 204;
    await response.body?.cancel();
  } catch {
    // A failed or ambiguous delivery never enables the code.
  }
  await db.batch([
    db.prepare("UPDATE ds_registration_email SET delivery=? WHERE id=?").bind(accepted ? "sent" : "failed", id),
    db.prepare(`UPDATE ds_registration_email SET cancelled=1 WHERE browser_digest=?1 AND id<>?2
      AND completed_at IS NULL AND claimed_at IS NULL
      AND EXISTS (SELECT 1 FROM ds_registration_email WHERE id=?2 AND delivery='sent')`).bind(browserDigest, id),
  ]);
  if (!accepted) return unavailable();
  return apiJson({ challengeId: id, expiresAt, resendAt: now + 60 }, 200, {
    ...apiHeaders, "Set-Cookie": setCookie(registerCookie, browser, emailCodeLifetime),
  });
}

async function finishRegistration(db: D1Database, actor: EligibilityActor, challengeId: string, claimId: string, email: string) {
  const proof = `EXISTS (SELECT 1 FROM ds_registration_email WHERE id=?5 AND claim_id=?6 AND completed_at IS NULL
    AND registered_name_digest IS NOT NULL) AND ${activeDsActor}
    AND NOT EXISTS (SELECT 1 FROM users WHERE id<>?3 AND email_verified_at IS NOT NULL
      AND email_verified_at<>'' AND lower(trim(verified_email))=?4)`;
  const owns = `EXISTS (SELECT 1 FROM ds_eligibility_emails WHERE normalized_email=?4 AND owner_user_id=?3)`;
  const args = [actor.tokenDigest, unixTime(), actor.userId, email, challengeId, claimId] as const;
  const terms = commercialEligibilityTerms.version;
  const results = await db.batch([
    db.prepare(`INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id)
      SELECT ?4,?7,?3,?3 FROM users WHERE id=?3 AND email_verified_at IS NULL AND ${proof}
      ON CONFLICT(normalized_email) DO NOTHING`).bind(...args, createToken()),
    db.prepare(`UPDATE users SET verified_email=?4, email_verified_at=strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id=?3 AND email_verified_at IS NULL AND ${proof} AND ${owns}`).bind(...args),
    db.prepare(`UPDATE ds_age_attestation SET revoked_at=max(confirmed_at,?2)
      WHERE user_id=?3 AND revoked_at IS NULL AND (declared_18_or_older<>1 OR terms_version IS NOT ?7)
      AND ${proof} AND ${owns}`).bind(...args, terms),
    db.prepare(`INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version,confirmed_at)
      SELECT ?3,1,?7,?2 WHERE ${proof} AND ${owns}
      AND NOT EXISTS (SELECT 1 FROM ds_age_attestation WHERE user_id=?3 AND revoked_at IS NULL)`).bind(...args, terms),
    db.prepare(`UPDATE ds_registration_email SET completed_at=?2 WHERE id=?5 AND claim_id=?6
      AND ${proof} AND ${owns} AND EXISTS (SELECT 1 FROM users WHERE id=?3 AND verified_email=?4 AND email_verified_at IS NOT NULL)`)
      .bind(...args),
  ]);
  return results[4].meta.changes === 1;
}

export async function registerWithEmail(
  request: Request, db: D1Database, env: RegistrationEnvironment, adapter: AerisAdapter, input: Record<string, unknown>, ip: string,
  signIn: (credentials: Record<string, unknown>, activate: (actor: EligibilityActor) => Promise<boolean>) => Promise<Response>,
) {
  const { challengeId, code, username, secret, confirm_secret: confirmation, terms_accepted: agreement, policy_versions: versions } = input;
  const email = normalizeEmail(input.email);
  if (!email || !isOpaqueToken(challengeId) || !isEmailCode(code) || typeof username !== "string" || !username.trim()
    || typeof secret !== "string" || !secret || typeof confirmation !== "string"
    || agreement !== true || input.acceptedTermsVersion !== commercialEligibilityTerms.version) return invalid();
  if (confirmation !== secret) return error("secret_mismatch", 400);
  const browser = readCookie(request, registerCookie);
  if (!isOpaqueToken(browser)) return expired();
  const key = env.DS_EMAIL_HMAC_KEY !== env.AERIS_CLIENT_SECRET && await emailKey(env.DS_EMAIL_HMAC_KEY);
  if (!key) return unavailable();
  const browserDigest = await digest(browser);
  const nameDigest = await digest(JSON.stringify([browserDigest, username.trim()]));
  const now = unixTime();
  const challenge = await db.prepare(`
    SELECT code_mac AS mac, failed_attempts AS attempts, expires_at AS expiresAt, registered_name_digest AS registered
    FROM ds_registration_email WHERE id=?1 AND browser_digest=?2 AND delivery='sent' AND cancelled=0 AND completed_at IS NULL
  `).bind(challengeId, browserDigest).first<{ mac: string; attempts: number; expiresAt: number; registered: string | null }>();
  if (!challenge || challenge.expiresAt <= now) return expired();
  if (challenge.attempts >= emailMaxAttempts) return error("DS_EMAIL_ATTEMPTS_EXHAUSTED", 429);
  if (!await checkCode(key, challenge.mac, challengeId, browserDigest, email, code)) {
    await db.prepare(`UPDATE ds_registration_email SET failed_attempts=failed_attempts+1 WHERE id=?
      AND completed_at IS NULL AND claimed_at IS NULL AND failed_attempts<${emailMaxAttempts}`).bind(challengeId).run();
    return error("DS_EMAIL_WRONG_CODE", 400);
  }

  const claimId = createToken();
  const claimed = await db.prepare(`
    UPDATE ds_registration_email SET claimed_at=?3,claim_id=?4
    WHERE id=?1 AND browser_digest=?2 AND delivery='sent' AND cancelled=0 AND completed_at IS NULL AND expires_at>?3
      AND failed_attempts<${emailMaxAttempts} AND (claimed_at IS NULL OR claimed_at<=?3-60)
      AND (registered_name_digest IS NULL OR registered_name_digest=?5)
    RETURNING registered_name_digest AS registered
  `).bind(challengeId, browserDigest, now, claimId, nameDigest).first<{ registered: string | null }>();
  if (!claimed) return error("DS_EMAIL_CHALLENGE_CHANGED", 409);
  try {
    if (await hasEmailConflict(db, email, null)) return error("DS_EMAIL_ALREADY_IN_USE", 409);
    if (!claimed.registered) {
      const { status, data } = await adapter.call("register",
        { username, secret, confirm_secret: confirmation, terms_accepted: agreement, policy_versions: versions }, { ip });
      if (status !== 201 || data.stage !== "signin_required") return error(typeof data.error === "string" ? data.error : "AUTH_UNAVAILABLE", status >= 400 ? status : 503);
      const saved = await db.prepare("UPDATE ds_registration_email SET registered_name_digest=?3 WHERE id=?1 AND claim_id=?2")
        .bind(challengeId, claimId, nameDigest).run();
      if (saved.meta.changes !== 1) return error("DS_EMAIL_CHALLENGE_CHANGED", 409);
    }
    return await signIn({ username, secret }, actor => finishRegistration(db, actor, challengeId, claimId, email));
  } finally {
    await db.prepare("UPDATE ds_registration_email SET claim_id=NULL,claimed_at=NULL WHERE id=?1 AND claim_id=?2")
      .bind(challengeId, claimId).run();
  }
}
