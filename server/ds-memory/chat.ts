import { classifyMemoryIntent, parseMemoryIntent, type ChatMemoryChoice, type ChatMemoryReceipt,
  type ChatMemoryRequest, type MemoryIntent } from "../contracts/ds-memory-intent";
import type { ConversationMemoryCategory, ConversationMemoryScope } from "../contracts/ds-conversation-memory";
import { conversationMemoryInput, type ConversationMemoryEnvironment } from "../ds-conversation-memory/routes";
import { changeConversationMemory, clearConversationMemory, createConversationMemory, hasConversationMemorySchema,
  prepareConversationMemoryClear, readMemorySnapshot } from "../ds-conversation-memory/store";
import type { RoleMemoryCategory, RoleMemorySource } from "../contracts/ds-role-memory";
import type { ProfileMemory } from "../contracts/ds-memory";
import { isBuiltinRoleRef } from "../contracts/ds-roles";
import { HistoryError, requireHistoryActor } from "../ds-history/auth";
import { isId, readConversation, uuidPattern } from "../ds-history/store";
import { resolveRole } from "../ds-roles/store";
import {
  clearRoleMemories, createRoleMemory, deleteRoleMemory, listRoleMemories, prepareRoleMemoryClear, updateRoleMemory,
} from "../ds-role-memory/store";
import type { RoleMemoryEnvironment } from "../ds-role-memory/routes";
import { apiJson, methodNotAllowed, readJsonObject } from "../http";
import { ensureMemoryDefaults } from "./defaults";
import type { ProfileMemoryEnvironment } from "./routes";
import {
  clearMemories, createMemory, deleteMemory, listMemories, prepareMemoryClear, setMemoryVisibility, updateMemory,
} from "./store";

const invalid = () => new HistoryError("INVALID_REQUEST", 400);

function commandRequest(body: Record<string, unknown>): ChatMemoryRequest {
  const {text, roleRef, conversationId, branchId, historyRevision, scope, selection, confirmationToken} = body;
  if (Object.keys(body).some(key => !["text", "roleRef", "conversationId", "branchId", "historyRevision", "scope", "selection", "confirmationToken"].includes(key))
    || typeof text !== "string" || typeof roleRef !== "string"
    || (!isBuiltinRoleRef(roleRef) && !uuidPattern.test(roleRef))
    || (conversationId !== null && !isId(conversationId))
    || (branchId !== undefined && (conversationId === null || !isId(branchId)))
    || (historyRevision !== undefined && (typeof historyRevision !== "number" || !Number.isSafeInteger(historyRevision)
      || historyRevision < 1 || !branchId))
    || (scope !== undefined && scope !== "profile" && scope !== "role" && scope !== "conversation")
    || (confirmationToken !== undefined && (typeof confirmationToken !== "string" || confirmationToken.length > 128))) {
    throw invalid();
  }
  let selected: ChatMemoryRequest["selection"];
  if (selection !== undefined) {
    if (selection === null || typeof selection !== "object" || Array.isArray(selection)
      || Object.keys(selection).length !== 2 || !("id" in selection) || !("revision" in selection)
      || typeof selection.id !== "string" || !uuidPattern.test(selection.id)
      || typeof selection.revision !== "number" || !Number.isSafeInteger(selection.revision) || selection.revision < 1) {
      throw invalid();
    }
    selected = {id: selection.id, revision: selection.revision};
  }
  return {text, roleRef, conversationId, branchId, historyRevision, scope, selection:selected, confirmationToken};
}

const choice = ({id, content, revision}: ChatMemoryChoice) => ({id, content, revision});

function sameRoleOrShared(memory: ProfileMemory, roleRef: string) {
  return memory.roleRef === roleRef || (memory.visibility === "shared" && memory.authorized && memory.userConfirmed);
}

type Actor = Awaited<ReturnType<typeof requireHistoryActor>>["actor"];

function selectMemory<T extends ChatMemoryChoice>(matches: T[], selection: ChatMemoryRequest["selection"], ask = false)
  : { receipt: ChatMemoryReceipt } | { memory: T } {
  if (!matches.length) return { receipt: { status: "missing" } };
  if (!selection && (matches.length > 1 || ask)) return { receipt: { status: "choose", items: matches.map(choice) } };
  const memory = selection ? matches.find(row => row.id === selection.id) : matches[0];
  if (!memory) return { receipt: { status: "missing" } };
  if (selection && selection.revision !== memory.revision) throw new HistoryError("MEMORY_REVISION_CONFLICT", 409);
  return { memory };
}

async function profileCommand(db: D1Database, actor: Actor, input: ChatMemoryRequest, intent: MemoryIntent): Promise<ChatMemoryReceipt> {
  const {roleRef, conversationId, selection, confirmationToken} = input;
  if (intent.kind === "create") {
    await createMemory(db, actor, {content:intent.content}, {
      type:"explicit", roleRef, conversationId, messageId:null,
    });
    return {status:"created"};
  }
  if (intent.kind === "clear") {
    if (confirmationToken) {
      const cleared = await clearMemories(db, actor, confirmationToken);
      return {status:"cleared", count:cleared.count};
    }
    const pending = await prepareMemoryClear(db, actor);
    return {status:"confirm_clear", confirmationToken:pending.confirmationToken, count:pending.count};
  }

  const q = "query" in intent ? intent.query : undefined;
  const {memories} = await listMemories(db, actor, {q:q || undefined});
  const matches = memories.filter(memory => sameRoleOrShared(memory, roleRef));
  if (intent.kind === "list" || intent.kind === "search") {
    return {status:"listed", items:matches.filter(memory => memory.authorized && memory.userConfirmed).map(choice)};
  }
  const selected = selectMemory(matches, selection, intent.kind === "private" && !intent.query);
  if ("receipt" in selected) return selected.receipt;
  const {id, revision} = selected.memory;
  if (intent.kind === "update") {
    await updateMemory(db, actor, id, {revision, content:intent.content, confirm:true});
    return {status:"updated"};
  }
  if (intent.kind === "private") {
    await setMemoryVisibility(db, actor, id, revision, "private", false);
    return {status:"private"};
  }
  await deleteMemory(db, actor, id, revision);
  return {status:"deleted"};
}

function commandCategory(content: string): RoleMemoryCategory {
  if (/(?:约定|说好|承诺|agreement|agreed)/iu.test(content)) return "agreement";
  if (/(?:计划|正在|项目|project|plan)/iu.test(content)) return "ongoing";
  if (/(?:经历|一起|发生|met)/iu.test(content)) return "event";
  return "fact";
}

async function roleCommand(db: D1Database, actor: Actor, input: ChatMemoryRequest, intent: MemoryIntent,
  source: RoleMemorySource | null): Promise<ChatMemoryReceipt> {
  const {roleRef, selection, confirmationToken} = input;
  if (intent.kind === "private") throw invalid();
  if (intent.kind === "create") {
    await createRoleMemory(db, actor, roleRef, {content: intent.content, category: commandCategory(intent.content), source}, "explicit");
    return {status:"created"};
  }
  if (intent.kind === "clear") {
    if (confirmationToken) {
      const cleared = await clearRoleMemories(db, actor, roleRef, confirmationToken);
      return {status:"cleared", count:cleared.count};
    }
    const pending = await prepareRoleMemoryClear(db, actor, roleRef);
    return {status:"confirm_clear", confirmationToken:pending.confirmationToken, count:pending.count};
  }
  const q = "query" in intent ? intent.query : undefined;
  const listing = intent.kind === "list" || intent.kind === "search";
  const {memories} = await listRoleMemories(db, actor, roleRef, {q:q || undefined, forChat:listing});
  if (listing) {
    return {status:"listed", items:memories.filter(memory => memory.authorized && memory.userConfirmed).map(choice)};
  }
  const selected = selectMemory(memories, selection);
  if ("receipt" in selected) return selected.receipt;
  const {id, revision} = selected.memory;
  if (intent.kind === "update") {
    await updateRoleMemory(db, actor, roleRef, id, {revision, content: intent.content});
    return {status:"updated"};
  }
  await deleteRoleMemory(db, actor, roleRef, id, revision);
  return {status:"deleted"};
}

function conversationCategory(content: string): ConversationMemoryCategory {
  const kind = commandCategory(content);
  if (kind === "agreement" || kind === "event") return kind;
  if (kind === "ongoing") return "project";
  return /故事|剧情|story/iu.test(content) ? "story" : "fact";
}

async function conversationCommand(db: D1Database, actor: Actor, input: ChatMemoryRequest, intent: MemoryIntent,
  scope: ConversationMemoryScope): Promise<ChatMemoryReceipt> {
  if (intent.kind === "private") throw invalid();
  if (intent.kind === "create") {
    await createConversationMemory(db, actor, scope, conversationMemoryInput(intent.content, conversationCategory(intent.content), null),
      undefined, "explicit");
    return { status: "created" };
  }
  if (intent.kind === "clear") {
    if (input.confirmationToken) {
      return { status: "cleared", count: await clearConversationMemory(db, actor, scope, input.confirmationToken) };
    }
    const confirmation = await prepareConversationMemoryClear(db, actor, scope);
    return { status: "confirm_clear", ...confirmation };
  }

  const term = "query" in intent ? intent.query : "";
  const { memories } = await readMemorySnapshot(db, actor, scope, term);
  if (intent.kind === "list" || intent.kind === "search") return { status: "listed", items: memories.map(choice) };
  const selected = selectMemory(memories.filter(memory => !memory.inherited), input.selection);
  if ("receipt" in selected) return selected.receipt;
  const { id, revision, category, eventAt } = selected.memory;
  const update = intent.kind === "update" ? conversationMemoryInput(intent.content, category, eventAt) : undefined;
  await changeConversationMemory(db, actor, scope, id, revision, update);
  return { status: update ? "updated" : "deleted" };
}

export async function chatMemoryRoute(request: Request, env: ProfileMemoryEnvironment & RoleMemoryEnvironment & ConversationMemoryEnvironment): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const profileEnabled = env.DS_USER_MEMORY_ENABLED === "true";
  const roleEnabled = env.DS_ROLE_MEMORY_ENABLED === "true";
  const conversationEnabled = env.DS_CONVERSATION_MEMORY_ENABLED === "true" && env.DS_CHAT_HISTORY_ENABLED === "true";
  if (!profileEnabled && !roleEnabled && !conversationEnabled) return apiJson({error:"MEMORY_UNAVAILABLE"}, 404);
  if (new URL(request.url).search) return apiJson({error:"INVALID_REQUEST"}, 400);
  try {
    const {db, actor} = await requireHistoryActor(request, env);
    const input = commandRequest(await readJsonObject(request, 5_120).catch(() => { throw invalid(); }));
    const {roleRef, conversationId, branchId, selection, confirmationToken} = input;
    const legacy = !roleEnabled && !conversationEnabled && !input.scope ? parseMemoryIntent(input.text) : null;
    const classified = legacy ? {intent:legacy, scope:"profile" as const} : classifyMemoryIntent(input.text);
    if (!classified || (input.scope && classified.scope && input.scope !== classified.scope)) throw invalid();
    const scope = classified.scope ?? input.scope;
    const intent = classified.intent;
    const choosing = intent.kind === "update" || intent.kind === "delete" || intent.kind === "private";
    if ((selection && !choosing) || (confirmationToken !== undefined && intent.kind !== "clear")) throw invalid();

    let source: RoleMemorySource | null = null;
    if (conversationId) {
      const conversation = await readConversation(db, actor, conversationId);
      if (conversation.archivedAt || (conversation.roleRef ?? conversation.roleKey) !== roleRef
        || (scope === "role" && branchId && branchId !== conversation.activeBranchId)) {
        throw new HistoryError("MEMORY_NOT_FOUND", 404);
      }
      source = {conversationId, branchId:conversation.activeBranchId, messageId:null};
    }
    if (!isBuiltinRoleRef(roleRef) && (await resolveRole(db, actor, roleRef))?.status !== "active") {
      throw new HistoryError("MEMORY_NOT_FOUND", 404);
    }

    if (!scope) {
      if (selection || confirmationToken !== undefined) throw invalid();
      if (conversationEnabled) {
        const scopes: NonNullable<Extract<ChatMemoryReceipt, { status: "choose_scope" }>["scopes"]> = [];
        if (profileEnabled) scopes.push("profile");
        if (roleEnabled) scopes.push("role");
        if (conversationId && branchId && input.historyRevision) scopes.push("conversation");
        if (!scopes.length) throw new HistoryError("MEMORY_UNAVAILABLE", 404);
        return apiJson({ status: "choose_scope", scopes } satisfies ChatMemoryReceipt);
      }
      if (!profileEnabled) throw new HistoryError("MEMORY_UNAVAILABLE", 404);
      return apiJson({status:"choose_scope"} satisfies ChatMemoryReceipt);
    }
    if (scope === "conversation" && conversationEnabled) {
      if (!conversationId || !branchId || !input.historyRevision) throw invalid();
      if (!await hasConversationMemorySchema(db)) throw new HistoryError("MEMORY_UNAVAILABLE", 503);
      const bound = { conversationId, branchId, historyRevision: input.historyRevision };
      if (intent.kind === "create") await ensureMemoryDefaults(db, actor, env, { conversationId });
      return apiJson({ ...await conversationCommand(db, actor, input, intent, bound), scope });
    }
    if (scope === "profile" && profileEnabled) {
      if (intent.kind === "create") await ensureMemoryDefaults(db, actor, env);
      return apiJson(await profileCommand(db, actor, input, intent));
    }
    if (scope === "role" && roleEnabled) {
      if (intent.kind === "create") await ensureMemoryDefaults(db, actor, env, { roleRef });
      return apiJson({...await roleCommand(db, actor, input, intent, source), scope});
    }
    throw new HistoryError("MEMORY_UNAVAILABLE", 404);
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({error:error.code}, error.status);
    return apiJson({error:"MEMORY_UNAVAILABLE"}, 503);
  }
}
