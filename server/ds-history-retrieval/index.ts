import {
  extractShortHistoryTerms, matchingHistoryTerm, normalizeHistoryDate, normalizeHistoryText, parseHistorySearchQuery,
  type HistorySearchQuery,
} from "./lexical";
import type { EligibilityActor } from "../ds-eligibility/store";
import { query } from "../ds-history/store";
import { retrievalActor } from "./settings";

export { matchingHistoryTerm, normalizeHistoryDate, normalizeHistoryText, parseHistorySearchQuery, type HistorySearchQuery } from "./lexical";

const kinds = ["title", "message", "attempt", "profile", "role", "conversation", "summary"] as const;
export type HistoryIndexKind = typeof kinds[number];

export type HistoryIndexCandidate = {
  kind: HistoryIndexKind;
  sourceId: string;
  conversationId: string | null;
  roleRef: string | null;
  branchId: string | null;
  messageId: string | null;
  attemptId: string | null;
  revision: number | null;
  timestamp: string;
  fragmentOffset: number;
  normalizedFragment: string;
  lexicalRank: number;
};

export type HistoryIndexScope = {
  conversationId?: string;
  roleRef?: string;
  branchId?: string;
  before?: string;
  archived?: "include" | "exclude" | "only";
  kinds?: readonly HistoryIndexKind[];
  limit?: number;
};

export type HistoryIndexProgress = {
  complete: boolean;
  stage: number;
  batches: number;
  queued: number;
  indexed: number;
  dirtyPending: boolean;
  rowsRead: number;
  rowsWritten: number;
};

type Binding = string | number | null;
type Backfill = {
  runId: string;
  stage: number;
  conversationCursor: string;
  sourceCursor: string;
  revision: number;
  batches: number;
  queued: number;
};
type SourceKey = { sourceRowid: number; sourceId: string };
type Dirty = {
  kind: HistoryIndexKind;
  sourceRowid: number;
  conversationId: string | null;
  nonce: string;
  offset: number;
};
type Source = Omit<HistoryIndexCandidate, "kind" | "fragmentOffset" | "normalizedFragment" | "lexicalRank"> & {
  fragment: string;
  more: number;
};
type Measured = Pick<HistoryIndexProgress, "rowsRead" | "rowsWritten">;

const batchSize = 8;
const fragmentStride = 2048;
export const historyIndexFragmentLength = fragmentStride + 176;
const doneStage = 7;
const encoder = new TextEncoder();
const sourceOwner = "c.user_id=?2 AND c.deleted_at IS NULL";
const effectiveRole = "coalesce(c.role_ref,c.role_key)";
const isEligibleImportedMessage = "NOT EXISTS (SELECT 1 FROM ds_deepseek_source_messages x"
  + " WHERE x.native_message_id=m.id AND x.native_attempt_id IS NULL AND x.context_eligible=0)";
const isEligibleImportedAttempt = "NOT EXISTS (SELECT 1 FROM ds_deepseek_source_messages x"
  + " WHERE x.native_attempt_id=a.id AND x.context_eligible=0)";
const activeOwner = "EXISTS (SELECT 1 FROM users u WHERE u.id=?1 AND u.status<>'suspended')"
  + " AND NOT EXISTS (SELECT 1 FROM ds_admin_deletions x WHERE x.user_id=?1 AND x.restored_at IS NULL)"
  + " AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks l JOIN ds_account_merges j ON j.id=l.merge_id"
  + " WHERE l.user_id=?1 AND (j.state<>'COMMITTED' OR j.keep_user_id<>?1))";

const sourceQueries: Record<HistoryIndexKind, string> = {
  title: "SELECT c.id,c.id," + effectiveRole + ",NULL,NULL,NULL,c.revision,c.created_at,c.title"
    + " FROM conversations c WHERE c.rowid=?1 AND " + sourceOwner,
  message: "SELECT m.id,c.id," + effectiveRole + ",NULL,m.id,NULL,c.revision,m.created_at,m.content"
    + " FROM chat_messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.rowid=?1 AND "
    + sourceOwner + " AND " + isEligibleImportedMessage,
  attempt: "SELECT a.id,c.id," + effectiveRole + ",a.branch_id,a.message_id,a.id,c.revision,a.created_at,a.answer"
    + " FROM chat_history_attempts a JOIN conversations c ON c.id=a.conversation_id WHERE a.rowid=?1 AND " + sourceOwner
    + " AND a.state IN ('done','length') AND length(trim(a.answer))>0 AND " + isEligibleImportedAttempt,
  profile: "SELECT m.id,m.source_conversation_id,m.role_ref,NULL,m.source_message_id,NULL,m.revision,m.created_at,m.content"
    + " FROM ds_profile_memories m WHERE m.rowid=?1 AND m.user_id=?2"
    + " AND m.deleted_at IS NULL AND m.authorized=1 AND m.user_confirmed=1",
  role: "SELECT m.id,m.source_conversation_id,m.role_ref,m.source_branch_id,m.source_message_id,NULL,m.revision,"
    + " coalesce(m.event_at,m.created_at),m.content FROM ds_role_memories m WHERE m.rowid=?1 AND m.user_id=?2"
    + " AND m.deleted_at IS NULL AND m.authorized=1 AND m.user_confirmed=1"
    + " AND (m.custom_role_id IS NULL OR EXISTS (SELECT 1 FROM ds_roles r"
    + " WHERE r.id=m.custom_role_id AND r.user_id=m.user_id AND r.status IN ('active','archived')))",
  conversation: "SELECT m.id,c.id," + effectiveRole + ",m.branch_id,m.source_message_id,m.source_attempt_id,m.revision,"
    + " coalesce(m.event_at,m.created_at),m.content FROM ds_conversation_memories m"
    + " JOIN conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id WHERE m.rowid=?1 AND " + sourceOwner
    + " AND m.deleted_at IS NULL AND m.authorized=1 AND m.user_confirmed=1",
  summary: "SELECT s.branch_id,c.id," + effectiveRole + ",s.branch_id,NULL,NULL,s.revision,s.updated_at,s.content"
    + " FROM ds_conversation_memory_summaries s JOIN conversations c ON c.id=s.conversation_id AND c.user_id=s.user_id"
    + " WHERE s.rowid=?1 AND " + sourceOwner
    + " AND NOT EXISTS (SELECT 1 FROM ds_conversation_memory_summaries latest WHERE latest.conversation_id=s.conversation_id"
    + " AND latest.branch_id=s.branch_id AND latest.revision>s.revision)",
};

const ownerScan: Partial<Record<HistoryIndexKind, string>> = {
  profile: "SELECT rowid AS sourceRowid,id AS sourceId FROM ds_profile_memories WHERE user_id=?1 AND id>?2 ORDER BY id LIMIT ?3",
  role: "SELECT rowid AS sourceRowid,id AS sourceId FROM ds_role_memories WHERE user_id=?1 AND id>?2 ORDER BY id LIMIT ?3",
};
const conversationScan: Partial<Record<HistoryIndexKind, string>> = {
  message: "SELECT rowid AS sourceRowid,id AS sourceId FROM chat_messages WHERE conversation_id=?1 AND id>?2 ORDER BY id LIMIT ?3",
  attempt: "SELECT rowid AS sourceRowid,id AS sourceId FROM chat_history_attempts WHERE conversation_id=?1 AND id>?2 ORDER BY id LIMIT ?3",
  conversation: "SELECT rowid AS sourceRowid,id AS sourceId FROM ds_conversation_memories WHERE conversation_id=?1 AND id>?2 ORDER BY id LIMIT ?3",
  summary: "SELECT s.rowid AS sourceRowid,s.branch_id AS sourceId FROM ds_conversation_memory_summaries s"
    + " WHERE s.conversation_id=?1 AND s.branch_id>?2 AND s.revision=(SELECT max(latest.revision)"
    + " FROM ds_conversation_memory_summaries latest WHERE latest.conversation_id=s.conversation_id AND latest.branch_id=s.branch_id)"
    + " ORDER BY s.branch_id,s.revision DESC LIMIT ?3",
};
const backfillFields = "run_id AS runId,stage,conversation_cursor AS conversationCursor,source_cursor AS sourceCursor,revision,batches,queued";

function boundedInteger(value: number | undefined, fallback: number, maximum: number) {
  return typeof value === "number" && Number.isSafeInteger(value) ? Math.max(1, Math.min(maximum, value)) : fallback;
}

function measure(measured: Measured, result: D1Result<unknown>) {
  measured.rowsRead += result.meta.rows_read ?? 0;
  measured.rowsWritten += result.meta.rows_written ?? 0;
}

async function getRows<T>(measured: Measured, statement: D1PreparedStatement): Promise<T[]> {
  const result = await statement.all<T>();
  measure(measured, result);
  return result.results;
}

function scopeToken(type: "owner" | "conversation", value: string) {
  const bytes = encoder.encode(value);
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return (type === "owner" ? "u" : "c") + hex;
}

function dateScopeToken(date: string) {
  return "date" + date.replaceAll("-", "");
}

export async function hasHistoryIndexSchema(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_history_index_backfill'").first());
}

async function currentBackfill(db: D1Database, userId: string, measured: Measured) {
  const [state] = await getRows<Backfill>(measured, db.prepare("SELECT " + backfillFields
    + " FROM ds_history_index_backfill WHERE user_id=?1 AND " + activeOwner).bind(userId));
  return state;
}

async function listConversationKeys(db: D1Database, userId: string, cursor: string, limit: number, measured: Measured) {
  return getRows<SourceKey>(measured, db.prepare("SELECT rowid AS sourceRowid,id AS sourceId"
    + " FROM conversations WHERE user_id=?1 AND id>?2 AND deleted_at IS NULL ORDER BY id LIMIT ?3")
    .bind(userId, cursor, limit));
}

async function scanBackfill(db: D1Database, userId: string, state: Backfill, measured: Measured) {
  let { stage, sourceCursor, conversationCursor } = state;
  const documents: Array<SourceKey & { conversationId: string | null }> = [];
  let kind: HistoryIndexKind;

  if (stage < 2) {
    kind = stage === 0 ? "profile" : "role";
    const rows = await getRows<SourceKey>(measured, db.prepare(ownerScan[kind]!).bind(userId, sourceCursor, batchSize));
    documents.push(...rows.map(row => ({ ...row, conversationId: null })));
    if (documents.length < batchSize) {
      stage++;
      sourceCursor = "";
    } else {
      sourceCursor = documents[documents.length - 1].sourceId;
    }
  } else if (stage === 2) {
    kind = "title";
    const rows = await listConversationKeys(db, userId, conversationCursor, batchSize, measured);
    documents.push(...rows.map(row => ({ ...row, conversationId: row.sourceId })));
    if (documents.length < batchSize) {
      stage++;
      conversationCursor = "";
    } else {
      conversationCursor = documents[documents.length - 1].sourceId;
    }
  } else {
    kind = stage === 3 ? "message" : stage === 4 ? "attempt" : stage === 5 ? "conversation" : "summary";
    const statement = (id: string, last: string, limit: number) => db.prepare(conversationScan[kind]!).bind(id, last, limit);
    if (sourceCursor) {
      const rows = await getRows<SourceKey>(measured, statement(conversationCursor, sourceCursor, batchSize));
      documents.push(...rows.map(row => ({ ...row, conversationId: conversationCursor })));
    }
    if (documents.length === batchSize) {
      sourceCursor = documents[documents.length - 1].sourceId;
    } else {
      // Bound both the owner-conversation traversal and the seek into each source table.
      // Each result is ordered in its own covering index before the owner cursor advances.
      const conversationPageLimit = stage === 3 ? batchSize : 16;
      const conversations = await listConversationKeys(db, userId, conversationCursor, conversationPageLimit, measured);
      sourceCursor = "";
      if (conversations.length > 0) {
        const lookups = await db.batch<SourceKey>(conversations.map(row => statement(row.sourceId, "", batchSize - documents.length)));
        for (const result of lookups) measure(measured, result);
        for (const [index, conversation] of conversations.entries()) {
          conversationCursor = conversation.sourceId;
          const hits = lookups[index].results.slice(0, batchSize - documents.length);
          documents.push(...hits.map(row => ({ ...row, conversationId: conversationCursor })));
          if (documents.length === batchSize) {
            sourceCursor = documents[documents.length - 1].sourceId;
            break;
          }
        }
      }
      if (documents.length < batchSize && conversations.length < conversationPageLimit) {
        stage++;
        conversationCursor = "";
      }
    }
  }
  const statements = documents.map(document => db.prepare("INSERT OR IGNORE INTO ds_history_index_dirty"
    + " (kind,source_rowid,user_id,conversation_id,priority) SELECT ?2,?3,?1,?4,1 WHERE " + activeOwner
    + " AND EXISTS (SELECT 1 FROM ds_history_index_backfill WHERE user_id=?1 AND revision=?5 AND run_id=?6)")
    .bind(userId, kind, document.sourceRowid, document.conversationId, state.revision, state.runId));
  statements.push(db.prepare("UPDATE ds_history_index_backfill SET stage=?2,conversation_cursor=?3,source_cursor=?4,"
    + " revision=revision+1,batches=batches+1,queued=queued+?5 WHERE user_id=?1 AND revision=?6 AND run_id=?7 AND " + activeOwner)
    .bind(userId, stage, conversationCursor, sourceCursor, documents.length, state.revision, state.runId));
  for (const result of await db.batch(statements)) measure(measured, result);
}

async function drainDirty(db: D1Database, userId: string, measured: Measured) {
  const documents = await getRows<Dirty>(measured, db.prepare("SELECT kind,source_rowid AS sourceRowid,"
    + " conversation_id AS conversationId,nonce,fragment_offset AS offset FROM ds_history_index_dirty"
    + " WHERE user_id=?1 AND " + activeOwner + " ORDER BY priority,fragment_offset,kind,source_rowid LIMIT ?2").bind(userId, batchSize));
  if (documents.length === 0) return { indexed: 0, processed: 0 };
  const snapshots = await db.batch<Source>(documents.map(({ kind, sourceRowid, offset }) => db.prepare(
    "WITH source(sourceId,conversationId,roleRef,branchId,messageId,attemptId,revision,timestamp,body) AS ("
    + sourceQueries[kind] + ") SELECT sourceId,conversationId,roleRef,branchId,messageId,attemptId,revision,timestamp,"
    + " substr(body,?3+1,?4) AS fragment,length(body)>?3+?4 AS more FROM source")
    .bind(sourceRowid, userId, offset, historyIndexFragmentLength)));
  const statements: D1PreparedStatement[] = [];
  const upserts: number[] = [];
  for (const [index, entry] of documents.entries()) {
    const snapshot = snapshots[index];
    measure(measured, snapshot);
    const source = snapshot.results[0];
    const fragment = source ? normalizeHistoryText(source.fragment) : "";
    const guard = "user_id=?1 AND kind=?2 AND source_rowid=?3 AND nonce=?4 AND fragment_offset=?5";
    const key = [userId, entry.kind, entry.sourceRowid, entry.nonce, entry.offset] as const;
    if (source && fragment) {
      upserts.push(statements.length);
      const scope = scopeToken("owner", userId) + (source.conversationId
        ? " " + scopeToken("conversation", source.conversationId) : "")
        + (entry.kind === "profile" || entry.kind === "role" ? " personal" : "")
        + " " + dateScopeToken(source.timestamp.slice(0, 10));
      statements.push(db.prepare("INSERT INTO ds_history_index_documents(user_id,kind,source_rowid,fragment_offset,"
        + " source_id,conversation_id,role_ref,branch_id,message_id,attempt_id,revision,source_time,search_scope,normalized_fragment,short_terms)"
        + " SELECT ?1,?2,?3,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16 WHERE " + activeOwner
        + " AND EXISTS (SELECT 1 FROM ds_history_index_dirty WHERE " + guard + ")"
        + " ON CONFLICT(kind,source_rowid,fragment_offset) DO UPDATE SET source_id=excluded.source_id,"
        + " conversation_id=excluded.conversation_id,role_ref=excluded.role_ref,branch_id=excluded.branch_id,"
        + " message_id=excluded.message_id,attempt_id=excluded.attempt_id,revision=excluded.revision,"
        + " source_time=excluded.source_time,search_scope=excluded.search_scope,normalized_fragment=excluded.normalized_fragment,"
        + " short_terms=excluded.short_terms WHERE source_id IS NOT excluded.source_id"
        + " OR conversation_id IS NOT excluded.conversation_id OR role_ref IS NOT excluded.role_ref"
        + " OR branch_id IS NOT excluded.branch_id OR message_id IS NOT excluded.message_id OR attempt_id IS NOT excluded.attempt_id"
        + " OR revision IS NOT excluded.revision OR source_time IS NOT excluded.source_time OR search_scope IS NOT excluded.search_scope"
        + " OR normalized_fragment IS NOT excluded.normalized_fragment OR short_terms IS NOT excluded.short_terms")
        .bind(...key, source.sourceId, source.conversationId, source.roleRef, source.branchId, source.messageId,
          source.attemptId, source.revision, source.timestamp, scope, fragment, extractShortHistoryTerms(fragment)));
    }
    statements.push(source?.more
      ? db.prepare("UPDATE ds_history_index_dirty SET fragment_offset=fragment_offset+?6 WHERE " + guard)
        .bind(...key, fragmentStride)
      : db.prepare("DELETE FROM ds_history_index_dirty WHERE " + guard).bind(...key));
  }
  const writes = await db.batch(statements);
  for (const result of writes) measure(measured, result);
  return { indexed: upserts.filter(index => (writes[index].meta.changes ?? 0) > 0).length, processed: documents.length };
}

export async function advanceHistoryIndex(
  db: D1Database, userId: string, options: { batches?: number; restart?: boolean } = {},
): Promise<HistoryIndexProgress> {
  const measured = { rowsRead: 0, rowsWritten: 0 };
  const state = await currentBackfill(db, userId, measured);
  if (!state) {
    measure(measured, await db.prepare("INSERT OR IGNORE INTO ds_history_index_backfill(user_id) SELECT ?1 WHERE "
      + activeOwner).bind(userId).run());
  } else if (options.restart && state.stage === doneStage) {
    measure(measured, await db.prepare("UPDATE ds_history_index_backfill SET stage=0,conversation_cursor='',source_cursor='',"
      + " run_id=lower(hex(randomblob(16))),revision=revision+1,batches=0,queued=0 WHERE user_id=?1 AND stage=?2 AND " + activeOwner)
      .bind(userId, doneStage).run());
  }
  let indexed = 0;
  for (let batch = 0; batch < boundedInteger(options.batches, 3, 16); batch++) {
    const current = await currentBackfill(db, userId, measured);
    if (!current) break;
    if (current.stage < doneStage) await scanBackfill(db, userId, current, measured);
    const result = await drainDirty(db, userId, measured);
    indexed += result.indexed;
    if (current.stage === doneStage && result.processed === 0) break;
  }
  const latest = await currentBackfill(db, userId, measured);
  const [dirty] = await getRows<{ pending: number }>(measured, db.prepare("SELECT EXISTS (SELECT 1 FROM ds_history_index_dirty"
    + " WHERE user_id=?1 AND " + activeOwner + ") AS pending").bind(userId));
  const dirtyPending = Boolean(dirty?.pending);
  return {
    stage: latest?.stage ?? 0,
    batches: latest?.batches ?? 0,
    queued: latest?.queued ?? 0,
    complete: latest?.stage === doneStage && !dirtyPending,
    indexed,
    dirtyPending,
    ...measured,
  };
}

export async function clearHistoryIndex(db: D1Database, actor: EligibilityActor) {
  // Mark the old coverage as handled so routine searches index new writes
  // without immediately resuming the scan of existing history.
  const writes = await db.batch([
    query(db, actor, "DELETE FROM ds_history_index_documents WHERE user_id=?3 AND " + retrievalActor),
    query(db, actor, "DELETE FROM ds_history_index_dirty WHERE user_id=?3 AND " + retrievalActor),
    query(db, actor, `INSERT INTO ds_history_index_backfill(user_id,stage)
      SELECT ?3,?4 WHERE ${retrievalActor}
      ON CONFLICT(user_id) DO UPDATE SET stage=excluded.stage,run_id=excluded.run_id,
        conversation_cursor='',source_cursor='',revision=ds_history_index_backfill.revision+1,batches=0,queued=0`, doneStage),
  ]);
  return (writes[2].meta.changes ?? 0) > 0;
}

function ftsPhrase(value: string) {
  return '"' + value.replaceAll('"', '""') + '"';
}

const historyKinds = "'title','message','attempt','conversation','summary'";
const liveRole = "CASE WHEN d.kind IN (" + historyKinds + ") THEN coalesce(c.role_ref,c.role_key) ELSE d.role_ref END";
type IndexRow = Omit<HistoryIndexCandidate, "lexicalRank"> & { sourceRowid: number; rank: number };

function scopedCandidates(
  db: D1Database, userId: string, query: HistorySearchQuery, scope: HistoryIndexScope, limit: number, short: boolean,
) {
  const terms = short ? query.shortTerms : query.longTerms;
  const dates = short ? [] : [...new Set([query.phrase, ...query.anchors].flatMap(term => {
    const date = normalizeHistoryDate(term);
    return date ? [ftsPhrase(dateScopeToken(date))] : [];
  }))];
  if (terms.length === 0 && dates.length === 0) return;
  const table = short ? "ds_history_index_short_fts" : "ds_history_index_fts";
  const field = short ? "short_terms" : "normalized_fragment";
  const ownerMatch = "search_scope : " + ftsPhrase(scopeToken("owner", userId));
  const conversationMatch = scope.conversationId
    ? " AND search_scope : (" + ftsPhrase(scopeToken("conversation", scope.conversationId)) + " OR personal)" : "";
  const fields = [
    ...(terms.length ? [field + " : (" + terms.map(ftsPhrase).join(" OR ") + ")"] : []),
    ...(dates.length ? ["search_scope : (" + dates.join(" OR ") + ")"] : []),
  ];
  const match = ownerMatch + conversationMatch + " AND (" + fields.join(" OR ") + ")";
  const bindings: Binding[] = [userId, match, limit];
  const filters = [
    "d.user_id=?1", activeOwner, table + " MATCH ?2",
    "(d.kind NOT IN (" + historyKinds + ") OR (c.id IS NOT NULL AND c.deleted_at IS NULL))",
  ];
  const addFilter = (template: (slot: string) => string, value: Binding) => {
    bindings.push(value);
    filters.push(template("?" + bindings.length));
  };
  for (const term of query.requiredTerms ?? []) addFilter(slot => "instr(d.normalized_fragment," + slot + ")>0", term);
  if (scope.conversationId) addFilter(slot => "(d.kind IN ('role','profile') OR d.conversation_id=" + slot + ")", scope.conversationId);
  if (scope.roleRef) addFilter(slot => "(d.kind='profile' OR (" + liveRole + ")=" + slot + ")", scope.roleRef);
  if (scope.before) addFilter(slot => "d.source_time<" + slot, scope.before);
  if (scope.branchId) addFilter(slot => "((d.kind IN ('role','conversation','summary') AND d.branch_id=" + slot + ")"
    + " OR (d.kind='title' AND EXISTS (SELECT 1 FROM chat_history_branches b WHERE b.id=" + slot + " AND b.conversation_id=d.conversation_id))"
    + " OR (d.kind='message' AND EXISTS (SELECT 1 FROM chat_history_branch_messages b"
    + " WHERE b.branch_id=" + slot + " AND b.conversation_id=d.conversation_id AND b.message_id=d.message_id))"
    + " OR (d.kind='attempt' AND EXISTS (SELECT 1 FROM chat_history_branch_attempts a JOIN chat_history_branches b ON b.id=a.branch_id"
    + " WHERE a.branch_id=" + slot + " AND b.conversation_id=d.conversation_id AND a.message_id=d.message_id AND a.attempt_id=d.attempt_id)))",
  scope.branchId);
  if (scope.archived === "only") filters.push("c.archived_at IS NOT NULL");
  else if (scope.archived !== "include") filters.push("(d.kind IN ('profile','role') OR c.archived_at IS NULL)");
  if (scope.kinds) {
    const wanted = [...new Set(scope.kinds.filter(kind => kinds.includes(kind)))];
    if (wanted.length === 0) return;
    filters.push("d.kind IN (" + wanted.map(kind => {
      bindings.push(kind);
      return "?" + bindings.length;
    }).join(",") + ")");
  }
  return db.prepare("SELECT d.kind,d.source_rowid AS sourceRowid,d.source_id AS sourceId,d.conversation_id AS conversationId,"
    + " " + liveRole + " AS roleRef,d.branch_id AS branchId,d.message_id AS messageId,d.attempt_id AS attemptId,"
    + " CASE WHEN d.kind IN ('title','message','attempt') THEN c.revision ELSE d.revision END AS revision,"
    + " d.source_time AS timestamp,d.fragment_offset AS fragmentOffset,d.normalized_fragment AS normalizedFragment,rank"
    + " FROM " + table + " CROSS JOIN ds_history_index_documents d ON d.id=" + table + ".rowid"
    + " LEFT JOIN conversations c ON c.id=d.conversation_id AND c.user_id=d.user_id WHERE " + filters.join(" AND ")
    + " ORDER BY rank LIMIT ?3").bind(...bindings);
}

export async function searchRecentHistoryIndex(db: D1Database, userId: string, scope: {
  roleRef: string;
  conversationId: string;
  mode: "conversation" | "role";
  beforePosition: number;
  beforeTimestamp: string | null;
}) {
  // A recap is an explicit request for one past exchange. Require existing index
  // membership so clearing the index also removes its candidates here.
  const result = await db.prepare(`
    WITH previous_chat AS MATERIALIZED (
      SELECT c.id,c.active_branch_id,c.revision FROM conversations c
      WHERE c.user_id=?1 AND ${activeOwner}
        AND c.deleted_at IS NULL AND c.archived_at IS NULL AND coalesce(c.role_ref,c.role_key)=?2
        AND ((?4='conversation' AND c.id=?3) OR (?4='role' AND c.id<>?3))
      ORDER BY c.updated_at DESC,c.id DESC LIMIT 1
    ), turns AS MATERIALIZED (
      SELECT c.id,c.revision,b.position,b.message_id,c.active_branch_id FROM previous_chat c
      JOIN chat_history_branch_messages b ON b.conversation_id=c.id AND b.branch_id=c.active_branch_id
      JOIN chat_messages m ON m.id=b.message_id AND m.conversation_id=b.conversation_id AND m.role='user'
      WHERE (c.id<>?3 OR b.position<?5) AND (?6 IS NULL OR julianday(m.created_at)<julianday(?6))
      ORDER BY b.position DESC LIMIT 3
    ), identities AS (
      SELECT t.id,t.revision,t.position,'message' AS kind,t.message_id AS sourceId FROM turns t
      UNION ALL
      SELECT t.id,t.revision,t.position,'attempt',(
        SELECT a.attempt_id FROM chat_history_branch_attempts a
        WHERE a.branch_id=t.active_branch_id AND a.message_id=t.message_id ORDER BY a.position DESC LIMIT 1
      ) FROM turns t
    )
    SELECT d.kind,d.source_id AS sourceId,d.conversation_id AS conversationId,?2 AS roleRef,
      d.branch_id AS branchId,d.message_id AS messageId,d.attempt_id AS attemptId,s.revision,
      d.source_time AS timestamp,d.fragment_offset AS fragmentOffset,d.normalized_fragment AS normalizedFragment,
      s.position AS lexicalRank
    FROM identities s JOIN ds_history_index_documents d ON d.user_id=?1 AND d.kind=s.kind AND d.source_id=s.sourceId
      AND d.conversation_id=s.id AND d.fragment_offset=0
    ORDER BY s.position DESC,d.kind DESC
  `).bind(userId, scope.roleRef, scope.conversationId, scope.mode, scope.beforePosition, scope.beforeTimestamp)
    .all<HistoryIndexCandidate>();
  return { candidates: result.results, rowsRead: result.meta.rows_read ?? 0 };
}

export async function searchHistoryIndex(db: D1Database, userId: string, input: string | HistorySearchQuery, scope: HistoryIndexScope = {}):
  Promise<{ candidates: HistoryIndexCandidate[]; query: HistorySearchQuery; rowsRead: number }> {
  const query = typeof input === "string" ? parseHistorySearchQuery(input) : input;
  const limit = boundedInteger(scope.limit, 30, 96);
  const measured = { rowsRead: 0, rowsWritten: 0 };
  const statements = [scopedCandidates(db, userId, query, scope, limit * 3, false),
    scopedCandidates(db, userId, query, scope, limit * 3, true)].filter(statement => statement !== undefined);
  const best = new Map<string, HistoryIndexCandidate>();
  for (const statement of statements) {
    const rows = await getRows<IndexRow>(measured, statement);
    for (const { sourceRowid, rank, ...row } of rows) {
      const date = row.timestamp.slice(0, 10);
      const lexicalRank = (query.phrase.length > 2 && (row.normalizedFragment.includes(query.phrase)
        || normalizeHistoryDate(query.phrase) === date) ? 12 : 0)
        + query.terms.reduce((sum, term) => sum + (matchingHistoryTerm(row.normalizedFragment, term)
          || normalizeHistoryDate(term) === date
          ? (Array.from(term).length >= 3 ? 3 : 1) : 0), 0)
        + Math.min(0.99, Math.max(0, -rank / (1 + Math.abs(rank))));
      const key = row.kind + ":" + sourceRowid;
      const current = best.get(key);
      if (!current || current.lexicalRank < lexicalRank) best.set(key, { ...row, lexicalRank });
    }
  }
  const candidates = [...best.values()].sort((a, b) => b.lexicalRank - a.lexicalRank
    || a.sourceId.localeCompare(b.sourceId)).slice(0, limit);
  return { candidates, query, rowsRead: measured.rowsRead };
}
