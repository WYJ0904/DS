import { fingerprintMemoryContent } from "../ds-memory/content-fingerprint";
import { currentMemoryValidity, hasIntelligentMemoryTimeline } from "../ds-intelligent-memory/validity";
import { activeDsActor, taskActorSql, type TaskAuthority } from "../auth/store";
import { createToken, digest, isOpaqueToken, unixTime } from "../auth/tokens";
import { memoryContentByteLimit, memoryPageSize, type ProfileMemorySettings } from "../contracts/ds-memory";
import {
  isRoleMemoryCategory, roleMemoryContextByteLimit, roleMemoryContextEntryLimit, roleMemoryContextValue,
  type RoleMemory, type RoleMemoryCategory, type RoleMemoryClearConfirmation, type RoleMemoryContinuity, type RoleMemoryInput,
  type RoleMemoryList, type RoleMemoryRecall, type RoleMemorySource, type RoleMemoryUpdate,
} from "../contracts/ds-role-memory";
import { builtinRoleRefs, isBuiltinRoleRef, type RoleStatus } from "../contracts/ds-roles";
import { HistoryError } from "../ds-history/auth";
import { hasControl, isId, uuidPattern } from "../ds-history/store";

type Actor = { tokenDigest: string; userId: string } & TaskAuthority;
type Binding = string | number | null;
type SettingsRow = { enabled: number; revision: number };
type GateRow = { active: number; unlocked: number; roleStatus: RoleStatus | null };
type MemoryRow = Omit<RoleMemory, "source" | "authorized" | "userConfirmed"> & {
  sourceConversationId: string | null;
  sourceBranchId: string | null;
  sourceMessageId: string | null;
  authorized: number;
  userConfirmed: number;
};

const encoder = new TextEncoder();
const builtins = builtinRoleRefs.map(role => "'" + role + "'").join(",");
const unlocked = "NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
const actorGuard = activeDsActor + " AND " + unlocked;
const roleStatus = "CASE WHEN ?4 IN (" + builtins + ") THEN 'active' ELSE (SELECT status FROM ds_roles WHERE user_id=?3 AND id=?4) END";
const roleActive = "(" + roleStatus + ")='active'";
const roleOwned = "(" + roleStatus + ") IN ('active','archived')";
const settingsScope = "user_id=?3 AND role_ref=?4";
const settingsRevision = "COALESCE((SELECT revision FROM ds_role_memory_settings WHERE " + settingsScope + "),0)";
const memoryScope = "m.user_id=?3 AND m.role_ref=?4 AND m.deleted_at IS NULL";
const count = "(SELECT count(*) FROM ds_role_memories m WHERE " + memoryScope + ")";
const fingerprintMatch = "SELECT 1 FROM ds_role_memories m WHERE " + memoryScope + " AND m.content_fingerprint=?7";
const timestamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const revisionChange = "revision=revision+1,updated_at=" + timestamp;
const memoryFields = "SELECT m.id,m.role_ref AS roleRef,m.role_version AS roleVersion,m.content,m.category,m.event_at AS eventAt,"
  + " m.source_type AS sourceType,m.source_conversation_id AS sourceConversationId,m.source_branch_id AS sourceBranchId,"
  + " m.source_message_id AS sourceMessageId,m.user_confirmed AS userConfirmed,m.confidence,m.authorized,m.revision,"
  + " m.created_at AS createdAt,m.updated_at AS updatedAt FROM ds_role_memories m WHERE " + memoryScope;

const sourceTrust = (conversation: string, branch: string, message: string, activeBranch: boolean) =>
  "(" + conversation + " IS NULL OR EXISTS (SELECT 1 FROM conversations c WHERE c.id=" + conversation
  + " AND c.user_id=?3 AND COALESCE(c.role_ref,c.role_key)=?4 AND c.deleted_at IS NULL"
  + (activeBranch ? " AND c.archived_at IS NULL AND c.active_branch_id=" + branch : "")
  + " AND EXISTS (SELECT 1 FROM chat_history_branches b WHERE b.conversation_id=c.id AND b.id=" + branch + ")"

  + " AND ((" + message + " IS NULL AND c.active_branch_id=" + branch
  + " AND NOT EXISTS (SELECT 1 FROM ds_deepseek_source_sessions d WHERE d.conversation_id=c.id)) OR EXISTS ("
  + " SELECT 1 FROM chat_history_branch_messages bm JOIN chat_messages h ON h.id=bm.message_id AND h.conversation_id=bm.conversation_id"
  + " WHERE bm.conversation_id=c.id AND bm.branch_id=c.active_branch_id AND bm.message_id=" + message + " AND h.role='user'"
  + " AND NOT EXISTS (SELECT 1 FROM ds_deepseek_source_messages d WHERE d.conversation_id=c.id AND d.native_message_id=h.id)))))";

function fail(code: string, status: 400 | 401 | 404 | 409 | 503): never {
  throw new HistoryError(code, status);
}

function validRoleRef(value: unknown): value is string {
  return isBuiltinRoleRef(value) || (typeof value === "string" && uuidPattern.test(value));
}

function statement(db: D1Database, actor: Actor, ref: string, sql: string, ...bindings: Binding[]) {
  return db.prepare(taskActorSql(actor, sql)).bind(actor.tokenDigest, unixTime(), actor.userId, ref, ...bindings);
}

function readGate(db: D1Database, actor: Actor, ref: string) {
  return statement(db, actor, ref, "SELECT " + activeDsActor + " AS active," + unlocked
    + " AS unlocked," + roleStatus + " AS roleStatus");
}

function requireRole(gate: GateRow | null | undefined, active = false) {
  if (!gate?.active) return fail("SESSION_INVALID", 401);
  if (!gate.unlocked) return fail("ACCOUNT_MERGE_LOCKED", 409);
  if (!gate.roleStatus || gate.roleStatus === "deleted") return fail("ROLE_NOT_FOUND", 404);
  if (active && gate.roleStatus !== "active") return fail("ROLE_INACTIVE", 409);
  return gate.roleStatus;
}

async function checkRole(db: D1Database, actor: Actor, ref: string, active = false) {
  return requireRole(await readGate(db, actor, ref).first<GateRow>(), active);
}

function validateKey(ref: string, id?: string, revision?: number) {
  if (!validRoleRef(ref) || (id !== undefined && !uuidPattern.test(id))
    || (revision !== undefined && (!Number.isSafeInteger(revision) || revision < (id === undefined ? 0 : 1)))) {
    fail("INVALID_REQUEST", 400);
  }
}

function cleanContent(value: unknown) {
  if (typeof value !== "string") return fail("INVALID_REQUEST", 400);
  const content = value.trim();
  if (!content || hasControl(content) || encoder.encode(content).length > memoryContentByteLimit) {
    return fail("INVALID_REQUEST", 400);
  }
  return content;
}

function cleanEventDate(value: string | null) {
  if (value === null) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    return fail("INVALID_REQUEST", 400);
  }
  const day = new Date(value.slice(0, 10) + "T00:00:00.000Z");
  const time = new Date(value);
  if (Number.isNaN(day.valueOf()) || Number.isNaN(time.valueOf()) || day.toISOString().slice(0, 10) !== value.slice(0, 10)
    || time.toISOString().length !== 24) return fail("INVALID_REQUEST", 400);
  return time.toISOString();
}

function validSource(value: RoleMemorySource) {
  return typeof value === "object" && isId(value.conversationId) && isId(value.branchId)
    && (value.messageId === null || isId(value.messageId));
}

function viewSettings(row: SettingsRow): ProfileMemorySettings {
  return { enabled: row.enabled === 1, revision: row.revision };
}

function viewMemory(row: MemoryRow): RoleMemory {
  const { sourceConversationId, sourceBranchId, sourceMessageId, authorized, userConfirmed, ...memory } = row;
  return {
    ...memory,
    source: sourceConversationId && sourceBranchId
      ? { conversationId: sourceConversationId, branchId: sourceBranchId, messageId: sourceMessageId } : null,
    authorized: authorized === 1, userConfirmed: userConfirmed === 1,
  };
}

export async function hasRoleMemorySchema(db: D1Database) {
  const tableCount = await db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN"
    + " ('ds_role_memories','ds_role_memory_settings','ds_role_memory_clear_tokens')").first<number>("n");
  return tableCount === 3;
}

export async function listRoleMemories(db: D1Database, actor: Actor, ref: string,
  filter: { q?: string; category?: RoleMemoryCategory; forChat?: boolean; offset?: number; order?: "event" | "updated" } = {}): Promise<RoleMemoryList> {
  validateKey(ref);
  const q = (filter.q ?? "").trim();
  const offset = filter.offset ?? 0;
  if (hasControl(q) || encoder.encode(q).length > memoryContentByteLimit
    || (filter.category !== undefined && !isRoleMemoryCategory(filter.category))) return fail("INVALID_REQUEST", 400);
  const permittedRole = filter.forChat ? roleActive : roleOwned;
  const sourceFilter = filter.forChat
    ? " AND " + sourceTrust("m.source_conversation_id", "m.source_branch_id", "m.source_message_id", false) : "";
  const eventOrder = filter.order === "updated" ? "" : "COALESCE(m.event_at,m.created_at) DESC,";
  const [gate, settings, entries] = await db.batch<GateRow | SettingsRow | MemoryRow>([
    readGate(db, actor, ref),
    statement(db, actor, ref, "SELECT COALESCE((SELECT enabled FROM ds_role_memory_settings WHERE " + settingsScope + "),0) AS enabled,"
      + settingsRevision + " AS revision WHERE " + actorGuard + " AND " + permittedRole),
    statement(db, actor, ref, memoryFields + " AND " + actorGuard + " AND " + permittedRole
      + " AND (?5 IS NULL OR m.category=?5) AND (?6='' OR instr(lower(m.content),lower(?6))>0)" + sourceFilter
      + " ORDER BY " + eventOrder + "m.updated_at DESC,m.id DESC LIMIT ?7 OFFSET ?8",
    filter.category ?? null, q, memoryPageSize + 1, offset),
  ]);
  const status = requireRole(gate.results[0] as GateRow | undefined, filter.forChat);
  return { roleStatus: status, settings: viewSettings(settings.results[0] as SettingsRow),
    memories: (entries.results as MemoryRow[]).slice(0, memoryPageSize).map(viewMemory),
    ...(entries.results.length > memoryPageSize ? { nextOffset: offset + memoryPageSize } : {}) };
}

async function readEditable(db: D1Database, actor: Actor, ref: string, id: string, revision: number, active = true) {
  validateKey(ref, id, revision);
  await checkRole(db, actor, ref, active);
  const row = await statement(db, actor, ref, memoryFields + " AND " + actorGuard + " AND " + (active ? roleActive : roleOwned)
    + " AND m.id=?5", id).first<MemoryRow>();
  if (!row) {
    await checkRole(db, actor, ref, active);
    return fail("MEMORY_NOT_FOUND", 404);
  }
  if (row.revision !== revision) return fail("MEMORY_REVISION_CONFLICT", 409);
  return viewMemory(row);
}

async function writeMemory(db: D1Database, actor: Actor, ref: string, id: string, mutation: D1PreparedStatement) {
  const [writeResult, readResult] = await db.batch<{ id: string } | MemoryRow>([
    mutation, statement(db, actor, ref, memoryFields + " AND " + actorGuard + " AND " + roleOwned + " AND m.id=?5", id),
  ]);
  if (!writeResult.results.length) return null;
  const stored = readResult.results[0] as MemoryRow | undefined;
  if (!stored) return fail("MEMORY_UNAVAILABLE", 503);
  return viewMemory(stored);
}

export async function createRoleMemory(db: D1Database, actor: Actor, ref: string, input: RoleMemoryInput,
  sourceType: RoleMemory["sourceType"] = "manual") {
  validateKey(ref);
  const content = cleanContent(input.content);
  const category = input.category ?? "fact";
  const eventAt = cleanEventDate(input.eventAt ?? null);
  const source = input.source ?? null;
  if (!isRoleMemoryCategory(category) || (source !== null && !validSource(source))
    || (sourceType !== "manual" && sourceType !== "explicit")) return fail("INVALID_REQUEST", 400);
  const id = crypto.randomUUID();
  const hash = await fingerprintMemoryContent(content);
  const mutation = statement(db, actor, ref, "INSERT INTO ds_role_memories"
    + " (id,user_id,role_ref,role_version,content,content_fingerprint,category,event_at,source_type,source_conversation_id,source_branch_id,source_message_id)"
    + " SELECT ?5,?3,?4,(SELECT version FROM ds_roles WHERE user_id=?3 AND id=?4),?6,?7,?8,?9,?10,?11,?12,?13"
    + " WHERE " + actorGuard + " AND " + roleActive + " AND NOT EXISTS (" + fingerprintMatch + ")"
    + " AND " + sourceTrust("?11", "?12", "?13", true) + " RETURNING id",
  id, content, hash, category, eventAt, sourceType, source?.conversationId ?? null, source?.branchId ?? null,
  source?.messageId ?? null);
  const stored = await writeMemory(db, actor, ref, id, mutation);
  if (stored) return stored;

  await checkRole(db, actor, ref, true);
  const state = await statement(db, actor, ref, "SELECT EXISTS (" + fingerprintMatch + ") AS duplicate"
    + " WHERE " + actorGuard + " AND " + roleActive, id, content, hash).first<{ duplicate: number }>();
  if (state?.duplicate) return fail("MEMORY_DUPLICATE", 409);
  return fail("MEMORY_SOURCE_UNAVAILABLE", 409);
}

export async function updateRoleMemory(db: D1Database, actor: Actor, ref: string, id: string, input: RoleMemoryUpdate) {
  const current = await readEditable(db, actor, ref, id, input.revision);
  const content = input.content === undefined ? current.content : cleanContent(input.content);
  const category = input.category ?? current.category;
  const eventAt = input.eventAt === undefined ? current.eventAt : cleanEventDate(input.eventAt);
  if (!isRoleMemoryCategory(category) || (input.authorized !== undefined && typeof input.authorized !== "boolean")) {
    return fail("INVALID_REQUEST", 400);
  }
  const authorized = input.authorized ?? current.authorized;
  const hash = await fingerprintMemoryContent(content);
  const mutation = statement(db, actor, ref, "UPDATE ds_role_memories AS m SET content=?6,content_fingerprint=?7,category=?8,"
    + " event_at=?9,authorized=?10," + revisionChange + " WHERE " + memoryScope + " AND " + actorGuard + " AND " + roleActive
    + " AND m.id=?5 AND m.revision=?11 AND NOT EXISTS (" + fingerprintMatch + " AND m.id<>?5) RETURNING id",
  id, content, hash, category, eventAt, Number(authorized), input.revision);
  const stored = await writeMemory(db, actor, ref, id, mutation);
  if (stored) return stored;
  await readEditable(db, actor, ref, id, input.revision);
  return fail("MEMORY_DUPLICATE", 409);
}

export async function deleteRoleMemory(db: D1Database, actor: Actor, ref: string, id: string, revision: number) {
  validateKey(ref, id, revision);
  const deleted = await statement(db, actor, ref, "UPDATE ds_role_memories AS m SET category='fact',content=NULL,content_fingerprint=NULL,"
    + " event_at=NULL,source_conversation_id=NULL,source_branch_id=NULL,source_message_id=NULL,authorized=0,deleted_at=" + timestamp
    + "," + revisionChange + " WHERE " + memoryScope + " AND " + actorGuard + " AND " + roleOwned
    + " AND m.id=?5 AND m.revision=?6 RETURNING id", id, revision).first();
  if (!deleted) {
    await readEditable(db, actor, ref, id, revision, false);
    return fail("MEMORY_REVISION_CONFLICT", 409);
  }
  return { deleted: true } as const;
}

export async function setRoleMemorySettings(db: D1Database, actor: Actor, ref: string, enabled: boolean, revision: number) {
  validateKey(ref, undefined, revision);
  if (typeof enabled !== "boolean") return fail("INVALID_REQUEST", 400);
  const row = await statement(db, actor, ref, "INSERT INTO ds_role_memory_settings(user_id,role_ref,enabled,revision)"
    + " SELECT ?3,?4,?5,?6+1 WHERE " + actorGuard + " AND " + (enabled ? roleActive : roleOwned)
    + " AND " + settingsRevision + "=?6 ON CONFLICT(user_id,role_ref) DO UPDATE SET enabled=excluded.enabled,"
    + " revision=excluded.revision RETURNING enabled,revision", Number(enabled), revision).first<SettingsRow>();
  if (row) return viewSettings(row);
  await checkRole(db, actor, ref, enabled);
  return fail("MEMORY_REVISION_CONFLICT", 409);
}

export async function prepareRoleMemoryClear(db: D1Database, actor: Actor, ref: string): Promise<RoleMemoryClearConfirmation> {
  validateKey(ref);
  const confirmationToken = createToken();
  const tokenDigest = await digest(confirmationToken);
  const expiresAt = unixTime() + 5 * 60;
  const row = await statement(db, actor, ref, "INSERT INTO ds_role_memory_clear_tokens"
    + " (token_digest,user_id,role_ref,session_digest,settings_revision,expires_at,count)"
    + " SELECT ?5,?3,?4,?1," + settingsRevision + ",?6," + count + " WHERE " + actorGuard + " AND " + roleOwned
    + " ON CONFLICT(user_id,role_ref) DO UPDATE SET token_digest=excluded.token_digest,session_digest=excluded.session_digest,"
    + " settings_revision=excluded.settings_revision,expires_at=excluded.expires_at,count=excluded.count,consumed=0 RETURNING count",
  tokenDigest, expiresAt).first<{ count: number }>();
  if (row) return { confirmationToken, expiresAt: new Date(expiresAt * 1000).toISOString(), count: row.count };
  await checkRole(db, actor, ref);
  return fail("MEMORY_CONFIRMATION_EXPIRED", 409);
}

export async function clearRoleMemories(db: D1Database, actor: Actor, ref: string, token: string) {
  validateKey(ref);
  if (!isOpaqueToken(token)) return fail("INVALID_REQUEST", 400);
  const row = await statement(db, actor, ref, "UPDATE ds_role_memory_clear_tokens SET consumed=1"
    + " WHERE token_digest=?5 AND user_id=?3 AND role_ref=?4 AND session_digest=?1 AND expires_at>?2 AND consumed=0"
    + " AND " + actorGuard + " AND " + roleOwned + " AND settings_revision=" + settingsRevision + " RETURNING count",
  await digest(token)).first<{ count: number }>();
  if (row) return { cleared: true, count: row.count } as const;
  await checkRole(db, actor, ref);
  return fail("MEMORY_CONFIRMATION_EXPIRED", 409);
}

export async function loadRoleMemoryContext(db: D1Database, actor: Actor, ref: string, withContinuity = false): Promise<RoleMemoryRecall[]> {
  if (!validRoleRef(ref) || !await hasRoleMemorySchema(db)) return [];
  const validity = await hasIntelligentMemoryTimeline(db) ? currentMemoryValidity("role") : "";
  const select = "SELECT m.id,m.content,m.event_at AS eventAt FROM ds_role_memories m"
    + " JOIN ds_role_memory_settings s ON s.user_id=m.user_id AND s.role_ref=m.role_ref AND s.enabled=1 WHERE " + memoryScope
    + " AND " + actorGuard + " AND " + roleActive + " AND m.authorized=1 AND m.user_confirmed=1"
    + " AND " + sourceTrust("m.source_conversation_id", "m.source_branch_id", "m.source_message_id", false) + validity;
  const order = " ORDER BY m.updated_at DESC,m.id DESC LIMIT ";
  const recent = statement(db, actor, ref, select + order + roleMemoryContextEntryLimit);
  const categories: readonly RoleMemoryContinuity[] = ["relationship", "agreement"];
  type ContextRow = { id: string; content: string; eventAt: string | null; continuity?: RoleMemoryContinuity };
  const [ordinary, ...continuity] = withContinuity ? await db.batch<ContextRow>([
    recent, ...categories.map(category => statement(db, actor, ref, select
      + " AND m.category=?5 AND m.event_at IS NULL AND length(CAST(m.content AS BLOB))<=256" + order + "1", category)),
  ]) : [await recent.all<ContextRow>()];
  const stable = continuity.flatMap(({ results }, index) => results.map(row => ({ ...row, continuity: categories[index] })));
  const rows: ContextRow[] = [...stable, ...ordinary.results.filter(row => !stable.some(item => item.id === row.id))];
  let remaining = roleMemoryContextByteLimit;
  const entries: RoleMemoryRecall[] = [];
  for (const { content, eventAt, continuity: category } of rows) {
    const entry = { content, eventAt, ...(category ? { continuity: category } : {}) };
    const bytes = encoder.encode(JSON.stringify(roleMemoryContextValue(entry))).length + 1;
    if (bytes > remaining) continue;
    entries.push(entry);
    remaining -= bytes;
    if (entries.length === roleMemoryContextEntryLimit) break;
  }
  return entries;
}
