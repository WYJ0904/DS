import { aerisAdapter, commercialAdmissionEnabled, providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { checkedSession } from "../auth/native-routes";
import { createToken, digest, isOpaqueToken, readCookie, sessionCookie } from "../auth/tokens";
import { apiHeaders, apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject, sameOriginMutation } from "../http";
import { checkCode, codeMac, createEmailCode, destinationDigest, emailKey } from "./crypto";
import { deliveryUrl, emailMaxAttempts, isEmailCode, normalizeEmail, productionDeliveryUrl } from "./policy";
import { cancelChallenge, destinationSendAt, readChallengeMac, readEmailStatus, recordConfirmation, reserveEmail, settleDelivery } from "./store";
import { hasEmailConflict } from "../ds-eligibility/store";

type EmailEnvironment = AuthEnvironment & { DS_EMAIL_HMAC_KEY?: string; DS_EMAIL_DELIVERY?: Fetcher };

const reply = (error: string, status: number) => apiJson({ error }, status);
const invalid = () => reply("INVALID_REQUEST", 400);
const expired = () => reply("SESSION_INVALID", 401);
const unavailable = () => reply("DS_EMAIL_UNAVAILABLE", 503);
const deliveryUnavailable = () => reply("DS_EMAIL_DELIVERY_UNAVAILABLE", 503);
const changed = () => reply("DS_EMAIL_CHALLENGE_CHANGED", 409);

function exactFields(input: Record<string, unknown>, ...fields: string[]): boolean {
  return Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field));
}

export async function dsEmailRoute(request: Request, env: EmailEnvironment, path: string): Promise<Response> {
  const operation = path.slice("/api/ds-email/".length);
  if (!["status", "request", "confirm", "cancel"].includes(operation)) return reply("NOT_FOUND", 404);
  const reading = operation === "status";
  const method = reading ? "GET" : "POST";
  if (request.method !== method) return methodNotAllowed(method);
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  // The status read requires the same custom header. Browsers omit Origin on same-origin GET.
  const validOrigin = reading
    ? request.headers.get("X-DS-CSRF") === "1" && (origin === null || origin === url.origin)
      && request.headers.get("Sec-Fetch-Site") !== "cross-site"
    : sameOriginMutation(request, url);
  if (!validOrigin) return reply("CSRF_REJECTED", 403);
  const formal = env.DS_ENV === "production";
  if (formal && env.DS_EMAIL_VERIFICATION_ENABLED !== "true" && operation !== "cancel") {
    return reply("DS_EMAIL_VERIFICATION_DISABLED", 404);
  }
  if (url.search || (reading && !await bodyIsEmpty(request))) return invalid();

  const token = readCookie(request, sessionCookie);
  if (token === null) return reply("AUTHENTICATION_REQUIRED", 401);
  if (!isOpaqueToken(token)) return expired();
  const config = providerConfig(env, url);
  const db = env.DB;
  if (!config || !db) return unavailable();

  try {
    const tokenDigest = await digest(token);
    const session = await checkedSession(db, aerisAdapter(config), tokenDigest);
    if (!session) return expired();
    const actor = { userId: session.userId, tokenDigest };
    // Non-authorizing marker prevents an old tab from applying a form to a new cookie.
    const context = await digest("ds-email-session-v1:" + tokenDigest);

    const status = async () => {
      const snapshot = await readEmailStatus(db, actor);
      return snapshot && { ...snapshot, context };
    };

    if (reading) {
      const snapshot = await status();
      return snapshot ? apiJson(snapshot) : expired();
    }

    if (context !== request.headers.get("X-DS-Email-Context")) return reply("DS_EMAIL_CONTEXT_CHANGED", 409);
    const input = await readJsonObject(request, 1024).catch(() => null);
    if (!input) return invalid();
    const { challengeId } = input;

    if (operation === "request") {
      if (!exactFields(input, "email", "challengeId") || (challengeId !== null && !isOpaqueToken(challengeId))) return invalid();
      const email = normalizeEmail(input.email);
      if (!email) return reply("DS_EMAIL_INVALID_ADDRESS", 400);
      const delivery = env.DS_EMAIL_DELIVERY;
      const key = env.DS_EMAIL_HMAC_KEY !== config.clientSecret && await emailKey(env.DS_EMAIL_HMAC_KEY);
      if (!delivery || !key) return deliveryUnavailable();

      const id = createToken();
      const code = createEmailCode();
      const [targetDigest, mac] = await Promise.all([destinationDigest(key, email), codeMac(key, id, actor.userId, email, code)]);
      if (!await reserveEmail(db, actor, { id, email, targetDigest, mac, replaces: challengeId })) {
        const current = await status();
        if (!current) return expired();
        if (current.verified?.email === email) return reply("DS_EMAIL_ALREADY_VERIFIED", 409);
        if ((current.challenge?.id ?? null) !== challengeId) return changed();
        const targetRetry = (await destinationSendAt(db, targetDigest) ?? 0) - current.serverTime;
        // Avoid exposing exact send timestamps from other accounts for this destination.
        const retryAfter = Math.max(1, current.resendAt - current.serverTime, Math.ceil(targetRetry / 60) * 60);
        return apiJson({ error: "DS_EMAIL_RATE_LIMITED", retryAfter }, 429, { ...apiHeaders, "Retry-After": String(retryAfter) });
      }

      let deliveryStatus = 503;
      try {
        const response = await delivery.fetch(formal ? productionDeliveryUrl : deliveryUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, code }),
          redirect: "manual",
          signal: AbortSignal.timeout(8000),
        });
        deliveryStatus = response.status;
        await response.body?.cancel();
      } catch {
        // An ambiguous or failed dispatch cannot enable a code.
      }
      const accepted = deliveryStatus === 204;
      await settleDelivery(db, id, accepted);
      if (deliveryStatus === 403) return reply("DS_EMAIL_RECIPIENT_RESTRICTED", 403);
      if (!accepted) return deliveryUnavailable();
      const current = await status();
      if (!current) return expired();
      return current.challenge?.id === id ? apiJson(current) : changed();
    }

    if (!isOpaqueToken(challengeId)) return invalid();
    if (operation === "cancel") {
      if (!exactFields(input, "challengeId")) return invalid();
      const cancelled = await cancelChallenge(db, actor, challengeId);
      const current = await status();
      if (!current) return expired();
      return cancelled ? apiJson(current) : changed();
    }

    if (!exactFields(input, "challengeId", "code") || !isEmailCode(input.code)) return invalid();
    const key = env.DS_EMAIL_HMAC_KEY !== config.clientSecret && await emailKey(env.DS_EMAIL_HMAC_KEY);
    if (!key) return unavailable();
    const proof = await readChallengeMac(db, actor.userId, challengeId);
    const correct = proof && await checkCode(key, proof.mac, challengeId, actor.userId, proof.email, input.code);
    const requireUnique = commercialAdmissionEnabled(env);
    const confirmation = proof && await recordConfirmation(db, actor, challengeId, correct === true, requireUnique);
    const current = await status();
    if (!current) return expired();
    if (confirmation && correct) return apiJson(current);
    if (confirmation) {
      const attemptsLeft = emailMaxAttempts - confirmation.failedAttempts;
      return apiJson({ error: "DS_EMAIL_WRONG_CODE", attemptsLeft }, 400);
    }
    if (requireUnique && correct && await hasEmailConflict(db, proof.email, actor.userId)) {
      return reply("DS_EMAIL_ALREADY_IN_USE", 409);
    }
    if (current.challenge?.id !== challengeId) return changed();
    if (current.challenge.state === "expired") return reply("DS_EMAIL_CODE_EXPIRED", 410);
    if (current.challenge.state === "exhausted") return reply("DS_EMAIL_ATTEMPTS_EXHAUSTED", 429);
    if (current.challenge.state === "sending") return reply("DS_EMAIL_SENDING", 409);
    return changed();
  } catch {
    return unavailable();
  }
}
