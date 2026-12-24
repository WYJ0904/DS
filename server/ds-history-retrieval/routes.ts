import type { HistoryRetrievalResult, HistoryRetrievalScope } from "../contracts/ds-history-retrieval";
import { HistoryError, requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { hasControl, query } from "../ds-history/store";
import { ensureMemoryDefaults, type MemoryDefaultsEnvironment } from "../ds-memory/defaults";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { advanceHistoryIndex, clearHistoryIndex, hasHistoryIndexSchema } from "./index";
import { searchVerifiedHistory } from "./search";
import {
  hasHistoryRetrievalPermissions, readRetrievalSettings, retrievalActor, updateRetrievalSettings,
  validRetrievalMode, validRetrievalRole, type HistoryRetrievalEnvironment,
} from "./settings";

const base = "/api/history/retrieval";
const encoder = new TextEncoder();

export async function retrievalAvailable(db: D1Database, env: HistoryRetrievalEnvironment) {
  return env.DS_HISTORY_RETRIEVAL_ENABLED === "true" && await hasHistoryRetrievalPermissions(db) && await hasHistoryIndexSchema(db);
}

function invalid(): never {
  throw new HistoryError("INVALID_REQUEST", 400);
}

function allowSearchParams(url: URL, ...allowed: string[]) {
  const keys = [...url.searchParams.keys()];
  if (keys.length !== new Set(keys).size || keys.some(key => !allowed.includes(key))) invalid();
}

export async function historyRetrievalRoute(request: Request, env: HistoryEnvironment & HistoryRetrievalEnvironment & MemoryDefaultsEnvironment, path: string) {
  if (env.DS_CHAT_HISTORY_ENABLED !== "true" || env.DS_HISTORY_RETRIEVAL_ENABLED !== "true") {
    return apiJson({ error: "HISTORY_RETRIEVAL_DISABLED" }, 404);
  }
  try {
    if (path !== base && path !== base + "/settings" && path !== base + "/index") {
      return apiJson({ error: "NOT_FOUND" }, 404);
    }
    const methods = path === base ? ["GET"] : path.endsWith("/index") ? ["POST"] : ["GET", "POST"];
    if (!methods.includes(request.method)) return methodNotAllowed(methods.join(", "));
    if (request.method === "GET" && !await bodyIsEmpty(request)) invalid();

    const { db, actor } = await requireHistoryActor(request, env);
    if (!await retrievalAvailable(db, env)) return apiJson({ error: "HISTORY_RETRIEVAL_DISABLED" }, 404);
    if (!await query(db, actor, `SELECT 1 WHERE ${retrievalActor}`).first()) {
      throw new HistoryError("HISTORY_RETRIEVAL_SCOPE_UNAVAILABLE", 409);
    }

    const url = new URL(request.url);
    if (path.endsWith("/settings")) {
      allowSearchParams(url, "roleRef");
      const roleRef = url.searchParams.get("roleRef") ?? "general";
      if (!validRetrievalRole(roleRef)) invalid();
      if (request.method === "GET") {
        await ensureMemoryDefaults(db, actor, env, { roleRef });
        return apiJson(await readRetrievalSettings(db, actor, roleRef));
      }
      const body = await readJsonObject(request, 1024).catch(invalid);
      const { mode, revision, ...extra } = body;
      if (Object.keys(extra).length || !validRetrievalMode(mode) || typeof revision !== "number"
        || !Number.isSafeInteger(revision) || revision < 0) invalid();
      return apiJson(await updateRetrievalSettings(db, actor, roleRef, mode, revision));
    }

    if (path.endsWith("/index")) {
      allowSearchParams(url);
      const body = await readJsonObject(request, 256).catch(invalid);
      const { action, ...extra } = body;
      if (Object.keys(extra).length || (action !== undefined && action !== "clear" && action !== "rebuild")) invalid();
      if (action === "clear") {
        if (!await clearHistoryIndex(db, actor)) throw new HistoryError("HISTORY_RETRIEVAL_SCOPE_UNAVAILABLE", 409);
        return apiJson({ complete: true });
      }
      return apiJson(await advanceHistoryIndex(db, actor.userId, { restart: action === "rebuild" }));
    }

    allowSearchParams(url, "q", "scope", "roleRef");
    const term = (url.searchParams.get("q") ?? "").trim();
    const scope = url.searchParams.get("scope") ?? "active";
    const roleRef = url.searchParams.get("roleRef");
    if (!term || encoder.encode(term).length > 160 || hasControl(term)
      || !["active", "archived", "all"].includes(scope) || (roleRef !== null && !validRetrievalRole(roleRef))) invalid();
    const progress = await advanceHistoryIndex(db, actor.userId);
    const result = await searchVerifiedHistory(db, actor, term, { roleRef, scope: scope as HistoryRetrievalScope });
    const response: HistoryRetrievalResult = {
      items: result.items.map(({ reason: _reason, snapshot: _snapshot, ...item }) => item),
      index: { complete: progress.complete }, nextCursor: null,
    };
    return apiJson(response);
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    console.error(JSON.stringify({ event: "ds_history_retrieval_unavailable" }));
    return apiJson({ error: "HISTORY_RETRIEVAL_UNAVAILABLE" }, 503);
  }
}
