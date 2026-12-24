import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import type { MergeActor } from "../ds-account-merge/store";

export async function hasWalletMergeSchema(db: D1Database) {
  return await db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type='view' AND name='ds_wallet_owners'")
    .first("ok") === 1;
}

export async function readWalletMergeConsent(db: D1Database, actor: MergeActor, id: string) {
  const row = await db.prepare(`SELECT m.wallet_consent_until AS expiresAt,
    coalesce(m.wallet_consent_until>unixepoch(),0) AS active
    FROM ds_account_merge_members m JOIN ds_account_merges j ON j.id=m.merge_id
    WHERE m.user_id=?3 AND m.merge_id=?4 AND m.issuer=?5 AND m.subject=?6 AND j.sandbox_id=?7 AND ${activeDsActor}`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, id, actor.issuer, actor.subject, actor.sandbox)
    .first<{ expiresAt: number | null; active: number }>();
  return row && { expiresAt: row.expiresAt, active: row.active === 1 };
}

export async function walletMergeConsent(db: D1Database, actor: MergeActor, id: string,
  version: string | null, expiresAt: number | null) {
  const row = await db.prepare(`UPDATE ds_account_merge_members SET wallet_consent_until=?4
    WHERE merge_id=?5 AND user_id=?3 AND issuer=?6 AND subject=?7 AND ${activeDsActor}
      AND EXISTS (SELECT 1 FROM ds_account_merges j WHERE j.id=?5 AND j.sandbox_id=?8
        AND (?9 IS NULL OR j.version=?9) AND j.state NOT IN ('COMMITTED','COMPENSATING','COMPENSATED','CANCELLED'))
      AND (?4 IS NULL OR ?4>unixepoch()) RETURNING user_id`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, expiresAt, id, actor.issuer, actor.subject, actor.sandbox, version).first();
  return row !== null;
}
