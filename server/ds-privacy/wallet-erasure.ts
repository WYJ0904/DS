import { base64Url } from "../auth/tokens";

type Subject = { issuer: string; subject: string; lifecycle?: boolean };
type WalletSnapshot = {
  userId: string | null;
  ownerId: string | null;
  revision: string | null;
  balance: string;
  requiresAcknowledgement: number;
  erased: number;
  paid?: string; gift?: string; protected?: number; blocked?: number;
};
type Preparation = Subject & { inactivity?: boolean; intentId: string; walletRevision: string; acknowledged: boolean };
type PreparedWallet = { intentId: string; expiresAt: number };
type PrepareDenied = "WALLET_CHANGED" | "WALLET_ACK_REQUIRED" | "WALLET_PREPARATION_CONFLICT" | "WALLET_PREPARATION_EXPIRED";
const leaseSeconds = 30;
const encoder = new TextEncoder();

const walletSnapshot = `SELECT i.user_id AS userId,o.owner_id AS ownerId,v.revision,
    coalesce(CAST(b.balance_micros AS TEXT),'0') AS balance,
    coalesce(b.balance_micros>0,0) AS requiresAcknowledgement,
    (e.id IS NOT NULL) AS erased
  FROM (SELECT ?1 AS issuer,?2 AS subject) a
  LEFT JOIN aeris_identities i ON i.issuer=a.issuer AND i.subject=a.subject
  LEFT JOIN ds_wallet_owners o ON o.user_id=i.user_id
  LEFT JOIN ds_wallet_balances b ON b.owner_id=o.owner_id
  LEFT JOIN ds_wallet_erasure_revisions v ON v.owner_id=o.owner_id
  LEFT JOIN ds_account_erasures e ON e.issuer=a.issuer AND e.subject=a.subject
  WHERE i.user_id IS NULL OR b.owner_id IS NOT NULL`;

const lifecycleSnapshot = `SELECT w.*, l.paid,l.gift,l.protected,l.blocked FROM (${walletSnapshot}) w
  JOIN ds_lifecycle_wallet l ON l.user_id=w.userId AND l.owner_id=w.ownerId AND l.issuer=?1 AND l.subject=?2`;

function readSnapshot(db: D1Database, scope: Subject) {
  return db.prepare(scope.lifecycle ? lifecycleSnapshot : walletSnapshot).bind(scope.issuer, scope.subject).first<WalletSnapshot>();
}

async function revisionProof(secret: string, scope: Subject, wallet: WalletSnapshot) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const state = JSON.stringify(["ds-wallet-erasure-revision-v1", scope.issuer, scope.subject, wallet.userId,
    wallet.ownerId, wallet.revision, wallet.balance, wallet.erased,
    ...(scope.lifecycle ? ["lifecycle.v1", wallet.paid, wallet.gift, wallet.protected, wallet.blocked] : [])]);
  return base64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(state))));
}

export async function walletErasureStatus(db: D1Database, secret: string, scope: Subject) {
  const wallet = await readSnapshot(db, scope);
  if (!wallet && scope.lifecycle) {
    const match = await db.prepare(`SELECT 1 FROM aeris_identities WHERE issuer=?1 AND subject=?2
      UNION ALL SELECT 1 FROM ds_account_erasures WHERE issuer=?1 AND subject=?2 LIMIT 1`)
      .bind(scope.issuer, scope.subject).first();
    if (!match) return { unlinked: true };
  }
  if (!wallet) throw new Error("WALLET_STATUS_UNAVAILABLE");
  return { ...(scope.lifecycle ? { paid: wallet.paid, gift: wallet.gift, protected: wallet.protected === 1,
    blocked: wallet.blocked === 1 } : {}), requiresAcknowledgement: wallet.requiresAcknowledgement === 1, walletRevision: await revisionProof(secret, scope, wallet) };
}

// The HMAC is computed outside D1. Compare its exact underlying snapshot again
// in the acquisition write, which serializes with every wallet movement.
export async function prepareWalletErasure(db: D1Database, secret: string, input: Preparation): Promise<PreparedWallet | PrepareDenied> {
  const snapshot = await readSnapshot(db, input);
  if (!snapshot) throw new Error("WALLET_STATUS_UNAVAILABLE");
  if (snapshot.protected || snapshot.blocked || snapshot.erased || input.walletRevision !== await revisionProof(secret, input, snapshot)) return "WALLET_CHANGED";
  const automatic = input.lifecycle && input.inactivity && !input.acknowledged;
  if (snapshot.requiresAcknowledgement && !input.acknowledged && !automatic) return "WALLET_ACK_REQUIRED";
  const { issuer, subject, intentId, walletRevision, acknowledged } = input;
  const acknowledgement = Number(acknowledged);
  const query = input.lifecycle ? lifecycleSnapshot : walletSnapshot;
  type Lease = { issuer: string; subject: string; walletRevision: string; acknowledged: number; expiresAt: number;
    active: number };
  const [, , preparation, current] = await db.batch<Lease | WalletSnapshot>([
    // Keep expired IDs longer than the signature replay window. A retry can
    // never extend its own lease or reuse an expired ID from this window.
    db.prepare("DELETE FROM ds_wallet_erasure_preparations WHERE expires_at<unixepoch()-600 AND id<>?").bind(intentId),
    db.prepare(`WITH wallet AS (${query})
      INSERT INTO ds_wallet_erasure_preparations(id,issuer,subject,owner_id,wallet_revision,acknowledged,expires_at)
      SELECT ?3,?1,?2,w.ownerId,?4,?5,unixepoch()+${leaseSeconds} FROM wallet w
      WHERE w.userId IS ?6 AND w.ownerId IS ?7 AND w.revision IS ?8 AND w.balance=?9 AND w.erased=0
        ${automatic ? "" : "AND (w.requiresAcknowledgement=0 OR ?5=1)"}
        ${input.lifecycle ? "AND w.paid=?10 AND w.gift=?11 AND w.protected=0 AND w.blocked=0" : ""}
        AND NOT EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences f
          WHERE f.owner_id=w.ownerId OR (f.issuer=?1 AND f.subject=?2))
      ON CONFLICT(id) DO NOTHING`).bind(issuer, subject, intentId, walletRevision, acknowledgement,
      snapshot.userId, snapshot.ownerId, snapshot.revision, snapshot.balance,
      ...(input.lifecycle ? [snapshot.paid, snapshot.gift] : [])),
    db.prepare(`SELECT issuer,subject,wallet_revision AS walletRevision,acknowledged,expires_at AS expiresAt,
      (sealed_at IS NULL AND expires_at>unixepoch()) AS active
      FROM ds_wallet_erasure_preparations WHERE id=?`).bind(intentId),
    db.prepare(query).bind(issuer, subject),
    ...(input.lifecycle ? [db.prepare(`INSERT INTO ds_lifecycle_pins(intent,issuer,subject,pinned_at)
      SELECT id,issuer,subject,unixepoch() FROM ds_wallet_erasure_preparations
      WHERE id=? AND issuer=? AND subject=? AND wallet_revision=? AND sealed_at IS NULL AND expires_at>unixepoch()
      ON CONFLICT(intent) DO NOTHING`).bind(intentId, issuer, subject, walletRevision)] : []),
  ]);
  const actual = current.results[0] as WalletSnapshot | undefined;
  if (!actual) throw new Error("WALLET_STATUS_UNAVAILABLE");
  if (actual.erased || actual.userId !== snapshot.userId || actual.ownerId !== snapshot.ownerId
    || actual.revision !== snapshot.revision || actual.balance !== snapshot.balance) return "WALLET_CHANGED";
  const lease = preparation.results[0] as Lease | undefined;
  if (!lease || lease.issuer !== issuer || lease.subject !== subject
    || lease.walletRevision !== walletRevision || lease.acknowledged !== acknowledgement) return "WALLET_PREPARATION_CONFLICT";
  if (!lease.active) return "WALLET_PREPARATION_EXPIRED";
  return { intentId, expiresAt: lease.expiresAt };
}
