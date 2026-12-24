import { providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { base64Url, createToken, unixTime } from "../auth/tokens";
import { getActiveRechargeBonusRule } from "../ds-admin/task74-config";
import type { EligibilityActor } from "../ds-eligibility/store";

export type BonusQuote = { version: number; paidMember: boolean; micros: number };
export type BonusEnv = AuthEnvironment & { DS_SHARED_WALLET_SECRET?: string; DS_SHARED_WALLET_ENABLED?: string };

async function paidMembership(env: BonusEnv, actor: EligibilityActor) {
  const cfg = env.DS_AUTH_ORIGIN && providerConfig(env, new URL(env.DS_AUTH_ORIGIN));
  const secret = env.DS_SHARED_WALLET_SECRET;
  if (!cfg || cfg.issuer !== actor.issuer || cfg.endpoint !== cfg.issuer || !secret || secret === cfg.clientSecret
    || env.DS_SHARED_WALLET_ENABLED !== "true" || !/^[a-zA-Z0-9_-]{43}$/u.test(secret)) throw Error("MEMBERSHIP_UNAVAILABLE");
  const nonce = createToken();
  const timestamp = String(unixTime());
  const version = "recharge.membership.v1";
  const body = JSON.stringify({ version, subject: actor.subject });
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const proof = await crypto.subtle.sign("HMAC", key, encoder.encode([
    "ds-native-v1", cfg.issuer, cfg.origin, cfg.clientId, timestamp, nonce, body,
  ].join("\n")));
  const response = await fetch(cfg.issuer + "/api/internal/ds-recharge-membership/v1", {
    method: "POST", body, cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(8000),
    headers: { "Content-Type": "application/json", "X-DS-Client": cfg.clientId, "X-DS-Time": timestamp,
      "X-DS-Nonce": nonce, "X-DS-Proof": base64Url(new Uint8Array(proof)) },
  });
  if (response.status !== 200 || response.redirected) throw Error("MEMBERSHIP_UNAVAILABLE");
  const reply = await response.json<Record<string, unknown>>();
  if (!reply.ok || reply.version !== version || reply.nonce !== nonce || typeof reply.paidMember !== "boolean"
    || typeof reply.asOf !== "string" || !(Math.abs(Date.parse(reply.asOf) - Date.now()) < 30000)) throw Error("MEMBERSHIP_UNAVAILABLE");
  return reply.paidMember;
}

export async function bonusQuote(db: D1Database, env: BonusEnv, actor: EligibilityActor): Promise<BonusQuote> {
  const rule = await getActiveRechargeBonusRule(db);
  const paidMember = rule.standardBonus888Micros !== rule.memberBonus888Micros && await paidMembership(env, actor);
  return { version: rule.versionNumber, paidMember, micros: paidMember ? rule.memberBonus888Micros : rule.standardBonus888Micros };
}
