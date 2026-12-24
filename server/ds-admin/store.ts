import type { AerisAdapter } from "../auth/native-aeris";
import { activeDsActor, recentDsAuthentication } from "../auth/store";
import { unixTime } from "../auth/tokens";
import type { AdminUser, AdminUserDetails } from "../contracts/ds-admin";
import type { VerifiedAerisGrant } from "../contracts/identity";
import type { EligibilityActor } from "../ds-eligibility/store";
import { activeAdmin, adminArgs, type AdminActor } from "./actor";

const summary = `SELECT u.id, u.created_at AS createdAt, u.status AS localStatus, p.display_name AS displayName,
  coalesce(ar.role,'user') AS role, d.deletion_id IS NOT NULL AS deleted,
  (SELECT action FROM ds_account_restrictions WHERE user_id=u.id ORDER BY id DESC LIMIT 1) AS restriction,
  EXISTS (SELECT 1 FROM ds_admin_grant_revocations z
    WHERE z.user_id=u.id AND z.revoked_at IS NULL AND z.expires_at>unixepoch()) AS revocationsPending`;
const users = `FROM users u
  LEFT JOIN ds_admin_profiles p ON p.user_id=u.id
  LEFT JOIN ds_access_roles ar ON ar.user_id=u.id
  LEFT JOIN ds_admin_deletions d ON d.user_id=u.id AND d.restored_at IS NULL`;
const roleFence = `EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role=?4)`;
const visible = `(${activeAdmin} AND ${roleFence} AND (?4='super_admin' OR ar.role IS NULL OR ar.role='user'))`;

export type AdminAction = "profile" | "disable" | "ban" | "enable" | "unban" | "delete" | "restore"
  | "grant_admin" | "revoke_admin";

export function listUsers(db: D1Database, actor: AdminActor, query: string, page: number, roles: boolean) {
  const pageSize = 20;
  const match = `(?5='' OR instr(lower(u.id),lower(?5))>0
    OR instr(lower(coalesce(p.display_name,'')),lower(?5))>0
    OR instr(lower(coalesce(u.verified_email,'')),lower(?5))>0)`;
  const roleView = `(?6=0 OR ar.role IN ('super_admin','admin') OR (?5<>'' AND u.status<>'suspended'))`;
  return db.prepare(`${summary} ${users} WHERE ${visible} AND ${match} AND ${roleView}
    ORDER BY u.created_at DESC,u.id LIMIT ?7 OFFSET ?8`).bind(
    ...adminArgs(actor), actor.role, query, roles ? 1 : 0, pageSize + 1, (page - 1) * pageSize,
  ).all<AdminUser>().then(({ results }) => ({
    users: results.slice(0, pageSize), page, hasMore: results.length > pageSize,
  }));
}

export function readUser(db: D1Database, actor: AdminActor, userId: string) {
  return db.prepare(`${summary}, u.verified_email AS dsEmail, u.email_verified_at AS dsEmailVerifiedAt,
    (SELECT issuer FROM aeris_identities WHERE user_id=u.id ORDER BY issuer LIMIT 1) AS issuer
    ${users} WHERE ${visible} AND u.id=?5`)
    .bind(...adminArgs(actor), actor.role, userId).first<AdminUserDetails>();
}

export function recordAdminAction(
  db: D1Database, actor: AdminActor, userId: string, action: AdminAction, displayName: string | null,
) {
  const event = crypto.randomUUID();
  return db.prepare(`INSERT INTO ds_admin_events (id,actor_user_id,actor_role,user_id,action,previous_value,new_value)
    SELECT ?5,?3,?4,u.id,?6,
      CASE WHEN ?6='profile' THEN (SELECT display_name FROM ds_admin_profiles WHERE user_id=u.id)
        WHEN ?6 IN ('grant_admin','revoke_admin') THEN coalesce((SELECT role FROM ds_access_roles WHERE user_id=u.id),'user')
        ELSE u.status END,?7
    FROM users u WHERE u.id=?8 AND ${activeAdmin} AND ${roleFence}
      AND (?6 NOT IN ('grant_admin','revoke_admin') OR ${recentDsAuthentication}) RETURNING id`)
    .bind(...adminArgs(actor), actor.role, event, action, displayName, userId).first<{ id: string }>();
}

export function ownerBindingOpen(db: D1Database, actor: EligibilityActor) {
  return db.prepare(`SELECT 1 AS open WHERE ${activeDsActor}
    AND NOT EXISTS (SELECT 1 FROM ds_access_roles WHERE role='super_admin')
    AND NOT EXISTS (SELECT 1 FROM ds_admin_events WHERE action='bind_owner')`).bind(...adminArgs(actor)).first();
}

export function bindOwner(db: D1Database, actor: EligibilityActor) {
  return db.prepare(`INSERT INTO ds_admin_events(id,actor_user_id,actor_role,user_id,action)
    SELECT ?4,?3,'user',?3,'bind_owner' WHERE ${activeDsActor}
      AND ${recentDsAuthentication}
      AND EXISTS (SELECT 1 FROM ds_sessions WHERE token_digest=?1 AND issuer=?5 AND subject=?6)
      AND NOT EXISTS (SELECT 1 FROM ds_access_roles WHERE role='super_admin')
      AND NOT EXISTS (SELECT 1 FROM ds_admin_events WHERE action='bind_owner')
    RETURNING id`).bind(...adminArgs(actor), crypto.randomUUID(), actor.issuer, actor.subject).first<{ id: string }>();
}

export async function flushGrantRevocations(db: D1Database, adapter: AerisAdapter, actor: AdminActor, userId: string) {
  const { results } = await db.prepare(`SELECT grant_id AS grantId, issuer, subject, expires_at AS expiresAt
    FROM ds_admin_grant_revocations WHERE user_id=?5 AND issuer=?6 AND revoked_at IS NULL AND expires_at>?2
      AND ${activeAdmin} AND ${roleFence}
    ORDER BY expires_at,grant_id LIMIT 8`).bind(...adminArgs(actor), actor.role, userId, actor.issuer).all<VerifiedAerisGrant>();
  await Promise.allSettled(results.map(async grant => {
    await adapter.revokeGrant(grant);
    await db.prepare("UPDATE ds_admin_grant_revocations SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL")
      .bind(unixTime(), grant.grantId).run();
  }));
}
