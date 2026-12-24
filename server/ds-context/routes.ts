import { contextCompressionPath } from "../contracts/ds-context";
import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import { HistoryError, requireHistoryActor } from "../ds-history/auth";
import { ensureMemoryDefaults } from "../ds-memory/defaults";
import { isId, query } from "../ds-history/store";
import { memoryAutomationModels, type MemoryAutomationEnvironment } from "../ds-intelligent-memory/settings";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import {
  contextScopeBindings, hasContextSummarySchema, parseContextCompressionSettings, readContextCompressionSettings,
  summaryOwner, writeContextCompressionSettings,
} from "./settings";
import { readContextSummary } from "./store";
import { readContextCompressionJob, type ContextJobEnvironment } from "./jobs";

export type ContextCompressionEnvironment = MemoryAutomationEnvironment & ContextJobEnvironment
  & { DS_CONTEXT_COMPRESSION_ENABLED?: string };

const invalid = (): never => { throw new HistoryError("INVALID_REQUEST", 400); };

export async function contextCompressionRoute(request: Request, env: ContextCompressionEnvironment, path: string) {
  if (env.DS_CONTEXT_COMPRESSION_ENABLED !== "true" || env.DS_CHAT_HISTORY_ENABLED !== "true") {
    return apiJson({ error: "CONTEXT_COMPRESSION_DISABLED" }, 404);
  }
  const summary = path === contextCompressionPath + "/summary";
  if (!summary && path !== contextCompressionPath) return apiJson({ error: "NOT_FOUND" }, 404);
  if (request.method !== "GET" && (summary || request.method !== "PUT")) return methodNotAllowed(summary ? "GET" : "GET, PUT");
  try {
    const params = new URL(request.url).searchParams;
    if ((!summary && params.size) || (request.method === "GET" && !await bodyIsEmpty(request))) invalid();
    const { db, actor } = await requireHistoryActor(request, env);
    if (!await hasContextSummarySchema(db)) return apiJson({ error: "CONTEXT_COMPRESSION_DISABLED" }, 404);
    const usageOnly = env.DS_PLATFORM_USAGE_ONLY === "true";
    const background = env.DS_CONTEXT_BACKGROUND_ENABLED === "true";
    const flash = env.DS_TERMS_VERSION === commercialEligibilityTerms.version;
    const availability = usageOnly || background ? "ready" : "disabled";
    await ensureMemoryDefaults(db, actor, env);
    if (summary) {
      const conversationId = params.get("conversationId"), branchId = params.get("branchId"), rawRevision = params.get("revision");
      const revision = Number(rawRevision);
      if (params.size !== 3 || !isId(conversationId) || !isId(branchId) || !rawRevision || !/^[1-9][0-9]*$/u.test(rawRevision)
        || !Number.isSafeInteger(revision)) return invalid();
      const scope = { conversationId, branchId, revision };
      if (!await query(db, actor, "SELECT 1 FROM conversations c WHERE " + summaryOwner, ...contextScopeBindings(scope)).first()) {
        throw new HistoryError("HISTORY_NOT_FOUND", 404);
      }
      const [summaryView, job] = await Promise.all([
        readContextSummary(db, actor, scope),
        background ? readContextCompressionJob(db, actor, scope) : null,
      ]);
      return apiJson({ summary: summaryView, availability, ...(background ? { job } : {}) });
    }
    if (request.method === "GET") return apiJson({ settings: await readContextCompressionSettings(db, actor), availability, flash });
    const input = parseContextCompressionSettings(await readJsonObject(request, 3072).catch(invalid));
    if (!flash && input.modelMode === "specific" && !(await memoryAutomationModels(db, actor, env)).some(model => model.id === input.modelId)) {
      const current = await readContextCompressionSettings(db, actor);
      if ((input.enabled && input.authorized) || current.modelMode !== "specific" || input.modelId !== current.modelId) {
        throw new HistoryError("MEMORY_MODEL_UNAVAILABLE", 409);
      }
    }
    return apiJson({ settings: await writeContextCompressionSettings(db, actor, flash
      ? { ...input, authorized: input.enabled, modelMode: "current", modelId: null, allowCrossProvider: false } : input),
      availability, flash });
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    console.error(JSON.stringify({ event: "ds_context_compression_unavailable" }));
    return apiJson({ error: "CONTEXT_COMPRESSION_UNAVAILABLE" }, 503);
  }
}
