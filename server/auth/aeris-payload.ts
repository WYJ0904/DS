import { providerConfig, type AuthEnvironment } from "./native-aeris";
import { unixTime } from "./tokens";
import { readJsonObject } from "../http";

const encoder = new TextEncoder();
const proofPattern = /^[A-Za-z0-9_-]{43}$/u;
const subjectPattern = /^[A-Za-z0-9._:-]{1,128}$/u;

type SignedPurpose =
  | "aeris-operations-v1"
  | "aeris-ai-v1"
  | "ds-shared-wallet-v1"
  | "ds-account-erasure-v1"
  | "ds-account-erasure-wallet-v1"
  | "ds-account-erasure-wallet-prepare-v1"
  | "aeris-admin-read-v1"
  | "aeris-admin-write-v1"
  | "aeris-admin-wallet-adjust-v1"
  | "aeris-admin-config-v1";

export type AdminControlPurpose =
  | "aeris-admin-read-v1"
  | "aeris-admin-write-v1"
  | "aeris-admin-wallet-adjust-v1"
  | "aeris-admin-config-v1";

const noncePattern = /^[A-Za-z0-9_-]{22,64}$/u;

export function isAdminControlPurpose(purpose: SignedPurpose): purpose is AdminControlPurpose {
  return purpose === "aeris-admin-read-v1"
    || purpose === "aeris-admin-write-v1"
    || purpose === "aeris-admin-wallet-adjust-v1"
    || purpose === "aeris-admin-config-v1";
}

export async function authenticatedPayload(request: Request, env: AuthEnvironment & { DS_OPERATIONS_SECRET?: string; DS_ADMIN_CONTROL_SECRET?: string; DS_SHARED_STORAGE_SECRET?: string; DS_ACCOUNT_ERASURE_SECRET?: string; DS_SHARED_WALLET_SECRET?: string }, purpose: SignedPurpose):
  Promise<(Record<string, unknown> & { issuer: string; subject: string }) | null> {
  const url = new URL(request.url);
  const config = providerConfig(env, url);
  const wallet = purpose === "ds-shared-wallet-v1" || purpose === "aeris-ai-v1";
  const operations = purpose === "aeris-operations-v1";
  const adminControl = isAdminControlPurpose(purpose);
  const secret = adminControl ? env.DS_ADMIN_CONTROL_SECRET : operations ? env.DS_OPERATIONS_SECRET : wallet ? env.DS_SHARED_WALLET_SECRET : env.DS_ACCOUNT_ERASURE_SECRET;
  if (adminControl && [env.DS_SHARED_WALLET_SECRET, env.DS_ACCOUNT_ERASURE_SECRET, env.DS_SHARED_STORAGE_SECRET, env.DS_OPERATIONS_SECRET].includes(secret)) return null;
  if (operations && [env.DS_SHARED_WALLET_SECRET, env.DS_ACCOUNT_ERASURE_SECRET, env.DS_SHARED_STORAGE_SECRET, env.DS_ADMIN_CONTROL_SECRET].includes(secret)) return null;
  if (wallet && secret === env.DS_ACCOUNT_ERASURE_SECRET) return null;
  if (!config || config.origin !== url.origin || !secret || secret === config.clientSecret
    || !proofPattern.test(secret) || url.search || request.headers.has("Origin")) return null;
  const timestamp = request.headers.get("X-DS-Time") ?? "";
  const proof = request.headers.get("X-DS-Proof") ?? "";
  const nonce = adminControl ? (request.headers.get("X-DS-Nonce") ?? "") : "";
  if (request.headers.get("X-DS-Client") !== config.clientId || !/^\d{10}$/u.test(timestamp)
    || Math.abs(unixTime() - Number(timestamp)) > 300 || !proofPattern.test(proof)) return null;
  if (adminControl && !noncePattern.test(nonce)) return null;

  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json" || !request.body) return null;
  // Preserve the signed wire representation and bound unauthenticated input.
  const body = new Uint8Array(adminControl ? 65536 : wallet ? 8192 : 1024);
  let length = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (length + part.value.byteLength > body.length) {
        await reader.cancel();
        return null;
      }
      body.set(part.value, length);
      length += part.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body.subarray(0, length));
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = adminControl
    ? [purpose, config.issuer, config.origin, config.clientId, timestamp, nonce, raw].join("\n")
    : [purpose, config.issuer, config.origin, config.clientId, timestamp, raw].join("\n");
  const signature = Uint8Array.from(atob(proof.replaceAll("-", "+").replaceAll("_", "/") + "="), code => code.charCodeAt(0));
  if (!await crypto.subtle.verify("HMAC", key, signature, encoder.encode(signed))) return null;
  if (adminControl) {
    if (!env.DB) return null;
    const nowSec = unixTime();
    try {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM ds_task74_request_nonces WHERE expires_at <= ?1").bind(nowSec),
        env.DB.prepare("INSERT INTO ds_task74_request_nonces(nonce,purpose,expires_at,created_at) VALUES(?1,?2,?3,?4)")
          .bind(nonce, purpose, nowSec + 600, nowSec),
      ]);
    } catch {
      return null;
    }
  }
  const payload = await readJsonObject(new Response(raw,
    { headers: { "Content-Type": "application/json" } }), body.length);
  return payload.issuer === config.issuer && typeof payload.subject === "string" && subjectPattern.test(payload.subject)
    ? { ...payload, issuer: config.issuer, subject: payload.subject } : null;
}
