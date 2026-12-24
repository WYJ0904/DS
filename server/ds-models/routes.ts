import type { AuthEnvironment } from "../auth/native-aeris";
import { modelProviders, type ModelPolicy, type ModelPresentation, type ModelProvider } from "../contracts/ds-models";
import { adminContext, adminRequestAllowed, requireAdmin, type AdminActor } from "../ds-admin/actor";
import { GenerationError } from "../ds-chat/providers";
import type { ChatQuotaEnvironment } from "../ds-chat/quota";
import { runAdminModelTest } from "../ds-chat/routes";
import { apiJson, methodNotAllowed, readJsonObject } from "../http";
import { CredentialError, decryptCredential, encryptCredential, type CredentialEnvironment } from "./credentials";
import { discoverModels } from "./discovery";
import { safeLabelCharacter } from "./labels";
import { openAiBudgetAdminPath, openAiBudgetAdminRoute } from "./openai-budget-routes";
import { readConnection, readRegistry, saveDiscovery, updateConnection, updateModel } from "./store";

type ModelAdminEnvironment = AuthEnvironment & CredentialEnvironment & ChatQuotaEnvironment;

type ModelAdminStage = "request" | "authorization" | "credential" | "provider_discovery" | "generation"
  | "registry_lookup" | "registry_write" | "registry_response";

interface ModelAdminTrace {
  stage: ModelAdminStage;
  provider?: ModelProvider;
}

function invalid() {
  return apiJson({ error: "INVALID_REQUEST" }, 400);
}

function allowedFields(body: Record<string, unknown>, fields: string[]) {
  return Object.keys(body).every(key => fields.includes(key));
}

function providerName(value: unknown): ModelProvider | null {
  return modelProviders.find(provider => provider === value) ?? null;
}

function label(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name && Array.from(name).length <= 128 && Array.from(name).every(safeLabelCharacter) ? name : null;
}

function secretKey(value: unknown): string | null {
  const key = typeof value === "string" ? value.trim() : "";
  return /^[!-~]{1,1024}$/.test(key) ? key : null;
}

function policy(body: Record<string, unknown>, defaultAdmin = false): ModelPolicy | null {
  const mode = body.mode ?? (defaultAdmin ? "admins" : null);
  const percent = body.percent ?? 0;
  if (mode === "percentage" && typeof percent === "number" && Number.isInteger(percent) && percent >= 0 && percent <= 100) {
    return { mode, percent };
  }
  return (mode === "admins" || mode === "all") && percent === 0 ? { mode, percent } : null;
}

function modelPresentation(value: unknown): ModelPresentation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  if (!allowedFields(fields, ["category", "family", "version", "recommended", "sortOrder"])) return null;
  const { category, family, version, recommended, sortOrder } = fields;
  if (category !== "everyday" && category !== "reasoning" && category !== "specialized" && category !== "other") return null;
  if (typeof recommended !== "boolean" || typeof sortOrder !== "number" || !Number.isInteger(sortOrder)
    || sortOrder < 0 || sortOrder > 9999) return null;
  const familyLabel = label(family);
  const versionLabel = label(version);
  if ((!familyLabel && family !== null) || (!versionLabel && version !== null)) return null;
  return { category, family: familyLabel, version: versionLabel, recommended, sortOrder };
}

function revision(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function modelId(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value) ? value : null;
}

const stale = () => apiJson({ error: "MODEL_REGISTRY_CHANGED" }, 409);

async function registryResponse(db: D1Database, actor: AdminActor, trace: ModelAdminTrace, usageOnly = false) {
  trace.stage = "registry_response";
  const registry = await readRegistry(db, actor);
  return registry ? apiJson(usageOnly ? { ...registry, usageOnly } : registry) : apiJson({ error: "ADMIN_REQUIRED" }, 403);
}

const labelContainsKey = () => apiJson({ error: "MODEL_LABEL_CONTAINS_KEY" }, 400);

async function displayIncludesKey(db: D1Database, actor: AdminActor, key: string) {
  const registry = await readRegistry(db, actor);
  return registry?.connections.some(connection => connection.name.includes(key)
    || connection.models.some(model => [model.name, model.externalId, model.family, model.version].some(value => value?.includes(key))));
}

async function matchesStoredKey(db: D1Database, env: CredentialEnvironment, ...labels: (string | null | undefined)[]) {
  const results = await Promise.all(modelProviders.map(async provider => {
    const record = await readConnection(db, provider);
    if (!record || record.state === "removed") return false;
    // Controls must still be usable if an old master-key version needs recovery.
    const key = await decryptCredential(env, provider, record).catch(() => null);
    return key !== null && labels.some(value => value?.includes(key));
  }));
  return results.includes(true);
}

async function mutateModel(db: D1Database, env: CredentialEnvironment, actor: AdminActor,
  body: Record<string, unknown>, trace: ModelAdminTrace) {
  const { action } = body;
  const id = modelId(body.id);
  const version = revision(body.revision);
  if (!id || version === null) return invalid();
  if (action === "update_model" && allowedFields(body, ["action", "id", "revision", "name", "enabled", "mode", "percent", "presentation"])) {
    const name = label(body.name);
    const scope = policy(body);
    if (!name || !scope || typeof body.enabled !== "boolean") return invalid();
    const presentation = Object.hasOwn(body, "presentation") ? modelPresentation(body.presentation) : undefined;
    if (presentation === null) return invalid();
    trace.stage = "registry_lookup";
    if (await matchesStoredKey(db, env, name, presentation?.family, presentation?.version)) return labelContainsKey();
    trace.stage = "registry_write";
    return await updateModel(db, actor, id, version, { action, name, enabled: body.enabled, ...scope, presentation })
      ? registryResponse(db, actor, trace) : stale();
  }
  if ((action === "remove_model" || action === "restore_model") && allowedFields(body, ["action", "id", "revision"])) {
    trace.stage = "registry_write";
    return await updateModel(db, actor, id, version, { action }) ? registryResponse(db, actor, trace) : stale();
  }
  return invalid();
}

async function importModels(request: Request, env: CredentialEnvironment, db: D1Database, actor: AdminActor,
  provider: ModelProvider, body: Record<string, unknown>, trace: ModelAdminTrace) {
  if (!allowedFields(body, ["action", "provider", "name", "apiKey", "mode", "percent"])) return invalid();
  const name = label(body.name);
  const apiKey = secretKey(body.apiKey);
  const initialPolicy = policy(body, true);
  if (!name || !apiKey || !initialPolicy || (provider === "openai" && initialPolicy.mode !== "admins")) return invalid();
  if (provider === "openai" && apiKey.startsWith("sk-admin-")) return apiJson({ error: "OPENAI_PROJECT_KEY_REQUIRED" }, 400);
  trace.stage = "registry_lookup";
  if (name.includes(apiKey) || await matchesStoredKey(db, env, name)) return labelContainsKey();
  const current = await readConnection(db, provider);
  if (current && current.state !== "removed") {
    trace.stage = "credential";
    if (await decryptCredential(env, provider, current) !== apiKey) {
      return apiJson({ error: "MODEL_USE_ROTATION" }, 409);
    }
    return registryResponse(db, actor, trace);
  }
  if (await displayIncludesKey(db, actor, apiKey)) return labelContainsKey();
  trace.stage = "credential";
  const credential = await encryptCredential(env, provider, apiKey);
  trace.stage = "provider_discovery";
  const models = await discoverModels(provider, apiKey, request.signal);
  if (!models.length) return apiJson({ error: "MODEL_LIST_EMPTY" }, 422);
  trace.stage = "registry_write";
  if (await saveDiscovery(db, actor, { previous: current, provider, name, models, credential, initialPolicy })) {
    return registryResponse(db, actor, trace);
  }
  trace.stage = "registry_lookup";
  const latest = await readConnection(db, provider);
  return latest && latest.state !== "removed" && await decryptCredential(env, provider, latest) === apiKey
    ? registryResponse(db, actor, trace) : stale();
}

async function mutateConnection(request: Request, env: CredentialEnvironment, db: D1Database, actor: AdminActor,
  body: Record<string, unknown>, trace: ModelAdminTrace) {
  const { action } = body;
  const provider = providerName(body.provider);
  if (!provider) return invalid();
  trace.provider = provider;
  if (action === "import") return importModels(request, env, db, actor, provider, body, trace);
  const version = revision(body.revision);
  if (version === null) return invalid();
  if (action === "update_connection" && allowedFields(body, ["action", "provider", "revision", "name", "enabled"])) {
    const name = label(body.name);
    if (!name || typeof body.enabled !== "boolean") return invalid();
    trace.stage = "registry_lookup";
    if (await matchesStoredKey(db, env, name)) return labelContainsKey();
    trace.stage = "registry_write";
    return await updateConnection(db, actor, provider, version, { name, enabled: body.enabled })
      ? registryResponse(db, actor, trace) : stale();
  }
  if (action === "remove_connection" && allowedFields(body, ["action", "provider", "revision"])) {
    trace.stage = "registry_write";
    return await updateConnection(db, actor, provider, version, null) ? registryResponse(db, actor, trace) : stale();
  }
  const rediscover = action === "rediscover" && allowedFields(body, ["action", "provider", "revision"]);
  const replacementKey = action === "rotate" && allowedFields(body, ["action", "provider", "revision", "apiKey"])
    ? secretKey(body.apiKey) : null;
  if (!rediscover && !replacementKey) return invalid();
  if (provider === "openai" && replacementKey?.startsWith("sk-admin-")) return apiJson({ error: "OPENAI_PROJECT_KEY_REQUIRED" }, 400);
  trace.stage = "registry_lookup";
  const current = await readConnection(db, provider);
  if (!current || current.state === "removed" || current.revision !== version) return stale();
  if (replacementKey && await displayIncludesKey(db, actor, replacementKey)) return labelContainsKey();
  trace.stage = "credential";
  const credential = replacementKey ? await encryptCredential(env, provider, replacementKey) : null;
  const apiKey = replacementKey ?? await decryptCredential(env, provider, current);
  trace.stage = "provider_discovery";
  const models = await discoverModels(provider, apiKey, request.signal);
  if (replacementKey && !models.length) return apiJson({ error: "MODEL_LIST_EMPTY" }, 422);
  trace.stage = "registry_write";
  return await saveDiscovery(db, actor, { previous: current, provider, name: current.name, models, credential, initialPolicy: null })
    ? registryResponse(db, actor, trace) : stale();
}

async function handleModelAdmin(request: Request, env: ModelAdminEnvironment, path: string, trace: ModelAdminTrace) {
  const test = path === "/api/admin/models/test";
  if (!test && path !== "/api/admin/models") return apiJson({ error: "NOT_FOUND" }, 404);
  if (request.method !== "POST" && (test || request.method !== "GET")) return methodNotAllowed(test ? "POST" : "GET, POST");
  if (new URL(request.url).search) return invalid();
  if (!await adminRequestAllowed(request)) return apiJson({ error: "CSRF_REJECTED" }, 403);
  trace.stage = "authorization";
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  const { db, actor } = auth;
  if (request.headers.get("X-DS-Admin-Context") !== await adminContext(actor)) {
    return apiJson({ error: "ADMIN_CONTEXT_CHANGED" }, 409);
  }
  if (request.method === "GET") return registryResponse(db, actor, trace, env.DS_PLATFORM_USAGE_ONLY === "true");

  trace.stage = "request";
  const body = await readJsonObject(request, 4096).catch(() => null);
  if (!body) return invalid();
  if (test) {
    const id = modelId(body.id);
    if (!id || !allowedFields(body, ["id"])) return invalid();
    trace.stage = "generation";
    return runAdminModelTest(request, env, actor, id);
  }
  return Object.hasOwn(body, "id")
    ? mutateModel(db, env, actor, body, trace)
    : mutateConnection(request, env, db, actor, body, trace);
}

export async function modelAdminRoute(request: Request, env: ModelAdminEnvironment, path: string) {
  if (path === openAiBudgetAdminPath) return openAiBudgetAdminRoute(request, env);
  let requestId = crypto.randomUUID();
  const trace: ModelAdminTrace = { stage: "request" };
  let response: Response;
  let diagnosticCode: string | undefined;
  try {
    response = await handleModelAdmin(request, env, path, trace);
  } catch (failure) {
    if (failure instanceof CredentialError) trace.stage = "credential";
    const status = failure instanceof GenerationError ? failure.status : 503;
    diagnosticCode = failure instanceof GenerationError ? failure.code
      : failure instanceof CredentialError ? "MODEL_ENCRYPTION_UNAVAILABLE" : "MODEL_ADMIN_UNAVAILABLE";
    response = apiJson({ error: diagnosticCode }, status);
  }
  if (response.ok) return response;
  if (trace.stage === "generation") {
    const details = await readJsonObject(response.clone(), 1024).catch(() => null);
    const correlates = modelId(details?.requestId);
    if (correlates) requestId = correlates;
    if (typeof details?.error === "string" && /^[A-Z_]{3,64}$/.test(details.error)) diagnosticCode = details.error;
  }
  if (response.status >= 500) {
    // Never include the exception, submitted body, provider URL, headers, or provider response here.
    console.error(JSON.stringify({
      event: "ds_model_admin_failed", requestId, ...trace, status: response.status, code: diagnosticCode,
    }));
  }
  const headers = new Headers(response.headers);
  headers.set("X-DS-Request-Id", requestId);
  headers.set("X-DS-Model-Stage", trace.stage);
  // Cloudflare can replace gateway 5xx responses with an HTML error page.
  // A dependency failure status preserves the model admin API's JSON diagnostics.
  const status = response.status >= 500 && diagnosticCode?.startsWith("PROVIDER_") ? 424 : response.status;
  return new Response(response.body, { status, headers });
}
