import { ownershipAvailable } from "../auth/native-aeris";
import { aerisAdapter, providerConfig, type AerisAdapter, type AuthEnvironment } from "../auth/native-aeris";
import { checkedSession } from "../auth/native-routes";
import { readSession } from "../auth/store";
import { createToken, digest, isOpaqueToken, readCookie, sessionCookie, unixTime } from "../auth/tokens";
import type { OwnershipReview, OwnershipReviewStatus } from "../contracts/ds-ownership-review";
import type { OwnershipAttempt } from "../contracts/ds-ownership";
import { apiHeaders, apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject, sameOriginMutation } from "../http";
import { attemptLifetime, parseOwnershipProof } from "./provider";
import { closeReview, liveReview, localReviews, parseReview, readReviewAttempt, recordReview } from "./review-store";
import { beginAttempt, cancelAttempt, nextAttempt, readContact, recordProof, type Contact, type OwnershipActor } from "./store";

const reply = (error: string, status: number) => apiJson({ error }, status);
const invalid = () => reply("INVALID_REQUEST", 400);
const expired = () => reply("SESSION_INVALID", 401);
const unavailable = () => reply("OWNERSHIP_REVIEW_UNAVAILABLE", 503);
const changed = () => reply("OWNERSHIP_CHANGED", 409);
const blocked = () => reply("OWNERSHIP_BLOCKED", 403);
const closed = () => new Response(null, { status: 204, headers: apiHeaders });

function exact(input: Record<string, unknown>, ...fields: string[]) {
  return Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field));
}

function upstreamStatus(status: number) {
  if (status === 401) return expired();
  if (status === 403) return blocked();
  if (status === 404 || status === 409 || status === 410) return changed();
  if (status === 429) return reply("OWNERSHIP_RATE_LIMITED", 429);
  return unavailable();
}

type ReviewOperation = "status" | "start" | "verify" | "cancel" | "cancel-attempt" | "evidence" | "reauth";
const operations = new Set<string>(["status", "start", "verify", "cancel", "cancel-attempt", "evidence", "reauth"]);

interface ReviewContext {
  db: D1Database;
  adapter: AerisAdapter;
  audience: string;
  actor: OwnershipActor;
  contact: Contact | null;
  scope: string;
  context: string;
  ip: string;
}

function binding({ actor, ip }: ReviewContext, attempt?: string) {
  return { grant: actor.grantId, ip, binding: attempt };
}

function scopePayload({ actor, scope }: ReviewContext) {
  return { actor_user_id: actor.userId, session_digest: scope };
}

async function snapshot(ctx: ReviewContext) {
  const { db, adapter, actor, scope } = ctx;
  const before = await localReviews(db, actor);
  const byId = new Map<string, OwnershipReview>();
  if (ctx.contact && before.some(row => row.scope === scope && row.revokedAt === null && row.expiresAt > unixTime())) {
    const { status, data } = await adapter.call("ownership_review_status", scopePayload(ctx), binding(ctx));
    if (status !== 200 || !Array.isArray(data.reviews) || data.reviews.length > 128) return unavailable();
    for (const row of data.reviews) {
      const review = parseReview(row);
      if (!review || byId.has(review.id)) return unavailable();
      byId.set(review.id, review);
    }
  }
  const reviews: OwnershipReview[] = [];
  for (const row of await localReviews(db, actor)) {
    const { id, expiresAt, requestedAt } = row;
    const seen = byId.get(id);
    if (row.revokedAt !== null || row.scope !== scope) {
      reviews.push({ id, requestedAt, expiresAt, state: "REVOKED", approvalExpiresAt: null });
    } else if (expiresAt <= unixTime()) {
      reviews.push({ id, requestedAt, expiresAt, state: "EXPIRED", approvalExpiresAt: null });
    } else if (seen) {
      reviews.push(seen);
    }
  }
  const attempt = await readReviewAttempt(db, actor);
  const contact = await readContact(db, actor);
  if (contact === undefined) return expired();
  if (contact?.verifiedAt !== ctx.contact?.verifiedAt || contact?.email !== ctx.contact?.email) return changed();
  return apiJson({ userId: actor.userId, context: ctx.context, emailVerified: Boolean(contact), reviews, attempt } satisfies OwnershipReviewStatus);
}

async function cancelUpstream(ctx: ReviewContext, id: string, scope: string) {
  try {
    await ctx.adapter.call("ownership_review_cancel", {
      ...scopePayload(ctx), session_digest: scope, review_id: id,
    }, binding(ctx));
  } catch {
    // The local case and scope gate remains closed, even if Aeris is unavailable.
  }
}

async function authenticate(ctx: ReviewContext, contact: Contact, operation: "start" | "reauth" | "verify", input: Record<string, unknown>) {
  const { db, actor, adapter, scope, audience } = ctx;
  const starting = operation !== "verify";
  let id: string;
  let factor: OwnershipAttempt["method"] = null;
  let reauth = operation === "reauth";
  let reviewId: string | null = null;
  let expiry = Math.min(unixTime() + attemptLifetime, actor.expiresAt);

  if (starting) {
    if (!(reauth ? exact(input, "username", "secret", "reviewId") : exact(input, "username", "secret"))
      || typeof input.username !== "string" || !input.username.trim() || input.username.length > 40
      || typeof input.secret !== "string" || !input.secret || input.secret.length > 256) return invalid();
    if (reauth) {
      if (!isOpaqueToken(input.reviewId)) return invalid();
      reviewId = input.reviewId;
      if (!await liveReview(db, actor, reviewId, scope)) return changed();
    }
    id = createToken();
    if (!await beginAttempt(db, actor, contact, id, reauth ? "reauth" : "review", reviewId)) {
      return reply("OWNERSHIP_RATE_LIMITED", 429);
    }
  } else {
    if (!exact(input, "attemptId", "code") || !isOpaqueToken(input.attemptId) || typeof input.code !== "string"
      || !/^\d{6}$/.test(input.code)) return invalid();
    id = input.attemptId;
    const attempt = await readReviewAttempt(db, actor);
    if (attempt?.id !== id || attempt.state !== "mfa" || !attempt.method) return changed();
    reauth = attempt.flow === "reauth";
    reviewId = attempt.reviewId;
    if (reauth && (!reviewId || !await liveReview(db, actor, reviewId, scope))) return changed();
    factor = attempt.method;
    expiry = attempt.expiresAt;
    if (!await nextAttempt(db, actor, contact, id, "mfa", "checking_mfa", factor, expiry)) return changed();
  }

  const checking = starting ? "checking_password" : "checking_mfa";
  const operationName = (reauth ? "ownership_reauth_" : "ownership_review_") + (starting ? "start" : "verify");
  try {
    const payload = {
      ...scopePayload(ctx), contact: contact.email,
      ...(reviewId ? { review_id: reviewId } : {}),
      ...(starting ? { username: input.username, secret: input.secret } : { code: input.code }),
    };
    const { status, data } = await adapter.call(operationName, payload, binding(ctx, id));
    if (status === 400 && data.error === "ownership_mfa_failed" && factor) {
      const resumed = await nextAttempt(db, actor, contact, id, checking, "mfa", factor, expiry);
      return resumed ? reply("OWNERSHIP_MFA_FAILED", 400) : changed();
    }
    if (status !== 200) return upstreamStatus(status);
    if (starting && data.stage === "mfa_required") {
      const { method, expires_at: pendingUntil } = data;
      if ((method !== "totp" && method !== "email") || typeof pendingUntil !== "number" || !Number.isSafeInteger(pendingUntil)
        || pendingUntil <= unixTime() || pendingUntil > unixTime() + attemptLifetime + 5) return unavailable();
      const pending = await nextAttempt(db, actor, contact, id, checking, "mfa", method, Math.min(expiry, pendingUntil));
      return pending ? await snapshot(ctx) : changed();
    }
    if (!reauth && data.stage === "review_created") {
      const item = parseReview(data.review);
      const { target_subject: subject, contact_matches: matches } = data;
      if (!item || item.state !== "UNDER_REVIEW" || item.requestedAt > unixTime() + 5 || item.requestedAt < unixTime() - 60
        || typeof subject !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(subject) || subject === actor.subject
        || typeof matches !== "boolean") return unavailable();
      if (!await recordReview(db, actor, contact, scope, id, checking, item, subject, matches)) {
        await cancelUpstream(ctx, item.id, scope);
        return blocked();
      }
      return await snapshot(ctx);
    }
    if (reauth && data.stage === "verified" && reviewId) {
      const proof = parseOwnershipProof(data.proof, actor, audience, id, factor ?? "none");
      if (!await recordProof(db, actor, contact, id, checking, proof)) return blocked();
      return await snapshot(ctx);
    }
    return unavailable();
  } finally {
    await nextAttempt(db, actor, contact, id, checking, "blocked", factor, expiry);
  }
}

export async function dsOwnershipReviewRoute(request: Request, env: AuthEnvironment, path: string) {
  const op = path.slice("/api/ds-ownership-review/".length) as ReviewOperation;
  if (!operations.has(op)) return reply("NOT_FOUND", 404);
  const reading = op === "status";
  const method = reading ? "GET" : "POST";
  if (request.method !== method) return methodNotAllowed(method);

  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const safeRead = request.headers.get("X-DS-CSRF") === "1" && (origin === null || origin === url.origin)
    && request.headers.get("Sec-Fetch-Site") !== "cross-site";
  if (!(reading ? safeRead : sameOriginMutation(request, url))) return reply("CSRF_REJECTED", 403);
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
    const context = await digest("ds-ownership-review-context-v1:" + tokenDigest);
    if (!reading && context !== request.headers.get("X-DS-Review-Context")) return reply("OWNERSHIP_CONTEXT_CHANGED", 409);
    const adapter = aerisAdapter(config);
    const phaseClosing = op === "cancel" || op === "cancel-attempt";
    const session = phaseClosing ? await readSession(db, tokenDigest) : await checkedSession(db, adapter, tokenDigest);
    if (!session) return expired();
    const actor = { ...session, tokenDigest };
    const contact = await readContact(db, actor);
    if (contact === undefined) return expired();
    const scope = await digest(JSON.stringify(["ds-ownership-review-scope-v1", tokenDigest, contact?.verifiedAt, contact?.email]));
    const ctx = { db, adapter, audience: config.clientId, actor, contact, scope, context, ip: request.headers.get("CF-Connecting-IP") ?? "" };
    if (reading) return await snapshot(ctx);
    const input = await readJsonObject(request, 2048).catch(() => null);
    if (!input) return invalid();
    if (op === "cancel") {
      if (!exact(input, "reviewId") || !isOpaqueToken(input.reviewId)) return invalid();
      const row = await closeReview(db, actor, input.reviewId);
      if (row) await cancelUpstream(ctx, input.reviewId, row.scope);
      return closed();
    }
    if (op === "cancel-attempt") {
      if (!exact(input, "attemptId") || !isOpaqueToken(input.attemptId)) return invalid();
      const attempt = await readReviewAttempt(db, actor);
      if (attempt?.id === input.attemptId) await cancelAttempt(db, actor, input.attemptId);
      return closed();
    }
    if (!contact) return reply("OWNERSHIP_EMAIL_REQUIRED", 403);
    if (op === "evidence") {
      if (!exact(input, "reviewId", "evidenceRef") || !isOpaqueToken(input.reviewId) || typeof input.evidenceRef !== "string"
        || !/^SUP-[A-F0-9]{16,64}$/.test(input.evidenceRef)) return invalid();
      if (!await liveReview(db, actor, input.reviewId, scope)) return changed();
      const result = await adapter.call("ownership_review_evidence", { ...scopePayload(ctx), review_id: input.reviewId,
        evidence_ref: input.evidenceRef }, binding(ctx));
      return result.status === 200 ? await snapshot(ctx) : upstreamStatus(result.status);
    }
    return await authenticate(ctx, contact, op, input);
  } catch {
    return unavailable();
  }
}
