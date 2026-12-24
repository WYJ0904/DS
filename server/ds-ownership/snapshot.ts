import { checkedSession } from "../auth/native-routes";
import { unixTime } from "../auth/tokens";
import type { AerisAdapter } from "../auth/native-aeris";
import { activeProofIds } from "./provider";
import { isLiveProof, readContact, readProofs, revokeProofs, type OwnershipActor } from "./store";

export async function checkedOwnershipProofs(db: D1Database, adapter: AerisAdapter, actor: OwnershipActor) {
  const candidates = (await readProofs(db, actor)).filter(row => isLiveProof(row, unixTime())).map(row => row.id);
  const active = await activeProofIds(adapter, actor, candidates);
  await revokeProofs(db, actor, candidates.filter(id => !active.has(id)));

  // Re-read after the backchannel to catch a concurrent local revoke, email change
  // or session switch. A proof inserted during the call waits for the next check.
  const current = await readProofs(db, actor);
  const now = unixTime();
  const proofs = current.filter(row => !isLiveProof(row, now) || active.has(row.id));
  return { proofs, active, now };
}

// Server-side input for a later merge preview. Each privileged caller must read
// again at its own decision point. IDs are never accepted as proof from clients.
export async function verifiedOwnershipSources(db: D1Database, adapter: AerisAdapter, tokenDigest: string) {
  const session = await checkedSession(db, adapter, tokenDigest);
  if (!session) return [];
  const actor = { ...session, tokenDigest };
  if (!await readContact(db, actor)) return [];
  const { proofs, active, now } = await checkedOwnershipProofs(db, adapter, actor);
  return proofs.filter(row => isLiveProof(row, now) && active.has(row.id)).map(row => ({
    issuer: actor.issuer, subject: row.targetSubject, proofId: row.id, expiresAt: row.expiresAt,
  }));
}
