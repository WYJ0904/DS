import { aerisAdapter, providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { checkedSession } from "../auth/native-routes";
import { activeDsActor } from "../auth/store";
import { digest, isOpaqueToken, readCookie, sessionCookie, unixTime } from "../auth/tokens";
import type { AdminRole } from "../contracts/ds-admin";
import type { EligibilityActor } from "../ds-eligibility/store";
import { apiJson, bodyIsEmpty, sameOriginMutation } from "../http";

export interface AdminActor extends EligibilityActor {
  role: AdminRole;
}

export const activeAdmin = `(${activeDsActor} AND EXISTS
  (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role IN ('admin','super_admin')))`;

export function adminArgs(actor: EligibilityActor) {
  return [actor.tokenDigest, unixTime(), actor.userId] as const;
}

export const adminContext = (actor: EligibilityActor) => digest("ds-admin-context-v1:" + actor.tokenDigest);

export async function adminRequestAllowed(request: Request) {
  const url = new URL(request.url);
  if (request.method !== "GET") return sameOriginMutation(request, url);
  const origin = request.headers.get("Origin");
  return request.headers.get("X-DS-CSRF") === "1" && (origin === null || origin === url.origin)
    && request.headers.get("Sec-Fetch-Site") !== "cross-site" && await bodyIsEmpty(request);
}

export async function adminSession(request: Request, env: AuthEnvironment) {
  const token = readCookie(request, sessionCookie);
  if (!isOpaqueToken(token)) return apiJson({ error: "AUTHENTICATION_REQUIRED" }, 401);
  const config = providerConfig(env, new URL(request.url));
  const db = env.DB;
  if (!config || !db) return apiJson({ error: "ADMIN_UNAVAILABLE" }, 503);
  const adapter = aerisAdapter(config);
  const tokenDigest = await digest(token);
  const session = await checkedSession(db, adapter, tokenDigest);
  if (!session) return apiJson({ error: "SESSION_INVALID" }, 401);
  return { db, adapter, actor: { ...session, tokenDigest } };
}

export async function readAdminRole(db: D1Database, actor: EligibilityActor) {
  return db.prepare(`SELECT role FROM ds_access_roles WHERE user_id=?3 AND ${activeAdmin}`)
    .bind(...adminArgs(actor)).first<AdminRole>("role");
}

export async function requireAdmin(request: Request, env: AuthEnvironment): Promise<
  { db: D1Database; actor: AdminActor } | Response
> {
  const session = await adminSession(request, env);
  if (session instanceof Response) return session;
  const role = await readAdminRole(session.db, session.actor);
  if (!role) return apiJson({ error: "ADMIN_REQUIRED" }, 403);
  return { db: session.db, actor: { ...session.actor, role } };
}
