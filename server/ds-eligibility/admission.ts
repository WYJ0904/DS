import { aerisAdapter, commercialAdmissionEnabled, providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { readSession } from "../auth/store";
import { digest, isOpaqueToken, readCookie, sessionCookie, unixTime } from "../auth/tokens";
import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import { apiJson } from "../http";
import { evaluateEligibility } from "./service";
import type { EligibilityActor } from "./store";

export async function commercialAdmissionReady(db: D1Database, actor: EligibilityActor, adapter: ReturnType<typeof aerisAdapter>, sandbox?: string) {
  const row = await db.prepare(`
    SELECT EXISTS (SELECT 1 FROM ds_account_merge_members m JOIN ds_account_merges j ON j.id=m.merge_id
        WHERE m.user_id=u.id AND j.state NOT IN ('COMPENSATED','CANCELLED')) AS mergeMember,
      NOT EXISTS (SELECT 1 FROM users d WHERE d.id<>u.id
        AND d.email_verified_at IS NOT NULL AND d.email_verified_at<>''
        AND lower(trim(d.verified_email))=e.normalized_email) AS uniqueEmail
    FROM ds_sessions s JOIN users u ON u.id=s.user_id
    JOIN ds_age_attestation a ON a.user_id=u.id AND a.revoked_at IS NULL
    JOIN ds_eligibility_emails e ON e.normalized_email=lower(trim(u.verified_email)) AND e.owner_user_id=u.id
    WHERE s.token_digest=?1 AND s.user_id=?2 AND s.revoked_at IS NULL AND s.expires_at>?3
      AND u.status<>'suspended' AND u.email_verified_at IS NOT NULL AND u.email_verified_at<>''
      AND a.declared_18_or_older=1 AND a.terms_version=?4
  `).bind(actor.tokenDigest, actor.userId, unixTime(), commercialEligibilityTerms.version)
    .first<{ mergeMember: number; uniqueEmail: number }>();
  if (!row) return false;
  if (!row.mergeMember) return row.uniqueEmail === 1;
  const result = await evaluateEligibility(db, adapter, actor, { terms: commercialEligibilityTerms, sandbox });
  return result?.decision.status === "READY";
}

export async function requireCommercialAdmission(request: Request, env: AuthEnvironment, url: URL) {
  if (!commercialAdmissionEnabled(env)) return null;
  const token = readCookie(request, sessionCookie);
  if (token === null) return apiJson({ error: "AUTHENTICATION_REQUIRED" }, 401);
  if (!isOpaqueToken(token)) return apiJson({ error: "SESSION_INVALID" }, 401);
  const db = env.DB;
  const config = providerConfig(env, url);
  if (!db || !config) return apiJson({ error: "ELIGIBILITY_UNAVAILABLE" }, 503);
  try {
    const tokenDigest = await digest(token);
    const session = await readSession(db, tokenDigest);
    if (!session) return apiJson({ error: "SESSION_INVALID" }, 401);
    return await commercialAdmissionReady(db, { ...session, tokenDigest }, aerisAdapter(config), env.DS_ACCOUNT_MERGE_SANDBOX)
      ? null : apiJson({ error: "ELIGIBILITY_REQUIRED" }, 403);
  } catch {
    return apiJson({ error: "ELIGIBILITY_UNAVAILABLE" }, 503);
  }
}
