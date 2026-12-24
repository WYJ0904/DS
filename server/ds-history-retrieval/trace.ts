import { currentMemoryValidity, hasIntelligentMemoryTimeline } from "../ds-intelligent-memory/validity";
import type { HistoryRetrievalReference, HistoryRetrievalSource } from "../contracts/ds-history-retrieval";
import type { EligibilityActor } from "../ds-eligibility/store";
import { query } from "../ds-history/store";
import type { AutomaticHistoryScope } from "./authority";
import type { ContextReference } from "./context";
import { historyIndexFragmentLength } from "./index";
import { conversationSummaryPrivacy } from "./privacy";
import { retrievalActor } from "./settings";

async function retrievalDispatchStatement(db: D1Database, actor: EligibilityActor, attemptId: string,
  scope: AutomaticHistoryScope, bytes: number, references: ContextReference[], record: boolean) {
  const timeline = references.some(({ reference }) => ["profile", "role", "conversation"].includes(reference.source.kind))
    && await hasIntelligentMemoryTimeline(db);
  const snapshots = JSON.stringify(references.map(({ reference, sourceId, snapshot }) => ({ ...reference.source, sourceId, ...snapshot })));
  return query(db, actor, `
    WITH selected_sources AS (
      SELECT value->>'$.kind' AS kind,value->>'$.sourceId' AS id,value->>'$.conversationId' AS cid,
        value->>'$.branchId' AS branch,value->>'$.messageId' AS message,value->>'$.attemptId' AS attempt,
        value->>'$.sourceVersion' AS sourceVersion,value->>'$.conversationRevision' AS conversationRevision,
        value->>'$.effectiveAt' AS effectiveAt,value->>'$.fragmentOffset' AS fragment,value->>'$.content' AS content
      FROM json_each(?10)
    ), allowed_sources AS (
      SELECT e.id,e.kind FROM selected_sources e
      LEFT JOIN conversations c ON c.id=e.cid AND c.user_id=?3 AND c.deleted_at IS NULL AND c.archived_at IS NULL
        AND c.revision=e.conversationRevision AND c.active_branch_id=e.branch
        AND coalesce(c.role_ref,c.role_key)=?8 AND (?5='role' OR c.id=?11)
      WHERE (e.cid IS NULL OR c.id IS NOT NULL) AND (?13 IS NULL OR julianday(e.effectiveAt)<julianday(?13))
        AND EXISTS (
          SELECT 1 FROM ds_history_index_documents d
          WHERE d.user_id=?3 AND d.kind=e.kind AND d.source_id=e.id AND d.fragment_offset=e.fragment
        )
        AND (e.message IS NULL OR EXISTS(
          SELECT 1 FROM chat_history_branch_messages bm
          WHERE bm.conversation_id=c.id AND bm.branch_id=e.branch AND bm.message_id=e.message
            AND (c.id<>?11 OR bm.position<?12)
            AND NOT EXISTS(SELECT 1 FROM ds_deepseek_source_messages im WHERE im.native_message_id=bm.message_id
              AND im.native_attempt_id IS NULL AND im.context_eligible=0)
            AND (e.attempt IS NULL OR e.attempt=(
              SELECT ba.attempt_id FROM chat_history_branch_attempts ba
              JOIN chat_history_attempts a ON a.id=ba.attempt_id
              WHERE ba.branch_id=bm.branch_id AND ba.message_id=bm.message_id
                AND ba.position=(SELECT max(b2.position) FROM chat_history_branch_attempts b2
                  WHERE b2.branch_id=bm.branch_id AND b2.message_id=bm.message_id)
                AND a.state IN ('done','length')
                AND NOT EXISTS(SELECT 1 FROM ds_deepseek_source_messages ia WHERE ia.native_attempt_id=a.id AND ia.context_eligible=0)
            ))
        ))
        AND (e.kind NOT IN ('message','attempt') OR NOT EXISTS(
          SELECT 1 FROM ds_history_retrieval_boundaries p WHERE p.user_id=?3
            AND ((p.scope='profile' AND p.scope_key='') OR (p.scope='role' AND p.scope_key=?8)
              OR (p.scope='conversation' AND p.scope_key=c.id))
            AND julianday(e.effectiveAt)<=julianday(p.through)
        ))
        AND CASE e.kind
          WHEN 'message' THEN EXISTS(SELECT 1 FROM chat_messages m WHERE m.id=e.id AND m.conversation_id=c.id
            AND m.created_at=e.effectiveAt AND substr(m.content,e.fragment+1,${historyIndexFragmentLength})=e.content)
          WHEN 'attempt' THEN EXISTS(SELECT 1 FROM chat_history_attempts a WHERE a.id=e.id AND a.conversation_id=c.id
            AND a.updated_at=e.effectiveAt AND substr(a.answer,e.fragment+1,${historyIndexFragmentLength})=e.content)
          WHEN 'profile' THEN EXISTS(SELECT 1 FROM ds_profile_memories m
            JOIN ds_profile_memory_settings s ON s.user_id=m.user_id AND s.enabled=1
            WHERE m.id=e.id AND m.user_id=?3 AND m.authorized=1 AND m.user_confirmed=1 AND m.deleted_at IS NULL
              AND m.revision=e.sourceVersion AND (m.visibility='shared' OR m.role_ref=?8)
              ${timeline ? currentMemoryValidity("profile") : ""})
          WHEN 'role' THEN EXISTS(SELECT 1 FROM ds_role_memories m
            JOIN ds_role_memory_settings s ON s.user_id=m.user_id AND s.role_ref=m.role_ref AND s.enabled=1
            WHERE m.id=e.id AND m.user_id=?3 AND m.role_ref=?8 AND m.authorized=1 AND m.user_confirmed=1
              AND m.deleted_at IS NULL AND m.revision=e.sourceVersion ${timeline ? currentMemoryValidity("role") : ""})
          WHEN 'conversation' THEN EXISTS(SELECT 1 FROM ds_conversation_memories m
            JOIN ds_conversation_memory_settings s ON s.conversation_id=m.conversation_id AND s.user_id=m.user_id AND s.enabled=1
            WHERE m.id=e.id AND m.user_id=?3 AND m.conversation_id=?11 AND m.authorized=1 AND m.user_confirmed=1
              AND m.deleted_at IS NULL AND m.revision=e.sourceVersion ${timeline ? currentMemoryValidity("conversation") : ""})
          WHEN 'summary' THEN EXISTS(SELECT 1 FROM ds_conversation_memory_summaries m
            JOIN ds_conversation_memory_settings s ON s.conversation_id=m.conversation_id AND s.user_id=m.user_id
              AND s.enabled=1 AND m.memory_revision=s.revision
            WHERE m.user_id=?3 AND m.conversation_id=?11 AND m.branch_id=e.branch AND m.revision=e.sourceVersion
              AND ${conversationSummaryPrivacy("m", "?8")}
              AND m.revision=(SELECT max(latest.revision) FROM ds_conversation_memory_summaries latest
                WHERE latest.conversation_id=m.conversation_id AND latest.branch_id=m.branch_id))
          ELSE 0 END
    )
    ${record ? "INSERT INTO ds_history_retrieval_runs(attempt_id,user_id,mode,outcome,context_bytes) SELECT a.id,?3,?5,?6,?7" : "SELECT 1"}
    FROM chat_history_attempts a JOIN conversations c ON c.id=a.conversation_id
    JOIN ds_history_retrieval_settings s ON s.user_id=c.user_id AND s.role_ref=?8 AND s.mode=?5
    WHERE ${retrievalActor} AND a.id=?4 AND c.user_id=?3 AND c.revision=?9 AND a.branch_id=c.active_branch_id
      AND c.deleted_at IS NULL AND c.archived_at IS NULL AND coalesce(c.role_ref,c.role_key)=?8
      AND (?8 IN ('general','writing','coding') OR EXISTS(SELECT 1 FROM ds_roles WHERE id=?8 AND user_id=?3 AND status='active'))
      AND (SELECT count(*) FROM selected_sources)=(SELECT count(*) FROM allowed_sources)
    ${record ? "ON CONFLICT(attempt_id) DO NOTHING" : ""}`,
  attemptId, scope.mode, references.length ? "matched" : "no_match", bytes, scope.roleRef, scope.revision,
  snapshots, scope.conversationId, scope.beforePosition, scope.beforeTimestamp);
}

export async function verifyRetrievalDispatch(db: D1Database, actor: EligibilityActor, attemptId: string,
  scope: AutomaticHistoryScope, bytes: number, references: ContextReference[]) {
  if (!bytes) return false;
  const statement = await retrievalDispatchStatement(db, actor, attemptId, scope, bytes, references, false);
  return Boolean(await statement.first());
}

export async function recordRetrievalTrace(db: D1Database, actor: EligibilityActor, attemptId: string,
  scope: AutomaticHistoryScope, bytes: number, references: ContextReference[]) {
  if (!bytes) return false;
  const writes = [await retrievalDispatchStatement(db, actor, attemptId, scope, bytes, references, true)];
  for (const [i, item] of references.entries()) {
    writes.push(db.prepare(`
      INSERT INTO ds_history_retrieval_references(attempt_id,number,source_conversation_id,source_json,reason,bytes)
      SELECT ?1,?2,?3,?4,?5,?6 WHERE EXISTS (
        SELECT 1 FROM ds_history_retrieval_runs WHERE attempt_id=?1 AND user_id=?7
      ) ON CONFLICT(attempt_id,number) DO NOTHING`)
      .bind(attemptId, i + 1, item.reference.source.conversationId,
        JSON.stringify({ sourceId: item.sourceId, source: item.reference.source }), item.reason, item.bytes, actor.userId));
  }
  const result = await db.batch(writes);
  return result[0].meta.changes === 1;
}

export async function discardUndispatchedRetrievalTrace(db: D1Database, actor: EligibilityActor, attemptId: string) {
  await db.prepare(`DELETE FROM ds_history_retrieval_runs WHERE attempt_id=?1 AND user_id=?2
    AND EXISTS(SELECT 1 FROM chat_history_attempts a WHERE a.id=?1 AND a.state='pending')`)
    .bind(attemptId, actor.userId).run();
}

export async function readAttemptReferences(db: D1Database, actor: EligibilityActor, ids: string[]) {
  const result = new Map<string, HistoryRetrievalReference[]>();
  if (!ids.length) return result;
  const { results } = await query(db, actor, `
    WITH evidence AS (
      SELECT r.attempt_id AS attemptId,r.number,r.source_conversation_id AS cid,
        json_extract(r.source_json,'$.source') AS source,
        json_extract(r.source_json,'$.sourceId') AS sourceId,
        json_extract(r.source_json,'$.source.kind') AS kind,
        json_extract(r.source_json,'$.source.branchId') AS bid,
        json_extract(r.source_json,'$.source.messageId') AS mid,
        json_extract(r.source_json,'$.source.attemptId') AS aid
      FROM json_each(?4) j JOIN ds_history_retrieval_runs run ON run.attempt_id=j.value AND run.user_id=?3
      JOIN ds_history_retrieval_references r ON r.attempt_id=run.attempt_id
      JOIN chat_history_attempts target ON target.id=run.attempt_id
      JOIN conversations current ON current.id=target.conversation_id AND current.user_id=?3 AND current.deleted_at IS NULL
      WHERE ${retrievalActor}
    )
    SELECT e.attemptId,e.number,e.source,coalesce(c.title,
      CASE e.kind WHEN 'profile' THEN '用户画像' WHEN 'role' THEN '角色记忆' ELSE '会话记忆' END) AS title
    FROM evidence e LEFT JOIN conversations c ON c.id=e.cid AND c.user_id=?3 AND c.deleted_at IS NULL
    WHERE (e.cid IS NULL OR c.id IS NOT NULL)
      AND (e.mid IS NULL OR EXISTS (
        SELECT 1 FROM chat_history_branch_messages bm WHERE bm.conversation_id=c.id AND bm.branch_id=e.bid AND bm.message_id=e.mid
          AND (e.aid IS NULL OR EXISTS (
            SELECT 1 FROM chat_history_branch_attempts ba WHERE ba.branch_id=bm.branch_id
              AND ba.message_id=bm.message_id AND ba.attempt_id=e.aid
          ))
      ))
      AND (e.kind<>'profile' OR EXISTS (
        SELECT 1 FROM ds_profile_memories m WHERE m.id=e.sourceId AND m.user_id=?3 AND m.deleted_at IS NULL AND m.authorized=1
      ))
      AND (e.kind<>'role' OR EXISTS (
        SELECT 1 FROM ds_role_memories m WHERE m.id=e.sourceId AND m.user_id=?3 AND m.deleted_at IS NULL AND m.authorized=1
      ))
      AND (e.kind<>'conversation' OR EXISTS (
        SELECT 1 FROM ds_conversation_memories m WHERE m.id=e.sourceId AND m.user_id=?3 AND m.deleted_at IS NULL AND m.authorized=1
      ))
    ORDER BY e.attemptId,e.number`, JSON.stringify(ids)).all<{ attemptId: string; number: number; source: string; title: string }>();
  for (const row of results) {
    const entry = { id: "H" + row.number, title: row.title, source: JSON.parse(row.source) as HistoryRetrievalSource };
    const group = result.get(row.attemptId);
    if (group) group.push(entry);
    else result.set(row.attemptId, [entry]);
  }
  return result;
}
