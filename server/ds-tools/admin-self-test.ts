import { acceptsFormalRequest, type AuthEnvironment } from "../auth/native-aeris";
import { readAdminRole } from "../ds-admin/actor";
import { GenerationError } from "../ds-chat/providers";
import { task15ToolsAllowed, type Task15Environment } from "../ds-chat/tool-environment";
import { freeUsageScope } from "../ds-chat/account-usage";
import { directWalletCharging } from "../ds-wallet/spending";
import type { ChatQuotaEnvironment } from "../ds-chat/quota";
import type { DsUsageQualification } from "../contracts/ds-eligibility";
import { snapshot, type EligibilityActor } from "../ds-eligibility/store";
import { providerFileIdPattern } from "../ds-files/provider-id";
import { decryptCredential, type CredentialEnvironment } from "../ds-models/credentials";
import { readConnection } from "../ds-models/store";
import { adminToolSelfTestHeader, adminToolSelfTestOpen, sponsoredToolTrialOpen, withAdminToolSelfTestScope, withSponsoredToolScope,
  type AdminSelfTestEnvironment } from "./admin-self-test-scope";
import { sponsoredGenerationHoldsReady } from "./charging";
import { createProductionAdminToolCharging, createProductionSponsoredToolCharging,
  readProductionAdminToolPolicy } from "./production-admission";

type SelfTestEnvironment = AuthEnvironment & CredentialEnvironment & Task15Environment & AdminSelfTestEnvironment & ChatQuotaEnvironment & {
  DS_CHAT_HISTORY_ENABLED?: string;
};

const providerOrigin = "https://api.deepseek.com";
const supplierPosts = new Set(["/v1/tools/ocr", "/v1/tools/asr", "/v1/tools/search", "/v1/tools/fetch", "/chat/completions", "/files"]);

function approvedToolEndpoint(url: URL, method: string) {
  if (url.origin !== providerOrigin || url.username || url.password || url.search || url.hash) return false;
  if (method === "GET") return url.pathname === "/user/balance";
  if (method === "POST") return supplierPosts.has(url.pathname);
  return method === "DELETE" && url.pathname.startsWith("/files/") && providerFileIdPattern.test(url.pathname.slice(7));
}

function formalToolRequest(request: Request, env: SelfTestEnvironment) {
  return env.DS_CHAT_HISTORY_ENABLED === "true" && task15ToolsAllowed(env)
    && acceptsFormalRequest(env, request, new URL(request.url));
}

function commonPreflight(request: Request, env: SelfTestEnvironment) {
  return adminToolSelfTestOpen(env) && formalToolRequest(request, env) && Boolean(readProductionAdminToolPolicy(env));
}

export async function adminToolSelfTestAvailable(request: Request, env: SelfTestEnvironment, db: D1Database, actor: EligibilityActor) {
  if (!commonPreflight(request, env) || !await readAdminRole(db, actor)) return false;
  const connection = await readConnection(db, "deepseek");
  return connection?.state === "enabled" && Boolean(connection.ciphertext);
}

async function bindToolCredential(env: SelfTestEnvironment, db: D1Database, currentAuthority: () => Promise<boolean>,
  transport: typeof fetch) {
  const connection = await readConnection(db, "deepseek");
  if (!connection || connection.state !== "enabled") return undefined;
  const apiKey = await decryptCredential(env, "deepseek", connection).catch(() => null);
  if (!apiKey) return undefined;

  // Bind the balance lookup and all paid transport to the very same registry
  // credential. Upload/vision helpers can reload the registry after admission.
  const fetcher: typeof fetch = async (input, init) => {
    if (typeof input !== "string" && !(input instanceof URL)) throw new GenerationError("PROVIDER_DENIED", 403);
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    if (!approvedToolEndpoint(url, init?.method ?? "GET") || headers.get("Authorization") !== "Bearer " + apiKey) {
      throw new GenerationError("PROVIDER_DENIED", 403);
    }
    const [current, allowed] = await Promise.all([readConnection(db, "deepseek"), currentAuthority()]);
    if (!allowed || !current || current.state !== "enabled" || current.credentialRevision !== connection.credentialRevision
      || current.ciphertext !== connection.ciphertext || current.nonce !== connection.nonce || current.keyVersion !== connection.keyVersion) {
      throw new GenerationError("PROVIDER_DENIED", 403);
    }
    // Workerd only supports follow/manual. Never forward this credential to a redirect target.
    const response = await transport(url.href, { ...init, redirect: "manual", cache: "no-store" });
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      // Preserve the known rejection receipt classification without exposing a Location.
      if (!response.redirected) return new Response(null, { status: response.status });
      throw new GenerationError("PROVIDER_REDIRECT", 502);
    }
    return response;
  };
  return { apiKey, fetcher };
}

export async function prepareAdminToolSelfTest<T extends SelfTestEnvironment>(request: Request, env: T,
  db: D1Database, actor: EligibilityActor, transport: typeof fetch = fetch) {
  if (request.headers.get(adminToolSelfTestHeader) !== "1" || !commonPreflight(request, env)) {
    throw new GenerationError("ADMIN_TOOL_SELF_TEST_UNAVAILABLE", 503);
  }
  const role = await readAdminRole(db, actor);
  if (!role) throw new GenerationError("ADMIN_REQUIRED", 403);
  const connection = await bindToolCredential(env, db, async () => Boolean(await readAdminRole(db, actor)), transport);
  if (!connection) throw new GenerationError("ADMIN_TOOL_SELF_TEST_UNAVAILABLE", 503);
  const { apiKey, fetcher } = connection;
  const charging = createProductionAdminToolCharging({ env, requestOrigin: new URL(request.url).origin,
    actor: { userId: actor.userId, tokenDigest: actor.tokenDigest, role }, apiKey, requested: true, consented: true, fetcher });
  if (!charging) throw new GenerationError("ADMIN_TOOL_SELF_TEST_UNAVAILABLE", 503);
  return {
    env: withAdminToolSelfTestScope({ ...env, DS_UNIFIED_VIDEO_ENABLED: "true" as const }, actor),
    web: { apiKey, charging, fetcher },
    attachments: { charging, fetch: fetcher },
  };
}

export async function prepareSponsoredToolTrial<T extends SelfTestEnvironment>(request: Request, env: T,
  db: D1Database, actor: EligibilityActor, usage: DsUsageQualification, eligibilitySnapshot: string, transport: typeof fetch = fetch,
  parentRequestId?: string) {
  if (!sponsoredToolTrialOpen(env) || !formalToolRequest(request, env)) return undefined;
  const staff = Boolean(await readAdminRole(db, actor));
  const direct = directWalletCharging(env);
  if ((direct || staff || env.DS_PLATFORM_USAGE_ONLY !== "true") && !await sponsoredGenerationHoldsReady(db)) return undefined;
  const connection = await bindToolCredential(env, db, async () =>
    (await snapshot(db, actor))?.raw === eligibilitySnapshot && (!staff || Boolean(await readAdminRole(db, actor))), transport);
  if (!connection) return undefined;
  const { apiKey, fetcher } = connection;
  const unbilled = env.DS_PLATFORM_USAGE_ONLY === "true" && !direct && !staff
    ? { scope: freeUsageScope(env, usage, false), parentRequestId } : undefined;
  const charging = createProductionSponsoredToolCharging({ env, requestOrigin: new URL(request.url).origin,
    actor, usage, eligibilitySnapshot, apiKey, requested: true, consented: true, fetcher, unbilled, staff });
  if (!charging) return undefined;
  return {
    env: withSponsoredToolScope({ ...env, DS_UNIFIED_VIDEO_ENABLED: "true" as const }, actor),
    web: { apiKey, charging, fetcher },
    attachments: { charging, fetch: fetcher },
    charging,
  };
}
