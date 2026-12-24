import type { AerisAdapter } from "../auth/native-aeris";
import { isOpaqueToken, unixTime } from "../auth/tokens";
import type { VerifiedAerisGrant } from "../contracts/identity";
import type { OwnershipFactor } from "../contracts/ds-ownership";

export const ownershipPurpose = "ds_account_ownership_v1";
export const proofLifetime = 600;
export const attemptLifetime = 300;
export const attemptLimit = 8;

export interface OwnershipProof {
  id: string;
  targetSubject: string;
  label: string;
  contactMatches: boolean;
  method: OwnershipFactor;
  sessionVersion: number;
  securityVersion: number;
  issuedAt: number;
  expiresAt: number;
}

function version(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function parseOwnershipProof(
  value: unknown, actor: VerifiedAerisGrant, audience: string, binding: string, method: OwnershipFactor,
): OwnershipProof {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Missing Aeris proof");
  const proof = value as Record<string, unknown>;
  const now = unixTime();
  if (proof.iss !== actor.issuer || proof.aud !== audience || proof.actor_sub !== actor.subject
    || proof.actor_grant !== actor.grantId || proof.purpose !== ownershipPurpose || proof.binding !== binding
    || typeof proof.sub !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(proof.sub) || proof.sub === actor.subject
    || !isOpaqueToken(proof.proof_id) || typeof proof.label !== "string" || !proof.label.trim()
    || proof.label.length > 40 || [...proof.label].some(char => char < " " || char === "\u007f")
    || proof.method !== method || !version(proof.session_version) || !version(proof.security_version)
    || typeof proof.contact_matches !== "boolean" || !version(proof.iat) || !version(proof.exp)
    || proof.iat < now - 60 || proof.iat > now + 5 || proof.exp <= Math.max(now, proof.iat)
    || proof.exp > Math.min(proof.iat + proofLifetime, actor.expiresAt)) {
    throw new Error("Invalid Aeris proof");
  }
  return {
    id: proof.proof_id, targetSubject: proof.sub, label: proof.label, method,
    contactMatches: proof.contact_matches, sessionVersion: proof.session_version,
    securityVersion: proof.security_version, issuedAt: proof.iat, expiresAt: proof.exp,
  };
}

export async function activeProofIds(adapter: AerisAdapter, actor: VerifiedAerisGrant, refs: string[]) {
  const active = new Set<string>();
  for (let offset = 0; offset < refs.length; offset += attemptLimit) {
    const batch = refs.slice(offset, offset + attemptLimit);
    const result = await adapter.call("ownership_status", { refs: batch }, { grant: actor.grantId });
    const ids: unknown = result.data.active;
    if (result.status !== 200 || !Array.isArray(ids)
      || ids.some(id => !isOpaqueToken(id) || !batch.includes(id)) || new Set(ids).size !== ids.length) {
      throw new Error("Invalid Aeris ownership status");
    }
    for (const id of ids) active.add(id);
  }
  return active;
}
