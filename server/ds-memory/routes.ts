import { isMemoryCategory, memoryPageOffset, memoryRequestBodyBytes } from "../contracts/ds-memory";
import { HistoryError, requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { uuidPattern } from "../ds-history/store";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { ensureMemoryDefaults, type MemoryDefaultsEnvironment } from "./defaults";
import {
  clearMemories, createMemory, deleteMemory, hasMemorySchema, listMemories, prepareMemoryClear,
  setMemorySettings, setMemoryVisibility, updateMemory,
} from "./store";

export type ProfileMemoryEnvironment = HistoryEnvironment & MemoryDefaultsEnvironment;

function invalid(): never { throw new HistoryError("INVALID_REQUEST", 400); }

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function allowFields(fields: Iterable<string>, allowed: string[]) {
  const seen = new Set<string>();
  for (const name of fields) {
    if (!allowed.includes(name) || seen.has(name)) invalid();
    seen.add(name);
  }
}

export async function profileMemoryRoute(request: Request, env: ProfileMemoryEnvironment, path: string): Promise<Response> {
  if (env.DS_USER_MEMORY_ENABLED !== "true") return apiJson({ error: "MEMORY_UNAVAILABLE" }, 503);

  const [, , , id, action, extra] = path.split("/");
  const entry = id !== undefined && uuidPattern.test(id);
  const collection = id === undefined;
  const settings = id === "settings";
  const clear = id === "clear";
  const visibility = entry && action === "visibility";
  if (extra !== undefined || (action !== undefined && !visibility) || (!collection && !settings && !clear && !entry)) {
    return apiJson({ error: "NOT_FOUND" }, 404);
  }
  const methods = collection ? ["GET", "POST"] : settings ? ["PATCH"] : clear || visibility ? ["POST"] : ["PATCH", "DELETE"];
  if (!methods.includes(request.method)) return methodNotAllowed(methods.join(", "));

  try {
    const { db, actor } = await requireHistoryActor(request, env);
    if (!await hasMemorySchema(db)) return apiJson({ error: "MEMORY_UNAVAILABLE" }, 503);
    if (request.method === "GET") await ensureMemoryDefaults(db, actor, env);
    const params = new URL(request.url).searchParams;
    if (request.method === "GET") {
      allowFields(params.keys(), ["q", "category", "offset"]);
      if (!await bodyIsEmpty(request)) return invalid();
      const category = params.get("category") ?? undefined;
      const offset = memoryPageOffset(params.get("offset"));
      if (offset === undefined || category !== undefined && !isMemoryCategory(category)) return invalid();
      return apiJson(await listMemories(db, actor, { q: params.get("q") ?? undefined, category, offset }));
    }

    allowFields(params.keys(), []);
    const input = await readJsonObject(request, collection || entry ? memoryRequestBodyBytes : 4096).catch(invalid);
    if (collection) {
      allowFields(Object.keys(input), ["content", "category"]);
      const { content, category } = input;
      if (typeof content !== "string" || (category !== undefined && !isMemoryCategory(category))) return invalid();
      await ensureMemoryDefaults(db, actor, env);
      return apiJson({ memory: await createMemory(db, actor, { content, category }) }, 201);
    }
    if (settings) {
      allowFields(Object.keys(input), ["enabled", "revision"]);
      if (typeof input.enabled !== "boolean" || !validRevision(input.revision)) return invalid();
      return apiJson({ settings: await setMemorySettings(db, actor, input.enabled, input.revision) });
    }
    if (clear) {
      allowFields(Object.keys(input), ["confirmationToken"]);
      if (input.confirmationToken === undefined) return apiJson(await prepareMemoryClear(db, actor));
      if (typeof input.confirmationToken !== "string") return invalid();
      return apiJson(await clearMemories(db, actor, input.confirmationToken));
    }

    if (!id || !validRevision(input.revision) || input.revision < 1) return invalid();
    if (visibility) {
      allowFields(Object.keys(input), ["revision", "visibility", "confirmed"]);
      if ((input.visibility !== "private" && input.visibility !== "shared")
        || (input.confirmed !== undefined && typeof input.confirmed !== "boolean")) return invalid();
      return apiJson({ memory: await setMemoryVisibility(db, actor, id, input.revision, input.visibility, input.confirmed) });
    }
    if (request.method === "DELETE") {
      allowFields(Object.keys(input), ["revision"]);
      return apiJson(await deleteMemory(db, actor, id, input.revision));
    }

    const { content, category, authorized, confirm } = input;
    allowFields(Object.keys(input), ["revision", "content", "category", "authorized", "confirm"]);
    if (Object.keys(input).length < 2 || (content !== undefined && typeof content !== "string")
      || (category !== undefined && !isMemoryCategory(category)) || (authorized !== undefined && typeof authorized !== "boolean")
      || (confirm !== undefined && confirm !== true)) return invalid();
    return apiJson({ memory: await updateMemory(db, actor, id, { revision: input.revision, content, category, authorized, confirm }) });
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    console.error(JSON.stringify({ event: "ds_profile_memory_storage_unavailable" }));
    return apiJson({ error: "MEMORY_UNAVAILABLE" }, 503);
  }
}
