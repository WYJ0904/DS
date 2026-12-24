import type { SessionStatus, VerifiedAerisGrant } from "../contracts/identity";
import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import { commercialAdmissionReady } from "../ds-eligibility/admission";
import type { EligibilityActor } from "../ds-eligibility/store";
import { apiHeaders, apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject, sameOriginMutation } from "../http";
import { accountEligibilityAvailable, aerisAdapter, commercialAdmissionEnabled, providerConfig, type AerisAdapter } from "./native-aeris";
import { registerWithEmail, sendRegistrationCode, type RegistrationEnvironment } from "./registration";
import {
  authSchemaReady, beginLogin, claimLogin, discardLogin, establishSession, logout, readSession, recordSessionActivity, releaseLogin, revokeOtherSessions,
} from "./store";
import { createToken, digest, isOpaqueToken, loginCookie, loginLifetime, readCookie, sessionCookie, setCookie, setSessionCookie } from "./tokens";

const publicOperations = new Map([
  ["/api/auth/login", "login"], ["/api/auth/register", "register"], ["/api/auth/recovery", "recovery_start"],
]);
const continuation = new Map([
  ["login_verify", "login_verify"], ["password_force", "password_force"],
  ["recovery_finish", "recovery_finish"], ["policy_required", "policy_accept"],
]);
const accountOperations = new Set([
  "profile", "profile_save", "security", "stepup", "stepup_verify", "password_change",
  "email_start", "email_confirm", "mfa_start", "mfa_confirm", "mfa_disable", "recovery_codes", "devices_revoke",
]);
const authUnavailable = () => apiJson({ error: "AUTH_UNAVAILABLE" }, 503);
const sessionInvalid = () => apiJson({ error: "SESSION_INVALID" }, 401);
const loginRequired = () => apiJson({ error: "AUTHENTICATION_REQUIRED" }, 401);
const csrfRejected = () => apiJson({ error: "CSRF_REJECTED" }, 403);
const invalid = () => apiJson({ error: "INVALID_REQUEST" }, 400);
const expiredFlow = () => apiJson({ error: "flow_expired" }, 409);
export const accountContext = (tokenDigest: string) => digest("ds-aeris-account-v1:" + tokenDigest);

async function cookieDigest(request: Request, name: string): Promise<string | null> {
  const token = readCookie(request, name);
  return isOpaqueToken(token) ? digest(token) : null;
}

export async function checkedSession(db: D1Database, adapter: AerisAdapter, tokenDigest: string) {
  const local = await readSession(db, tokenDigest);
  if (!local || !await adapter.activeGrant(local)) return null;
  return readSession(db, tokenDigest);
}

async function revokeProvider(adapter: AerisAdapter, grant: VerifiedAerisGrant | null) {
  if (!grant) return;
  try {
    await adapter.revokeGrant(grant);
  } catch {
    // Local invalidation still takes effect. The upstream grant has a fixed expiry.
  }
}

function endSession(): Response {
  const headers = new Headers(apiHeaders);
  headers.append("Set-Cookie", setCookie(sessionCookie, "", 0));
  headers.append("Set-Cookie", setCookie(loginCookie, "", 0));
  return new Response(null, { status: 204, headers });
}

async function signIn(
  request: Request, db: D1Database, adapter: AerisAdapter, path: string,
  input: Record<string, unknown>, priorDigest: string | null, ip: string,
  activateRegistration?: (actor: EligibilityActor) => Promise<boolean>,
): Promise<Response> {
  let flow: string;
  let op: string;
  const incoming = readCookie(request, loginCookie);
  const browser = isOpaqueToken(incoming) ? incoming : createToken();
  const browserDigest = await digest(browser);
  if (path === "/api/auth/continue") {
    const next = typeof input.stage === "string" && continuation.get(input.stage);
    if (!next || !isOpaqueToken(input.flow) || browser !== incoming) return expiredFlow();
    flow = input.flow;
    op = next;
  } else {
    flow = await beginLogin(db, browserDigest, priorDigest);
    op = publicOperations.get(path) ?? "";
  }
  const state = await digest(flow);
  const claim = await claimLogin(db, state, browserDigest, priorDigest);
  if (!claim) return expiredFlow();
  let canContinue = path === "/api/auth/continue";
  try {
    const { status, data } = await adapter.call(op, input, { binding: claim.binding, grant_version: 2, ip });
    if (status >= 400) return apiJson({ error: data.error ?? "AUTH_UNAVAILABLE" }, status);
    if (data.stage === "authenticated") {
      canContinue = false;
      const grant = adapter.authenticate(data.claims);
      if (!grant) return authUnavailable();
      const prior = priorDigest ? await readSession(db, priorDigest) : null;
      const session = await establishSession(db, state, grant);
      if (!session) {
        await revokeProvider(adapter, grant);
        return apiJson({ error: "ACCOUNT_UNAVAILABLE" }, 403);
      }
      if (activateRegistration) {
        const tokenDigest = await digest(session.token);
        const actor = await readSession(db, tokenDigest);
        let activated = false;
        try {
          activated = Boolean(actor && await activateRegistration({ ...actor, tokenDigest }));
        } finally {
          if (!activated) {
            await logout(db, tokenDigest, null);
            await revokeProvider(adapter, grant);
          }
        }
        if (!activated) {
          return apiJson({ error: "DS_REGISTRATION_ADMISSION_REQUIRED" }, 409);
        }
      }
      await revokeProvider(adapter, prior);
      const headers = new Headers(apiHeaders);
      headers.append("Set-Cookie", setSessionCookie(session.token, session.expiresAt));
      headers.append("Set-Cookie", setCookie(loginCookie, "", 0));
      return apiJson({ stage: "authenticated" }, 200, headers);
    }
    if (data.stage === "signin_required") {
      canContinue = false;
      return apiJson({ stage: data.stage });
    }
    if (typeof data.stage !== "string" || !continuation.has(data.stage)) return authUnavailable();
    canContinue = true;
    return apiJson({ stage: data.stage, method: data.method, flow }, 200, {
      ...apiHeaders, "Set-Cookie": setCookie(loginCookie, browser, loginLifetime),
    });
  } finally {
    if (canContinue) await releaseLogin(db, state);
    else await discardLogin(db, state);
  }
}

export async function authRoute(request: Request, env: RegistrationEnvironment, path: string): Promise<Response> {
  const activity = path === "/api/auth/session/activity";
  const revokeOthers = path === "/api/auth/sessions/revoke-others";
  const get = path === "/api/auth/session" || path === "/api/auth/policies";
  const empty = activity || path === "/api/auth/logout" || revokeOthers;
  const commercial = commercialAdmissionEnabled(env);
  const registrationCode = commercial && path === "/api/auth/register/code";
  if (!get && !empty && !registrationCode && !publicOperations.has(path) && path !== "/api/auth/continue" && path !== "/api/auth/account") {
    return apiJson({ error: "NOT_FOUND" }, 404);
  }
  const method = get ? "GET" : "POST";
  if (request.method !== method) return methodNotAllowed(method);
  const url = new URL(request.url);
  if (!get && !sameOriginMutation(request, url)) return csrfRejected();
  if (url.search && (!get || env.DS_ENV === "production")) return invalid();
  if (empty && !await bodyIsEmpty(request)) return invalid();
  const config = providerConfig(env, url);
  const db = env.DB;
  if (!config || !db) return authUnavailable();
  const adapter = aerisAdapter(config);
  let checkingSession = false;

  try {
    if (!await authSchemaReady(db, env.DS_ENV === "production")) return authUnavailable();
    if (path === "/api/auth/policies") {
      const { status, data } = await adapter.call("policies");
      return apiJson({ ...data, ...(commercial ? { admission: commercialEligibilityTerms } : {}) }, status);
    }
    const token = readCookie(request, sessionCookie);
    const tokenDigest = isOpaqueToken(token) ? await digest(token) : null;
    if (path === "/api/auth/logout") {
      const local = tokenDigest ? await readSession(db, tokenDigest) : null;
      await logout(db, tokenDigest, await cookieDigest(request, loginCookie));
      await revokeProvider(adapter, local);
      return endSession();
    }

    if (path === "/api/auth/session" && token === null) return apiJson({ status: "signed_out" } satisfies SessionStatus);
    const remoteIp = request.headers.get("CF-Connecting-IP") || "";
    const ip = /^[a-f0-9:.]{1,45}$/i.test(remoteIp) ? remoteIp : "";
    if (registrationCode || publicOperations.has(path) || path === "/api/auth/continue" || path === "/api/auth/account") {
      const input = await readJsonObject(request, 4096).catch(() => null);
      if (!input) return invalid();
      if (env.DS_ENV === "production" && ["redirect_uri", "redirect", "return_to", "returnTo", "callback", "callback_url"]
        .some(name => Object.hasOwn(input, name))) return invalid();
      if (registrationCode) {
        return accountEligibilityAvailable(env, url) ? await sendRegistrationCode(request, env, db, input, ip) : authUnavailable();
      }
      if (path === "/api/auth/register") {
        if (commercial) {
          if (!accountEligibilityAvailable(env, url)) return authUnavailable();
          return await registerWithEmail(request, db, env, adapter, input, ip, (credentials, activate) =>
            signIn(request, db, adapter, "/api/auth/login", credentials, tokenDigest, ip, activate));
        }
        const { status, data } = await adapter.call("register", input, { ip });
        return apiJson(data, status);
      }
      if (path !== "/api/auth/account") return await signIn(request, db, adapter, path, input, tokenDigest, ip);
      if (!tokenDigest) return loginRequired();
      const actor = await readSession(db, tokenDigest);
      if (!actor) return sessionInvalid();
      // Bind the displayed account form to this DS session across browser tabs.
      if (input.context !== await accountContext(tokenDigest)) {
        return apiJson({ error: "ACCOUNT_CONTEXT_CHANGED" }, 409);
      }
      const op = input.operation;
      const payload = input.input;
      if (typeof op !== "string" || !accountOperations.has(op) || !payload || typeof payload !== "object" || Array.isArray(payload)) return invalid();
      const result = await adapter.call(op, payload as Record<string, unknown>, { grant: actor.grantId, ip });
      if (result.data.session_invalidated === true) {
        await logout(db, tokenDigest, await cookieDigest(request, loginCookie));
      }
      return apiJson(result.data, result.status);
    }

    if (token === null) return activity ? sessionInvalid() : loginRequired();
    if (!tokenDigest) return sessionInvalid();
    const context = await accountContext(tokenDigest);
    if ((activity || revokeOthers) && request.headers.get("X-DS-Account-Context") !== context) {
      return apiJson({ error: "ACCOUNT_CONTEXT_CHANGED" }, 409);
    }
    checkingSession = activity || path === "/api/auth/session";
    let session;
    if (activity) {
      const local = await readSession(db, tokenDigest);
      const proof = local && await adapter.activeGrant(local, true);
      session = local && proof && await recordSessionActivity(db, tokenDigest, local, proof);
    } else {
      session = await checkedSession(db, adapter, tokenDigest);
    }
    if (!session) return sessionInvalid();
    if (revokeOthers) {
      await revokeOtherSessions(db, session, tokenDigest);
      return new Response(null, { status: 204, headers: apiHeaders });
    }
    const { userId, effectiveExpiresAt: expiresAt, eligibility, attestation } = session;
    const headers = new Headers(apiHeaders);
    if (activity && session.sourceExpiresAt !== undefined && isOpaqueToken(token)) {
      headers.append("Set-Cookie", setSessionCookie(token, expiresAt));
    }
    return apiJson({
      status: "authenticated", userId, accountContext: context, aerisOrigin: config.endpoint, expiresAt, eligibility, attestation,
      ...(commercial ? { admissionRequired: !await commercialAdmissionReady(db, { ...session, tokenDigest }, adapter,
        env.DS_ACCOUNT_MERGE_SANDBOX) } : {}),
      ...(env.DS_ENV === "production" ? { ownershipAvailable: false } : {}),
    } satisfies SessionStatus, 200, headers);
  } catch {
    return checkingSession ? apiJson({ error: "SESSION_CHECK_UNAVAILABLE" }, 503) : authUnavailable();
  }
}
