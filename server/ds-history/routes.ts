import { beginFilePurge, isId, uuidPattern, createConversation, listConversations, mutateConversation, readAttempts, readDetail,
  searchConversations, query, owner, hasControl } from "./store";
import { HistoryError, requireHistoryActor, type HistoryEnvironment } from "./auth";
import { exportConversation, exportConversationPage, isExportBucket } from "./export";
import type { ConversationMemoryEnvironment } from "../ds-conversation-memory/routes";
import { hasConversationMemorySchema } from "../ds-conversation-memory/store";
import { retrievalAvailable } from "../ds-history-retrieval/routes";
import type { HistoryRetrievalEnvironment } from "../ds-history-retrieval/settings";
import type { HistoryView } from "../contracts/ds-history";
import { isBuiltinRoleRef } from "../contracts/ds-roles";
import { deleteConversationFiles, type ChatFileEnvironment } from "../ds-files/store";
import { isTemporaryAttachmentScope } from "../ds-files/temporary";
import { prioritizeContextCompression, type ContextJobEnvironment } from "../ds-context/jobs";
import { apiHeaders, apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";

const actions = new Set(["pin", "unpin", "archive", "unarchive", "delete", "restore", "purge"] as const);
type SimpleAction = typeof actions extends Set<infer Action> ? Action : never;

function invalid(): never {
  throw new HistoryError("INVALID_REQUEST", 400);
}

function allowParams(url: URL, ...allowed: string[]) {
  const seen = new Set<string>();
  for (const [key] of url.searchParams) {
    if (!allowed.includes(key) || seen.has(key)) invalid();
    seen.add(key);
  }
}

async function readBody(request: Request, ...fields: string[]) {
  const body = await readJsonObject(request, 2048).catch(() => invalid());
  if (Object.keys(body).some((key) => !fields.includes(key))) invalid();
  return body;
}

export async function historyRoute(request: Request, env: HistoryEnvironment & ChatFileEnvironment & ConversationMemoryEnvironment
  & HistoryRetrievalEnvironment & ContextJobEnvironment, path: string): Promise<Response> {
  if (env.DS_CHAT_HISTORY_ENABLED !== "true") return apiJson({ error: "HISTORY_DISABLED" }, 501);
  try {
    const parts = path.split("/");
    const id = parts[3] === undefined ? null : decodeURIComponent(parts[3]);
    const exported = parts[4] === "export" && parts.length === 5;
    if ((id !== null && !isId(id)) || (parts.length > 4 && !exported)) invalid();
    const allowed = id === null ? ["GET", "POST"] : exported ? ["GET"] : ["GET", "PATCH"];
    if (!allowed.includes(request.method)) return methodNotAllowed(allowed.join(", "));
    const { db, actor } = await requireHistoryActor(request, env);
    if (id && await isTemporaryAttachmentScope(db, id)) throw new HistoryError("HISTORY_NOT_FOUND", 404);
    const url = new URL(request.url);
    const params = url.searchParams;
    if (request.method === "GET" && !await bodyIsEmpty(request)) invalid();

    if (id === null) {
      if (request.method === "POST") {
        allowParams(url);
        const { id: requestedId, roleKey, roleRef } = await readBody(request, "id", "roleKey", "roleRef");
        if (typeof requestedId !== "string" || !uuidPattern.test(requestedId)
          || (roleKey !== undefined && (!isBuiltinRoleRef(roleKey) || roleRef !== undefined))
          || (roleRef !== undefined && !isBuiltinRoleRef(roleRef)
            && (typeof roleRef !== "string" || !uuidPattern.test(roleRef)))) invalid();
        if (await isTemporaryAttachmentScope(db, requestedId)) throw new HistoryError("HISTORY_NOT_FOUND", 404);
        const selected = typeof roleRef === "string" ? roleRef : isBuiltinRoleRef(roleKey) ? roleKey : undefined;
        return apiJson({ conversation: await createConversation(db, actor, requestedId, selected) });
      }
      allowParams(url, "view", "q", "cursor");
      const view = (params.get("view") ?? "recent") as HistoryView;
      if (view !== "recent" && view !== "archived" && view !== "deleted") invalid();
      const cursor = params.get("cursor");
      const term = (params.get("q") ?? "").trim();
      if (!term) {
        const list = await listConversations(db, actor, view, cursor);
        return apiJson(await retrievalAvailable(db, env) ? { ...list, historyRetrievalAvailable: true } : list);
      }
      if (view === "deleted" || new TextEncoder().encode(term).length > 160 || hasControl(term)) invalid();
      return apiJson(await searchConversations(db, actor, view, term, cursor));
    }

    if (exported) {
      allowParams(url, "format", "bucket", "cursor");
      const format = params.get("format") ?? "json";
      if (format !== "json" && format !== "markdown") invalid();
      const bucket = params.get("bucket");
      const cursor = params.get("cursor");
      if (bucket !== null) {
        if (format !== "json" || !isExportBucket(bucket)) invalid();
        return apiJson(await exportConversationPage(db, actor, id, bucket, cursor));
      }
      if (cursor !== null) invalid();
      return await exportConversation(db, actor, id, format);
    }

    if (request.method === "PATCH") {
      allowParams(url);
      const { revision, action, title, branchId } = await readBody(request, "revision", "action", "title", "branchId");
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) invalid();
      if (action === "rename") {
        if (typeof title !== "string" || !title.trim() || [...title.trim()].length > 120 || hasControl(title)
          || branchId !== undefined) invalid();
        return apiJson({ conversation: await mutateConversation(db, actor, id, revision, { action, title: title.trim() }) });
      }
      if (action === "selectBranch") {
        if (!isId(branchId) || title !== undefined) invalid();
        return apiJson({ conversation: await mutateConversation(db, actor, id, revision, { action, branchId }) });
      }
      if (typeof action !== "string" || !actions.has(action as SimpleAction) || title !== undefined || branchId !== undefined) invalid();
      if (action === "purge" && await beginFilePurge(db, actor, id, revision)) {
        if (!await deleteConversationFiles(db, actor, env, id)) throw new HistoryError("FILE_DELETE_PENDING", 409);
      }
      const conversation = await mutateConversation(db, actor, id, revision, { action: action as SimpleAction });
      return conversation ? apiJson({ conversation }) : new Response(null, { status: 204, headers: apiHeaders });
    }

    allowParams(url, "branchId", "cursor", "newer", "around", "attemptsFor", "attemptId");
    const branch = params.get("branchId");
    const cursor = params.get("cursor");
    const newer = params.get("newer");
    const around = params.get("around");
    const attemptId = params.get("attemptId");
    const attemptsFor = params.get("attemptsFor");
    if ((branch !== null && !isId(branch)) || (around !== null && !isId(around))
      || (attemptId !== null && (!around || !isId(attemptId)))
      || [cursor, newer, around].filter((entry) => entry !== null).length > 1
      || ((cursor !== null || newer !== null) && branch === null)) invalid();
    if (attemptsFor !== null) {
      if (!branch || !isId(attemptsFor) || around || newer || attemptId !== null) invalid();
      const exists = await query(db, actor, "SELECT 1 AS present FROM conversations c JOIN chat_history_branch_messages bm " +
        "ON bm.conversation_id=c.id WHERE " + owner + " AND c.deleted_at IS NULL AND c.id=?4 AND bm.branch_id=?5 " +
        "AND bm.message_id=?6", id, branch, attemptsFor).first();
      if (!exists) throw new HistoryError("HISTORY_NOT_FOUND", 404);
      return apiJson(await readAttempts(db, actor, id, branch, attemptsFor, cursor,
        undefined, null, await retrievalAvailable(db, env)));
    }
    const detail = await readDetail(db, actor, id, branch, cursor, newer, around, attemptId, await retrievalAvailable(db, env));
    if (env.DS_CONTEXT_BACKGROUND_ENABLED === "true" && !cursor && !newer && detail.conversation.activeBranchId) {
      await prioritizeContextCompression(db, actor, id, branch ?? detail.conversation.activeBranchId)
        .catch(() => console.error(JSON.stringify({ event: "ds_context_priority_unavailable" })));
    }
    const memoryAvailable = env.DS_CONVERSATION_MEMORY_ENABLED === "true" && await hasConversationMemorySchema(db);
    return apiJson(memoryAvailable ? { ...detail, conversationMemoryAvailable: true } : detail);
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    if (error instanceof URIError) return apiJson({ error: "INVALID_REQUEST" }, 400);
    if (error instanceof Error && error.message.includes("DS_FILE_DELETE_PENDING")) {
      return apiJson({ error: "FILE_DELETE_PENDING" }, 409);
    }
    console.error(JSON.stringify({ event: "ds_history_storage_unavailable" }));
    return apiJson({ error: "HISTORY_UNAVAILABLE" }, 503);
  }
}
