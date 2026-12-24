import { memoryPageOffset } from "../contracts/ds-memory";
import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import { roleInheritanceLimits, roleInheritancePath, type InheritanceConfirmation } from "../contracts/ds-role-inheritance";
import { GenerationError } from "../ds-chat/providers";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError, requireHistoryActor } from "../ds-history/auth";
import { uuidPattern } from "../ds-history/store";
import { ensureMemoryDefaults, type MemoryDefaultsEnvironment } from "../ds-memory/defaults";
import { runRoleTask, type RoleModelEnvironment } from "../ds-roles/role-model";
import { runtimePaused } from "../ds-security/switches";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { prepareBatchedInheritance, readBatchedInheritanceView, startBatchedInheritance } from "./batches";
import { listInheritanceSources } from "./sources";
import {
  authorizeInheritanceDispatch, beginInheritance, failInheritance, hasInheritanceSchema, listInheritanceRuns,
  maintainInheritanceRuns, prepareInheritance, readInheritanceRun, reconstructInheritance, reviewInheritance,
  retryableInheritance, runningFence, stopInheritance, viewInheritanceRun,
} from "./store";
import { inheritanceGuide, inheritanceSuggestionLimit, parseInheritanceSuggestions } from "./suggestions";
import { confirmInheritance, undoInheritance } from "./writes";

type InheritanceEnvironment = RoleModelEnvironment & MemoryDefaultsEnvironment;
const invalid = (): never => { throw new HistoryError("INVALID_REQUEST", 400); };
const isId = (value: unknown): value is string => typeof value === "string" && uuidPattern.test(value);
const mutations = ["analyze", "cancel", "revoke", "confirm", "undo"];

async function analyze(request: Request, env: InheritanceEnvironment, db: D1Database, actor: EligibilityActor, id: string) {
  const initial = await readInheritanceRun(db, actor, id);
  if (!retryableInheritance(initial)) return initial;
  const { excerpts, user } = await reconstructInheritance(db, actor, initial);
  const lease = crypto.randomUUID();
  if (!await beginInheritance(db, actor, initial, lease)) return readInheritanceRun(db, actor, id);
  try {
    const { output, usageId } = await runRoleTask({
      request, env, db, actor, taskId: lease, kind: "history_inheritance", system: inheritanceGuide, user, maxOutputTokens: 1_536,
      admission: {
        select: `SELECT 1 FROM ds_role_inheritance_runs j WHERE j.id=?4 AND j.lease=?5 AND j.user_id=?3 AND ${runningFence}`,
        bindings: [id, lease],
      },
      beforeDispatch: async () => {
        try {
          await reconstructInheritance(db, actor, initial);
          return await authorizeInheritanceDispatch(db, actor, id, lease);
        } catch (error) {
          if (error instanceof HistoryError) return false;
          throw error;
        }
      },
    });
    const published = await reviewInheritance(db, actor, id, lease, parseInheritanceSuggestions(output, excerpts), usageId);
    if (!published) await failInheritance(db, actor, id, lease, "ROLE_MODEL_SOURCE_CHANGED");
  } catch (error) {
    await failInheritance(db, actor, id, lease, error instanceof GenerationError ? error.code : "INHERITANCE_UNAVAILABLE");
  }
  return readInheritanceRun(db, actor, id);
}

function confirmationBody(body: Record<string, unknown>, batched: boolean): InheritanceConfirmation {
  const { suggestions, fields, ...rest } = body;
  if (Object.keys(rest).length || !Array.isArray(suggestions) || (!batched && suggestions.length > inheritanceSuggestionLimit)) return invalid();
  const selected = suggestions.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return invalid();
    const { id, content, ...extra } = entry as Record<string, unknown>;
    if (Object.keys(extra).length || !isId(id) || typeof content !== "string") return invalid();
    return { id, content };
  });
  if (fields === undefined) return { suggestions: selected };
  if (!fields || typeof fields !== "object" || Array.isArray(fields)
    || Object.keys(fields).length !== 1 || !("name" in fields) || typeof fields.name !== "string") return invalid();
  return { suggestions: selected, fields: { name: fields.name } };
}

export async function roleInheritanceRoute(request: Request, env: InheritanceEnvironment, path: string) {
  if (env.DS_CHAT_HISTORY_ENABLED !== "true" || env.DS_ROLE_MEMORY_ENABLED !== "true" || env.DS_USER_MEMORY_ENABLED !== "true"
    || env.DS_INTELLIGENT_MEMORY_ENABLED !== "true" || env.DS_HISTORY_RETRIEVAL_ENABLED !== "true") {
    return apiJson({ error: "INHERITANCE_DISABLED" }, 404);
  }
  const subpath = path.slice(roleInheritancePath.length);
  const collection = subpath === "";
  const sources = subpath === "/sources";
  const [, id, action, extra] = subpath.split("/");
  const detail = !sources && isId(id) && action === undefined;
  const mutation = isId(id) && action !== undefined && mutations.includes(action) && extra === undefined;
  if (!collection && !sources && !detail && !mutation) return apiJson({ error: "NOT_FOUND" }, 404);
  const allowed = collection ? ["GET", "POST"] : mutation ? ["POST"] : ["GET"];
  if (!allowed.includes(request.method)) return methodNotAllowed(allowed.join(", "));
  try {
    const url = new URL(request.url);
    const paging = sources || detail;
    if (paging ? [...url.searchParams.keys()].some(key => key !== "offset")
      || url.searchParams.getAll("offset").length > 1 : url.searchParams.size) invalid();
    const { db, actor } = await requireHistoryActor(request, env);
    if (!await hasInheritanceSchema(db)) return apiJson({ error: "INHERITANCE_DISABLED" }, 404);
    await maintainInheritanceRuns(db, actor);
    if (request.method === "GET") {
      if (!await bodyIsEmpty(request)) return invalid();
      if (sources) {
        const offset = memoryPageOffset(url.searchParams.get("offset"));
        if (offset === undefined) return invalid();
        const page = await listInheritanceSources(db, actor, offset);
        return apiJson({ ...page, batched: env.DS_TERMS_VERSION === commercialEligibilityTerms.version });
      }
      if (detail) {
        const offset = memoryPageOffset(url.searchParams.get("offset"));
        if (offset === undefined) return invalid();
        return apiJson({ run: await readBatchedInheritanceView(db, actor, await readInheritanceRun(db, actor, id), offset) });
      }
      return apiJson({ runs: await listInheritanceRuns(db, actor) });
    }
    if (runtimePaused(env, "memory") && (collection || action === "analyze" || action === "confirm")) {
      return apiJson({ error: "INHERITANCE_DISABLED" }, 503);
    }
    const batched = env.DS_TERMS_VERSION === commercialEligibilityTerms.version;
    const body = await readJsonObject(request, batched ? 1_900_000 : 24_576).catch(invalid);
    if (collection) {
      const { conversationIds, all, requestId, roleId, consent, ...rest } = body;
      const selection = Array.isArray(conversationIds) && conversationIds.length > 0 && conversationIds.every(isId)
        && new Set(conversationIds).size === conversationIds.length ? conversationIds : null;
      if (Object.keys(rest).length || (roleId !== null && !isId(roleId))) return invalid();
      if (batched) {
        if (!isId(requestId) || (all === true ? conversationIds !== undefined : all !== undefined || !selection)
          || (consent !== undefined && consent !== true)) return invalid();
        if (env.DS_CONTEXT_BACKGROUND_ENABLED !== "true") return apiJson({ error: "INHERITANCE_DISABLED" }, 503);
        await ensureMemoryDefaults(db, actor, env, roleId === null ? {} : { roleRef: roleId });
        const row = await prepareBatchedInheritance(db, actor, selection, roleId, requestId);
        return apiJson({ run: await readBatchedInheritanceView(db, actor, row, 0) });
      }
      if (all !== undefined || requestId !== undefined || !selection || selection.length > roleInheritanceLimits.conversations
        || consent !== true) return invalid();
      await ensureMemoryDefaults(db, actor, env, roleId === null ? {} : { roleRef: roleId });
      return apiJson({ run: viewInheritanceRun(await prepareInheritance(db, actor, selection, roleId), actor) });
    }
    if (!isId(id)) return invalid();
    if (action === "confirm") {
      const initial = await readInheritanceRun(db, actor, id);
      return apiJson({ run: viewInheritanceRun(await confirmInheritance(db, actor, id,
        confirmationBody(body, initial.execution === "batched")), actor) });
    }
    if (Object.keys(body).length) return invalid();
    if (action === "analyze") {
      const run = await readInheritanceRun(db, actor, id);
      if (batched && run.execution === "legacy") return apiJson({ error: "INHERITANCE_RESTART_REQUIRED" }, 409);
      const next = run.execution === "batched" ? await startBatchedInheritance(db, actor, id) : await analyze(request, env, db, actor, id);
      return apiJson({ run: viewInheritanceRun(next, actor) });
    }
    const run = action === "undo" ? await undoInheritance(db, actor, id)
      : await stopInheritance(db, actor, id, action === "cancel" ? "cancelled" : "revoked");
    return apiJson({ run: viewInheritanceRun(run, actor) });
  } catch (error) {
    if (error instanceof GenerationError) return apiJson({ error: error.code }, error.status);
    console.error(JSON.stringify({ event: "ds_role_inheritance_unavailable" }));
    return apiJson({ error: "INHERITANCE_UNAVAILABLE" }, 503);
  }
}
