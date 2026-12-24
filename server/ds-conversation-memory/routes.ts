import { isOpaqueToken } from "../auth/tokens";
import { isConversationMemoryCategory, type ConversationMemoryInput, type ConversationMemoryScope,
  type ConversationMemorySource } from "../contracts/ds-conversation-memory";
import { memoryContentByteLimit, memoryPageOffset, memoryRequestBodyBytes } from "../contracts/ds-memory";
import { isTemporaryAttachmentScope } from "../ds-files/temporary";
import { HistoryError, requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { hasControl, isId, uuidPattern } from "../ds-history/store";
import { ensureMemoryDefaults, type MemoryDefaultsEnvironment } from "../ds-memory/defaults";
import { apiJson, methodNotAllowed, readJsonObject } from "../http";
import {
  changeConversationMemory, clearConversationMemory, createConversationMemory, hasConversationMemorySchema,
  prepareConversationMemoryClear, readMemorySnapshot, requireMemoryScope, setConversationMemoryRecall,
} from "./store";
import { rebuildConversationMemorySummary } from "./summary";

export type ConversationMemoryEnvironment = HistoryEnvironment & MemoryDefaultsEnvironment;

const invalid = (): never => { throw new HistoryError("INVALID_REQUEST", 400); };
const encoder = new TextEncoder();
const version = (value: unknown, minimum: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;

export function conversationMemoryInput(content: unknown, category: unknown, eventAt: unknown): ConversationMemoryInput {
  if (typeof content !== "string" || !isConversationMemoryCategory(category)) return invalid();
  const value = content.trim();
  if (!value || hasControl(value) || encoder.encode(value).length > memoryContentByteLimit) return invalid();
  if (eventAt === undefined || eventAt === null) return { content: value, category, eventAt: null };
  if (typeof eventAt !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(eventAt)) return invalid();
  const day = eventAt.slice(0, 10);
  const date = new Date(day + "T00:00:00.000Z");
  const time = new Date(eventAt);
  if (!Number.isFinite(date.valueOf()) || !Number.isFinite(time.valueOf()) || date.toISOString().slice(0, 10) !== day) return invalid();
  return { content: value, category, eventAt: time.toISOString() };
}

function sourceBinding(value: unknown): Omit<ConversationMemorySource, "historyRevision"> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const { messageId, attemptId, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || !isId(messageId) || (attemptId !== null && !isId(attemptId))) return invalid();
  return { messageId, attemptId };
}

function permit(body: Record<string, unknown>, ...fields: string[]) {
  if (Object.keys(body).some(name => !fields.includes(name))) invalid();
}

export async function conversationMemoryRoute(request: Request, env: ConversationMemoryEnvironment): Promise<Response> {
  if (env.DS_CONVERSATION_MEMORY_ENABLED !== "true" || env.DS_CHAT_HISTORY_ENABLED !== "true") {
    return apiJson({ error: "MEMORY_UNAVAILABLE" }, 404);
  }
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");
  const url = new URL(request.url);
  try {
    const { db, actor } = await requireHistoryActor(request, env);
    if (!await hasConversationMemorySchema(db)) return apiJson({ error: "MEMORY_UNAVAILABLE" }, 503);
    if (request.method === "GET") {
      const keys = [...url.searchParams.keys()];
      const conversationId = url.searchParams.get("conversationId");
      const branchId = url.searchParams.get("branchId");
      const q = (url.searchParams.get("q") ?? "").trim();
      const offset = memoryPageOffset(url.searchParams.get("offset"));
      if (keys.length !== new Set(keys).size || keys.some(key => !["conversationId", "branchId", "q", "offset"].includes(key))
        || offset === undefined || !isId(conversationId) || !isId(branchId) || hasControl(q) || encoder.encode(q).length > 160) return invalid();
      if (await isTemporaryAttachmentScope(db, conversationId)) return apiJson({ error: "HISTORY_NOT_FOUND" }, 404);
      await ensureMemoryDefaults(db, actor, env, { conversationId });
      return apiJson(await readMemorySnapshot(db, actor, { conversationId, branchId }, q, offset));
    }

    if (url.search) return invalid();
    const { action, conversationId, branchId, historyRevision, ...body } = await readJsonObject(request, memoryRequestBodyBytes).catch(invalid);
    if (!isId(conversationId) || !isId(branchId) || !version(historyRevision, 1)) return invalid();
    if (await isTemporaryAttachmentScope(db, conversationId)) return apiJson({ error: "HISTORY_NOT_FOUND" }, 404);
    const scope: ConversationMemoryScope = { conversationId, branchId, historyRevision };
    await requireMemoryScope(db, actor, scope);
    switch (action) {
      case "create":
        permit(body, "content", "category", "eventAt", "source");
        await ensureMemoryDefaults(db, actor, env, { conversationId });
        await createConversationMemory(db, actor, scope, conversationMemoryInput(body.content, body.category, body.eventAt),
          sourceBinding(body.source));
        break;
      case "update":
      case "delete": {
        const updating = action === "update";
        permit(body, "id", "revision", ...(updating ? ["content", "category", "eventAt"] : []));
        if (typeof body.id !== "string" || !uuidPattern.test(body.id) || !version(body.revision, 1)) return invalid();
        const input = updating ? conversationMemoryInput(body.content, body.category, body.eventAt) : undefined;
        await changeConversationMemory(db, actor, scope, body.id, body.revision, input);
        break;
      }
      case "settings":
        permit(body, "enabled", "revision");
        if (typeof body.enabled !== "boolean" || !version(body.revision, 0)) return invalid();
        await setConversationMemoryRecall(db, actor, scope, body.enabled, body.revision);
        break;
      case "prepare_clear":
        permit(body);
        return apiJson(await prepareConversationMemoryClear(db, actor, scope));
      case "clear":
        permit(body, "confirmationToken");
        if (!isOpaqueToken(body.confirmationToken)) return invalid();
        await clearConversationMemory(db, actor, scope, body.confirmationToken);
        break;
      case "rebuild":
        permit(body);
        await rebuildConversationMemorySummary(db, actor, scope);
        break;
      default:
        return invalid();
    }
    return apiJson(await readMemorySnapshot(db, actor, { conversationId, branchId }));
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    return apiJson({ error: "MEMORY_UNAVAILABLE" }, 503);
  }
}
