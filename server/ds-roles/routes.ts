import { isBuiltinRoleRef, roleRequestBodyBytes, type RoleStatus } from "../contracts/ds-roles";
import { HistoryError, requireHistoryActor } from "../ds-history/auth";
import { uuidPattern } from "../ds-history/store";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { roleDraftRoute } from "./draft";
import type { RoleModelEnvironment } from "./role-model";
import {
  createRole, getRole, getRoleVersion, hasDisallowedRoleCharacters, hasRoleSchema, isRoleField, listRoles,
  mutateRole, parseImport, parseRoleFields, previewImport, roleConversations, roleVersions, setDefaultRole,
} from "./store";

const invalid = (): never => { throw new HistoryError("INVALID_REQUEST", 400); };
const notFound = () => apiJson({ error: "NOT_FOUND" }, 404);
const requestId = (id: unknown) => typeof id === "string" && uuidPattern.test(id) ? id : invalid();

function boundedNumber(value: string, max: number) {
  if (!/^[1-9]\d{0,2}$/.test(value) || Number(value) > max) invalid();
  return Number(value);
}

function allowParams(url: URL, allowed: string[]) {
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || seen.has(key)) invalid();
    seen.add(key);
  }
}

function roleStatus(value: string | null): RoleStatus | "all" {
  if (value === null) return "active";
  if (value === "active" || value === "archived" || value === "deleted" || value === "all") return value;
  return invalid();
}

export async function rolesRoute(request: Request, env: RoleModelEnvironment, path: string): Promise<Response> {
  if (path === "/api/roles/draft") return roleDraftRoute(request, env);
  const [, , , id, action, versionParam, extra] = path.split("/");
  if (extra !== undefined) return notFound();
  const collection = id === undefined;
  const setDefault = id === "default" && action === undefined;
  const imported = id === "import" && (action === undefined || action === "preview") && versionParam === undefined;
  const details = id !== undefined && uuidPattern.test(id) && action === undefined;
  const versionRead = id !== undefined && uuidPattern.test(id) && action === "versions";
  const linked = id !== undefined && uuidPattern.test(id) && action === "conversations" && versionParam === undefined;
  const mutation = id !== undefined && uuidPattern.test(id) && versionParam === undefined
    && (action === "copy" || action === "archive" || action === "restore") ? action : undefined;
  const methods = collection ? ["GET", "POST"] : setDefault ? ["PATCH"] : imported || mutation ? ["POST"]
    : details ? ["GET", "PATCH", "DELETE"] : versionRead || linked ? ["GET"] : [];
  if (!methods.length) return notFound();
  if (!methods.includes(request.method)) return methodNotAllowed(methods.join(", "));

  try {
    const { db, actor } = await requireHistoryActor(request, env);
    if (!await hasRoleSchema(db)) return apiJson({ error: "ROLES_UNAVAILABLE" }, 503);
    const url = new URL(request.url);
    if (request.method === "GET") {
      if (!await bodyIsEmpty(request)) invalid();
      const paging = linked || (versionRead && versionParam === undefined);
      allowParams(url, collection ? ["status", "q", "limit", "cursor"] : paging ? ["limit", "cursor"] : []);
      const limit = boundedNumber(url.searchParams.get("limit") ?? "20", 50);
      const cursor = url.searchParams.get("cursor");
      if (collection) {
        const term = (url.searchParams.get("q") ?? "").trim();
        if ([...term].length > 80 || hasDisallowedRoleCharacters(term) || /[\n\r\t]/.test(term)) invalid();
        return apiJson(await listRoles(db, actor, roleStatus(url.searchParams.get("status")), term, limit, cursor));
      }
      if (linked) return apiJson(await roleConversations(db, actor, id, limit, cursor));
      if (versionRead) {
        return apiJson(versionParam === undefined
          ? await roleVersions(db, actor, id, limit, cursor === null ? null : boundedNumber(cursor, 256))
          : await getRoleVersion(db, actor, id, boundedNumber(versionParam, 256)));
      }
      return apiJson({ role: await getRole(db, actor, id!) });
    }

    allowParams(url, []);
    const input = await readJsonObject(request, roleRequestBodyBytes).catch(invalid);
    if (setDefault) {
      const { roleRef, ...unknown } = input;
      if (Object.keys(unknown).length || (roleRef !== null && !isBuiltinRoleRef(roleRef)
        && !(typeof roleRef === "string" && uuidPattern.test(roleRef)))) return invalid();
      return apiJson({ defaultRoleRef: await setDefaultRole(db, actor, roleRef) });
    }
    if (imported) {
      const { text, requestId: key, confirmed, ...unknown } = input;
      if (Object.keys(unknown).length) invalid();
      const fields = parseImport(text);
      if (action === "preview") {
        if (key !== undefined || confirmed !== undefined) invalid();
        return apiJson(await previewImport(db, actor, fields));
      }
      if (confirmed !== true) invalid();
      return apiJson({ role: await createRole(db, actor, requestId(key), { kind: "import", fields }) }, 201);
    }
    if (collection) {
      const { requestId: key, ...fields } = input;
      return apiJson({ role: await createRole(db, actor, requestId(key), { kind: "create", fields: parseRoleFields(fields) }) }, 201);
    }
    if (mutation === "copy") {
      const { requestId: key, ...unknown } = input;
      if (Object.keys(unknown).length) invalid();
      return apiJson({ role: await createRole(db, actor, requestId(key), { kind: "copy", sourceId: id! }) }, 201);
    }

    const { revision, ...rest } = input;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return invalid();
    if (mutation === "archive" || mutation === "restore") {
      if (Object.keys(rest).length) invalid();
      return apiJson({ role: await mutateRole(db, actor, id!, revision, { kind: mutation }) });
    }
    if (request.method === "DELETE") {
      if (Object.keys(rest).length !== 1 || rest.confirmed !== true) invalid();
      return apiJson({ role: await mutateRole(db, actor, id!, revision, { kind: "delete" }) });
    }
    if (!Object.keys(rest).length || Object.keys(rest).some(key => !isRoleField(key))) invalid();
    return apiJson({ role: await mutateRole(db, actor, id!, revision, { kind: "edit", fields: rest }) });
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    console.error(JSON.stringify({ event: "ds_roles_storage_unavailable" }));
    return apiJson({ error: "ROLES_UNAVAILABLE" }, 503);
  }
}
