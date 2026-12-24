import { activeAdmin } from "../ds-admin/actor";
import { recentDsAuthentication } from "../auth/store";

/** Finance permissions are explicit grants on a DS administrator's current role.
 * Bind ?1 to the session digest, ?2 to server unix seconds, ?3 to the actor.
 * Include this predicate in the write or replay lookup itself. */
const financeGrant = (grant: string) => `(${activeAdmin}
  AND EXISTS (SELECT 1 FROM ds_access_roles r WHERE r.user_id=?3 AND (${grant}))
  AND NOT EXISTS (SELECT 1 FROM ds_admin_deletions WHERE user_id=?3 AND restored_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3))`;

export const walletFinanceActor = financeGrant("r.billing_reconcile=1");
export const walletAdjustmentActor = financeGrant("r.billing_adjust=1");
export const walletAuditActor = financeGrant("r.billing_reconcile=1 OR r.billing_adjust=1");
export const walletFinancialStepUp = recentDsAuthentication.replace("?2", "unixepoch()");

/** Use a bound parameter or an internal SQL column for the effective owner. */
export const walletFinanceTarget = (ownerSql: string) => `(${ownerSql}<>?3
  AND EXISTS (SELECT 1 FROM users target WHERE target.id=${ownerSql} AND target.status<>'suspended')
  AND NOT EXISTS (SELECT 1 FROM ds_admin_deletions d WHERE d.user_id=${ownerSql} AND d.restored_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id=${ownerSql})
  AND NOT EXISTS (SELECT 1 FROM ds_access_roles privileged WHERE privileged.user_id=${ownerSql}
    AND privileged.role IN ('admin','super_admin')))`;
