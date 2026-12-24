import { currentMemoryValidity, hasIntelligentMemoryTimeline } from "../ds-intelligent-memory/validity";
import { createToken, digest } from "../auth/tokens";
import type {
  ConversationMemory, ConversationMemoryClearConfirmation, ConversationMemoryInput, ConversationMemoryScope,
  ConversationMemorySnapshot, ConversationMemorySource, ConversationMemorySummary,
} from "../contracts/ds-conversation-memory";
import { memoryPageSize } from "../contracts/ds-memory";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { owner, query } from "../ds-history/store";
import { afterHistoryPrivacyBoundary, conversationSummaryPrivacy } from "../ds-history-retrieval/privacy";
import { hasHistoryRetrievalPermissions } from "../ds-history-retrieval/settings";

type Selection = Pick<ConversationMemoryScope, "conversationId" | "branchId"> & { historyRevision?: number };
type StoredMemory = Omit<ConversationMemory, "inherited" | "source"> & {
  sourceMessageId: string | null;
  sourceAttemptId: string | null;
  sourceHistoryRevision: number;
  inherited: number;
};
type ScopeRow = {
  historyRevision: number;
  archivedAt: string | null;
  enabled: number;
  revision: number;
};

export const conflict = () => new HistoryError("MEMORY_REVISION_CONFLICT", 409);
const notFound = () => new HistoryError("MEMORY_NOT_FOUND", 404);

export async function hasConversationMemorySchema(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_conversation_memories'").first());
}

const selected = `
  selected AS (
    SELECT c.id,c.user_id,c.revision AS historyRevision,c.archived_at AS archivedAt,b.id AS branchId,
      coalesce(c.role_ref,c.role_key,'general') AS roleRef,
      coalesce(s.enabled,0) AS enabled,coalesce(s.revision,0) AS revision
    FROM conversations c
    JOIN chat_history_branches b ON b.conversation_id=c.id AND b.id=?5
    LEFT JOIN ds_conversation_memory_settings s ON s.conversation_id=c.id AND s.user_id=c.user_id
    WHERE ${owner} AND c.id=?4 AND c.deleted_at IS NULL AND (?6 IS NULL OR c.revision=?6)
  )
`;

function scoped(db: D1Database, actor: EligibilityActor, scope: Selection, statement: string, ...bindings: (string | number | null)[]) {
  return query(db, actor, statement, scope.conversationId, scope.branchId, scope.historyRevision ?? null, ...bindings);
}

function choose(db: D1Database, actor: EligibilityActor, scope: Selection) {
  return scoped(db, actor, scope, "WITH " + selected + " SELECT historyRevision,archivedAt,enabled,revision FROM selected");
}

export async function requireMemoryScope(db: D1Database, actor: EligibilityActor, scope: Selection) {
  const withoutRevision = { ...scope, historyRevision: undefined };
  const result = await choose(db, actor, withoutRevision).first<ScopeRow>();
  if (!result) throw notFound();
  if (scope.historyRevision !== undefined && scope.historyRevision !== result.historyRevision) throw conflict();
  return result;
}

// A source reply is valid only while it is the last selected, completed attempt on this path.
function validSource(message: string, attempt: string, branch: string, endPosition: string) {
  return `EXISTS (
    SELECT 1 FROM chat_history_branch_messages bm
    WHERE bm.branch_id=${branch} AND bm.message_id=${message} AND bm.position<${endPosition}
      AND NOT EXISTS (SELECT 1 FROM ds_deepseek_source_messages unavailable
        WHERE unavailable.native_message_id=bm.message_id AND unavailable.native_attempt_id IS NULL
          AND unavailable.context_eligible=0)
      AND (${attempt} IS NULL OR ${attempt}=(
        SELECT CASE WHEN a.state IN ('done','length') AND NOT EXISTS (
          SELECT 1 FROM ds_deepseek_source_messages unavailable
          WHERE unavailable.native_attempt_id=a.id AND unavailable.context_eligible=0
        ) THEN a.id END
        FROM chat_history_branch_attempts ba JOIN chat_history_attempts a ON a.id=ba.attempt_id
        WHERE ba.branch_id=bm.branch_id AND ba.message_id=bm.message_id
        ORDER BY ba.position DESC LIMIT 1
      ))
  )`;
}

const lineage = `
  lineage(id,depth,forkedAt,firstDivergentPosition) AS (
    SELECT branchId,0,NULL,9223372036854775807 FROM selected
    UNION ALL
    SELECT b.parent_branch_id,lineage.depth+1,
      CASE WHEN lineage.forkedAt IS NULL THEN b.created_at ELSE min(lineage.forkedAt,b.created_at) END,
      min(lineage.firstDivergentPosition,fork.position)
    FROM lineage JOIN chat_history_branches b ON b.id=lineage.id
    JOIN chat_history_branch_messages fork
      ON fork.branch_id=b.parent_branch_id AND fork.message_id=b.fork_message_id AND fork.conversation_id=b.conversation_id
    WHERE lineage.depth<64
  )
`;

function memoryRows(db: D1Database, actor: EligibilityActor, scope: Selection, term: string,
  beforePosition: number, recalling: boolean, validity = "", offset = 0) {
  const source = validSource("m.source_message_id", "m.source_attempt_id", "s.branchId", "min(?8,lineage.firstDivergentPosition)");
  return scoped(db, actor, scope, `WITH RECURSIVE ${selected}, ${lineage},
    visible AS (
      SELECT m.id,m.branch_id AS branchId,m.content,m.category,m.event_at AS eventAt,m.revision,
        m.created_at AS createdAt,m.updated_at AS updatedAt,CAST(lineage.depth<>0 AS INTEGER) AS inherited,
        m.source_message_id AS sourceMessageId,m.source_attempt_id AS sourceAttemptId,
        m.source_history_revision AS sourceHistoryRevision,
        CASE WHEN m.source_message_id IS NULL OR ${source} THEN 'active' ELSE 'source_inactive' END AS recallState
      FROM selected s JOIN lineage JOIN ds_conversation_memories m ON m.branch_id=lineage.id
      WHERE m.conversation_id=s.id AND m.user_id=s.user_id AND m.deleted_at IS NULL
        AND m.authorized=1 AND m.user_confirmed=1 AND (?7='' OR instr(lower(m.content),lower(?7))>0)
        AND (lineage.depth=0 OR (m.updated_at<lineage.forkedAt AND ${source}))
        AND (?9=0 OR (s.archivedAt IS NULL AND s.enabled=1 ${validity}))
    ) SELECT * FROM visible WHERE ?9=0 OR recallState='active'
      ORDER BY inherited,updatedAt DESC,id LIMIT ?10 OFFSET ?11`, term, beforePosition, Number(recalling), recalling ? 8 : memoryPageSize + 1, offset);
}

function viewMemory(row: StoredMemory): ConversationMemory {
  const { inherited, sourceMessageId, sourceAttemptId, sourceHistoryRevision, ...memory } = row;
  return { ...memory, inherited: inherited === 1, source: sourceMessageId === null ? null : {
    messageId: sourceMessageId, attemptId: sourceAttemptId, historyRevision: sourceHistoryRevision,
  } };
}

function summaryRow(db: D1Database, actor: EligibilityActor, scope: Selection, beforePosition: number | null = null) {
  const position = "coalesce(json_extract(sm.coverage_json,'$.position'),0)";
  const pathMatches = `NOT EXISTS (
    SELECT 1 FROM json_each(sm.evidence_json) e WHERE NOT EXISTS (
      SELECT 1 FROM chat_history_branch_messages bm
      JOIN chat_messages m ON m.id=bm.message_id
      LEFT JOIN chat_history_attempts a ON a.id=(
        SELECT ba.attempt_id FROM chat_history_branch_attempts ba
        WHERE ba.branch_id=s.branchId AND ba.message_id=m.id ORDER BY ba.position DESC LIMIT 1
      )
      WHERE bm.branch_id=s.branchId AND bm.position=e.value->>'$.position'
        AND m.id=e.value->>'$.messageId' AND substr(trim(m.content),1,42)=e.value->>'$.prompt'
        AND a.id IS (e.value->>'$.choice') AND NOT EXISTS (
          SELECT 1 FROM ds_deepseek_source_messages unavailable
          WHERE unavailable.native_message_id=bm.message_id AND unavailable.native_attempt_id IS NULL
            AND unavailable.context_eligible=0
        ) AND CASE WHEN a.state IN ('done','length') AND NOT EXISTS (
          SELECT 1 FROM ds_deepseek_source_messages unavailable
          WHERE unavailable.native_attempt_id=a.id AND unavailable.context_eligible=0
        ) THEN a.id END IS (e.value->>'$.attemptId')
        AND CASE WHEN e.value->>'$.attemptId' IS NOT NULL THEN substr(trim(a.answer),1,42) END IS (e.value->>'$.answer')
    )
  )`;
  const valid = `sm.memory_revision=s.revision AND ${pathMatches} AND ${conversationSummaryPrivacy("sm", "s.roleRef")}
    AND (?7 IS NULL OR ${position}<?7)
    AND NOT EXISTS (
      SELECT 1 FROM chat_history_branch_messages bm JOIN chat_messages m ON m.id=bm.message_id
      WHERE bm.branch_id=s.branchId AND m.role='user' AND bm.position>${position}
        AND (?7 IS NULL OR bm.position<?7)
        AND ${afterHistoryPrivacyBoundary("s.user_id", "s.roleRef", "s.id", "m.created_at")}
        AND length(trim(m.content))>0 AND NOT EXISTS (
          SELECT 1 FROM ds_deepseek_source_messages unavailable
          WHERE unavailable.native_message_id=bm.message_id AND unavailable.native_attempt_id IS NULL
            AND unavailable.context_eligible=0
        )
    )`;
  return scoped(db, actor, scope, `WITH ${selected}
    SELECT sm.revision,sm.history_revision AS historyRevision,sm.coverage_json AS coverageJson,sm.updated_at AS updatedAt,
      CASE WHEN ${valid} THEN 'current' ELSE 'stale' END AS state,
      CASE WHEN ${valid} THEN sm.content ELSE '' END AS content
    FROM selected s JOIN ds_conversation_memory_summaries sm ON sm.conversation_id=s.id AND sm.branch_id=s.branchId
      AND sm.user_id=s.user_id
    ORDER BY sm.revision DESC LIMIT 1`, beforePosition);
}

type SummaryRow = Omit<ConversationMemorySummary, "coverage"> & { coverageJson: string };
const viewSummary = ({ coverageJson, ...row }: SummaryRow): ConversationMemorySummary => ({
  ...row, coverage: JSON.parse(coverageJson) as ConversationMemorySummary["coverage"],
});

export async function readMemorySnapshot(db: D1Database, actor: EligibilityActor, scope: Selection, term = "", offset = 0):
  Promise<ConversationMemorySnapshot> {
  const result = await db.batch<ScopeRow | StoredMemory | SummaryRow>([
    choose(db, actor, scope),
    memoryRows(db, actor, scope, term, Number.MAX_SAFE_INTEGER, false, "", offset),
    summaryRow(db, actor, scope),
  ]);
  const header = result[0].results[0] as ScopeRow | undefined;
  if (!header) {
    await requireMemoryScope(db, actor, scope);
    throw conflict();
  }
  const summary = result[2].results[0] as SummaryRow | undefined;
  return {
    conversationId: scope.conversationId, branchId: scope.branchId, historyRevision: header.historyRevision,
    settings: { enabled: header.enabled === 1, revision: header.revision },
    memories: (result[1].results as StoredMemory[]).slice(0, memoryPageSize).map(viewMemory),
    ...(result[1].results.length > memoryPageSize ? { nextOffset: offset + memoryPageSize } : {}),
    summary: summary ? viewSummary(summary) : null,
  };
}

export async function createConversationMemory(
  db: D1Database, actor: EligibilityActor, scope: ConversationMemoryScope, input: ConversationMemoryInput,
  source?: Omit<ConversationMemorySource, "historyRevision">, type: "manual" | "explicit" = "manual",
) {
  const id = crypto.randomUUID();
  const sourceMatches = validSource("?11", "?12", "s.branchId", "9223372036854775807");
  const inserted = await scoped(db, actor, scope, `WITH ${selected}
    INSERT INTO ds_conversation_memories
      (id,user_id,conversation_id,branch_id,category,content,event_at,source_type,source_message_id,source_attempt_id,source_history_revision)
    SELECT ?7,s.user_id,s.id,s.branchId,?8,?9,?10,?13,?11,?12,s.historyRevision FROM selected s
    WHERE (?11 IS NULL OR ${sourceMatches}) RETURNING id`, id, input.category, input.content, input.eventAt ?? null,
  source?.messageId ?? null, source?.attemptId ?? null, type).first();
  if (!inserted) throw conflict();
}

export async function changeConversationMemory(
  db: D1Database, actor: EligibilityActor, scope: ConversationMemoryScope, id: string, revision: number,
  input?: ConversationMemoryInput,
) {
  const update = input
    ? "category=?9,content=?10,event_at=?11,"
    : "content=NULL,event_at=NULL,source_message_id=NULL,source_attempt_id=NULL,deleted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),";
  const args = input ? [id, revision, input.category, input.content, input.eventAt ?? null] : [id, revision];
  const saved = await scoped(db, actor, scope, `WITH ${selected}
    UPDATE ds_conversation_memories SET ${update}
      updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),revision=revision+1
    WHERE id=?7 AND revision=?8 AND deleted_at IS NULL AND EXISTS (
      SELECT 1 FROM selected s WHERE s.id=conversation_id AND s.branchId=branch_id AND s.user_id=ds_conversation_memories.user_id
    ) RETURNING id`, ...args).first();
  if (!saved) throw conflict();
}

export async function setConversationMemoryRecall(db: D1Database, actor: EligibilityActor,
  scope: ConversationMemoryScope, enabled: boolean, revision: number) {
  const update = scoped(db, actor, scope, `WITH ${selected}
    INSERT INTO ds_conversation_memory_settings (conversation_id,user_id,enabled)
    SELECT id,user_id,?7 FROM selected WHERE revision=?8
    ON CONFLICT(conversation_id) DO UPDATE SET enabled=excluded.enabled,revision=revision+1
    WHERE user_id=excluded.user_id AND revision=?8 RETURNING conversation_id`,
  Number(enabled), revision);
  if (!await hasHistoryRetrievalPermissions(db)) {
    if (!await update.first()) throw conflict();
    return;
  }
  const cutoff = scoped(db, actor, scope, `WITH ${selected}
    INSERT INTO ds_history_retrieval_boundaries(user_id,scope,scope_key,through)
    SELECT user_id,'conversation',id,strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM selected
    WHERE revision=?8 AND (?7=0 OR (enabled=0 AND EXISTS(
      SELECT 1 FROM ds_history_retrieval_boundaries h
      WHERE h.user_id=selected.user_id AND h.scope='conversation' AND h.scope_key=selected.id
    )))
    ON CONFLICT(user_id,scope,scope_key) DO UPDATE SET through=max(through,excluded.through)`,
  Number(enabled), revision);
  const [, changed] = await db.batch([cutoff, update]);
  if (!changed.results.length) throw conflict();
}

export async function prepareConversationMemoryClear(
  db: D1Database, actor: EligibilityActor, scope: ConversationMemoryScope,
): Promise<ConversationMemoryClearConfirmation> {
  const confirmationToken = createToken();
  const tokenDigest = await digest(confirmationToken);
  const result = await db.batch<{ count: number }>([
    scoped(db, actor, scope, `WITH ${selected}
      DELETE FROM ds_conversation_memory_clear_tokens
      WHERE session_digest=?1 AND (expires_at<=?2 OR conversation_id IN (SELECT id FROM selected))`),
    scoped(db, actor, scope, `WITH ${selected}
      INSERT INTO ds_conversation_memory_clear_tokens
        (token_digest,user_id,conversation_id,branch_id,session_digest,history_revision,memory_revision,expires_at)
      SELECT ?7,user_id,id,branchId,?1,historyRevision,revision,?2+300 FROM selected`, tokenDigest),
    scoped(db, actor, scope, `WITH ${selected}
      SELECT (SELECT count(*) FROM ds_conversation_memories m WHERE m.conversation_id=s.id AND m.user_id=s.user_id
        AND m.deleted_at IS NULL) AS count FROM selected s`),
  ]);
  if (result[1].meta.changes !== 1 || !result[2].results[0]) throw conflict();
  return { confirmationToken, count: result[2].results[0].count };
}

export async function clearConversationMemory(db: D1Database, actor: EligibilityActor,
  scope: ConversationMemoryScope, token: string) {
  const tokenDigest = await digest(token);
  const claim = createToken();
  const claimed = "EXISTS (SELECT 1 FROM ds_conversation_memory_clear_tokens WHERE token_digest=?7 AND claim=?8)";
  const clearArgs = [tokenDigest, claim];
  const result = await db.batch([
    scoped(db, actor, scope, `WITH ${selected}
      UPDATE ds_conversation_memory_clear_tokens SET claim=?8
      WHERE token_digest=?7 AND session_digest=?1 AND expires_at>?2 AND claim IS NULL AND EXISTS (
        SELECT 1 FROM selected s WHERE s.id=conversation_id AND s.branchId=branch_id
          AND s.user_id=ds_conversation_memory_clear_tokens.user_id
          AND s.historyRevision=history_revision AND s.revision=memory_revision
      )`, ...clearArgs),
    scoped(db, actor, scope, `WITH ${selected}
      DELETE FROM ds_conversation_memory_summaries WHERE conversation_id IN (SELECT id FROM selected) AND ${claimed}`, ...clearArgs),
    scoped(db, actor, scope, `WITH ${selected}
      UPDATE ds_conversation_memories SET content=NULL,event_at=NULL,source_message_id=NULL,source_attempt_id=NULL,
        deleted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        revision=revision+1
      WHERE conversation_id IN (SELECT id FROM selected) AND user_id=?3 AND deleted_at IS NULL AND ${claimed}
      RETURNING id`, ...clearArgs),
    query(db, actor, "DELETE FROM ds_conversation_memory_clear_tokens WHERE session_digest=?1 AND token_digest=?4 AND claim=?5",
      ...clearArgs),
  ]);
  if (result[0].meta.changes !== 1) throw conflict();
  return result[2].results.length;
}

export async function loadConversationMemoryContext(db: D1Database, actor: EligibilityActor,
  scope: ConversationMemoryScope, beforePosition: number, includeSummary: boolean) {
  const validity = await hasIntelligentMemoryTimeline(db) ? currentMemoryValidity("conversation") : "";
  const result = await db.batch<ScopeRow | StoredMemory | SummaryRow>([
    choose(db, actor, scope),
    memoryRows(db, actor, scope, "", beforePosition, true, validity),
    summaryRow(db, actor, scope, beforePosition),
  ]);
  const state = result[0].results[0] as ScopeRow | undefined;
  if (!state?.enabled || state.archivedAt) return { memories: [], summary: null };
  const summary = result[2].results[0] as SummaryRow | undefined;
  return {
    memories: (result[1].results as StoredMemory[]).map(viewMemory),
    summary: includeSummary && summary?.state === "current" && summary.content
      ? viewSummary(summary) : null,
  };
}

export { scoped, selected };
