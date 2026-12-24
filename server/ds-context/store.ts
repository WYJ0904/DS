import { contextSummaryKinds, type ContextSummaryEntry, type ContextSummaryScope, type ContextSummarySource,
  type ContextSummaryView } from "../contracts/ds-context";
import type { EligibilityActor } from "../ds-eligibility/store";
import type { ExactPriceAmount } from "../contracts/ds-pricing";
import { isId, query } from "../ds-history/store";
import { currentMemoryValidity } from "../ds-intelligent-memory/validity";
import { afterHistoryPrivacyBoundary } from "../ds-history-retrieval/privacy";
import { contextScopeBindings, hasContextSummarySchema, summaryConversationEnabled, summaryOwner, summaryRole } from "./settings";

export const summaryLimits = { entries: 24, refsPerEntry: 3, entryBytes: 384, memoryRefs: 12, batchTurns: 12 };
const utf8 = new TextEncoder();
const kinds = new Set<string>(contextSummaryKinds);
const sourceKey = (source: ContextSummarySource) => JSON.stringify([source.messageId, source.attemptId, source.position]);
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : null;
export function normalizeSummaryEntries(value: unknown, allowed?: ReadonlySet<string>) {
  if (!Array.isArray(value) || value.length > summaryLimits.entries) return null;
  const entries: ContextSummaryEntry[] = [];
  for (const item of value) {
    const row = object(item);
    if (!row || Object.keys(row).length !== 3 || typeof row.kind !== "string" || !kinds.has(row.kind)
      || typeof row.text !== "string" || !row.text.trim() || utf8.encode(row.text).length > summaryLimits.entryBytes
      || !Array.isArray(row.sources) || !row.sources.length || row.sources.length > summaryLimits.refsPerEntry) return null;
    const sources: ContextSummarySource[] = [];
    for (const value of row.sources) {
      const origin = object(value);
      if (!origin || Object.keys(origin).length !== 3 || !isId(origin.messageId)
        || (origin.attemptId !== null && !isId(origin.attemptId)) || typeof origin.position !== "number"
        || !Number.isSafeInteger(origin.position) || origin.position < 1) return null;
      const source = { messageId: origin.messageId, attemptId: origin.attemptId, position: origin.position };
      if (allowed && !allowed.has(sourceKey(source))) return null;
      if (!sources.some(existing => sourceKey(existing) === sourceKey(source))) sources.push(source);
    }
    if (["fact", "preference", "constraint"].includes(row.kind) && sources.every(source => source.attemptId !== null)) return null;
    entries.push({ kind: row.kind as ContextSummaryEntry["kind"], text: row.text.trim(), sources });
  }
  return entries;
}

export const evidenceKeys = (sources: readonly ContextSummarySource[]) => new Set(sources.map(sourceKey));

export interface MemoryReference {
  id: string;
  revision: number;
}
export interface SummaryRecord extends Omit<ContextSummaryView, "entries" | "content" | "branchId" | "currentHistoryRevision"> {
  entriesJson: string;
  memoryRefsJson: string;
  oldestSourceAt: string;
  newestSourceAt: string;
  expiresAt: string;
  previousId: string | null;
}
const summaryProjection = "sm.id,sm.conversation_id AS conversationId,sm.branch_id AS sourceBranchId,sm.revision,"
  + " sm.history_revision AS historyRevision,sm.from_position AS fromPosition,sm.through_position AS throughPosition,"
  + " sm.created_at AS createdAt,sm.provider,sm.model,sm.usage_event_id AS usageEventId,sm.entries_json AS entriesJson,"
  + " sm.memory_refs_json AS memoryRefsJson,sm.oldest_source_at AS oldestSourceAt,sm.newest_source_at AS newestSourceAt,"
  + " sm.expires_at AS expiresAt,sm.previous_id AS previousId";

export const selectedSummaryScope = "SELECT c.id,c.user_id,c.active_branch_id AS branchId,c.revision,"
  + summaryRole + " AS roleRef FROM conversations c WHERE " + summaryOwner + " AND " + summaryConversationEnabled;
export const summaryPrivacyBoundary = afterHistoryPrivacyBoundary("s.user_id", "s.roleRef", "s.id", "OLDEST_SOURCE")
  + " AND NOT EXISTS(SELECT 1 FROM ds_profile_memory_settings p WHERE p.user_id=s.user_id AND p.automation_blocked_until>0"
  + " AND julianday(OLDEST_SOURCE)<=julianday(p.automation_blocked_until-2592000,'unixepoch'))"
  + " AND NOT EXISTS(SELECT 1 FROM ds_role_memories r WHERE r.user_id=s.user_id AND r.role_ref=s.roleRef AND r.deleted_at IS NOT NULL"
  + " AND julianday(OLDEST_SOURCE)<=julianday(r.deleted_at))"
  + " AND NOT EXISTS(SELECT 1 FROM ds_role_memory_clear_tokens t WHERE t.user_id=s.user_id AND t.role_ref=s.roleRef"
  + " AND t.consumed=1 AND t.count>0 AND julianday(OLDEST_SOURCE)<=julianday(t.expires_at,'unixepoch'))"
  + " AND NOT EXISTS(SELECT 1 FROM ds_conversation_memories d WHERE d.user_id=s.user_id AND d.conversation_id=s.id"
  + " AND d.deleted_at IS NOT NULL AND julianday(OLDEST_SOURCE)<=julianday(d.deleted_at))";
export const visibleAttempt = "SELECT ba.attempt_id FROM chat_history_branch_attempts ba"
  + " WHERE ba.branch_id=bm.branch_id AND ba.message_id=bm.message_id ORDER BY ba.position DESC LIMIT 1";
export const rawMessagePermission = "NOT EXISTS(SELECT 1 FROM ds_deepseek_source_messages src"
  + " WHERE src.native_message_id=bm.message_id AND src.native_attempt_id IS NULL AND src.context_eligible=0)";
export const rawAttemptPermission = "NOT EXISTS(SELECT 1 FROM ds_deepseek_source_messages src"
  + " WHERE src.native_attempt_id=a.id AND src.context_eligible=0)";
export const currentMemoryReference = "m.user_id=s.user_id AND m.conversation_id=s.id"
  + " AND m.deleted_at IS NULL AND m.authorized=1 AND m.user_confirmed=1"
  + currentMemoryValidity("conversation")
  + " AND EXISTS(SELECT 1 FROM ds_conversation_memory_settings recall WHERE recall.conversation_id=s.id"
  + " AND recall.user_id=s.user_id AND recall.enabled=1)"
  + " AND ((m.branch_id=s.branchId AND m.source_message_id IS NULL) OR EXISTS(SELECT 1 FROM chat_history_branch_messages bm"
  + " JOIN chat_messages origin ON origin.id=bm.message_id AND origin.conversation_id=s.id"
  + " WHERE bm.branch_id=s.branchId AND bm.message_id=m.source_message_id AND bm.position<?8"
  + " AND " + rawMessagePermission + " AND " + summaryPrivacyBoundary.replaceAll("OLDEST_SOURCE", "origin.created_at")
  + " AND (m.source_attempt_id IS NULL OR (m.source_attempt_id=(" + visibleAttempt + ")"
  + " AND EXISTS(SELECT 1 FROM chat_history_attempts a WHERE a.id=m.source_attempt_id AND a.state IN('done','length') AND "
  + rawAttemptPermission + "))))) AND (?9 IS NULL OR julianday(m.updated_at)<julianday(?9))";
const currentSourceReferences = "NOT EXISTS(SELECT 1 FROM json_each(sm.entries_json) entry,json_each(entry.value,'$.sources') evidence"
  + " WHERE NOT EXISTS(SELECT 1 FROM chat_history_branch_messages bm JOIN chat_messages m"
  + " ON m.id=bm.message_id AND m.conversation_id=s.id AND m.role='user'"
  + " WHERE bm.branch_id=s.branchId AND bm.message_id=json_extract(evidence.value,'$.messageId')"
  + " AND bm.position=json_extract(evidence.value,'$.position') AND bm.position<?8 AND " + rawMessagePermission
  + " AND (json_extract(evidence.value,'$.attemptId') IS NULL OR EXISTS(SELECT 1 FROM chat_history_attempts a"
  + " WHERE a.id=json_extract(evidence.value,'$.attemptId') AND a.id=(" + visibleAttempt + ") AND a.state IN('done','length')"
  + " AND " + rawAttemptPermission + " AND (?9 IS NULL OR julianday(a.updated_at)<julianday(?9))))))";
export const cutoff = (scope: ContextSummaryScope) => scope.beforePosition ?? Number.MAX_SAFE_INTEGER;
const scopeTime = (scope: ContextSummaryScope) => scope.beforeTimestamp ?? null;

export async function readContextSummaryRecord(db: D1Database, actor: EligibilityActor, scope: ContextSummaryScope, knownSchema = false) {
  if (!knownSchema && !await hasContextSummarySchema(db)) return null;
  const result = await query(db, actor,
    "WITH RECURSIVE s AS (" + selectedSummaryScope + "), paths(branchId,lim,depth) AS ("
      + " SELECT branchId,?8,0 FROM s UNION ALL"
      + " SELECT child.parent_branch_id,min(paths.lim,fork.position,coalesce(barrier.position,?8)),paths.depth+1"
      + " FROM paths JOIN chat_history_branches child ON child.id=paths.branchId"
      + " JOIN chat_history_branch_messages fork ON fork.branch_id=child.parent_branch_id AND fork.message_id=child.fork_message_id"
      + " LEFT JOIN ds_context_branch_boundaries barrier ON barrier.branch_id=child.id WHERE paths.depth<32"
      + ") SELECT " + summaryProjection + ",t.measured_json AS measuredJson FROM s JOIN paths"
      + " JOIN ds_context_summaries sm ON sm.branch_id=paths.branchId AND sm.conversation_id=s.id AND sm.user_id=s.user_id"
      + " JOIN ds_context_compression_settings policy ON policy.user_id=s.user_id AND policy.authorized=1 AND policy.enabled=1"
      + " JOIN ds_intelligent_memory_tasks t ON t.usage_event_id=sm.usage_event_id AND t.account_id=s.user_id"
      + " AND t.task='compress' AND t.conversation_id=sm.conversation_id AND t.branch_id=sm.branch_id"
      + " AND t.source_revision=sm.history_revision AND t.provider=sm.provider AND t.model=sm.model"
      + " AND t.cancel_requested=0 AND (t.settlement_id IS NOT NULL OR EXISTS (SELECT 1 FROM ds_unbilled_usage u"
      + " WHERE u.id=t.usage_event_id AND u.account_id=t.account_id AND u.activity='compression' AND u.state='settled'))"
      + " WHERE sm.role_ref=s.roleRef AND sm.invalidated=0 AND sm.history_revision<=s.revision"
      + " AND sm.through_position<paths.lim AND julianday(sm.expires_at)>julianday(?10)"
      + " AND (?9 IS NULL OR julianday(sm.newest_source_at)<julianday(?9))"
      + " AND " + summaryPrivacyBoundary.replaceAll("OLDEST_SOURCE", "sm.oldest_source_at")
      + " AND NOT EXISTS(SELECT 1 FROM json_each(sm.memory_refs_json) ref WHERE NOT EXISTS("
      + " SELECT 1 FROM ds_conversation_memories m WHERE m.id=json_extract(ref.value,'$.id')"
      + " AND m.revision=json_extract(ref.value,'$.revision') AND " + currentMemoryReference + "))"
      + " AND " + currentSourceReferences
      + " ORDER BY sm.through_position DESC,paths.depth ASC,sm.revision DESC LIMIT 1",
    ...contextScopeBindings(scope), cutoff(scope), scopeTime(scope), new Date().toISOString(),
  ).first<Omit<SummaryRecord, "actualMicros"> & { measuredJson: string | null }>();
  if (!result) return null;
  const { measuredJson, ...summary } = result;
  const amount = measuredJson ? JSON.parse(measuredJson).sale as ExactPriceAmount | null : null;
  const actual = amount?.currency.code === "USD" && amount.currency.minorUnitExponent === 2
    ? Number((BigInt(amount.minorUnits.numerator) * 10_000n + BigInt(amount.minorUnits.denominator) - 1n)
      / BigInt(amount.minorUnits.denominator)) : null;
  return { ...summary, actualMicros: actual !== null && Number.isSafeInteger(actual) && actual >= 0 ? actual : null };
}

export async function readContextSummary(db: D1Database, actor: EligibilityActor,
  scope: ContextSummaryScope): Promise<ContextSummaryView | null> {
  const record = await readContextSummaryRecord(db, actor, scope);
  if (!record) return null;
  const { entriesJson, memoryRefsJson: _, oldestSourceAt: _old, newestSourceAt: _new, expiresAt: _expires,
    previousId: _prior, ...summary } = record;
  const entries = normalizeSummaryEntries(JSON.parse(entriesJson));
  if (!entries?.length) return null;
  return { ...summary, branchId: scope.branchId, currentHistoryRevision: scope.revision, entries,
    content: entries.map(({ kind, text }) => "[" + kind + "] " + text).join("\n") };
}
