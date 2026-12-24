import { activeDsActor, taskActorSql } from "../auth/store";
import { base64Url, unixTime } from "../auth/tokens";
import {
  HISTORY_RECOVERY_DAYS, uuidPattern, type HistoryAttempt, type HistoryBranch, type HistoryConversation, type HistoryMessage,
  type HistoryRole, type HistoryView,
} from "../contracts/ds-history";
import { isBuiltinRoleRef } from "../contracts/ds-roles";
import type { EligibilityActor } from "../ds-eligibility/store";
import { hasFileHistory } from "../ds-files/store";
import { hasTemporaryAttachmentScopes } from "../ds-files/temporary";
import { hasRoleSchema, readDefaultRole } from "../ds-roles/store";
import { HistoryError } from "./auth";
import { hasImportedHistory, importedAttemptJoin, importedDisplay, importedField, importedMessageJoin } from "./imported";
import { readAttemptReferences } from "../ds-history-retrieval/trace";

const pageSize = 24;
const messagePageSize = 16;
const attemptPageSize = 8;
const searchScan = 192;

export { uuidPattern };
export function hasControl(value: string) {
  return [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}
export const isId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 256 && !id.includes("/") && !hasControl(id);
const nowIso = () => new Date().toISOString();
const recoveryCutoff = () => new Date(Date.now() - HISTORY_RECOVERY_DAYS * 86_400_000).toISOString();

const unlocked = "NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
const generationInProgress = (now: string) => "EXISTS (SELECT 1 FROM chat_history_attempts a JOIN ds_generation_events e ON e.id=a.id " +
  "WHERE a.conversation_id=c.id AND a.state IN ('pending','streaming') AND e.outcome='started' AND e.lease_until>" + now + ")";
const liveGeneration = generationInProgress("?2");
export const owner = "c.user_id=?3 AND " + activeDsActor + " AND " + unlocked;
export const conversationFields = [
  "c.id", "c.title", "c.role_key AS roleKey", "c.role_ref AS roleRef", "c.revision",
  "c.active_branch_id AS activeBranchId", "c.pinned", "c.archived_at AS archivedAt",
  "c.deleted_at AS deletedAt", "c.created_at AS createdAt", "c.updated_at AS updatedAt",
].join(", ");

type ConversationRow = Omit<HistoryConversation, "pinned"> & { pinned: number };
type AttemptRow = Omit<HistoryAttempt, "model" | "thinkingSelection"> & {
  model: string; thinkingSelection: string; position: number;
};

export function query(db: D1Database, actor: EligibilityActor, sql: string, ...bindings: (string | number | null)[]) {
  return db.prepare(taskActorSql(actor, sql)).bind(actor.tokenDigest, unixTime(), actor.userId, ...bindings);
}

function viewConversation(row: ConversationRow): HistoryConversation {
  return { ...row, pinned: row.pinned === 1 };
}

export const attemptFields = [
  "a.id", "a.model_json AS model", "a.persona", "a.thinking_json AS thinkingSelection",
  "CASE WHEN a.state IN ('pending','streaming') AND unixepoch(a.updated_at) < ?2-120 THEN 'uncertain' ELSE a.state END AS state",
  "a.answer", "a.thinking", "a.error_code AS errorCode", "a.retry_of AS retryOf", "a.created_at AS createdAt",
  "a.updated_at AS updatedAt", "a.upstream_accepted_at AS upstreamAcceptedAt", "a.context_omitted AS contextOmitted",
].join(", ");

export const roleEvidenceFields = `, a.role_ref AS roleRef, a.role_version AS roleVersion,
  (SELECT json_extract(rv.settings_json,'$.name') FROM ds_role_versions rv JOIN ds_roles r ON r.id=rv.role_id
    WHERE rv.role_id=a.role_ref AND rv.version=a.role_version AND r.user_id=c.user_id) AS roleName`;

export async function hasWebHistory(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_history_web_evidence'").first());
}

export const webEvidenceJoin = " LEFT JOIN chat_history_web_evidence we ON we.attempt_id=a.id";
export const webEvidenceField = ", we.public_json AS webJson, we.requested_mode AS webMode, we.context_omitted AS webOmitted";
export const fileEvidenceJson = `(SELECT json_group_array(json_patch(json_object(
  'id',f.id,'name',f.name,'kind',f.kind,'format',f.format,'bytes',f.bytes,
  'status',CASE WHEN f.state IN ('deleted','failed') THEN f.state
    WHEN f.expiry_unverified=0 AND f.expires_at<=?2 THEN 'expired' ELSE f.state END,
  'expiresAt',CASE WHEN f.state IN ('deleted','failed') OR f.expiry_unverified=1 THEN NULL ELSE f.expires_at END,
  'billingStatus',f.billing_status), CASE WHEN f.model_id='ds-platform-tools-v1' AND f.kind='image' AND f.format='jpg'
    THEN json_object('videoFormat',CASE
      WHEN lower(f.name) LIKE '%.mp4' THEN 'mp4'
      WHEN lower(f.name) LIKE '%.webm' THEN 'webm'
      WHEN lower(f.name) LIKE '%.mov' THEN 'mov'
      ELSE NULL END) ELSE '{}' END) ORDER BY af.position)
  FROM chat_history_attempt_files af JOIN chat_history_files f ON f.id=af.file_id
  WHERE af.attempt_id=a.id AND f.conversation_id=a.conversation_id)`;

export function viewAttempt({ model, thinkingSelection, importedJson, webJson, webMode, webOmitted, filesJson,
  roleRef, roleVersion, roleName, ...row }:
Omit<AttemptRow, "position" | "webMode" | "roleRef" | "roleVersion" | "roleName"> & {
  importedJson?: string | null;
  webJson?: string | null;
  webMode?: HistoryAttempt["webMode"] | null;
  webOmitted?: number | null;
  filesJson?: string | null;
  roleRef?: string | null;
  roleVersion?: number | null;
  roleName?: string | null;
}): HistoryAttempt {
  const imported = importedDisplay(importedJson);
  return { ...row, model: imported ? null : JSON.parse(model) as HistoryAttempt["model"],
    persona: imported ? null : row.persona,
    thinkingSelection: imported ? null : JSON.parse(thinkingSelection) as HistoryAttempt["thinkingSelection"],
    ...(imported ? { imported } : {}),
    ...(roleRef && roleVersion && roleName ? { roleRef, roleVersion, roleName } : {}),
    ...(webJson ? { web: JSON.parse(webJson) as HistoryAttempt["web"] } : {}),
    ...(filesJson && filesJson !== "[]" ? { files: JSON.parse(filesJson) as HistoryAttempt["files"] } : {}),
    ...(webMode ? { webMode } : {}), ...(webOmitted === 1 ? { webContextOmitted: true } : {}) };
}

export function encodeCursor(...fields: (string | number)[]) {
  return base64Url(new TextEncoder().encode(JSON.stringify(fields)));
}

export function decodeCursor(cursor: string | null, ...scope: string[]): unknown[] | null {
  if (cursor === null) return null;
  try {
    if (!/^[A-Za-z0-9_-]{1,1800}$/.test(cursor)) throw new Error();
    const bytes = Uint8Array.from(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
    const parts: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    if (!Array.isArray(parts) || !scope.every((field, index) => parts[index] === field)) throw new Error();
    return parts.slice(scope.length);
  } catch {
    throw new HistoryError("INVALID_REQUEST", 400);
  }
}

const statusFilter: Record<HistoryView, string> = {
  recent: "c.deleted_at IS NULL AND c.archived_at IS NULL",
  archived: "c.deleted_at IS NULL AND c.archived_at IS NOT NULL",
  deleted: "c.deleted_at IS NOT NULL",
};

async function temporaryHistoryFilter(db: D1Database) {
  return await hasTemporaryAttachmentScopes(db)
    ? " AND NOT EXISTS (SELECT 1 FROM ds_temporary_attachment_scopes s WHERE s.conversation_id=c.id)" : "";
}

export async function listConversations(db: D1Database, actor: EligibilityActor, view: HistoryView, cursor: string | null) {
  const order = view === "deleted" ? "c.deleted_at" : "c.updated_at";
  const decoded = decodeCursor(cursor, "list", view);
  if (decoded && (decoded.length !== 3 || (decoded[0] !== 0 && decoded[0] !== 1)
    || typeof decoded[1] !== "string" || decoded[1].length > 80 || !isId(decoded[2]))) {
    throw new HistoryError("INVALID_REQUEST", 400);
  }
  const withPin = view !== "deleted";
  const seek = !decoded ? "" : withPin ? "AND (c.pinned,c.updated_at,c.id)<(?5,?6,?7)"
    : "AND (c.deleted_at,c.id)<(?6,?7) AND ?5=0";
  const permanent = await temporaryHistoryFilter(db);
  const { results } = await query(db, actor, "SELECT " + conversationFields + " FROM conversations c WHERE " +
    owner + " AND " + statusFilter[view] + permanent + " " + seek +
    " ORDER BY " + (withPin ? "c.pinned DESC," : "") + order + " DESC,c.id DESC LIMIT ?4",
    pageSize + 1, ...(decoded ? [withPin ? Number(decoded[0]) : 0, String(decoded[1]), String(decoded[2])] : []))
    .all<ConversationRow>();
  const page = results.slice(0, pageSize);
  const last = page.at(-1);
  return {
    items: page.map(viewConversation), recoveryDays: HISTORY_RECOVERY_DAYS,
    nextCursor: results.length > pageSize && last
      ? encodeCursor("list", view, last.pinned, (withPin ? last.updatedAt : last.deletedAt) ?? "", last.id) : null,
  };
}

export async function searchConversations(
  db: D1Database, actor: EligibilityActor, view: Exclude<HistoryView, "deleted">, term: string, cursor: string | null,
) {
  const decoded = decodeCursor(cursor, "search", view, term);
  if (decoded && (decoded.length !== 2 || !isId(decoded[0]) || (decoded[1] !== "" && !isId(decoded[1])))) {
    throw new HistoryError("INVALID_REQUEST", 400);
  }
  // Seek separately within the current conversation and across later IDs so
  // older messages in a long conversation do not count toward each page's read.
  const permanent = await temporaryHistoryFilter(db);
  const { results } = await query(db, actor, "WITH remaining_messages AS MATERIALIZED (" +
    "SELECT c.id AS cid,m.id AS mid FROM conversations c JOIN chat_messages m " +
    "ON m.conversation_id=c.id AND m.role='user' WHERE " + owner + " AND " + statusFilter[view] + permanent +
    " AND c.id=?4 AND m.id>?5 ORDER BY m.id LIMIT ?6), following_conversations AS MATERIALIZED (" +
    "SELECT c.id AS cid, m.id AS mid FROM conversations c LEFT JOIN chat_messages m " +
    "ON m.conversation_id=c.id AND m.role='user' WHERE " + owner + " AND " + statusFilter[view] + permanent +
    " AND c.id>?4 ORDER BY c.id,m.id LIMIT max(0,?6-(SELECT count(*) FROM remaining_messages))), " +
    "candidate AS MATERIALIZED (SELECT * FROM remaining_messages UNION ALL SELECT * FROM following_conversations), " +
    "matches AS MATERIALIZED (SELECT candidate.*, instr(lower(m.content),lower(?7)) AS hit, " +
    "CASE WHEN instr(lower(c.title),lower(?7))>0 AND (mid IS NULL OR mid=(" +
    "SELECT id FROM chat_messages mm WHERE mm.conversation_id=c.id AND mm.role='user' ORDER BY id LIMIT 1)) " +
    "THEN 1 ELSE 0 END AS titleHit FROM candidate JOIN conversations c ON c.id=cid " +
    "LEFT JOIN chat_messages m ON m.id=mid) " +
    "SELECT " + conversationFields + ", mid, hit, titleHit, " +
    "CASE WHEN hit>0 THEN substr(m.content,max(1,hit-32),100) END AS excerpt, " +
    "(SELECT bm.branch_id FROM chat_history_branch_messages bm WHERE hit>0 AND bm.conversation_id=cid " +
    "AND bm.message_id=mid ORDER BY (bm.branch_id=c.active_branch_id) DESC,bm.branch_id LIMIT 1) AS branchId " +
    "FROM matches JOIN conversations c ON c.id=cid LEFT JOIN chat_messages m ON m.id=mid ORDER BY cid,mid",
    decoded ? String(decoded[0]) : "", decoded ? String(decoded[1]) : "", searchScan + 1, term)
    .all<ConversationRow & { mid: string | null; hit: number | null; titleHit: number; excerpt: string | null; branchId: string | null }>();
  const items: (HistoryConversation & { messageId?: string; branchId?: string; excerpt?: string })[] = [];
  let boundary = 0;
  for (const { mid, hit, titleHit, excerpt, branchId, ...conversation } of results.slice(0, searchScan)) {
    boundary++;
    if (titleHit || (hit && mid && branchId)) {
      items.push({ ...viewConversation(conversation),
        ...(hit && mid && branchId ? { messageId: mid, branchId, excerpt: excerpt ?? undefined } : {}),
      });
    }
    if (items.length === pageSize) break;
  }
  const last = results[boundary - 1];
  return { items, recoveryDays: HISTORY_RECOVERY_DAYS,
    nextCursor: last && results.length > boundary ? encodeCursor("search", view, term, last.id, last.mid ?? "") : null };
}

export async function readConversation(db: D1Database, actor: EligibilityActor, id: string, includeDeleted = false) {
  const row = await query(db, actor, "SELECT " + conversationFields + " FROM conversations c WHERE " +
    owner + " AND c.id=?4" + (includeDeleted ? "" : " AND c.deleted_at IS NULL"), id).first<ConversationRow>();
  if (!row) throw new HistoryError("HISTORY_NOT_FOUND", 404);
  const conversation = viewConversation(row);
  if (await hasImportedHistory(db)) {
    const source = await query(db, actor, "SELECT s.source_session_id AS sessionId FROM ds_deepseek_source_sessions s " +
      "JOIN conversations c ON c.id=s.conversation_id WHERE " + owner + " AND c.id=?4", id).first<string>("sessionId");
    if (source) conversation.imported = { source: "deepseek", sessionId: source };
  }
  if (conversation.roleRef && uuidPattern.test(conversation.roleRef)) {
    const role = await hasRoleSchema(db) ? await query(db, actor, `SELECT
      json_extract(r.settings_json,'$.name') AS name,r.status,r.version,
      CASE WHEN r.status='active' THEN json_extract(r.settings_json,'$.greeting') END AS greeting
      FROM conversations c JOIN ds_roles r ON r.id=c.role_ref AND r.user_id=c.user_id
      WHERE ${owner} AND c.id=?4 AND c.role_ref=?5`, id, conversation.roleRef).first<HistoryRole>() : null;
    conversation.role = role ?? { name: "自定义角色", status: "unavailable", version: null, greeting: null };
  }
  return conversation;
}

export async function createConversation(db: D1Database, actor: EligibilityActor, id: string, selected?: string) {
  const role = selected ?? await readDefaultRole(db, actor.userId) ?? "general";
  const custom = uuidPattern.test(role);
  const roleSchema = !custom || await hasRoleSchema(db);
  const stamp = nowIso();
  const owned = "id=?4 AND user_id=?3 AND " + activeDsActor + " AND " + unlocked;
  await db.batch([
    query(db, actor, "INSERT INTO conversations(id,user_id,title,role_key,role_ref,created_at,updated_at) " +
      "SELECT ?4,?3,'新对话',?5,?6,?7,?7 WHERE " + activeDsActor + " AND " + unlocked +
      " AND NOT EXISTS (SELECT 1 FROM chat_history_invalidations WHERE conversation_id=?4 AND kind='purge')" +
      (custom ? roleSchema
        ? " AND EXISTS (SELECT 1 FROM ds_roles WHERE id=?6 AND user_id=?3 AND status='active')"
        : " AND 0" : "") + " ON CONFLICT(id) DO NOTHING", id, isBuiltinRoleRef(role) ? role : "general", role, stamp),
    query(db, actor, "INSERT INTO chat_history_branches(id,conversation_id,created_at) " +
      "SELECT id,id,created_at FROM conversations WHERE " + owned + " AND active_branch_id IS NULL " +
      "AND deleted_at IS NULL", id),
    query(db, actor, "UPDATE conversations SET active_branch_id=id WHERE " + owned +
      " AND active_branch_id IS NULL AND deleted_at IS NULL", id),
  ]);
  const conversation = await readConversation(db, actor, id).catch((error: unknown) => {
    if (custom && error instanceof HistoryError && error.code === "HISTORY_NOT_FOUND") {
      throw new HistoryError("ROLE_UNAVAILABLE", 409);
    }
    throw error;
  });
  // A retry with the same ID retains the original binding even if another device changed the default.
  if (selected && (conversation.roleRef ?? conversation.roleKey) !== selected) {
    throw new HistoryError("HISTORY_REVISION_CONFLICT", 409);
  }
  return conversation;
}

type Mutation =
  | { action: "rename"; title: string }
  | { action: "selectBranch"; branchId: string }
  | { action: "pin" | "unpin" | "archive" | "unarchive" | "delete" | "restore" | "purge" };

const legalHold = "NOT EXISTS (SELECT 1 FROM ds_account_merge_history h JOIN ds_account_merges j ON j.id=h.merge_id " +
  "WHERE h.source_user_id=c.user_id AND h.conversation_id=c.id AND h.payload IS NOT NULL AND j.state='COMMITTED')";

const purgeEligible = owner + " AND c.id=?4 AND c.revision=?5 AND c.deleted_at IS NOT NULL AND " + legalHold
  + " AND NOT " + liveGeneration;

const liveExternalFiles = (now: string) => `EXISTS (
  SELECT 1 FROM chat_history_files f WHERE f.conversation_id=c.id AND (f.expiry_unverified=1 OR f.expires_at>${now})
    AND f.state IN ('processing','ready','unknown','delete_pending')
)`;

function purgeConversation(prepare: (sql: string) => D1PreparedStatement, eligibility: string) {
  const conversations = "SELECT c.id FROM conversations c WHERE " + eligibility;
  return [
    prepare("INSERT INTO chat_history_invalidations(user_id,conversation_id,kind,created_at) " +
      "SELECT c.user_id,c.id,'purge',strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM conversations c WHERE " + eligibility),
    prepare("DELETE FROM chat_history_branches WHERE conversation_id IN (" + conversations + ")"),
    prepare("DELETE FROM chat_messages WHERE conversation_id IN (" + conversations + ")"),
    prepare("DELETE FROM memory_entries WHERE (user_id,conversation_id) IN (" +
      "SELECT c.user_id,c.id FROM conversations c WHERE " + eligibility + ")"),
    prepare("DELETE FROM conversations AS c WHERE " + eligibility + " RETURNING id"),
  ];
}

export async function purgeExpiredConversations(db: D1Database) {
  const cutoff = recoveryCutoff();
  const now = unixTime();
  const eligible = `c.deleted_at IS NOT NULL AND c.deleted_at<=?1 AND julianday(c.deleted_at) IS NOT NULL
    AND ${legalHold} AND NOT ${generationInProgress("?2")} AND NOT ${liveExternalFiles("?2")}
    AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks lock WHERE lock.user_id=c.user_id)
    AND NOT EXISTS(SELECT 1 FROM ds_temporary_attachment_scopes t WHERE t.conversation_id=c.id)`;
  const { results } = await db.prepare(`SELECT c.id,c.revision FROM conversations c WHERE ${eligible}
    ORDER BY c.deleted_at,c.id LIMIT 8`).bind(cutoff, now).all<{ id: string; revision: number }>();
  const outcomes = await Promise.allSettled(results.map(({ id, revision }) =>
    db.batch(purgeConversation(sql => db.prepare(sql).bind(cutoff, now, id, revision),
      eligible + " AND c.id=?3 AND c.revision=?4"))));
  if (outcomes.some(outcome => outcome.status === "rejected")) throw new Error("Expired chat purge incomplete");
}

export async function beginFilePurge(db: D1Database, actor: EligibilityActor, id: string, revision: number) {
  if (!await hasFileHistory(db)) return false;
  const [_, intent] = await db.batch([
    query(db, actor, `INSERT INTO chat_history_file_purge_intents(conversation_id,revision)
      SELECT c.id,c.revision FROM conversations c WHERE ${purgeEligible} AND ${liveExternalFiles("?2")}
      ON CONFLICT(conversation_id) DO NOTHING`, id, revision),
    query(db, actor, `SELECT 1 FROM conversations c JOIN chat_history_file_purge_intents p
      ON p.conversation_id=c.id AND p.revision=c.revision WHERE ${purgeEligible}`, id, revision),
  ]);
  return intent.results.length === 1;
}

export async function mutateConversation(
  db: D1Database, actor: EligibilityActor, id: string, revision: number, mutation: Mutation,
) {
  const guard = owner + " AND c.id=?4 AND c.revision=?5";
  const stamp = nowIso();
  const { action } = mutation;
  if (action === "purge") {
    const result = await db.batch(purgeConversation(sql => query(db, actor, sql, id, revision), purgeEligible));
    if (result.at(-1)?.results.length === 1) return null;
  } else {
    const value = action === "rename" ? mutation.title : action === "selectBranch" ? mutation.branchId
      : action === "restore" ? recoveryCutoff() : stamp;
    const conditions = (action === "restore" ? "c.deleted_at IS NOT NULL AND c.deleted_at>?6" : "c.deleted_at IS NULL") +
      (action === "archive" || action === "delete" ? " AND NOT " + liveGeneration : "") +
      (action === "selectBranch" ? " AND EXISTS (SELECT 1 FROM chat_history_branches b WHERE b.id=?6 AND b.conversation_id=c.id)" : "");
    const assignment = {
      rename: "title=?6,title_custom=1",
      selectBranch: "active_branch_id=?6",
      pin: "pinned=1",
      unpin: "pinned=0",
      archive: "archived_at=coalesce(c.archived_at,?6)",
      unarchive: "archived_at=NULL",
      delete: "deleted_at=?6",
      restore: "deleted_at=NULL",
    }[action];
    const change = query(db, actor, "UPDATE conversations AS c SET " + assignment + ", revision=revision+1 WHERE " +
      guard + " AND " + conditions, id, revision,
      ...(["rename", "selectBranch", "archive", "delete", "restore"].includes(action) ? [value] : []));
    const statements = action === "delete" || action === "restore" ? [
      query(db, actor, "INSERT INTO chat_history_invalidations(user_id,conversation_id,kind,created_at) " +
        "SELECT ?3,?4,?7,?8 FROM conversations c WHERE " + guard + " AND " + conditions +
        " AND ?6 IS NOT NULL", id, revision, value, action, stamp), change,
    ] : [change];
    const result = await db.batch(statements);
    // A successful single-row delete can also remove private replay rows via its trigger.
    if ((result.at(-1)?.meta.changes ?? 0) > 0) return readConversation(db, actor, id, true);
  }

  const current = await readConversation(db, actor, id, true);
  if (current.revision !== revision) throw new HistoryError("HISTORY_REVISION_CONFLICT", 409);
  if (mutation.action === "restore" && current.deletedAt && current.deletedAt <= recoveryCutoff()) {
    throw new HistoryError("HISTORY_RECOVERY_EXPIRED", 409);
  }
  if (action === "selectBranch" || (current.deletedAt && action !== "restore" && action !== "purge")) {
    throw new HistoryError("HISTORY_NOT_FOUND", 404);
  }
  throw new HistoryError("HISTORY_LOCKED", 409);
}

function positionCursor(value: string | null, ...scope: string[]) {
  const decoded = decodeCursor(value, ...scope);
  if (decoded && (decoded.length !== 1 || !Number.isSafeInteger(decoded[0]) || Number(decoded[0]) < 1)) {
    throw new HistoryError("INVALID_REQUEST", 400);
  }
  return decoded ? Number(decoded[0]) : null;
}

type MessageRow = Omit<HistoryMessage, "attempts" | "attemptCursor" | "imported"> & {
  position: number; importedJson?: string | null;
};

export async function readAttempts(db: D1Database, actor: EligibilityActor, id: string, branch: string,
  message: string, cursor: string | null, tools?: Awaited<ReturnType<typeof attemptTools>>,
  targetAttempt: string | null = null, includeReferences = false) {
  const scope = ["attempt", id, branch, message];
  const before = positionCursor(cursor, ...scope);
  const flags = tools ?? await attemptTools(db);
  const web = flags.web;
  const sql = "SELECT " + attemptFields + (web ? webEvidenceField : "")
    + (flags.files ? ", " + fileEvidenceJson + " AS filesJson" : "")
    + (flags.roles ? roleEvidenceFields : "")
    + (flags.imported ? importedField : "")
    + ", ba.position FROM conversations c " +
    "JOIN chat_history_branches b ON b.conversation_id=c.id JOIN chat_history_branch_attempts ba ON ba.branch_id=b.id " +
    "JOIN chat_history_attempts a ON a.id=ba.attempt_id AND a.conversation_id=c.id"
    + (web ? webEvidenceJoin : "") + (flags.imported ? importedAttemptJoin : "") + " WHERE " + owner +
    " AND c.deleted_at IS NULL AND c.id=?4 AND b.id=?5 AND ba.message_id=?6";
  type StoredAttempt = AttemptRow & { webJson?: string | null; webOmitted?: number | null; filesJson?: string | null };
  const { results } = await query(db, actor, sql + " AND ba.position<?7 ORDER BY ba.position DESC LIMIT ?8",
    id, branch, message, before ?? Number.MAX_SAFE_INTEGER, attemptPageSize + 1).all<StoredAttempt>();
  const page = results.slice(0, attemptPageSize);
  const boundary = page.at(-1)?.position;
  if (targetAttempt && !page.some(entry => entry.id === targetAttempt)) {
    const anchored = await query(db, actor, sql + " AND ba.attempt_id=?7", id, branch, message, targetAttempt).first<StoredAttempt>();
    if (!anchored) throw new HistoryError("HISTORY_NOT_FOUND", 404);
    page.push(anchored);
  }
  const references = includeReferences ? await readAttemptReferences(db, actor, page.map(entry => entry.id)) : undefined;
  return {
    attempts: page.map(({ position: _position, ...row }) => {
      const links = references?.get(row.id);
      return { ...viewAttempt(row), ...(links?.length ? { historyReferences: links } : {}) };
    }),
    nextCursor: results.length > attemptPageSize && boundary ? encodeCursor(...scope, boundary) : null,
  };
}

export async function attemptTools(db: D1Database) {
  const [web, files, roles, imported] = await Promise.all([hasWebHistory(db), hasFileHistory(db), hasRoleSchema(db), hasImportedHistory(db)]);
  return { web, files, roles, imported };
}

export async function readDetail(db: D1Database, actor: EligibilityActor, id: string, requestedBranch: string | null,
  cursor: string | null, newer: string | null, around: string | null, targetAttempt: string | null = null, includeReferences = false) {
  const conversation = await readConversation(db, actor, id);
  const branch = requestedBranch ?? conversation.activeBranchId;
  const scope = ["message", id, branch];
  const before = positionCursor(cursor, ...scope, "older");
  const after = positionCursor(newer, ...scope, "newer");
  const membership = "FROM conversations c JOIN chat_history_branch_messages bm ON bm.conversation_id=c.id " +
    "WHERE " + owner + " AND c.deleted_at IS NULL AND c.id=?4 AND bm.branch_id=?5";
  const anchor = around ? await query(db, actor, "SELECT bm.position " + membership + " AND bm.message_id=?6",
    id, branch, around).first<number>("position") : null;
  if (around && anchor === null) throw new HistoryError("HISTORY_NOT_FOUND", 404);
  const ascending = after !== null || anchor !== null;
  const start = after ?? (anchor === null ? (before ?? Number.MAX_SAFE_INTEGER) : Math.max(0, anchor - 6));
  const tools = await attemptTools(db);
  const [branchResult, messagesResult] = await db.batch<HistoryBranch | MessageRow>([
    query(db, actor, "SELECT b.id,b.parent_branch_id AS parentBranchId,b.fork_message_id AS forkMessageId," +
      "b.created_at AS createdAt FROM conversations c JOIN chat_history_branches b ON b.conversation_id=c.id WHERE " +
      owner + " AND c.deleted_at IS NULL AND c.id=?4 ORDER BY (b.parent_branch_id IS NOT NULL),b.created_at,b.id", id),
    query(db, actor, "SELECT m.id,m.role,m.content,m.created_at AS createdAt,bm.position" + (tools.imported ? importedField : "") +
      " FROM conversations c " +
      "JOIN chat_history_branch_messages bm ON bm.conversation_id=c.id JOIN chat_messages m ON m.id=bm.message_id " +
      "AND m.conversation_id=c.id" + (tools.imported ? importedMessageJoin : "") +
      " WHERE " + owner + " AND c.deleted_at IS NULL AND c.id=?4 AND bm.branch_id=?5 " +
      "AND bm.position " + (ascending ? "> ?6 ORDER BY bm.position" : "< ?6 ORDER BY bm.position DESC") +
      " LIMIT ?7", id, branch, start, messagePageSize + 1),
  ]);
  const branches = branchResult.results as HistoryBranch[];
  if (!branches.some((entry) => entry.id === branch)) throw new HistoryError("HISTORY_NOT_FOUND", 404);
  const rows = messagesResult.results as MessageRow[];
  const page = rows.slice(0, messagePageSize);
  if (!ascending) page.reverse();
  if (targetAttempt && !page.some(message => message.id === around && message.role === "user")) {
    throw new HistoryError("HISTORY_NOT_FOUND", 404);
  }
  const attempts = await Promise.all(page.map((message) => message.role === "user"
    ? readAttempts(db, actor, id, branch, message.id, null, tools, message.id === around ? targetAttempt : null) : null));
  const references = includeReferences ? await readAttemptReferences(db, actor,
    attempts.flatMap(entry => entry?.attempts.map(attempt => attempt.id) ?? [])) : undefined;
  const messages = page.map(({ position: _position, importedJson, ...message }, index): HistoryMessage => {
    const imported = importedDisplay(importedJson);
    const generations = attempts[index]?.attempts.reverse().map(attempt => {
      const links = references?.get(attempt.id);
      return links?.length ? { ...attempt, historyReferences: links } : attempt;
    });
    return { ...message, ...(imported ? { imported } : {}),
      attempts: generations ?? [], attemptCursor: attempts[index]?.nextCursor ?? null };
  });
  const first = page.at(0);
  const last = page.at(-1);
  return {
    conversation, branches, branchId: branch, messages,
    nextCursor: first && first.position > 1 ? encodeCursor(...scope, "older", first.position) : null,
    newerCursor: last && (ascending ? rows.length > messagePageSize : before !== null)
      ? encodeCursor(...scope, "newer", last.position) : null,
  };
}
