import type { AuthEnvironment } from "../auth/native-aeris";
import { activeAdmin, adminArgs, adminContext, adminRequestAllowed, requireAdmin, type AdminActor } from "../ds-admin/actor";
import { apiJson, methodNotAllowed, readJsonObject } from "../http";
import { openAiBudgetDefaults, openAiBudgetTotals } from "./openai-budget";
import { openAiOrganizationId, openAiProjectId } from "./openai-budget-scope";
import { openAIModelMetadata } from "./openai-catalog";
import { coversReviewedOpenAiRates, exactNonnegative, openAiPriceFields } from "./openai-price";

export const openAiBudgetAdminPath = "/api/admin/models/openai/budget";
const invalid = () => apiJson({ error: "INVALID_REQUEST" }, 400);
const adminRequired = () => apiJson({ error: "ADMIN_REQUIRED" }, 403);
const changed = () => apiJson({ error: "OPENAI_BUDGET_CHANGED" }, 409);
const periodId = (value: unknown): value is string => typeof value === "string"
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
const positive = (value: unknown): value is number => exactNonnegative(value) && value > 0;
const modelExternalId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
const priceVersion = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);


function hasOnly(body: Record<string, unknown>, fields: readonly string[]) {
  return Object.keys(body).every(field => fields.includes(field));
}

function priceSource(value: unknown) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const official = (url.hostname === "developers.openai.com" && url.pathname.startsWith("/api/docs/"))
    || (url.hostname === "platform.openai.com" && url.pathname.startsWith("/docs/"))
    || (url.hostname === "openai.com" && (url.pathname === "/api/pricing" || url.pathname === "/api/pricing/"));
  return official && url.protocol === "https:" && !url.port && !url.username && !url.password && !url.search ? url.href : null;
}

async function view(db: D1Database, actor: AdminActor) {
  const args = adminArgs(actor);
  const [admin, periods, prices, usage] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT 1 AS allowed WHERE ${activeAdmin}`).bind(...args),
    db.prepare(`${openAiBudgetTotals}
      SELECT id,organization_id AS organizationId,project_id AS projectId,starts_at AS startsAt,ends_at AS endsAt,
        granted_micros AS grantedMicros,confirmed_upstream_usage_micros AS confirmedUpstreamUsageMicros,
        balance_verified_at AS balanceVerifiedAt,monthly_budget_micros AS monthlyBudgetMicros,daily_budget_micros AS dailyBudgetMicros,
        request_limit_micros AS requestLimitMicros,max_concurrent AS maxConcurrent,enabled,revision,
        period_spend AS localCommittedMicros,daily_spend AS localDailyCommittedMicros,unknown_micros AS unknownMicros,
        CASE WHEN enabled=0 THEN 'disabled' WHEN ends_at<=?2 THEN 'expired' WHEN starts_at>?2 THEN 'pending'
          WHEN verified=0 THEN 'unverified' ELSE 'active' END AS status,
        CASE WHEN enabled=1 AND verified=1 AND starts_at<=?2 AND ends_at>?2
          THEN max(0,min(monthly_remaining,daily_remaining,gift_remaining)) ELSE 0 END AS estimatedRemainingMicros
      FROM budgets WHERE ${activeAdmin} ORDER BY enabled DESC,starts_at DESC,id`).bind(...args),
    db.prepare(`SELECT model_external_id AS externalModelId,${openAiPriceFields},source_url AS sourceUrl,verified_at AS verifiedAt
      FROM ds_openai_price_versions WHERE ${activeAdmin}
      ORDER BY model_external_id,verified_at DESC,created_at DESC,version DESC`).bind(...args),
    db.prepare(`SELECT request_id AS requestId,period_id AS periodId,model_external_id AS externalModelId,
        price_version AS priceVersion,purpose,started_at AS startedAt,finished_at AS finishedAt,
        CASE WHEN state='reserved' AND expires_at<=?2 THEN 'released'
          WHEN state='dispatched' AND expires_at<=?2 THEN 'unknown' ELSE state END AS state,
        reserved_micros AS reservedMicros,settled_micros AS settledMicros,
        CASE WHEN state='unknown' OR (state='dispatched' AND expires_at<=?2) THEN reserved_micros ELSE 0 END AS unknownMicros,
        upstream_request_id AS upstreamRequestId,input_tokens AS inputTokens,cached_input_tokens AS cachedInputTokens,
        cache_write_tokens AS cacheWriteTokens,output_tokens AS outputTokens,reasoning_tokens AS reasoningTokens
      FROM ds_openai_usage_reservations WHERE ${activeAdmin} ORDER BY started_at DESC,rowid DESC LIMIT 50`).bind(...args),
  ]);
  if (!admin.results.length) return adminRequired();
  return apiJson({
    defaults: openAiBudgetDefaults,
    balanceSource: "manual_upstream_confirmation",
    periods: periods.results.map(row => ({ ...row, enabled: row.enabled === 1 })),
    prices: prices.results,
    usage: usage.results,
  });
}

async function publishPrice(db: D1Database, actor: AdminActor, body: Record<string, unknown>) {
  const { externalModelId, version, inputMicrosPerMillion, cachedInputMicrosPerMillion, cacheWriteMicrosPerMillion,
    outputMicrosPerMillion, contextTokens, maxOutputTokens, verifiedAt } = body;
  const source = priceSource(body.sourceUrl);
  const args = adminArgs(actor);
  if (!hasOnly(body, ["action", "externalModelId", "version", "inputMicrosPerMillion", "cachedInputMicrosPerMillion",
    "cacheWriteMicrosPerMillion", "outputMicrosPerMillion", "contextTokens", "maxOutputTokens", "sourceUrl", "verifiedAt"])
    || !modelExternalId(externalModelId) || !priceVersion(version) || !exactNonnegative(inputMicrosPerMillion)
    || (cachedInputMicrosPerMillion !== null && (!exactNonnegative(cachedInputMicrosPerMillion) || cachedInputMicrosPerMillion > inputMicrosPerMillion))
    || (cacheWriteMicrosPerMillion !== null && !exactNonnegative(cacheWriteMicrosPerMillion)) || !exactNonnegative(outputMicrosPerMillion)
    || !positive(contextTokens) || !positive(maxOutputTokens) || maxOutputTokens > contextTokens
    || !source || !positive(verifiedAt) || verifiedAt > args[1]) return invalid();
  if (!openAIModelMetadata(externalModelId)) return apiJson({ error: "OPENAI_PRICE_UNVERIFIED" }, 409);
  if (!coversReviewedOpenAiRates(externalModelId, { inputMicrosPerMillion, cachedInputMicrosPerMillion,
    cacheWriteMicrosPerMillion, outputMicrosPerMillion })) {
    return apiJson({ error: "OPENAI_PRICE_BELOW_REVIEWED_MINIMUM" }, 400);
  }
  const inserted = await db.prepare(`INSERT INTO ds_openai_price_versions(model_external_id,version,input_micros_per_million,
      cached_input_micros_per_million,cache_write_micros_per_million,output_micros_per_million,context_tokens,max_output_tokens,
      source_url,verified_at)
    SELECT ?4,?5,?6,?7,?8,?9,?10,?11,?12,?13 WHERE ${activeAdmin}
      AND EXISTS (SELECT 1 FROM ds_models WHERE provider='openai' AND external_id=?4 AND removed=0)
    ON CONFLICT(model_external_id,version) DO NOTHING`)
    .bind(...args, externalModelId, version, inputMicrosPerMillion, cachedInputMicrosPerMillion, cacheWriteMicrosPerMillion,
      outputMicrosPerMillion, contextTokens, maxOutputTokens, source, verifiedAt).run();
  return inserted.meta.changes === 1 ? view(db, actor) : apiJson({ error: "OPENAI_PRICE_NOT_PUBLISHED" }, 409);
}

const exclusivePeriod = `
  AND NOT EXISTS (SELECT 1 FROM ds_openai_budget_periods p
    WHERE p.id<>?4 AND ((?17=1 AND p.enabled=1) OR (p.organization_id=?6 AND p.starts_at<?9 AND p.ends_at>?8)))
`;

async function savePeriod(db: D1Database, actor: AdminActor, body: Record<string, unknown>) {
  const { id, revision, organizationId: organization, projectId: project, startsAt, endsAt, grantedMicros,
    confirmedUpstreamUsageMicros, balanceVerifiedAt, monthlyBudgetMicros, dailyBudgetMicros, requestLimitMicros,
    maxConcurrent, enabled, manualConfirmation } = body;
  const args = adminArgs(actor);
  if (!hasOnly(body, ["action", "id", "revision", "organizationId", "projectId", "startsAt", "endsAt", "grantedMicros",
    "confirmedUpstreamUsageMicros", "balanceVerifiedAt", "monthlyBudgetMicros", "dailyBudgetMicros", "requestLimitMicros",
    "maxConcurrent", "enabled", "manualConfirmation"])
    || (id === undefined ? revision !== undefined : !periodId(id) || !positive(revision))
    || !openAiOrganizationId(organization) || !openAiProjectId(project)
    || !positive(startsAt) || !positive(endsAt) || endsAt <= startsAt
    || !exactNonnegative(grantedMicros) || !exactNonnegative(confirmedUpstreamUsageMicros)
    || !exactNonnegative(monthlyBudgetMicros) || monthlyBudgetMicros > grantedMicros
    || !exactNonnegative(dailyBudgetMicros) || dailyBudgetMicros > monthlyBudgetMicros
    || !exactNonnegative(requestLimitMicros) || requestLimitMicros > dailyBudgetMicros
    || !positive(maxConcurrent) || typeof enabled !== "boolean" || typeof manualConfirmation !== "boolean") return invalid();
  const hasVerifiedBalance = positive(balanceVerifiedAt) && balanceVerifiedAt >= startsAt && balanceVerifiedAt <= args[1]
    && balanceVerifiedAt < endsAt;
  if ((balanceVerifiedAt !== null && (!hasVerifiedBalance || !manualConfirmation))
    || (enabled && (!hasVerifiedBalance || !manualConfirmation || endsAt <= args[1] || requestLimitMicros === 0))) return invalid();

  const values = [...args, id ?? crypto.randomUUID(), revision ?? null, organization, project, startsAt, endsAt, grantedMicros,
    confirmedUpstreamUsageMicros, balanceVerifiedAt, monthlyBudgetMicros, dailyBudgetMicros, requestLimitMicros, maxConcurrent,
    enabled ? 1 : 0];
  const statement = id === undefined
    ? db.prepare(`INSERT INTO ds_openai_budget_periods(id,organization_id,project_id,starts_at,ends_at,granted_micros,
        confirmed_upstream_usage_micros,balance_verified_at,monthly_budget_micros,daily_budget_micros,request_limit_micros,
        max_concurrent,enabled,created_by,updated_by)
      SELECT ?4,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?3,?3 WHERE ${activeAdmin} ${exclusivePeriod}`)
    : db.prepare(`UPDATE ds_openai_budget_periods SET organization_id=?6,project_id=?7,starts_at=?8,ends_at=?9,granted_micros=?10,
        confirmed_upstream_usage_micros=?11,balance_verified_at=?12,monthly_budget_micros=?13,daily_budget_micros=?14,
        request_limit_micros=?15,max_concurrent=?16,enabled=?17,updated_by=?3,revision=revision+1
      WHERE id=?4 AND revision=?5 AND ${activeAdmin} ${exclusivePeriod}
        AND ((organization_id=?6 AND project_id=?7 AND starts_at=?8 AND ends_at=?9)
          OR NOT EXISTS (SELECT 1 FROM ds_openai_usage_reservations WHERE period_id=?4))`);
  return (await statement.bind(...values).run()).meta.changes === 1 ? view(db, actor) : changed();
}

async function disablePeriod(db: D1Database, actor: AdminActor, body: Record<string, unknown>) {
  if (!hasOnly(body, ["action", "id", "revision"]) || !periodId(body.id) || !positive(body.revision)) return invalid();
  const updated = await db.prepare(`UPDATE ds_openai_budget_periods SET enabled=0,revision=revision+1,updated_by=?3
    WHERE id=?4 AND revision=?5 AND ${activeAdmin}`).bind(...adminArgs(actor), body.id, body.revision).run();
  return updated.meta.changes === 1 ? view(db, actor) : changed();
}

export async function openAiBudgetAdminRoute(request: Request, env: AuthEnvironment & { DS_PLATFORM_USAGE_ONLY?: string }) {
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");
  if (new URL(request.url).search) return invalid();
  if (!await adminRequestAllowed(request)) return apiJson({ error: "CSRF_REJECTED" }, 403);
  try {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    const { db, actor } = auth;
    if (request.headers.get("X-DS-Admin-Context") !== await adminContext(actor)) {
      return apiJson({ error: "ADMIN_CONTEXT_CHANGED" }, 409);
    }
    if (request.method === "GET") return await view(db, actor);
    const body = await readJsonObject(request, 4096).catch(() => null);
    if (!body) return invalid();
    if (env.DS_PLATFORM_USAGE_ONLY === "true" && (body.action === "save_period" || body.action === "disable_period")) {
      return apiJson({ error: "OPENAI_BUDGET_RETIRED" }, 409);
    }
    switch (body.action) {
      case "publish_price": return await publishPrice(db, actor, body);
      case "save_period": return await savePeriod(db, actor, body);
      case "disable_period": return await disablePeriod(db, actor, body);
      default: return invalid();
    }
  } catch {
    return apiJson({ error: "OPENAI_BUDGET_UNAVAILABLE" }, 503);
  }
}
