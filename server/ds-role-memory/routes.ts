import { isRoleMemoryCategory, type RoleMemorySource } from "../contracts/ds-role-memory";
import { memoryPageOffset, memoryRequestBodyBytes } from "../contracts/ds-memory";
import { isBuiltinRoleRef } from "../contracts/ds-roles";
import { HistoryError, requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { uuidPattern } from "../ds-history/store";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { ensureMemoryDefaults, type MemoryDefaultsEnvironment } from "../ds-memory/defaults";
import {
  clearRoleMemories, createRoleMemory, deleteRoleMemory, listRoleMemories,
  prepareRoleMemoryClear, setRoleMemorySettings, updateRoleMemory,
} from "./store";

export type RoleMemoryEnvironment = HistoryEnvironment & MemoryDefaultsEnvironment;

const invalid = (): never => { throw new HistoryError("INVALID_REQUEST", 400); };
const isId = (value: unknown): value is string => typeof value === "string" && uuidPattern.test(value);

function allowFields(fields: Iterable<string>, allowed: string[]) {
  const seen = new Set<string>();
  for (const field of fields) {
    if (!allowed.includes(field) || seen.has(field)) invalid();
    seen.add(field);
  }
}

function parseSource(value: unknown): RoleMemorySource | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "object" || Array.isArray(value)) return invalid();
  const source = value as Record<string, unknown>;
  allowFields(Object.keys(source), ["conversationId", "branchId", "messageId"]);
  if (!isId(source.conversationId) || !isId(source.branchId)
    || (source.messageId !== null && !isId(source.messageId))) return invalid();
  return { conversationId: source.conversationId, branchId: source.branchId, messageId: source.messageId };
}

export async function roleMemoryRoute(request: Request, env: RoleMemoryEnvironment, path: string) {
  if (env.DS_ROLE_MEMORY_ENABLED !== "true") return apiJson({ error: "NOT_FOUND" }, 404);
  const [, , , roleRef, , item, extra] = path.split("/");
  const list = item === undefined;
  const settings = item === "settings";
  const clear = item === "clear";
  const entry = isId(item);
  if (extra !== undefined || (!isBuiltinRoleRef(roleRef) && !isId(roleRef)) || (!list && !settings && !clear && !entry)) {
    return apiJson({ error: "NOT_FOUND" }, 404);
  }
  const methods = list ? ["GET", "POST"] : settings ? ["PATCH"] : clear ? ["POST"] : ["PATCH", "DELETE"];
  if (!methods.includes(request.method)) return methodNotAllowed(methods.join(", "));

  try {
    const { db, actor } = await requireHistoryActor(request, env);
    const params = new URL(request.url).searchParams;
    if (request.method === "GET") {
      allowFields(params.keys(), ["q", "category", "offset", "order"]);
      if (!await bodyIsEmpty(request)) return invalid();
      const category = params.get("category") ?? undefined;
      const offset = memoryPageOffset(params.get("offset"));
      const order = params.get("order") ?? "event";
      if (offset === undefined || category !== undefined && !isRoleMemoryCategory(category) || order !== "event" && order !== "updated") return invalid();
      await ensureMemoryDefaults(db, actor, env, { roleRef });
      return apiJson(await listRoleMemories(db, actor, roleRef, { q: params.get("q") ?? undefined, category, offset, order }));
    }

    allowFields(params.keys(), []);
    const body = await readJsonObject(request, list || entry ? memoryRequestBodyBytes : 4096).catch(invalid);
    if (clear) {
      allowFields(Object.keys(body), ["confirmationToken"]);
      if (body.confirmationToken === undefined) return apiJson(await prepareRoleMemoryClear(db, actor, roleRef));
      if (typeof body.confirmationToken !== "string") return invalid();
      return apiJson(await clearRoleMemories(db, actor, roleRef, body.confirmationToken));
    }

    const { revision, enabled, content, category, eventAt, authorized } = body;
    if (list) {
      allowFields(Object.keys(body), ["content", "category", "eventAt", "source"]);
      if (typeof content !== "string" || (category !== undefined && !isRoleMemoryCategory(category))
        || (eventAt !== undefined && eventAt !== null && typeof eventAt !== "string")) return invalid();
      await ensureMemoryDefaults(db, actor, env, { roleRef });
      const memory = await createRoleMemory(db, actor, roleRef, { content, category, eventAt, source: parseSource(body.source) });
      return apiJson({ memory }, 201);
    }

    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < (settings ? 0 : 1)) return invalid();
    if (settings) {
      allowFields(Object.keys(body), ["revision", "enabled"]);
      if (typeof enabled !== "boolean") return invalid();
      return apiJson({ settings: await setRoleMemorySettings(db, actor, roleRef, enabled, revision) });
    }
    if (!entry) return invalid();
    if (request.method === "DELETE") {
      allowFields(Object.keys(body), ["revision"]);
      return apiJson(await deleteRoleMemory(db, actor, roleRef, item, revision));
    }

    allowFields(Object.keys(body), ["revision", "content", "category", "eventAt", "authorized"]);
    if (Object.keys(body).length < 2 || (content !== undefined && typeof content !== "string")
      || (category !== undefined && !isRoleMemoryCategory(category))
      || (eventAt !== undefined && eventAt !== null && typeof eventAt !== "string")
      || (authorized !== undefined && typeof authorized !== "boolean")) return invalid();
    const memory = await updateRoleMemory(db, actor, roleRef, item, { revision, content, category, eventAt, authorized });
    return apiJson({ memory });
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    return apiJson({ error: "MEMORY_UNAVAILABLE" }, 503);
  }
}
