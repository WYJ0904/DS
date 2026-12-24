import { aerisAdapter, providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { readTaskGrant, scheduledGrant } from "../auth/store";
import type { EligibilityActor } from "../ds-eligibility/store";

/** Resolve the current trusted grant without renewing browser activity or grant lifetime. */
export async function backgroundActor(db: D1Database, env: AuthEnvironment, userId: string, sessionDigest?: string) {
  if (!env.DS_AUTH_ORIGIN) return null;
  const request = new Request(env.DS_AUTH_ORIGIN);
  const config = providerConfig(env, new URL(request.url));
  if (!config) return null;
  const adapter = aerisAdapter(config);
  const tokenDigest = sessionDigest ?? await db.prepare(`SELECT token_digest FROM ds_sessions
    WHERE user_id=? AND revoked_at IS NULL AND coalesce(grant_expires_at,expires_at)>unixepoch()
    ORDER BY coalesce(grant_expires_at,expires_at) DESC,created_at DESC LIMIT 1`)
    .bind(userId).first<string>("token_digest");
  if (!tokenDigest) return null;
  const session = await readTaskGrant(db, tokenDigest);
  if (!session || session.userId !== userId) return null;
  const recheckGrant = async () => {
    const local = await readTaskGrant(db, tokenDigest);
    return Boolean(local && local.userId === userId && local.grantId === session.grantId
      && await adapter.activeGrant(local) && await readTaskGrant(db, tokenDigest));
  };
  if (!await recheckGrant()) return null;
  const actor: EligibilityActor = { ...session, tokenDigest, [scheduledGrant]: true };
  return { actor, request, recheckGrant };
}
