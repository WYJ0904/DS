import { fingerprintMemoryContent } from "./content-fingerprint";
import { currentMemoryValidity, hasIntelligentMemoryTimeline } from "../ds-intelligent-memory/validity";
import { activeDsActor, taskActorSql, type TaskAuthority } from "../auth/store";
import { createToken, digest, isOpaqueToken, unixTime } from "../auth/tokens";
import {
  isMemoryCategory, memoryContentByteLimit, memoryContextByteLimit, memoryContextEntryLimit, memoryPageSize,
  type MemoryCategory, type MemoryVisibility, type ProfileMemory, type ProfileMemoryClearConfirmation,
  type ProfileMemoryList, type ProfileMemorySettings,
} from "../contracts/ds-memory";
import { builtinRoleRefs, isBuiltinRoleRef } from "../contracts/ds-roles";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { hasControl, isId, uuidPattern } from "../ds-history/store";

type Actor = Pick<EligibilityActor, "tokenDigest" | "userId"> & TaskAuthority;
type Binding = string | number | null;

export interface ProfileMemoryInput {
  content: string;
  category?: MemoryCategory;
}

export interface ProfileMemoryUpdate {
  revision: number;
  content?: string;
  category?: MemoryCategory;
  authorized?: boolean;
  confirm?: boolean;
}

export interface ProfileMemorySource {
  type: "explicit" | "proposed";
  conversationId: string | null;
  messageId: string | null;
  roleRef: string | null;
}

type MemoryRow = Omit<ProfileMemory, "authorized" | "sensitive" | "userConfirmed" | "contextUse"> & {
  authorized: number;
  sensitive: number;
  userConfirmed: number;
  roleAvailable: number;
  enabled: number;
};
type ActorState = { active: number; unlocked: number };
type SettingsRow = { enabled: number; revision: number };

const encoder = new TextEncoder();
const timestamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const unlocked = "NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
const authorizedActor = activeDsActor + " AND " + unlocked;
const activeMemory = "m.user_id=?3 AND m.deleted_at IS NULL";
const builtins = builtinRoleRefs.map(role => "'" + role + "'").join(",");
const roleAvailable = (ref: string) => "(" + ref + " IN (" + builtins + ") OR EXISTS (SELECT 1 FROM ds_roles r WHERE"
  + " r.id=" + ref + " AND r.user_id=?3 AND r.status='active'))";
const selectSettings = "SELECT COALESCE((SELECT enabled FROM ds_profile_memory_settings WHERE user_id=?3),0) AS enabled,"
  + " COALESCE((SELECT revision FROM ds_profile_memory_settings WHERE user_id=?3),0) AS revision";
const selectMemory = "SELECT m.id,m.content,m.category,m.source_type AS sourceType,m.source_conversation_id AS sourceConversationId,"
  + " m.source_message_id AS sourceMessageId,m.role_ref AS roleRef,m.confidence,m.user_confirmed AS userConfirmed,"
  + " m.authorized,m.sensitive,m.visibility,m.revision,m.created_at AS createdAt,m.updated_at AS updatedAt,"
  + " COALESCE(s.enabled,0) AS enabled, COALESCE(" + roleAvailable("m.role_ref") + ",0) AS roleAvailable"
  + " FROM ds_profile_memories m LEFT JOIN ds_profile_memory_settings s ON s.user_id=m.user_id WHERE " + activeMemory;
const scrub = "content=NULL,content_fingerprint=NULL,source_conversation_id=NULL,source_message_id=NULL,role_ref=NULL,"
  + " category='other',sensitive=0,authorized=0,visibility='private',deleted_at=" + timestamp;
const revisionChange = "revision=revision+1,updated_at=" + timestamp;
const sensitiveCategories = new Set<MemoryCategory>(["relationship", "health", "finance", "politics", "sexuality"]);
const sensitiveText = /健康|疾病|病史|诊断|性生活|性取向|家庭|婚姻|财务|债务|收入|政治|health|diagnos|sexual|family|marri|financ|debt|salary|politic/iu;

function invalid(): never { throw new HistoryError("INVALID_REQUEST", 400); }
function missing(): never { throw new HistoryError("MEMORY_NOT_FOUND", 404); }
function stale(): never { throw new HistoryError("MEMORY_REVISION_CONFLICT", 409); }
function expired(): never { throw new HistoryError("MEMORY_CONFIRMATION_EXPIRED", 409); }
function duplicate(): never { throw new HistoryError("MEMORY_DUPLICATE", 409); }

// The SQL placeholders and session contract are shared with history operations.
function statement(db: D1Database, actor: Actor, sql: string, ...bindings: Binding[]) {
  return db.prepare(taskActorSql(actor, sql)).bind(actor.tokenDigest, unixTime(), actor.userId, ...bindings);
}

function actorQuery(db: D1Database, actor: Actor) {
  return statement(db, actor, "SELECT " + activeDsActor + " AS active," + unlocked + " AS unlocked");
}

function checkActor(state: ActorState | null | undefined) {
  if (!state?.active) throw new HistoryError("SESSION_INVALID", 401);
  if (!state.unlocked) throw new HistoryError("ACCOUNT_MERGE_LOCKED", 409);
}

async function requireActor(db: D1Database, actor: Actor) {
  checkActor(await actorQuery(db, actor).first<ActorState>());
}

export async function hasMemorySchema(db: D1Database) {
  const count = await db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name IN"
    + " ('ds_profile_memories','ds_profile_memory_settings','ds_profile_memory_clear_tokens','ds_profile_memory_exclusions')")
    .first<number>("count");
  return count === 4;
}

function cleanContent(value: unknown) {
  if (typeof value !== "string") return invalid();
  const content = value.trim();
  if (!content || hasControl(content) || encoder.encode(content).length > memoryContentByteLimit) return invalid();
  return content;
}

function viewSettings(row: SettingsRow): ProfileMemorySettings {
  return { enabled: row.enabled === 1, revision: row.revision };
}

function viewMemory(row: MemoryRow): ProfileMemory {
  const { enabled, roleAvailable: eligibleRole, userConfirmed, authorized, sensitive, ...memory } = row;
  let contextUse: ProfileMemory["contextUse"] = "none";
  if (enabled && userConfirmed && authorized) {
    if (memory.visibility === "shared") contextUse = "shared";
    else if (eligibleRole) contextUse = "source_role";
  }
  return { ...memory, userConfirmed: userConfirmed === 1, authorized: authorized === 1, sensitive: sensitive === 1, contextUse };
}

export async function listMemories(db: D1Database, actor: Actor, filter: { q?: string; category?: MemoryCategory; offset?: number } = {}): Promise<ProfileMemoryList> {
  const q = (filter.q ?? "").trim();
  const offset = filter.offset ?? 0;
  if (hasControl(q) || encoder.encode(q).length > memoryContentByteLimit
    || (filter.category !== undefined && !isMemoryCategory(filter.category))) invalid();
  const [gate, settings, entries] = await db.batch<ActorState | SettingsRow | MemoryRow>([
    actorQuery(db, actor),
    statement(db, actor, selectSettings + " WHERE " + authorizedActor),
    statement(db, actor, selectMemory + " AND " + authorizedActor
      + " AND (?4 IS NULL OR m.category=?4) AND (?5='' OR instr(lower(m.content),lower(?5))>0)"
      + " ORDER BY m.updated_at DESC,m.id DESC LIMIT ?6 OFFSET ?7", filter.category ?? null, q, memoryPageSize + 1, offset),
  ]);
  checkActor(gate.results[0] as ActorState | undefined);
  return { settings: viewSettings(settings.results[0] as SettingsRow),
    memories: (entries.results as MemoryRow[]).slice(0, memoryPageSize).map(viewMemory),
    ...(entries.results.length > memoryPageSize ? { nextOffset: offset + memoryPageSize } : {}) };
}

async function readMemory(db: D1Database, actor: Actor, id: string) {
  const row = await statement(db, actor, selectMemory + " AND " + authorizedActor + " AND m.id=?4", id).first<MemoryRow>();
  if (row) return viewMemory(row);
  await requireActor(db, actor);
  return missing();
}

async function writeMemory(db: D1Database, actor: Actor, id: string, mutation: D1PreparedStatement) {
  const [writeResult, readResult] = await db.batch<{ id: string } | MemoryRow>([
    mutation, statement(db, actor, selectMemory + " AND " + authorizedActor + " AND m.id=?4", id),
  ]);
  if (!writeResult.results.length) return null;
  const stored = readResult.results[0] as MemoryRow | undefined;
  if (!stored) throw new HistoryError("MEMORY_UNAVAILABLE", 503);
  return viewMemory(stored);
}

async function readEditable(db: D1Database, actor: Actor, id: string, revision: number) {
  if (!uuidPattern.test(id) || !Number.isSafeInteger(revision) || revision < 1) return invalid();
  const memory = await readMemory(db, actor, id);
  if (memory.revision !== revision) return stale();
  return memory;
}

function validSource(source: ProfileMemorySource) {
  return (source.type === "explicit" || source.type === "proposed")
    && (source.conversationId === null || isId(source.conversationId))
    && (source.messageId === null || (source.conversationId !== null && isId(source.messageId)))
    && (source.roleRef === null || isBuiltinRoleRef(source.roleRef) || uuidPattern.test(source.roleRef));
}

const fingerprintMatch = "SELECT 1 FROM ds_profile_memories m WHERE " + activeMemory + " AND m.content_fingerprint=?6";
const excludedFingerprint = "SELECT 1 FROM ds_profile_memory_exclusions WHERE user_id=?3 AND content_fingerprint=?6 AND expires_at>?2";
const activeCount = "(SELECT count(*) FROM ds_profile_memories m WHERE " + activeMemory + ")";
const sourcePredicate = "(?9 IS NULL OR EXISTS (SELECT 1 FROM conversations c WHERE c.id=?9 AND c.user_id=?3"
  + " AND c.deleted_at IS NULL AND c.archived_at IS NULL AND (?11 IS NULL OR COALESCE(c.role_ref,c.role_key)=?11)))"
  + " AND (?10 IS NULL OR EXISTS (SELECT 1 FROM chat_messages h WHERE h.id=?10 AND h.conversation_id=?9 AND h.role='user'"
  + " AND NOT EXISTS (SELECT 1 FROM ds_deepseek_source_messages d WHERE d.conversation_id=?9 AND d.native_message_id=h.id)))"
  + " AND (?11 IS NULL OR " + roleAvailable("?11") + ")";

export async function createMemory(db: D1Database, actor: Actor, input: ProfileMemoryInput, source?: ProfileMemorySource) {
  const content = cleanContent(input.content);
  const category = input.category ?? "other";
  if (!isMemoryCategory(category) || (source && !validSource(source))) return invalid();
  const hash = await fingerprintMemoryContent(content);
  const confirmed = Number(source?.type !== "proposed");
  const id = crypto.randomUUID();
  const mutation = statement(db, actor, "INSERT INTO ds_profile_memories"
    + " (id,user_id,content,content_fingerprint,category,source_type,source_conversation_id,source_message_id,role_ref,"
    + " confidence,user_confirmed,authorized,sensitive,visibility,revision)"
    + " SELECT ?4,?3,?5,?6,?7,?8,?9,?10,?11,CASE WHEN ?13=1 THEN 'user_stated' ELSE 'unverified' END,?13,?13,?12,'private',1"
    + " WHERE " + authorizedActor + " AND NOT EXISTS (" + fingerprintMatch + ")"
    + " AND (?8<>'proposed' OR NOT EXISTS (" + excludedFingerprint + ")) AND " + sourcePredicate + " RETURNING id",
  id, content, hash, category, source?.type ?? "manual", source?.conversationId ?? null, source?.messageId ?? null,
  source?.roleRef ?? null, Number(sensitiveCategories.has(category) || sensitiveText.test(content)), confirmed);
  const written = await writeMemory(db, actor, id, mutation);
  if (written) return written;

  await requireActor(db, actor);
  const snapshot = await statement(db, actor, "SELECT EXISTS (" + fingerprintMatch
    + ") AS duplicate, EXISTS (" + excludedFingerprint + ") AS excluded WHERE " + authorizedActor, id, content, hash)
    .first<{ duplicate: number; excluded: number }>();
  if (snapshot?.duplicate) return duplicate();
  if (source?.type === "proposed" && snapshot?.excluded) throw new HistoryError("MEMORY_RECREATION_BLOCKED", 409);
  throw new HistoryError("MEMORY_SOURCE_UNAVAILABLE", 409);
}

export async function updateMemory(db: D1Database, actor: Actor, id: string, input: ProfileMemoryUpdate) {
  const current = await readEditable(db, actor, id, input.revision);
  const content = input.content === undefined ? current.content : cleanContent(input.content);
  const category = input.category ?? current.category;
  if (!isMemoryCategory(category) || (input.authorized !== undefined && typeof input.authorized !== "boolean")
    || (input.confirm !== undefined && input.confirm !== true)) return invalid();
  const confirmed = current.userConfirmed || input.confirm === true || input.content !== undefined;
  const authorized = input.authorized ?? current.authorized;
  if (authorized && !confirmed) throw new HistoryError("MEMORY_CONFIRMATION_REQUIRED", 409);
  const visibility = content === current.content && category === current.category && authorized ? current.visibility : "private";
  const hash = await fingerprintMemoryContent(content);
  const mutation = statement(db, actor, "UPDATE ds_profile_memories AS m SET content=?5,content_fingerprint=?6,"
    + " category=?7,user_confirmed=?8,authorized=?9,sensitive=?10,visibility=?11,confidence=?12," + revisionChange
    + " WHERE " + activeMemory + " AND " + authorizedActor + " AND m.id=?4 AND m.revision=?13"
    + " AND NOT EXISTS (" + fingerprintMatch + " AND m.id<>?4) RETURNING id",
  id, content, hash, category, Number(confirmed), Number(authorized),
  Number(sensitiveCategories.has(category) || sensitiveText.test(content)), visibility,
  confirmed ? "user_stated" : "unverified", input.revision);
  const written = await writeMemory(db, actor, id, mutation);
  if (written) return written;
  await readEditable(db, actor, id, input.revision);
  return duplicate();
}

export async function deleteMemory(db: D1Database, actor: Actor, id: string, revision: number) {
  if (!uuidPattern.test(id) || !Number.isSafeInteger(revision) || revision < 1) return invalid();
  const written = await statement(db, actor, "UPDATE ds_profile_memories AS m SET " + scrub + "," + revisionChange
    + " WHERE " + activeMemory + " AND " + authorizedActor + " AND m.id=?4 AND m.revision=?5 RETURNING id", id, revision).first();
  if (!written) {
    await readEditable(db, actor, id, revision);
    return stale();
  }
  return { deleted: true } as const;
}

export async function setMemoryVisibility(db: D1Database, actor: Actor, id: string, revision: number,
  visibility: MemoryVisibility, confirmed = false) {
  if (visibility !== "private" && visibility !== "shared") return invalid();
  const current = await readEditable(db, actor, id, revision);
  if (visibility === "shared" && (!confirmed || !current.authorized || !current.userConfirmed)) {
    throw new HistoryError("MEMORY_CONFIRMATION_REQUIRED", 409);
  }
  const mutation = statement(db, actor, "UPDATE ds_profile_memories AS m SET visibility=?6," + revisionChange
    + " WHERE " + activeMemory + " AND " + authorizedActor + " AND m.id=?4 AND m.revision=?5 RETURNING id",
  id, revision, visibility);
  const written = await writeMemory(db, actor, id, mutation);
  if (written) return written;
  await readEditable(db, actor, id, revision);
  return stale();
}

export async function setMemorySettings(db: D1Database, actor: Actor, enabled: boolean, revision: number): Promise<ProfileMemorySettings> {
  if (typeof enabled !== "boolean" || !Number.isSafeInteger(revision) || revision < 0) return invalid();
  const written = await statement(db, actor, "INSERT INTO ds_profile_memory_settings(user_id,enabled,revision)"
    + " SELECT ?3,?4,?5+1 WHERE " + authorizedActor
    + " AND COALESCE((SELECT revision FROM ds_profile_memory_settings WHERE user_id=?3),0)=?5"
    + " ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,revision=excluded.revision RETURNING enabled,revision",
  Number(enabled), revision).first<SettingsRow>();
  if (written) return viewSettings(written);
  await requireActor(db, actor);
  return stale();
}

export async function prepareMemoryClear(db: D1Database, actor: Actor): Promise<ProfileMemoryClearConfirmation> {
  const confirmationToken = createToken();
  const tokenHash = await digest(confirmationToken);
  const expiresAt = unixTime() + 5 * 60;
  const written = await statement(db, actor, "INSERT INTO ds_profile_memory_clear_tokens"
    + " (token_digest,user_id,session_digest,profile_revision,expires_at,count)"
    + " SELECT ?4,?3,?1,COALESCE((SELECT revision FROM ds_profile_memory_settings WHERE user_id=?3),0),?5,"
    + activeCount + " WHERE " + authorizedActor + " ON CONFLICT(user_id) DO UPDATE SET"
    + " token_digest=excluded.token_digest,session_digest=excluded.session_digest,profile_revision=excluded.profile_revision,"
    + " expires_at=excluded.expires_at,count=excluded.count,consumed=0 RETURNING count", tokenHash, expiresAt)
    .first<{ count: number }>();
  if (written) return { confirmationToken, expiresAt: new Date(expiresAt * 1000).toISOString(), count: written.count };
  await requireActor(db, actor);
  return expired();
}

export async function clearMemories(db: D1Database, actor: Actor, token: string) {
  if (!isOpaqueToken(token)) return invalid();
  const written = await statement(db, actor, "UPDATE ds_profile_memory_clear_tokens SET consumed=1"
    + " WHERE token_digest=?4 AND user_id=?3 AND session_digest=?1 AND expires_at>?2 AND consumed=0 AND " + authorizedActor
    + " AND profile_revision=COALESCE((SELECT revision FROM ds_profile_memory_settings WHERE user_id=?3),0) RETURNING count",
  await digest(token)).first<{ count: number }>();
  if (written) return { cleared: true, count: written.count } as const;
  await requireActor(db, actor);
  return expired();
}

export async function loadMemoryContext(db: D1Database, actor: Actor, roleRef: string | null): Promise<string[]> {
  if (!roleRef || (!isBuiltinRoleRef(roleRef) && !uuidPattern.test(roleRef)) || !await hasMemorySchema(db)) return [];
  const validity = await hasIntelligentMemoryTimeline(db) ? currentMemoryValidity("profile") : "";
  const { results } = await statement(db, actor, "SELECT m.content FROM ds_profile_memories m"
    + " JOIN ds_profile_memory_settings s ON s.user_id=m.user_id AND s.enabled=1 WHERE " + activeMemory
    + " AND " + authorizedActor + " AND " + roleAvailable("?4") + " AND m.user_confirmed=1 AND m.authorized=1"
    + " AND (m.visibility='shared' OR m.role_ref=?4)" + validity + " ORDER BY m.updated_at DESC,m.id DESC LIMIT " + memoryContextEntryLimit,
  roleRef).all<{ content: string }>();
  const entries: string[] = [];
  let remaining = memoryContextByteLimit;
  for (const { content } of results) {
    const bytes = encoder.encode(JSON.stringify(content)).length + 1;
    if (bytes > remaining) continue;
    entries.push(content);
    remaining -= bytes;
  }
  return entries;
}
