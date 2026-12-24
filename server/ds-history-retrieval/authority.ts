import { builtinRoleRefs } from "../contracts/ds-roles";
import { currentMemoryValidity, hasIntelligentMemoryTimeline } from "../ds-intelligent-memory/validity";
import type { HistoryRetrievalKind, HistoryRetrievalScope, HistoryRetrievalSource } from "../contracts/ds-history-retrieval";
import type { EligibilityActor } from "../ds-eligibility/store";
import { loadConversationMemoryContext, readMemorySnapshot } from "../ds-conversation-memory/store";
import { query, owner } from "../ds-history/store";
import { historyIndexFragmentLength, type HistoryIndexCandidate } from "./index";
import { retrievalActor } from "./settings";

export interface AutomaticHistoryScope {
  roleRef: string;
  mode: "conversation" | "role";
  conversationId: string;
  branchId: string;
  revision: number;
  beforePosition: number;
  beforeTimestamp: string | null;
  layers: { profile: boolean; role: boolean; conversation: boolean; summary: boolean };
}

export interface ManualHistoryScope {
  roleRef: string | null;
  scope: HistoryRetrievalScope;
}

export type SearchScope = AutomaticHistoryScope | ManualHistoryScope;

export interface VerifiedHistoryDocument extends HistoryRetrievalSource {
  sourceId: string;
  content: string;
  title: string;
  eventAt: string | null;
  roleRef: string | null;
  sourceVersion: number | null;
  conversationRevision: number | null;
  effectiveAt: string;
  fragmentOffset: number;
}

export function automaticScope(scope: SearchScope): scope is AutomaticHistoryScope {
  return "mode" in scope;
}

const builtins = builtinRoleRefs.map(role => "'" + role + "'").join(",");
const permittedRole = (expression: string, archived: boolean) => `(${expression} IN (${builtins}) OR EXISTS(
  SELECT 1 FROM ds_roles r WHERE r.id=${expression} AND r.user_id=?3 AND r.status IN ('active'${archived ? ",'archived'" : ""})
))`;
const resolvedRole = "coalesce(c.role_ref,c.role_key)";
const scopeRole = "coalesce(c.role_ref,c.role_key,'general')";

const authorizedLookup = `
  EXISTS (
    SELECT 1 FROM conversations current
    JOIN chat_history_branches b ON b.conversation_id=current.id AND b.id=?8
    JOIN ds_history_retrieval_settings s ON s.user_id=current.user_id AND s.role_ref=?6 AND s.mode=?5
    WHERE current.user_id=?3 AND current.id=?7 AND current.revision=?9 AND current.active_branch_id=?8
      AND current.deleted_at IS NULL AND current.archived_at IS NULL
      AND coalesce(current.role_ref,current.role_key)=?6
  ) AND ${permittedRole("?6", false)}
`;

export async function verifyAutomaticHistoryScope(db: D1Database, actor: EligibilityActor, scope: AutomaticHistoryScope) {
  return Boolean(await query(db, actor, `SELECT 1 WHERE ${retrievalActor} AND ${authorizedLookup}`,
    null, scope.mode, scope.roleRef, scope.conversationId, scope.branchId, scope.revision).first());
}

const rawKinds: ReadonlySet<HistoryRetrievalKind> = new Set(["title", "message", "attempt"]);
const archivedFilter = `c.deleted_at IS NULL AND (
  (?12='active' AND c.archived_at IS NULL) OR (?12='archived' AND c.archived_at IS NOT NULL) OR ?12='all'
)`;

async function readRawDocuments(db: D1Database, actor: EligibilityActor, candidates: HistoryIndexCandidate[], scope: SearchScope) {
  const raw = candidates.filter(candidate => rawKinds.has(candidate.kind)
    && (!automaticScope(scope) || candidate.kind !== "title"));
  if (!raw.length) return [];
  const auto = automaticScope(scope) ? scope : null;
  const selected = JSON.stringify(raw.map(({ kind, sourceId, conversationId, fragmentOffset }) => [kind, sourceId, conversationId, fragmentOffset]));
  const { results } = await query(db, actor, `
    WITH documents AS MATERIALIZED (
      SELECT json_extract(j.value,'$[0]') AS kind,json_extract(j.value,'$[1]') AS sourceId,
        c.id AS conversationId,c.title,c.revision AS historyRevision,c.active_branch_id AS activeBranch,
        c.archived_at AS archivedAt,${scopeRole} AS roleRef,
        CASE WHEN json_extract(j.value,'$[0]')='attempt' THEN a.message_id ELSE m.id END AS messageId,
        a.id AS attemptId,
        CASE WHEN json_extract(j.value,'$[0]')='title' THEN c.title
          ELSE substr(coalesce(m.content,a.answer),1+coalesce(json_extract(j.value,'$[3]'),0),${historyIndexFragmentLength}) END AS content,
        coalesce(m.created_at,a.created_at,c.created_at) AS timestamp,
        coalesce(m.created_at,a.updated_at,c.created_at) AS effectiveAt,
        coalesce(json_extract(j.value,'$[3]'),0) AS fragmentOffset,
        CASE WHEN sm.source_message_id IS NOT NULL OR sa.source_message_id IS NOT NULL OR ss.conversation_id IS NOT NULL
          THEN 'deepseek' ELSE 'ds' END AS origin,
        CASE WHEN a.id IS NOT NULL OR m.role='assistant' THEN 'unverified'
          WHEN c.archived_at IS NOT NULL THEN 'archived' ELSE 'active' END AS status
      FROM json_each(?4) j JOIN conversations c ON c.id=json_extract(j.value,'$[2]')
      LEFT JOIN chat_messages m ON json_extract(j.value,'$[0]')='message'
        AND m.id=json_extract(j.value,'$[1]') AND m.conversation_id=c.id
      LEFT JOIN chat_history_attempts a ON json_extract(j.value,'$[0]')='attempt'
        AND a.id=json_extract(j.value,'$[1]') AND a.conversation_id=c.id AND a.state IN ('done','length')
      LEFT JOIN ds_deepseek_source_messages sm ON sm.native_message_id=m.id AND sm.native_attempt_id IS NULL
      LEFT JOIN ds_deepseek_source_messages sa ON sa.native_attempt_id=a.id
      LEFT JOIN ds_deepseek_source_sessions ss ON ss.conversation_id=c.id
      WHERE ${owner} AND ${archivedFilter} AND (?6 IS NULL OR ${scopeRole}=?6)
        AND (?5='manual' OR (${authorizedLookup} AND (?5='role' OR c.id=?7)))
        AND coalesce(sa.context_eligible,1)=1 AND (?5='manual' OR coalesce(sm.context_eligible,1)=1)
        AND (a.id IS NOT NULL OR m.id IS NOT NULL OR json_extract(j.value,'$[0]')='title')
    ), visible AS (
      SELECT d.*, CASE WHEN d.messageId IS NULL THEN d.activeBranch ELSE (
        SELECT coalesce(max(CASE WHEN bm.branch_id=d.activeBranch THEN bm.branch_id END),min(bm.branch_id))
        FROM chat_history_branch_messages bm
        WHERE bm.conversation_id=d.conversationId AND bm.message_id=d.messageId
          AND (?5='manual' OR bm.branch_id=CASE WHEN d.conversationId=?7 THEN ?8 ELSE d.activeBranch END)
          AND (?5='manual' OR d.conversationId<>?7 OR bm.position<?10)
          AND (d.attemptId IS NULL OR EXISTS (
            SELECT 1 FROM chat_history_branch_attempts ba WHERE ba.branch_id=bm.branch_id AND ba.message_id=bm.message_id
              AND ba.attempt_id=d.attemptId
              AND ba.position=(SELECT max(latest.position)
                FROM chat_history_branch_attempts latest WHERE latest.branch_id=bm.branch_id AND latest.message_id=bm.message_id)
          ))
      ) END AS branchId
      FROM documents d WHERE (?11 IS NULL OR julianday(d.effectiveAt)<julianday(?11))
        AND (?5='manual' OR NOT EXISTS (
          SELECT 1 FROM ds_history_retrieval_boundaries b WHERE b.user_id=?3 AND (
            (b.scope='profile' AND b.scope_key='') OR
            (b.scope='role' AND b.scope_key=d.roleRef) OR
            (b.scope='conversation' AND b.scope_key=d.conversationId)
          ) AND julianday(d.timestamp)<=julianday(b.through)
        ))
        AND (?5='manual' OR NOT EXISTS (
          SELECT 1 FROM ds_profile_memory_settings p WHERE p.user_id=?3 AND p.automation_blocked_until>0
            AND julianday(d.timestamp)<=julianday(p.automation_blocked_until-2592000,'unixepoch')
        ))
        AND (?5='manual' OR NOT EXISTS (
          SELECT 1 FROM ds_role_memories r WHERE r.user_id=?3 AND r.role_ref=d.roleRef AND r.deleted_at IS NOT NULL
            AND julianday(d.timestamp)<=julianday(r.deleted_at)
        ))
        AND (?5='manual' OR NOT EXISTS (
          SELECT 1 FROM ds_role_memory_clear_tokens t
          WHERE t.user_id=?3 AND t.role_ref=d.roleRef AND t.consumed=1 AND t.count>0
            AND julianday(d.timestamp)<=julianday(t.expires_at,'unixepoch')
        ))
        AND (?5='manual' OR NOT EXISTS (
          SELECT 1 FROM ds_conversation_memories m WHERE m.user_id=?3 AND m.conversation_id=d.conversationId AND m.deleted_at IS NOT NULL
            AND julianday(d.timestamp)<=julianday(m.deleted_at)
        ))
    )
    SELECT kind,sourceId,conversationId,title,historyRevision,roleRef,messageId,attemptId,content,timestamp,origin,status,branchId,
      NULL AS eventAt,NULL AS sourceVersion,historyRevision AS conversationRevision,effectiveAt,fragmentOffset
    FROM visible WHERE branchId IS NOT NULL AND length(trim(content))>0`,
  selected, auto?.mode ?? "manual", scope.roleRef, auto?.conversationId ?? null, auto?.branchId ?? null,
  auto?.revision ?? null, auto?.beforePosition ?? null, auto?.beforeTimestamp ?? null, auto ? "active" : (scope as ManualHistoryScope).scope)
    .all<VerifiedHistoryDocument>();
  return results;
}

async function readLongTermDocuments(db: D1Database, actor: EligibilityActor, candidates: HistoryIndexCandidate[], scope: SearchScope) {
  const auto = automaticScope(scope) ? scope : null;
  if (!automaticScope(scope) && scope.scope === "archived") return [];
  const profile = candidates.filter(candidate => candidate.kind === "profile" && (!auto || auto.layers.profile));
  const roles = candidates.filter(candidate => candidate.kind === "role" && (!auto || auto.layers.role));
  if (!profile.length && !roles.length) return [];
  const timeline = auto && await hasIntelligentMemoryTimeline(db);
  const { results } = await query(db, actor, `
    WITH memory AS (
      SELECT 'profile' AS kind,m.id AS sourceId,m.source_conversation_id AS cid,NULL AS sourceBranch,m.source_message_id AS messageId,
        m.role_ref AS roleRef,m.content,m.created_at AS timestamp,m.updated_at AS effectiveAt,NULL AS eventAt,
        '用户画像' AS fallbackTitle,m.revision AS sourceVersion
      FROM json_each(?4,'$.profile') j JOIN ds_profile_memories m ON m.id=j.value AND m.user_id=?3
      LEFT JOIN ds_profile_memory_settings s ON s.user_id=m.user_id
      WHERE m.deleted_at IS NULL AND m.authorized=1 AND m.user_confirmed=1
        AND (?5='manual' OR (s.enabled=1 AND (m.visibility='shared' OR m.role_ref=?6)))
        ${timeline ? currentMemoryValidity("profile") : ""}
        AND (?6 IS NULL OR m.role_ref=?6 OR m.visibility='shared')
      UNION ALL
      SELECT 'role',m.id,m.source_conversation_id,m.source_branch_id,m.source_message_id,m.role_ref,m.content,m.created_at,m.updated_at,m.event_at,
        '角色记忆',m.revision
      FROM json_each(?4,'$.roles') j JOIN ds_role_memories m ON m.id=j.value AND m.user_id=?3
      LEFT JOIN ds_role_memory_settings s ON s.user_id=m.user_id AND s.role_ref=m.role_ref
      WHERE m.deleted_at IS NULL AND m.authorized=1 AND m.user_confirmed=1
        AND (?6 IS NULL OR m.role_ref=?6) AND ${permittedRole("m.role_ref", !auto)}
        AND (?5='manual' OR s.enabled=1)
        ${timeline ? currentMemoryValidity("role") : ""}
    )
    SELECT m.kind,m.sourceId,m.content,m.roleRef,m.timestamp,m.eventAt,'confirmed' AS status,'ds' AS origin,
      coalesce(c.title,m.fallbackTitle) AS title,c.id AS conversationId,
      CASE WHEN c.id IS NULL THEN NULL WHEN ?5='manual' THEN coalesce(m.sourceBranch,c.active_branch_id)
        WHEN c.id=?7 THEN ?8 ELSE c.active_branch_id END AS branchId,
      m.messageId,NULL AS attemptId,c.revision AS historyRevision,c.revision AS conversationRevision,
      m.sourceVersion,m.effectiveAt,0 AS fragmentOffset
    FROM memory m LEFT JOIN conversations c ON c.id=m.cid AND c.user_id=?3 AND c.deleted_at IS NULL
    WHERE ${retrievalActor} AND (?5='manual' OR ${authorizedLookup})
      AND (m.cid IS NULL OR c.id IS NOT NULL)
      AND (?5='manual' OR ?11 IS NULL OR julianday(m.effectiveAt)<julianday(?11))
      AND (?5='manual' OR m.cid IS NULL OR (c.archived_at IS NULL AND ${resolvedRole}=?6
        AND (?5='role' OR c.id=?7)))
      AND (m.messageId IS NULL OR EXISTS (
        SELECT 1 FROM chat_history_branch_messages b WHERE b.conversation_id=c.id AND b.message_id=m.messageId
          AND b.branch_id=CASE WHEN ?5='manual' THEN coalesce(m.sourceBranch,c.active_branch_id)
            WHEN c.id=?7 THEN ?8 ELSE c.active_branch_id END
          AND (?5='manual' OR c.id<>?7 OR b.position<?10)
          AND NOT EXISTS (SELECT 1 FROM ds_deepseek_source_messages x WHERE x.native_message_id=b.message_id)
      ))
      AND (m.sourceBranch IS NULL OR m.messageId IS NOT NULL OR (CASE WHEN c.id=?7 THEN ?8 ELSE c.active_branch_id END)=m.sourceBranch)`,
  JSON.stringify({ profile: profile.map(row => row.sourceId), roles: roles.map(row => row.sourceId) }),
  auto?.mode ?? "manual", scope.roleRef, auto?.conversationId ?? null, auto?.branchId ?? null,
  auto?.revision ?? null, auto?.beforePosition ?? null, auto?.beforeTimestamp ?? null)
    .all<VerifiedHistoryDocument>();
  return results;
}

async function readSessionDocuments(db: D1Database, actor: EligibilityActor, candidates: HistoryIndexCandidate[], scope: SearchScope) {
  const local = candidates.filter(candidate => candidate.kind === "conversation" || candidate.kind === "summary");
  if (!local.length) return [];
  const auto = automaticScope(scope) ? scope : null;
  if (auto && !auto.layers.conversation) return [];
  const pairs = new Map<string, { conversationId: string; branchId: string }>();
  if (auto) {
    pairs.set(JSON.stringify([auto.conversationId, auto.branchId]), auto);
  } else {
    for (const { conversationId, branchId } of local) {
      if (conversationId && branchId && pairs.size < 8) pairs.set(JSON.stringify([conversationId, branchId]), { conversationId, branchId });
    }
  }
  const documents: VerifiedHistoryDocument[] = [];
  for (const selection of pairs.values()) {
    const { conversationId, branchId } = selection;
    const meta = await query(db, actor, `SELECT c.title,c.created_at AS timestamp,c.revision AS historyRevision,
      ${scopeRole} AS roleRef,c.archived_at AS archivedAt
      FROM conversations c WHERE c.id=?4 AND ${owner} AND c.deleted_at IS NULL
      AND (?5 IS NULL OR ${scopeRole}=?5)
      AND EXISTS(SELECT 1 FROM chat_history_branches b WHERE b.id=?6 AND b.conversation_id=c.id)`,
    conversationId, scope.roleRef, branchId).first<{
      title: string; timestamp: string; historyRevision: number; roleRef: string; archivedAt: string | null;
    }>();
    if (!meta || (!auto && automaticScope(scope) === false
      && ((scope.scope === "active" && meta.archivedAt) || (scope.scope === "archived" && !meta.archivedAt)))) continue;
    const matches = local.filter(row => row.conversationId === conversationId
      && (auto || row.branchId === branchId));
    const modelScope = { conversationId, branchId, historyRevision: auto?.revision ?? meta.historyRevision };
    const snapshot = auto
      ? await loadConversationMemoryContext(db, actor, modelScope, auto.beforePosition, auto.layers.summary)
      : await readMemorySnapshot(db, actor, modelScope);
    for (const m of snapshot.memories) {
      if (!matches.some(row => row.kind === "conversation" && row.sourceId === m.id) || m.recallState !== "active"
        || (auto?.beforeTimestamp && Date.parse(m.updatedAt) >= Date.parse(auto.beforeTimestamp))) continue;
      documents.push({ kind: "conversation", sourceId: m.id, content: m.content, title: meta.title,
        roleRef: meta.roleRef, eventAt: m.eventAt, conversationId, branchId,
        historyRevision: m.source?.historyRevision ?? meta.historyRevision, messageId: m.source?.messageId ?? null,
        attemptId: m.source?.attemptId ?? null, timestamp: m.createdAt, origin: "ds", status: "confirmed",
        sourceVersion: m.revision, conversationRevision: meta.historyRevision, effectiveAt: m.updatedAt, fragmentOffset: 0 });
    }
    const summary = snapshot.summary;
    if (summary?.state === "current" && summary.coverage && matches.some(row => row.kind === "summary" && row.branchId === branchId)) {
      documents.push({ kind: "summary", sourceId: branchId, content: summary.content, title: meta.title,
        roleRef: meta.roleRef, eventAt: null, conversationId, branchId, historyRevision: summary.historyRevision,
        messageId: summary.coverage.messageId, attemptId: summary.coverage.attemptId,
        timestamp: summary.updatedAt, origin: "ds", status: "derived", sourceVersion: summary.revision,
        conversationRevision: meta.historyRevision, effectiveAt: summary.updatedAt, fragmentOffset: 0 });
    }
  }
  return documents;
}

export async function verifyHistoryCandidates(db: D1Database, actor: EligibilityActor,
  candidates: HistoryIndexCandidate[], scope: SearchScope) {
  const groups = await Promise.all([
    readRawDocuments(db, actor, candidates, scope),
    readLongTermDocuments(db, actor, candidates, scope),
    readSessionDocuments(db, actor, candidates, scope),
  ]);
  if (automaticScope(scope) && !await verifyAutomaticHistoryScope(db, actor, scope)) return [];
  return groups.flat();
}

export async function oldTurnTimestamp(db: D1Database, actor: EligibilityActor, conversationId: string, messageId: string) {
  return query(db, actor, `SELECT m.created_at FROM chat_messages m JOIN conversations c ON c.id=m.conversation_id
    WHERE ${owner} AND c.id=?4 AND m.id=?5`, conversationId, messageId).first<string>("created_at");
}
