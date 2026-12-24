import { isOpaqueToken } from "../auth/tokens";
import { authenticatedPayload } from "../auth/aeris-payload";
import type { AuthEnvironment } from "../auth/native-aeris";
import { apiJson, methodNotAllowed } from "../http";
import { eraseAccount, type AccountErasureEnvironment } from "./erasure";
import { prepareWalletErasure, walletErasureStatus } from "./wallet-erasure";

export const aerisErasurePath = "/api/internal/aeris-account-erasure/v1";
export const aerisErasureWalletPath = "/api/internal/aeris-account-erasure/wallet-status/v1";
export const aerisErasureWalletPreparePath = "/api/internal/aeris-account-erasure/wallet-prepare/v1";

async function authenticatedEvent(request: Request, env: AuthEnvironment & AccountErasureEnvironment) {
  const payload = await authenticatedPayload(request, env, "ds-account-erasure-v1");
  if (!payload) return null;
  const { id, issuer, subject, deletedAt, ...other } = payload;
  if (Object.keys(other).length || typeof id !== "string" || !/^[0-9a-f]{32}$/u.test(id)
    || typeof deletedAt !== "string"
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(deletedAt)
    || !Number.isFinite(Date.parse(deletedAt)) || Date.parse(deletedAt) > Date.now() + 300_000) return null;
  return { id, issuer, subject, deletedAt };
}

export async function aerisErasureWalletStatus(request: Request, env: AuthEnvironment & AccountErasureEnvironment) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const payload = await authenticatedPayload(request, env, "ds-account-erasure-wallet-v1").catch(() => null);
  const lifecycle = payload?.lifecycle === true && env.DS_TASK73_LIFECYCLE === "1";
  if (!payload || Object.keys(payload).length !== (lifecycle ? 3 : 2)) return apiJson({ error: "EVENT_NOT_AUTHORIZED" }, 401);
  if (!env.DB || !env.DS_ACCOUNT_ERASURE_SECRET) return apiJson({ error: "WALLET_STATUS_UNAVAILABLE" }, 503);
  try {
    return apiJson(await walletErasureStatus(env.DB, env.DS_ACCOUNT_ERASURE_SECRET, { issuer: payload.issuer, subject: payload.subject, lifecycle }));
  } catch {
    return apiJson({ error: "WALLET_STATUS_UNAVAILABLE" }, 503);
  }
}

export async function aerisErasureWalletPrepare(request: Request, env: AuthEnvironment & AccountErasureEnvironment) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const payload = await authenticatedPayload(request, env, "ds-account-erasure-wallet-prepare-v1").catch(() => null);
  if (!payload) return apiJson({ error: "EVENT_NOT_AUTHORIZED" }, 401);
  const { issuer, subject, intentId, walletRevision, acknowledged } = payload;
  const inactivity = payload.lifecycle === "inactive" && env.DS_TASK73_LIFECYCLE === "1";
  if (inactivity && (env.DS_TASK73_AUTOMATIC !== "1" || acknowledged !== false)) {
    return apiJson({ error: "WALLET_STATUS_UNAVAILABLE" }, 503);
  }
  const lifecycle = inactivity || (payload.lifecycle === true && env.DS_TASK73_LIFECYCLE === "1");
  if (Object.keys(payload).length !== (lifecycle ? 6 : 5) || typeof intentId !== "string" || !/^[0-9a-f]{32}$/u.test(intentId)
    || !isOpaqueToken(walletRevision) || typeof acknowledged !== "boolean") {
    return apiJson({ error: "INVALID_REQUEST" }, 400);
  }
  if (!env.DB || !env.DS_ACCOUNT_ERASURE_SECRET) return apiJson({ error: "WALLET_STATUS_UNAVAILABLE" }, 503);
  try {
    const prepared = await prepareWalletErasure(env.DB, env.DS_ACCOUNT_ERASURE_SECRET,
      { issuer, subject, intentId, walletRevision, acknowledged, lifecycle, inactivity });
    return typeof prepared === "string" ? apiJson({ error: prepared }, 409) : apiJson(prepared);
  } catch {
    return apiJson({ error: "WALLET_STATUS_UNAVAILABLE" }, 503);
  }
}

export async function aerisErasureRoute(request: Request, env: AuthEnvironment & AccountErasureEnvironment,
  waitUntil: (promise: Promise<void>) => void) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const event = await authenticatedEvent(request, env).catch(() => null);
  if (!event) return apiJson({ error: "EVENT_NOT_AUTHORIZED" }, 401);
  if (!env.DB) return apiJson({ error: "ERASURE_PENDING" }, 503);
  try {
    const cleanup = eraseAccount(env.DB, env, event);
    // A retrying sender can disconnect before an R2 or supplier operation completes.
    waitUntil(cleanup.then(() => undefined, () => undefined));
    const state = await cleanup;
    if (state === "conflict") return apiJson({ error: "EVENT_CONFLICT" }, 409);
    return state ? apiJson({ status: "complete" }) : apiJson({ error: "ERASURE_PENDING" }, 503);
  } catch (error) {
    console.error("ds_account_erasure_retry", { eventId: event.id, kind: error instanceof Error ? error.name : "unknown" });
    return apiJson({ error: "ERASURE_PENDING" }, 503);
  }
}
