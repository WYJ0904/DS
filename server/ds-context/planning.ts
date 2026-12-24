import type { ContextSummaryEntry, ContextSummaryScope, ContextSummarySource } from "../contracts/ds-context";
import type { EligibilityActor } from "../ds-eligibility/store";
import { query } from "../ds-history/store";
import type { MemoryTaskAttribution } from "../ds-memory/model-cost";
import { contextScopeBindings } from "./settings";
import {
  currentMemoryReference, cutoff, evidenceKeys, normalizeSummaryEntries, rawAttemptPermission, rawMessagePermission,
  readContextSummaryRecord, selectedSummaryScope, summaryLimits, summaryPrivacyBoundary, visibleAttempt,
  type MemoryReference, type SummaryRecord,
} from "./store";

const utf8 = new TextEncoder();
const maxInputBytes = 48_000;
const recentTurns = 8;
const expiryMs = 90 * 24 * 60 * 60 * 1000;
interface RawTurn {
  messageId: string;
  attemptId: string | null;
  position: number;
  prompt: string;
  answer: string | null;
  createdAt: string;
  updatedAt: string;
}
interface ConsentMemory extends MemoryReference {
  content: string;
  category: string;
  updatedAt: string;
  sourceMessageId: string | null;
}
export interface ContextCompressionPlan {
  scope: ContextSummaryScope;
  parent: SummaryRecord | null;
  previousEntries: ContextSummaryEntry[];
  previousVersion: number;
  settingsRevision: number;
  raw: RawTurn[];
  memories: ConsentMemory[];
  memoryRefs: MemoryReference[];
  sourceChars: number;
  fromPosition: number;
  throughPosition: number;
  oldestSourceAt: string;
  newestSourceAt: string;
}

// Limit oversized turns at read time so one pasted document cannot block
// every subsequent batch. Both edges keep original wording and source IDs.
const excerpt = (column: string, limit: number) => {
  const tail = Math.floor(limit / 3);
  return "CASE WHEN length(" + column + ")>" + limit + " THEN substr(" + column + ",1," + (limit - tail)
    + ")||char(10)||'[DS: source middle omitted]'||char(10)||substr(" + column + ",-" + tail + ") ELSE " + column + " END";
};
const rawWindow = (limit: number) => "SELECT bm.message_id AS messageId,a.id AS attemptId,bm.position,"
  + excerpt("m.content", limit) + " AS prompt," + excerpt("a.answer", limit) + " AS answer,"
  + " m.created_at AS createdAt,coalesce(a.updated_at,m.created_at) AS updatedAt"
  + " FROM s JOIN chat_history_branch_messages bm ON bm.branch_id=s.branchId"
  + " JOIN chat_messages m ON m.id=bm.message_id AND m.conversation_id=s.id AND m.role='user'"
  + " LEFT JOIN chat_history_attempts a ON a.id=(" + visibleAttempt + ") AND a.state IN('done','length') AND " + rawAttemptPermission
  + " WHERE bm.position>?10 AND bm.position<?8 AND " + rawMessagePermission
  + " AND (?9 IS NULL OR (julianday(m.created_at)<julianday(?9) AND (a.id IS NULL OR julianday(a.updated_at)<julianday(?9))))"
  + " AND " + summaryPrivacyBoundary.replaceAll("OLDEST_SOURCE", "m.created_at");
const queryArgs = (scope: ContextSummaryScope, from: number) =>
  [...contextScopeBindings(scope), cutoff(scope), scope.beforeTimestamp ?? null, from] as const;

export async function planContextCompression(db: D1Database, actor: EligibilityActor, scope: ContextSummaryScope, inputBytes = maxInputBytes) {
  const head = await query(db, actor, "WITH s AS (" + selectedSummaryScope + ")"
    + " SELECT coalesce((SELECT max(position) FROM chat_history_branch_messages WHERE branch_id=s.branchId),0) AS tail,"
    + " p.revision AS settingsRevision,"
    + " coalesce((SELECT max(revision) FROM ds_context_summaries WHERE branch_id=s.branchId),0) AS previousVersion"
    + " FROM s JOIN ds_context_compression_settings p ON p.user_id=s.user_id AND p.enabled=1 AND p.authorized=1",
  ...contextScopeBindings(scope)).first<{ tail: number; previousVersion: number; settingsRevision: number }>();
  if (!head) return null;
  const beforePosition = Math.min(cutoff(scope), head.tail + 1 - recentTurns);
  const target = { ...scope, beforePosition };
  if (beforePosition <= 1) return null;
  const parent = await readContextSummaryRecord(db, actor, target, true);
  const previousEntries = parent ? normalizeSummaryEntries(JSON.parse(parent.entriesJson)) : [];
  if (!previousEntries) return null;
  const from = parent?.throughPosition ?? 0;
  const sourceChars = Math.max(64, Math.floor(inputBytes / (summaryLimits.batchTurns * 4)));
  const { results: candidates } = await query(db, actor, "WITH s AS (" + selectedSummaryScope + ") "
    + rawWindow(sourceChars) + " ORDER BY bm.position LIMIT " + summaryLimits.batchTurns,
  ...queryArgs(target, from)).all<RawTurn>();
  if (!candidates.length) return null;
  const { results: memories } = await query(db, actor, "WITH s AS (" + selectedSummaryScope + ")"
    + " SELECT m.id,m.revision,m.content,m.category,m.updated_at AS updatedAt,m.source_message_id AS sourceMessageId"
    + " FROM s JOIN ds_conversation_memories m ON m.conversation_id=s.id"
    + " WHERE " + currentMemoryReference + " ORDER BY m.updated_at DESC,m.id LIMIT 6",
  ...contextScopeBindings(target), beforePosition, target.beforeTimestamp ?? null).all<ConsentMemory>();
  const memoryRefs: MemoryReference[] = parent ? JSON.parse(parent.memoryRefsJson) : [];
  const selectedMemories = memories.filter(({ id, revision }) => {
    if (memoryRefs.some(m => m.id === id && m.revision === revision)) return true;
    if (memoryRefs.length >= summaryLimits.memoryRefs) return false;
    memoryRefs.push({ id, revision });
    return true;
  });
  const raw: RawTurn[] = [];
  for (const turn of candidates) {
    const proposed = [...raw, turn];
    if (utf8.encode(JSON.stringify({ previousEntries, raw: proposed, memories: selectedMemories })).length > inputBytes) break;
    raw.push(turn);
  }
  const first = raw[0];
  const last = raw.at(-1);
  if (!first || !last) return null;
  const oldest = [...raw.map(turn => turn.createdAt), ...(parent ? [parent.oldestSourceAt] : [])].sort()[0];
  const newest = [...raw.flatMap(turn => [turn.createdAt, turn.updatedAt]), ...selectedMemories.map(memory => memory.updatedAt),
    ...(parent ? [parent.newestSourceAt] : [])].sort().at(-1)!;
  return { scope: target, parent, previousEntries, previousVersion: head.previousVersion, settingsRevision: head.settingsRevision,
    raw, memories: selectedMemories, memoryRefs, sourceChars,
    fromPosition: parent?.fromPosition ?? first.position, throughPosition: last.position, oldestSourceAt: oldest,
    newestSourceAt: newest } satisfies ContextCompressionPlan;
}

export function readPlanEntries(plan: ContextCompressionPlan, payload: unknown, live = false) {
  const previous = plan.previousEntries.flatMap(entry => entry.sources);
  const newSources = plan.raw.flatMap(({ messageId, attemptId, position }): ContextSummarySource[] =>
    [{ messageId, attemptId: null, position }, ...(attemptId === null ? [] : [{ messageId, attemptId, position }])]);
  const body = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  if (!body || Object.keys(body).length !== 1) return null;
  const allowed = evidenceKeys([...previous, ...newSources]);
  const entries = live && Array.isArray(body.entries)
    ? body.entries.slice(0, summaryLimits.entries).flatMap(entry => normalizeSummaryEntries([entry], allowed) ?? [])
    : normalizeSummaryEntries(body.entries, allowed);
  if (!entries) return null;
  const boundedFacts = new Set(["fact", "preference", "constraint", "agreement"]);
  const affirmed = /^(?:我确认[：:]|I confirm[：:])\s*\S/iu;
  const hypothetical = /[?？]|\b(?:hypothetically|fiction(?:al)?|imagine|what if|suppose)\b|假设|如果|虚构|角色扮演/iu;
  const validated: ContextSummaryEntry[] = [];
  for (const entry of entries) {
    if (!boundedFacts.has(entry.kind)) {
      validated.push(entry);
      continue;
    }
    const sources = entry.sources.filter(source => source.attemptId === null);
    const confirmed = sources.some(source => plan.previousEntries.some(old => old.kind === entry.kind && old.text === entry.text
      && old.sources.some(ref => ref.messageId === source.messageId && ref.position === source.position && ref.attemptId === null))
      || plan.memories.some(memory => memory.sourceMessageId === source.messageId && memory.content === entry.text));
    if (confirmed) {
      validated.push(entry);
      continue;
    }
    const verbatim = sources.some(source => plan.raw.some(turn => turn.messageId === source.messageId
      && turn.position === source.position && turn.prompt.trim() === entry.text));
    if (!verbatim) {
      if (live) continue;
      return null;
    }
    if (!affirmed.test(entry.text) || hypothetical.test(entry.text)) entry.kind = "continuity";
    validated.push(entry);
  }
  if (!live) return validated;
  const explicitlyConfirmed = plan.raw.flatMap(turn => {
    const text = turn.prompt.trim();
    if (!affirmed.test(text) || hypothetical.test(text) || utf8.encode(text).length > summaryLimits.entryBytes) return [];
    return [{ kind: "fact" as const, text, sources: [{ messageId: turn.messageId, attemptId: null, position: turn.position }] }];
  });
  // Carry exact user-confirmed anchors across batches even when the model
  // omits them. Newer statements take precedence when the window is full.
  const anchors = [...validated.filter(entry => boundedFacts.has(entry.kind)), ...explicitlyConfirmed,
    ...plan.previousEntries.filter(entry => boundedFacts.has(entry.kind))];
  anchors.sort((a, b) => Math.max(...b.sources.map(source => source.position))
    - Math.max(...a.sources.map(source => source.position)));
  const byFact = [...anchors,
    ...validated.filter(entry => !boundedFacts.has(entry.kind))];
  return byFact.filter((entry, index) => byFact.findIndex(candidate => candidate.text === entry.text) === index)
    .slice(0, summaryLimits.entries);
}

export async function writeContextSummary(db: D1Database, actor: EligibilityActor, plan: ContextCompressionPlan,
  settingsRevision: number, attribution: MemoryTaskAttribution, entries: ContextSummaryEntry[], allowAppend = false) {
  const { scope } = plan;
  if (!entries.length || attribution.accountId !== actor.userId || attribution.task !== "compress"
      || attribution.sourceRevision !== scope.revision || attribution.conversationId !== scope.conversationId
      || attribution.branchId !== scope.branchId || attribution.messageId !== plan.raw.at(-1)?.messageId) return null;
  const now = new Date();
  const id = crypto.randomUUID();
  // After a dispatch the same branch can append messages. The bound raw rows,
  // source attempts, settings revision and privacy predicates still have to match.
  const liveScope = allowAppend ? selectedSummaryScope.replace("c.revision=?6", "c.revision>=?6") : selectedSummaryScope;
  const result = await query(db, actor, "WITH s AS (" + liveScope + "), currentRaw AS (" + rawWindow(plan.sourceChars) + ")"
    + " INSERT INTO ds_context_summaries(id,user_id,conversation_id,branch_id,role_ref,revision,history_revision,settings_revision,"
    + "previous_id,provider,model,usage_event_id,from_position,through_position,oldest_source_at,newest_source_at,expires_at,created_at,"
    + "entries_json,memory_refs_json,raw_refs_json)"
    + " SELECT ?11,s.user_id,s.id,s.branchId,s.roleRef,?12+1,?6,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?29"
    + " FROM s JOIN ds_context_compression_settings p ON p.user_id=s.user_id AND p.revision=?13 AND p.enabled=1 AND p.authorized=1"
    + " WHERE coalesce((SELECT max(revision) FROM ds_context_summaries WHERE branch_id=s.branchId),0)=?12"
    + " AND (?14 IS NULL OR EXISTS(SELECT 1 FROM ds_context_summaries previous WHERE previous.id=?14"
    + " AND previous.conversation_id=s.id AND previous.user_id=s.user_id AND previous.invalidated=0"
    + " AND julianday(previous.expires_at)>julianday(?23)))"
    + " AND EXISTS(SELECT 1 FROM ds_intelligent_memory_tasks t WHERE t.id=?27 AND t.usage_event_id=?17 AND t.account_id=s.user_id"
    + " AND t.conversation_id=s.id AND t.branch_id=s.branchId AND t.source_revision=?6 AND t.message_id=?28"
    + " AND t.task='compress' AND t.provider=?15 AND t.model=?16 AND t.cancel_requested=0"
    + " AND (t.settlement_id IS NOT NULL OR EXISTS (SELECT 1 FROM ds_unbilled_usage u"
    + " WHERE u.id=t.usage_event_id AND u.account_id=t.account_id AND u.activity='compression' AND u.state='settled')))"
    + " AND " + summaryPrivacyBoundary.replaceAll("OLDEST_SOURCE", "?20")
    + " AND NOT EXISTS(SELECT 1 FROM json_each(?26) pending WHERE NOT EXISTS(SELECT 1 FROM currentRaw r"
    + " WHERE r.messageId=json_extract(pending.value,'$.messageId') AND r.position=json_extract(pending.value,'$.position')"
    + " AND r.attemptId IS json_extract(pending.value,'$.attemptId') AND r.prompt=json_extract(pending.value,'$.prompt')"
    + " AND r.answer IS json_extract(pending.value,'$.answer') AND r.createdAt=json_extract(pending.value,'$.createdAt')"
    + " AND r.updatedAt=json_extract(pending.value,'$.updatedAt')))"
    + " AND NOT EXISTS(SELECT 1 FROM json_each(?25) ref WHERE NOT EXISTS("
    + " SELECT 1 FROM ds_conversation_memories m WHERE m.id=json_extract(ref.value,'$.id')"
    + " AND m.revision=json_extract(ref.value,'$.revision') AND " + currentMemoryReference + "))"
    + " ON CONFLICT(usage_event_id) DO NOTHING RETURNING id",
    ...queryArgs(scope, plan.parent?.throughPosition ?? 0), id, plan.previousVersion, settingsRevision,
    plan.parent?.id ?? null, attribution.provider, attribution.model, attribution.usageEventId, plan.fromPosition,
    plan.throughPosition, plan.oldestSourceAt, plan.newestSourceAt, new Date(now.getTime() + expiryMs).toISOString(),
    now.toISOString(), JSON.stringify(entries), JSON.stringify(plan.memoryRefs), JSON.stringify(plan.raw), attribution.jobId,
    attribution.messageId, JSON.stringify(plan.raw.map(({ messageId, attemptId, position }) => ({ messageId, attemptId, position }))),
  ).first<{ id: string }>();
  if (result) return result.id;
  const previous = await query(db, actor, "WITH s AS (" + liveScope + ")"
    + " SELECT summary.id FROM s JOIN ds_context_summaries summary ON summary.conversation_id=s.id"
    + " AND summary.branch_id=s.branchId AND summary.user_id=s.user_id AND summary.invalidated=0 WHERE summary.usage_event_id=?8",
  ...contextScopeBindings(scope), attribution.usageEventId).first<{ id: string }>();
  return previous?.id ?? null;
}
