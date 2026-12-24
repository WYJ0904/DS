import { aerisAdapter, providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { accountContext, checkedSession } from "../auth/native-routes";
import { digest, isOpaqueToken, readCookie, sessionCookie } from "../auth/tokens";
import { GenerationError } from "../ds-chat/providers";
import { sameOriginMutation } from "../http";

export type HistoryEnvironment = AuthEnvironment & { DS_CHAT_HISTORY_ENABLED?: string };
export class HistoryError extends GenerationError {}

export async function requireHistoryActor(request: Request, env: HistoryEnvironment) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const safeRead = request.method === "GET" && request.headers.get("X-DS-CSRF") === "1"
    && (origin === null || origin === url.origin);
  if ((!safeRead && !sameOriginMutation(request, url)) || request.headers.get("Sec-Fetch-Site") === "cross-site") {
    throw new HistoryError("CSRF_REJECTED", 403);
  }
  const token = readCookie(request, sessionCookie);
  if (token === null) throw new HistoryError("AUTHENTICATION_REQUIRED", 401);
  if (!isOpaqueToken(token)) throw new HistoryError("SESSION_INVALID", 401);
  const config = providerConfig(env, url);
  if (!env.DB || !config) throw new HistoryError("AUTH_UNAVAILABLE", 503);
  const tokenDigest = await digest(token);
  if (request.headers.get("X-DS-Account-Context") !== await accountContext(tokenDigest)) {
    throw new HistoryError("ACCOUNT_CONTEXT_CHANGED", 409);
  }
  const session = await checkedSession(env.DB, aerisAdapter(config), tokenDigest).catch(() => {
    throw new HistoryError("AUTH_UNAVAILABLE", 503);
  });
  if (!session) throw new HistoryError("SESSION_INVALID", 401);
  return { db: env.DB, actor: { ...session, tokenDigest } };
}
