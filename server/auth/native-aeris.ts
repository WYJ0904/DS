import { readJsonObject } from "../http";
import { commercialEligibilityTerms, eligibilityTerms, formalEligibilityTerms } from "../contracts/ds-eligibility";
import type { VerifiedAerisGrant } from "../contracts/identity";
import {
  aerisGrantLifetime, aerisRenewalWindow, aerisSourceLifetime, base64Url, createToken,
  isOpaqueToken, legacyAerisGrantLifetime, unixTime,
} from "./tokens";

export type AuthEnvironment = Omit<Env,
  "DS_ENV" | "DS_AERIS_SSO_ENABLED" | "DS_AUTH_ORIGIN" | "DS_AUTH_ALT_ORIGIN" |
  "DS_OWNERSHIP_ENABLED" | "DS_OWNERSHIP_ORIGIN" | "DS_OWNERSHIP_AERIS_ORIGIN" |
  "DS_MERGE_PREVIEW_ENABLED" | "DS_MERGE_PREVIEW_ORIGIN" | "AERIS_ISSUER" | "AERIS_CLIENT_ID"> & {
  DS_ENV?: string;
  DS_EMAIL_VERIFICATION_ENABLED?: string;
  DS_TERMS_VERSION?: string;
  DS_AERIS_SSO_ENABLED?: string;
  DS_AUTH_ORIGIN?: string;
  DS_AUTH_ALT_ORIGIN?: string;
  DS_OWNERSHIP_ENABLED?: string;
  DS_OWNERSHIP_ORIGIN?: string;
  DS_OWNERSHIP_AERIS_ORIGIN?: string;
  DS_MERGE_PREVIEW_ENABLED?: string;
  DS_MERGE_PREVIEW_ORIGIN?: string;
  DS_ACCOUNT_MERGE_SANDBOX?: string;
  DS_ELIGIBILITY_ENABLED?: string;
  AERIS_ISSUER?: string;
  AERIS_CLIENT_ID?: string;
  AERIS_CLIENT_SECRET?: string;
};

export const formalDsOrigin = "https://ds.thewyj.uk";

const formalRegistration = {
  origin: formalDsOrigin,
  issuer: "https://thewyj.uk",
  clientId: "ds-production-v1",
} as const;

const formalSecretPrefix = "dsprod_v1_";
const formalSecret = /^dsprod_v1_[A-Za-z0-9_-]{43,86}$/;

function formalOrigin(env: AuthEnvironment, url: URL) {
  return url.origin === formalRegistration.origin && env.DS_AUTH_ORIGIN === formalRegistration.origin;
}

export function acceptsFormalRequest(env: AuthEnvironment, request: Request, url: URL) {
  const host = request.headers.get("Host");
  const origin = request.headers.get("Origin");
  return formalOrigin(env, url)
    && (host === null || host === url.host)
    && (origin === null || origin === url.origin)
    && request.headers.get("Sec-Fetch-Site") !== "cross-site";
}

export function accountEligibilityTerms(env: AuthEnvironment) {
  if (commercialAdmissionEnabled(env)) return commercialEligibilityTerms;
  return env.DS_ENV === "production" ? formalEligibilityTerms : eligibilityTerms;
}

export function commercialAdmissionEnabled(env: AuthEnvironment) {
  return env.DS_TERMS_VERSION === commercialEligibilityTerms.version;
}

export function mergePreviewAvailable(env: AuthEnvironment, url: URL) {
  return env.DS_OWNERSHIP_ENABLED === "true" && env.DS_MERGE_PREVIEW_ENABLED === "true"
    && (env.DS_ENV === "local" || (env.DS_ENV === "preview" && url.origin === env.DS_MERGE_PREVIEW_ORIGIN)
      || accountMergeAvailable(env, url));
}

export function accountMergeAvailable(env: AuthEnvironment, url: URL) {
  return isOpaqueToken(env.DS_ACCOUNT_MERGE_SANDBOX) && env.DS_OWNERSHIP_ENABLED === "true"
    && env.DS_MERGE_PREVIEW_ENABLED === "true" && url.origin === env.DS_AUTH_ORIGIN
    && (env.DS_ENV === "local" || (env.DS_ENV === "preview"
      && (isolatedPair(env, url, "09") || isolatedPair(env, url, "10"))));
}

function isolatedPair(env: AuthEnvironment, url: URL, task: "09" | "10") {
  const ds = /^https:\/\/(?:[a-z0-9-]+\.)?ds-task(09|10)-[a-z0-9-]+\.pages\.dev$/.exec(url.origin);
  const aeris = /^https:\/\/(?:[a-z0-9-]+\.)?aeris-task(09|10)-[a-z0-9-]+\.pages\.dev$/.exec(env.AERIS_ISSUER ?? "");
  return ds?.[1] === task && aeris?.[1] === task;
}

export function accountEligibilityAvailable(env: AuthEnvironment, url: URL) {
  if (commercialAdmissionEnabled(env)) return env.DS_ELIGIBILITY_ENABLED === "true" && providerConfig(env, url) !== null;
  if (env.DS_ENV === "production") {
    return env.DS_ELIGIBILITY_ENABLED === "true" && env.DS_TERMS_VERSION === formalEligibilityTerms.version
      && providerConfig(env, url) !== null;
  }
  return env.DS_ELIGIBILITY_ENABLED === "true" && (env.DS_ENV === "local"
    || (env.DS_ENV === "preview" && accountMergeAvailable(env, url) && isolatedPair(env, url, "10")));
}

export function ownershipAvailable(env: AuthEnvironment, url: URL) {
  return env.DS_OWNERSHIP_ENABLED === "true" && (env.DS_ENV === "local"
    || (env.DS_ENV === "preview" && url.origin === env.DS_OWNERSHIP_ORIGIN) || mergePreviewAvailable(env, url));
}

interface ProviderConfig {
  origin: string;
  endpoint: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
}

function canonicalOrigin(value: string | undefined, local: boolean): string | null {
  if (!value || value.length > 255) return null;
  try {
    const url = new URL(value);
    if (value !== url.origin) return null;
    if (local) return ["localhost", "127.0.0.1"].includes(url.hostname) && ["http:", "https:"].includes(url.protocol) ? value : null;
    return url.protocol === "https:" && !url.port && /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(url.hostname)
      && !url.hostname.endsWith(".localhost") ? value : null;
  } catch {
    return null;
  }
}

export function providerConfig(env: AuthEnvironment, url: URL): ProviderConfig | null {
  if (env.DS_AERIS_SSO_ENABLED !== "true") return null;
  const clientSecret = env.AERIS_CLIENT_SECRET;
  if (env.DS_ENV === "production") {
    if (!formalOrigin(env, url) || env.AERIS_ISSUER !== formalRegistration.issuer
      || env.AERIS_CLIENT_ID !== formalRegistration.clientId || !clientSecret || !formalSecret.test(clientSecret)) return null;
    return { ...formalRegistration, endpoint: formalRegistration.issuer, clientSecret };
  }
  if (env.DS_ENV !== "local" && env.DS_ENV !== "preview") return null;
  const local = env.DS_ENV === "local";
  const origin = canonicalOrigin(env.DS_AUTH_ORIGIN, local);
  // An additional DS Preview deployment uses the same registered backchannel client.
  const alternateOrigin = local ? null : canonicalOrigin(env.DS_AUTH_ALT_ORIGIN, false);
  const issuer = canonicalOrigin(env.AERIS_ISSUER, local);
  const ownershipOrigin = !local && env.DS_OWNERSHIP_ENABLED === "true"
    ? canonicalOrigin(env.DS_OWNERSHIP_ORIGIN, false) : null;
  const task08Origin = !local && !accountMergeAvailable(env, url) && mergePreviewAvailable(env, url)
    ? canonicalOrigin(env.DS_MERGE_PREVIEW_ORIGIN, false) : null;
  const scopedOrigin = [ownershipOrigin, task08Origin].find(candidate => candidate === url.origin);
  const endpoint = scopedOrigin ? canonicalOrigin(env.DS_OWNERSHIP_AERIS_ORIGIN, false) : issuer;
  const requestOrigin = scopedOrigin ?? origin;
  if (scopedOrigin && (!/^https:\/\/[a-z0-9-]+\.ds-thewyj-uk\.pages\.dev$/.test(scopedOrigin)
    || !endpoint || !/^https:\/\/[a-z0-9-]+\.thewyj-uk\.pages\.dev$/.test(endpoint))) return null;
  const clientId = env.AERIS_CLIENT_ID;
  if (!requestOrigin || (requestOrigin !== url.origin && alternateOrigin !== url.origin) || !endpoint
    || !issuer || issuer === url.origin || issuer === requestOrigin
    || !clientId || clientId === formalRegistration.clientId || !/^[A-Za-z0-9._-]{1,64}$/.test(clientId)
    || !clientSecret || clientSecret.startsWith(formalSecretPrefix) || !/^[A-Za-z0-9_-]{43,128}$/.test(clientSecret)) return null;
  return { origin: requestOrigin, endpoint, issuer, clientId, clientSecret };
}

function verifiedGrant(config: ProviderConfig, value: unknown, fresh: boolean): VerifiedAerisGrant | null {
  if (!value || typeof value !== "object") return null;
  const { iss, aud, sub, grant_id: grantId, iat, exp, grant_version: version, source_exp: sourceExpiry } =
    value as Record<string, unknown>;
  const now = unixTime();
  if (iss !== config.issuer || aud !== config.clientId || typeof sub !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(sub)) return null;
  if (!isOpaqueToken(grantId) || typeof iat !== "number" || !Number.isSafeInteger(iat) || iat > now + 5 || (fresh && iat < now - 60)) return null;
  if (version !== undefined && version !== 2) return null;
  const lifetime = version === 2 ? aerisGrantLifetime : legacyAerisGrantLifetime;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp)
    || exp <= now || exp <= iat || exp > iat + lifetime || exp > now + lifetime) return null;
  const grant = { issuer: config.issuer, subject: sub, grantId, expiresAt: exp };
  if (version === undefined) return sourceExpiry === undefined ? grant : null;
  if (typeof sourceExpiry !== "number" || !Number.isSafeInteger(sourceExpiry)
    || sourceExpiry < exp || sourceExpiry > iat + aerisSourceLifetime) return null;
  return { ...grant, sourceExpiresAt: sourceExpiry };
}

interface OperationBinding {
  grant?: string;
  grant_version?: 2;
  binding?: string;
  ip?: string;
}

export function aerisAdapter(config: ProviderConfig) {
  async function call(op: string, input: Record<string, unknown> = {}, binding: OperationBinding = {}) {
    const timestamp = String(unixTime());
    const nonce = createToken();
    const encoder = new TextEncoder();
    const body = JSON.stringify({ op, input, ...binding });
    const key = await crypto.subtle.importKey("raw", encoder.encode(config.clientSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const proof = await crypto.subtle.sign("HMAC", key, encoder.encode([
      "ds-native-v1", config.issuer, config.origin, config.clientId, timestamp, nonce, body,
    ].join("\n")));
    const response = await fetch(config.endpoint + "/api/internal/ds-identity/v1", {
      method: "POST", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(op === "introspect" || op === "renew" ? 3000 : 12000),
      headers: {
        "Content-Type": "application/json", Accept: "application/json",
        "X-DS-Client": config.clientId, "X-DS-Time": timestamp, "X-DS-Nonce": nonce,
        "X-DS-Proof": base64Url(new Uint8Array(proof)),
      },
      body,
    });
    if (response.status >= 500 || (response.status >= 300 && response.status < 400)) {
      // An unavailable mail provider has its own user-visible error.
      if (response.status === 503 && /^application\/json\b/.test(response.headers.get("Content-Type") ?? "")) {
        const result = await readJsonObject(response, 2048);
        if (result.error === "email_sending_unavailable") return { status: 503, data: result };
      } else await response.body?.cancel();
      throw new Error("Aeris identity service unavailable");
    }
    const data = await readJsonObject(response, op === "policies" || op.startsWith("merge09_") ? 192 * 1024 : 24 * 1024);
    if (data.error === "invalid_client" || (response.status === 404 && op !== "renew")) throw new Error("Aeris client registration unavailable");
    return { status: response.status, data };
  }

  return {
    call,
    authenticate(data: unknown) {
      return verifiedGrant(config, data, true);
    },
    async activeGrant(grant: VerifiedAerisGrant, activity = false) {
      if (grant.issuer !== config.issuer || grant.expiresAt <= unixTime()) return null;
      const shouldRenew = activity && (grant.sourceExpiresAt === undefined
        || (grant.expiresAt < grant.sourceExpiresAt && grant.expiresAt - unixTime() <= aerisRenewalWindow));
      const binding = { grant: grant.grantId, grant_version: 2 } as const;
      let result = await call(shouldRenew ? "renew" : "introspect", {}, binding);
      if (shouldRenew && grant.sourceExpiresAt === undefined
        && ((result.status === 404 && result.data.error === "not_found")
          || (result.status === 400 && result.data.error === "invalid_request"))) {
        // The prior Aeris release supports existing grants while the new provider rolls out.
        result = await call("introspect", {}, binding);
      }
      if (result.status === 200 && result.data.active === false) return null;
      const proof = result.status === 200 && result.data.active === true && verifiedGrant(config, result.data, false);
      // A concurrent renewal or lost response can leave Aeris ahead of DS.
      // Only foreground activity persists the new expiry or adopts the upgraded grant.
      if (!proof || proof.subject !== grant.subject || proof.grantId !== grant.grantId
        || (grant.sourceExpiresAt !== undefined && proof.sourceExpiresAt !== grant.sourceExpiresAt)
        || (proof.sourceExpiresAt === undefined ? proof.expiresAt !== grant.expiresAt : proof.expiresAt < grant.expiresAt)) {
        throw new Error("Invalid Aeris grant status");
      }
      return proof;
    },
    async revokeGrant(grant: VerifiedAerisGrant) {
      if (grant.issuer !== config.issuer) return;
      const result = await call("revoke", {}, { grant: grant.grantId });
      if (result.status !== 200 || result.data.revoked !== true) throw new Error("Aeris revocation unavailable");
    },
  };
}

export type AerisAdapter = ReturnType<typeof aerisAdapter>;
