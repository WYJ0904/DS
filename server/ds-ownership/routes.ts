import { aerisAdapter, ownershipAvailable, providerConfig, type AerisAdapter, type AuthEnvironment } from "../auth/native-aeris";
import { checkedSession } from "../auth/native-routes";
import { readSession } from "../auth/store";
import { createToken, digest, isOpaqueToken, readCookie, sessionCookie, unixTime } from "../auth/tokens";
import type { OwnershipAttempt, OwnershipStatus } from "../contracts/ds-ownership";
import { apiHeaders, apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject, sameOriginMutation } from "../http";
import { attemptLifetime, parseOwnershipProof } from "./provider";
import { checkedOwnershipProofs } from "./snapshot";
import {
  beginAttempt, cancelAttempt, nextAttempt, readAttempt, readContact, recordProof, revokeProofs, summarizeProof,
  type OwnershipActor,
} from "./store";


const reply = (error: string, status: number) => apiJson({ error }, status);
const unavailable = () => reply("OWNERSHIP_UNAVAILABLE", 503);
const invalid = () => reply("INVALID_REQUEST", 400);
const expired = () => reply("SESSION_INVALID", 401);
const changed = () => reply("OWNERSHIP_CHANGED", 409);
const blocked = () => reply("OWNERSHIP_BLOCKED", 403);

function exact(input: Record<string, unknown>, ...fields: string[]) {
  return Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field));
}

async function snapshot(db: D1Database, adapter: AerisAdapter, actor: OwnershipActor, context: string) {
  const { proofs, active, now } = await checkedOwnershipProofs(db, adapter, actor);
  const attempt = await readAttempt(db, actor);
  const contact = await readContact(db, actor);
  if (contact === undefined) return expired();
  return apiJson({
    userId: actor.userId, context, emailVerified: Boolean(contact), attempt,
    proofs: proofs.map(proof => summarizeProof(proof, active, now)), serverTime: now,
  } satisfies OwnershipStatus);
}

export async function dsOwnershipRoute(request: Request, env: AuthEnvironment, path: string) {
  const operation = path.slice("/api/ds-ownership/".length);
  if (!["status", "start", "verify", "cancel", "revoke"].includes(operation)) return reply("NOT_FOUND", 404);
  const reading = operation === "status";
  const method = reading ? "GET" : "POST";
  if (request.method !== method) return methodNotAllowed(method);
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const sameOriginRead = request.headers.get("X-DS-CSRF") === "1" && (origin === null || origin === url.origin)
    && request.headers.get("Sec-Fetch-Site") !== "cross-site";
  if (!(reading ? sameOriginRead : sameOriginMutation(request, url))) return reply("CSRF_REJECTED", 403);
  if (url.search || (reading && !await bodyIsEmpty(request))) return invalid();
  if (!ownershipAvailable(env, url)) return unavailable();

  const token = readCookie(request, sessionCookie);
  if (token === null) return reply("AUTHENTICATION_REQUIRED", 401);
  if (!isOpaqueToken(token)) return expired();
  const db = env.DB;
  const config = providerConfig(env, url);
  if (!db || !config) return unavailable();

  try {
    const tokenDigest = await digest(token);
    const context = await digest("ds-ownership-context-v1:" + tokenDigest);
    const adapter = aerisAdapter(config);
    const closing = operation === "cancel" || operation === "revoke";
    // Closing a capability is local and remains available during an Aeris outage.
    const session = closing ? await readSession(db, tokenDigest) : await checkedSession(db, adapter, tokenDigest);
    if (!session) return expired();
    const actor = { ...session, tokenDigest };
    if (reading) return await snapshot(db, adapter, actor, context);
    if (context !== request.headers.get("X-DS-Ownership-Context")) return reply("OWNERSHIP_CONTEXT_CHANGED", 409);
    const input = await readJsonObject(request, 2048).catch(() => null);
    if (!input) return invalid();

    if (operation === "cancel") {
      if (!exact(input, "attemptId") || !isOpaqueToken(input.attemptId)) return invalid();
      await cancelAttempt(db, actor, input.attemptId);
      return new Response(null, { status: 204, headers: apiHeaders });
    }
    if (operation === "revoke") {
      if (!exact(input, "proofId") || !isOpaqueToken(input.proofId)) return invalid();
      await revokeProofs(db, actor, [input.proofId]);
      return new Response(null, { status: 204, headers: apiHeaders });
    }

    const contact = await readContact(db, actor);
    if (contact === undefined) return expired();
    if (!contact) return reply("OWNERSHIP_EMAIL_REQUIRED", 403);
    const starting = operation === "start";
    let binding: string;
    let factor: OwnershipAttempt["method"] = null;
    let expiry = Math.min(unixTime() + attemptLifetime, actor.expiresAt);
    if (starting) {
      if (!exact(input, "username", "secret") || typeof input.username !== "string" || !input.username.trim()
        || input.username.length > 40 || typeof input.secret !== "string" || !input.secret || input.secret.length > 256) return invalid();
      binding = createToken();
      if (!await beginAttempt(db, actor, contact, binding)) {
        const latest = await readAttempt(db, actor);
        if (latest && ["checking_password", "mfa", "checking_mfa"].includes(latest.state)) return changed();
        return reply("OWNERSHIP_RATE_LIMITED", 429);
      }
    } else {
      if (!exact(input, "attemptId", "code") || !isOpaqueToken(input.attemptId)
        || typeof input.code !== "string" || !/^\d{6}$/.test(input.code)) return invalid();
      binding = input.attemptId;
      const current = await readAttempt(db, actor);
      if (current?.id !== binding || current.state !== "mfa" || !current.method) return changed();
      factor = current.method;
      expiry = current.expiresAt;
      if (!await nextAttempt(db, actor, contact, binding, "mfa", "checking_mfa", factor, expiry)) return changed();
    }

    const checking = starting ? "checking_password" : "checking_mfa";
    try {
      const payload = starting
        ? { username: input.username, secret: input.secret, contact: contact.email }
        : { code: input.code, contact: contact.email };
      const { status, data } = await adapter.call(starting ? "ownership_start" : "ownership_verify", payload, {
        binding, grant: actor.grantId, ip: request.headers.get("CF-Connecting-IP") ?? "",
      });
      if (status === 429) return reply("OWNERSHIP_RATE_LIMITED", 429);
      if (status === 401) return expired();
      if (status === 409) return changed();
      if (status === 400 && data.error === "ownership_mfa_failed" && factor) {
        const resumed = await nextAttempt(db, actor, contact, binding, checking, "mfa", factor, expiry);
        return resumed ? reply("OWNERSHIP_MFA_FAILED", 400) : changed();
      }
      if (status === 403) return blocked();
      if (status !== 200) return unavailable();
      if (data.stage === "mfa_required" && starting) {
        if ((data.method !== "totp" && data.method !== "email") || typeof data.expires_at !== "number"
          || !Number.isSafeInteger(data.expires_at) || data.expires_at <= unixTime()
          || data.expires_at > unixTime() + attemptLifetime + 5) return unavailable();
        const pending = await nextAttempt(db, actor, contact, binding, checking, "mfa", data.method, Math.min(expiry, data.expires_at));
        return pending ? await snapshot(db, adapter, actor, context) : changed();
      }
      if (data.stage !== "verified") return unavailable();
      const proof = parseOwnershipProof(data.proof, actor, config.clientId, binding, factor ?? "none");
      if (!await recordProof(db, actor, contact, binding, checking, proof)) return blocked();
      return await snapshot(db, adapter, actor, context);
    } finally {
      await nextAttempt(db, actor, contact, binding, checking, "blocked", factor, expiry);
    }
  } catch {
    return unavailable();
  }
}
