import { accountEligibilityAvailable, accountEligibilityTerms, aerisAdapter, commercialAdmissionEnabled, providerConfig,
  type AuthEnvironment } from "../auth/native-aeris";
import { checkedSession } from "../auth/native-routes";
import { digest, isOpaqueToken, readCookie, sessionCookie } from "../auth/tokens";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject, sameOriginMutation } from "../http";
import { aerisVerifiedEmail, eligibilityContext, evaluateEligibility } from "./service";
import { hasEmailConflict, importVerifiedEmail, isEligibilityEnrolled, recordAttestation } from "./store";

const error = (code: string, status: number) => apiJson({ error: code }, status);

export async function eligibilityRoute(request: Request, env: AuthEnvironment) {
  const reading = request.method === "GET";
  if (!reading && request.method !== "POST") return methodNotAllowed("GET, POST");
  const url = new URL(request.url);
  if (!accountEligibilityAvailable(env, url)) return error("NOT_FOUND", 404);
  const origin = request.headers.get("Origin");
  const safeRead = request.headers.get("X-DS-CSRF") === "1" && (origin === null || origin === url.origin)
    && request.headers.get("Sec-Fetch-Site") !== "cross-site";
  if (!(reading ? safeRead : sameOriginMutation(request, url))) return error("CSRF_REJECTED", 403);
  if (url.search || (reading && !await bodyIsEmpty(request))) return error("INVALID_REQUEST", 400);
  const token = readCookie(request, sessionCookie);
  if (!isOpaqueToken(token)) return error("AUTHENTICATION_REQUIRED", 401);
  const config = providerConfig(env, url);
  if (!config || !env.DB) return error("ELIGIBILITY_UNAVAILABLE", 503);
  const db = env.DB;
  const adapter = aerisAdapter(config);
  try {
    const tokenDigest = await digest(token);
    const session = await checkedSession(db, adapter, tokenDigest);
    if (!session) return error("SESSION_INVALID", 401);
    const commercial = commercialAdmissionEnabled(env);
    if (env.DS_ENV === "preview" && (!commercial || env.DS_ACCOUNT_MERGE_SANDBOX)
      && !await isEligibilityEnrolled(db, session.userId, env.DS_ACCOUNT_MERGE_SANDBOX)) {
      return error("NOT_FOUND", 404);
    }
    const actor = { ...session, tokenDigest };
    const terms = accountEligibilityTerms(env);
    const aerisEmail = commercial && session.eligibility === "email_verification_required"
      ? await aerisVerifiedEmail(adapter, actor).catch(() => null) : null;
    const canImport = aerisEmail !== null && !await hasEmailConflict(db, aerisEmail.email, actor.userId);
    if (!reading) {
      const input = await readJsonObject(request, 512).catch(() => null);
      if (!input || typeof input.context !== "string") return error("INVALID_REQUEST", 400);
      if (input.context !== await eligibilityContext(actor)) return error("ELIGIBILITY_CONTEXT_CHANGED", 409);
      const names = Object.keys(input);
      if (names.length !== 1) {
        if (names.length !== 3 || input.declared18OrOlder !== true || input.acceptedTermsVersion !== terms.version) {
          return error("INVALID_REQUEST", 400);
        }
        if (!commercial) await recordAttestation(db, actor, terms.version);
      }
      if (canImport && aerisEmail) await importVerifiedEmail(db, actor, aerisEmail.email, aerisEmail.verifiedAt);
      if (commercial && names.length === 3) await recordAttestation(db, actor, terms.version);
    }
    const formal = env.DS_ENV === "production";
    const result = await evaluateEligibility(db, adapter, actor, {
      terms, sandbox: formal ? undefined : env.DS_ACCOUNT_MERGE_SANDBOX, claim: !reading,
    });
    if (!result) return error("ELIGIBILITY_CONTEXT_CHANGED", 409);
    return apiJson({ ...result.decision, ...(formal ? { ownershipAvailable: false } : {}),
      ...(commercial ? { aerisEmailAvailable: canImport && !result.decision.emailVerified } : {}) });
  } catch {
    console.error(JSON.stringify({ event: "ds_eligibility_unavailable" }));
    return error("ELIGIBILITY_UNAVAILABLE", 503);
  }
}
