import {
  intelligentMemoryLayers, isAuthorizationOnlyMemoryOperation, isIntelligentMemoryId, isIntelligentMemoryRevision, isIntelligentMemoryText,
  parseIntelligentMemoryOperation, parseIntelligentMemorySource,
  type IntelligentMemoryCandidate, type IntelligentMemoryChange, type IntelligentMemoryConflict,
  type IntelligentMemoryLayer, type IntelligentMemoryOperation, type IntelligentMemoryOrigin,
  type IntelligentMemoryProposal, type IntelligentMemoryReason,
  type IntelligentMemoryReceipt, type IntelligentMemorySource, type IntelligentMemorySourceView,
} from "../contracts/ds-intelligent-memory";
import { normalizeMemoryContent, type MemoryCategory } from "../contracts/ds-memory";
import { builtinRoleRefs } from "../contracts/ds-roles";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { owner, query } from "../ds-history/store";
import { afterHistoryPrivacyBoundary, conversationAllowsMemoryAutomation } from "../ds-history-retrieval/privacy";
import { retrievalActor } from "../ds-history-retrieval/settings";
import { hasUntrustedMemoryInstruction, isSensitiveMemoryEvidence, isTemporaryMemoryEvidence, memoryEvidenceTerms } from "./evidence";
import { currentMemoryValidity } from "./validity";

type Binding = string | number | null;
type ProposalInput = {
  id: string;
  source: IntelligentMemorySource;
  operation: IntelligentMemoryOperation;
  origin: IntelligentMemoryOrigin;
  provider?: string | null;
  model?: string | null;
  taskId?: string | null;
  independentCost?: boolean;
  automaticSettingsRevision?: number;
};
type ProposalRow = Omit<IntelligentMemoryProposal, "source" | "operation" | "independentCost"> &
  Omit<IntelligentMemorySourceView, "content"> & {
    operationJson: string | null;
    independentCost: number;
    sourceDigest: string;
    requestDigest: string;
    resultTargetId: string | null;
  };
type CanonicalRow = Omit<IntelligentMemoryCandidate, "confirmed" | "authorized" | "explicit"> & {
  confirmed: number;
  authorized: number;
  explicit: number;
  sensitive: number;
  factStatus: "current" | "historical" | null;
  factConfirmed: number | null;
  category: string;
  eventAt: string | null;
  sourceConversationId: string | null;
  sourceBranchId: string | null;
  sourceMessageId: string | null;
  sourceHistoryRevision: number | null;
  roleRef: string | null;
  visibility: "private" | "shared";
};
type ChangeRow = Omit<IntelligentMemoryChange, "source" | "independentCost" | "confirmed" | "canUndo"> & {
  independentCost: number;
  confirmed: number;
  undoSnapshot: string | null;
  undoneBy: string | null;
  priorFrom: string | null;
  priorUntil: string | null;
  validFrom: string | null;
  validUntil: string | null;
};
type CanonicalMeta = {
  factKey: string | null;
  validFrom: string | null;
  validUntil: string | null;
  status: "current" | "historical";
  nature: "fact" | "fiction";
  confirmed: boolean;
};
type Normalized = { operation: IntelligentMemoryOperation & { layer: IntelligentMemoryLayer };
  conflict: IntelligentMemoryConflict; reason: IntelligentMemoryReason };
type Write = { layer: IntelligentMemoryLayer; id: string; revision: number; statements: D1PreparedStatement[] };

const tables: Record<IntelligentMemoryLayer, string> = {
  profile: "ds_profile_memories",
  role: "ds_role_memories",
  conversation: "ds_conversation_memories",
};
const nowSql = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const roleColumn = "coalesce(c.role_ref,c.role_key,'general')";
const builtinRoles = builtinRoleRefs.map(role => "'" + role + "'").join(",");
const activeRole = "(" + roleColumn + " IN (" + builtinRoles + ") OR EXISTS (SELECT 1 FROM ds_roles r"
  + " WHERE r.id=" + roleColumn + " AND r.user_id=?3 AND r.status='active'))";
const encoder = new TextEncoder();
const nonLiteral = /假如|假设|假定|如果我是|开玩笑|反讽|编的|假装|乱说|引用|他说|她说|别人说|角色扮演|小说|虚构|(?:\b(?:pretend|hypothetically|suppose|joking|sarcasm|roleplay|in my novel|quoted|he said|she said)\b)|(?:もし|仮に|冗談|小説|架空|引用)/iu;
const autoDeclaration = /^(?:我(?:现在|目前|已经|通常|一直|更)?(?:喜欢|不喜欢|偏好|住在|搬到|学习|工作|从事|正在)|i\s+(?:now\s+|currently\s+|usually\s+)?(?:prefer|like|live|moved|study|work)\b|私(?:は|の))/iu;
const correction = /(?:不再|已经|现在|更喜欢|改成|变成|改为|搬到|纠正|不对|其实|(?:\b(?:now|actually|correct|moved|no longer|instead|changed)\b)|(?:今は|現在は|変更|引っ越))/iu;
const sourceLimit = 16_000;

function invalid(): never { throw new HistoryError("INVALID_REQUEST", 400); }
function stale(): never { throw new HistoryError("MEMORY_REVISION_CONFLICT", 409); }
function missing(): never { throw new HistoryError("MEMORY_NOT_FOUND", 404); }
function sourceUnavailable(): never { throw new HistoryError("MEMORY_SOURCE_UNAVAILABLE", 409); }

async function sha256(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function normalized(value: string) {
  return normalizeMemoryContent(value);
}

function duplicateValue(value: string) {
  return normalized(value).trim().replace(/[。.!！？?]+$/u, "").trim();
}

function profileCategory(content: string): MemoryCategory {
  if (/喜欢|偏好|习惯的称呼|称呼我|\b(?:prefer|like|dislike|go by)\b/iu.test(content)) return "preference";
  if (/平时|通常|每(?:天|晚|周|月)|\b(?:usually|every day|every week)\b/iu.test(content)) return "routine";
  if (/住在|搬到|来自|从事|\b(?:live in|moved to|work at)\b/iu.test(content)) return "background";
  return "other";
}

export async function hasIntelligentMemorySchema(db: D1Database) {
  const count = await db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN"
    + " ('ds_intelligent_memory_proposals','ds_intelligent_memory_changes','ds_intelligent_memory_facts')")
    .first<number>("n");
  return count === 3;
}

function sourceLookup(conversation: string, branch: string, message: string, minimumRevision: string,
  afterPrivacy: string, extra = "") {
  return [
    " FROM conversations c JOIN chat_history_branch_messages bm ON bm.conversation_id=c.id"
      + " AND bm.branch_id=c.active_branch_id JOIN chat_messages m ON m.id=bm.message_id AND m.conversation_id=c.id",
    " WHERE " + owner + " AND " + activeRole + " AND c.id=" + conversation + " AND c.active_branch_id=" + branch
      + " AND m.id=" + message + " AND c.revision>=" + minimumRevision + " AND c.archived_at IS NULL AND c.deleted_at IS NULL",
    " AND m.role='user' AND length(CAST(m.content AS BLOB)) BETWEEN 1 AND " + sourceLimit + " AND julianday(m.created_at) IS NOT NULL",
    " AND NOT EXISTS (SELECT 1 FROM ds_deepseek_source_sessions d WHERE d.conversation_id=c.id)"
      + " AND NOT EXISTS (SELECT 1 FROM ds_deepseek_source_messages d WHERE d.conversation_id=c.id AND d.native_message_id=m.id)",
    " AND (" + afterPrivacy + "=0 OR (" + afterHistoryPrivacyBoundary("?3", roleColumn, "c.id", "m.created_at")
      + " AND " + conversationAllowsMemoryAutomation("?3", "c.id")
      + " AND NOT EXISTS (SELECT 1 FROM ds_profile_memory_settings s WHERE s.user_id=?3 AND s.automation_blocked_until>0"
      + " AND julianday(m.created_at)<=julianday(s.automation_blocked_until-2592000,'unixepoch'))"
      + " AND NOT EXISTS (SELECT 1 FROM ds_role_memories r WHERE r.user_id=?3 AND r.role_ref=" + roleColumn
      + " AND r.deleted_at IS NOT NULL AND julianday(m.created_at)<=julianday(r.deleted_at))"
      + " AND NOT EXISTS (SELECT 1 FROM ds_role_memory_clear_tokens t WHERE t.user_id=?3 AND t.role_ref=" + roleColumn
      + " AND t.consumed=1 AND t.count>0 AND julianday(m.created_at)<=julianday(t.expires_at,'unixepoch'))"
      + " AND NOT EXISTS (SELECT 1 FROM ds_conversation_memories x WHERE x.user_id=?3 AND x.conversation_id=c.id"
      + " AND x.deleted_at IS NOT NULL AND julianday(m.created_at)<=julianday(x.deleted_at))))",
    extra,
  ].join("");
}

export async function readIntelligentMemorySource(db: D1Database, actor: EligibilityActor,
  input: IntelligentMemorySource, options: { automatic?: boolean } = {}) {
  const source = parseIntelligentMemorySource(input);
  if (!source) return null;
  return query(db, actor, "SELECT c.id AS conversationId,bm.branch_id AS branchId,m.id AS messageId,?7 AS historyRevision,"
    + " c.title," + roleColumn + " AS roleRef,m.content,m.created_at AS timestamp,bm.position"
    + sourceLookup("?4", "?5", "?6", "?7", "?8"),
  source.conversationId, source.branchId, source.messageId, source.historyRevision, Number(options.automatic === true))
    .first<IntelligentMemorySourceView>();
}

function sourceView(row: Omit<IntelligentMemorySourceView, "content">) {
  const { conversationId, branchId, messageId, historyRevision, roleRef, title, timestamp, position } = row;
  return { conversationId, branchId, messageId, historyRevision, roleRef, title, timestamp, position };
}

const scopeFor = (layer: IntelligentMemoryLayer, source: IntelligentMemorySourceView) =>
  layer === "conversation" ? source.conversationId + "|" + source.branchId : source.roleRef;

function storedScope(layer: IntelligentMemoryLayer, role: string, conversation: string, branch: string, shared = false) {
  if (layer === "profile") return shared ? "(m.role_ref=" + role + " OR (m.visibility='shared' AND m.sensitive=0))" : "m.role_ref=" + role;
  if (layer === "role") return "m.role_ref=" + role;
  return "m.conversation_id=" + conversation + " AND m.branch_id=" + branch;
}

function canonicalFields(layer: IntelligentMemoryLayer) {
  const role = layer === "conversation" ? "NULL" : "m.role_ref";
  const conversation = layer === "conversation" ? "m.conversation_id" : "m.source_conversation_id";
  const branch = layer === "profile" ? "f.source_branch_id" : layer === "role" ? "m.source_branch_id" : "m.branch_id";
  const visibility = layer === "profile" ? "m.visibility" : "'private'";
  return "m.id,'" + layer + "' AS layer,m.content,m.revision,m.user_confirmed AS confirmed,m.authorized,m.category,"
    + " CASE WHEN f.revision=m.revision AND f.confirmed=0 THEN 0 ELSE 1 END AS explicit,"
    + " f.fact_key AS factKey,f.valid_from AS validFrom,f.valid_until AS validUntil,f.status AS factStatus,"
    + " coalesce(f.nature,'fact') AS nature,f.confirmed AS factConfirmed,m.source_message_id AS sourceMessageId,"
    + role + " AS roleRef," + conversation + " AS sourceConversationId," + branch + " AS sourceBranchId,"
    + visibility + " AS visibility," + (layer === "profile" ? "m.sensitive" : "0") + " AS sensitive,"
    + (layer === "profile" ? "NULL" : "m.event_at") + " AS eventAt,"
    + (layer === "conversation" ? "m.source_history_revision" : "NULL") + " AS sourceHistoryRevision";
}

function canonicalRows(db: D1Database, actor: EligibilityActor, source: IntelligentMemorySourceView,
  layer: IntelligentMemoryLayer, id: string | null, limit: number, forDispatch = false) {
  const sourceConversation = layer === "conversation" ? "m.conversation_id" : "m.source_conversation_id";
  const trusted = " (" + sourceConversation + " IS NULL OR EXISTS (SELECT 1 FROM conversations h WHERE h.id=" + sourceConversation
    + " AND h.user_id=?3 AND h.archived_at IS NULL AND h.deleted_at IS NULL AND (m.source_message_id IS NULL OR EXISTS ("
    + " SELECT 1 FROM chat_history_branch_messages b JOIN chat_messages v ON v.id=b.message_id AND v.conversation_id=b.conversation_id"
    + " WHERE b.conversation_id=h.id AND b.branch_id=h.active_branch_id AND b.message_id=m.source_message_id AND v.role='user'"
    + " AND NOT EXISTS(SELECT 1 FROM ds_deepseek_source_messages d WHERE d.native_message_id=v.id)))))";
  const settingsScope = layer === "role" ? " AND s.role_ref=m.role_ref"
    : layer === "conversation" ? " AND s.conversation_id=m.conversation_id" : "";
  const withinRecall = " AND EXISTS(SELECT 1 FROM ds_" + layer + "_memory_settings s"
    + " WHERE s.user_id=m.user_id AND s.enabled=1" + settingsScope + ")";
  return query(db, actor, "SELECT " + canonicalFields(layer) + " FROM " + tables[layer]
    + " m LEFT JOIN ds_intelligent_memory_facts f ON f.layer='" + layer + "' AND f.memory_id=m.id AND f.user_id=m.user_id AND f.revision=m.revision"
    + " WHERE m.user_id=?3 AND m.deleted_at IS NULL AND " + retrievalActor + " AND "
    + storedScope(layer, "?4", "?5", "?6", forDispatch) + " AND (?7 IS NULL OR m.id=?7) AND "
    + trusted + (forDispatch ? " AND m.authorized=1 AND m.user_confirmed=1" + withinRecall + currentMemoryValidity(layer) : "")
    + " AND ?5<>'' AND ?6<>'' ORDER BY m.updated_at DESC,m.id DESC LIMIT ?8",
  source.roleRef, source.conversationId, source.branchId, id, limit);
}

function candidate(row: CanonicalRow): IntelligentMemoryCandidate {
  const { id, layer, revision, content, factKey, validFrom, validUntil, nature, confirmed, authorized, explicit } = row;
  return { id, layer, revision, content, factKey, validFrom, validUntil, nature,
    confirmed: confirmed === 1, authorized: authorized === 1, explicit: explicit === 1 };
}

export async function listIntelligentMemoryCandidates(db: D1Database, actor: EligibilityActor,
  input: IntelligentMemorySource, allowed: Record<IntelligentMemoryLayer, boolean>) {
  const source = await readIntelligentMemorySource(db, actor, input, { automatic: true });
  if (!source) return [];
  const layers = intelligentMemoryLayers.filter(layer => allowed[layer]);
  if (!layers.length) return [];
  const terms = memoryEvidenceTerms(source.content);
  if (!terms.size) return [];
  const results = await db.batch<CanonicalRow>(layers.map(layer => canonicalRows(db, actor, source, layer, null, 32, true)));
  return results.flatMap(({ results: rows }) => rows
    .filter(row => row.sensitive === 0 && !isSensitiveMemoryEvidence(row.content)
      && !hasUntrustedMemoryInstruction(row.content))
    .map(row => ({ row, overlap: Array.from(memoryEvidenceTerms(row.content)).filter(term => terms.has(term)).length }))
    .filter(({ overlap }) => overlap > 0)
    .sort((a, b) => b.overlap - a.overlap || b.row.explicit - a.row.explicit)
    .slice(0, 3)
    .map(({ row }) => candidate(row)));
}

async function canonicalTarget(db: D1Database, actor: EligibilityActor, source: IntelligentMemorySourceView,
  layer: IntelligentMemoryLayer, id: string, revision: number) {
  const row = await canonicalRows(db, actor, source, layer, id, 1).first<CanonicalRow>();
  if (!row) return missing();
  if (row.revision !== revision) return stale();
  return row;
}

function operationMeta(operation: IntelligentMemoryOperation, target: CanonicalRow | null, source: IntelligentMemorySourceView,
  confirmed: boolean): CanonicalMeta {
  if (target && isAuthorizationOnlyMemoryOperation(operation.type)) {
    return { factKey: target.factKey, validFrom: target.validFrom, validUntil: target.validUntil,
      status: target.factStatus ?? "current", nature: target.nature, confirmed };
  }
  const validFrom = operation.validFrom ?? (operation.type === "supersede" ? source.timestamp : target?.validFrom ?? source.timestamp);
  const validUntil = operation.validUntil ?? (operation.type === "supersede" ? null : target?.validUntil ?? null);
  if (validFrom !== null && validUntil !== null && validFrom >= validUntil) return invalid();
  const status = validUntil !== null && Date.parse(validUntil) <= Date.now() ? "historical" : "current";
  return { factKey: operation.factKey === null ? target?.factKey ?? null : normalized(operation.factKey),
    validFrom, validUntil, status, nature: operation.nature === "fiction" ? "fiction" : "fact", confirmed };
}

function passive(status: "no_action" | "clarification_required", reason: IntelligentMemoryReason): IntelligentMemoryReceipt {
  return { status, reason };
}

async function normalizeOperation(db: D1Database, actor: EligibilityActor, source: IntelligentMemorySourceView,
  original: IntelligentMemoryOperation, origin: IntelligentMemoryOrigin): Promise<Normalized | IntelligentMemoryReceipt> {
  const { layer } = original;
  if (original.type === "no_action") return passive("no_action", "no_action");
  if (hasUntrustedMemoryInstruction(source.content)) return passive("no_action", "unsupported_source");
  if (original.type === "clarification_required" || !layer) return passive("clarification_required", "ambiguous");
  if (!original.evidence || !normalized(source.content).includes(normalized(original.evidence))) {
    return passive("clarification_required", "unsupported_source");
  }
  const storesContent = ["create", "update", "supersede", "merge", "change_scope", "confirm"].some(type => original.type === type);
  if (storesContent && original.newContent && hasUntrustedMemoryInstruction(original.newContent)) {
    return passive("no_action", "unsupported_source");
  }
  if (storesContent && original.nature === "uncertain") return passive("clarification_required", "ambiguous");
  if (storesContent && original.nature === "fact" && nonLiteral.test(source.content)) return passive("no_action", "unsupported_source");
  if (storesContent && origin === "automatic" && (original.targetLayer ?? layer) !== "conversation"
    && isTemporaryMemoryEvidence(source.content)) return passive("no_action", "unsupported_source");
  if (storesContent && original.nature === "fiction" && (original.targetLayer ?? layer) === "profile") {
    return passive("no_action", "fiction_scope");
  }
  if (storesContent && original.nature === "fiction" && origin === "automatic") {
    return passive("clarification_required", "fiction_scope");
  }
  let target = original.targetId && original.expectedRevision !== null
    ? await canonicalTarget(db, actor, source, layer, original.targetId, original.expectedRevision) : null;
  if (target && original.oldContent !== null && normalized(original.oldContent) !== normalized(target.content)) return stale();
  if (original.relatedTargetId && original.relatedExpectedRevision != null) {
    await canonicalTarget(db, actor, source, layer, original.relatedTargetId, original.relatedExpectedRevision);
  }
  const proposed = original.newContent?.trim() ?? null;
  let type = original.type;
  let conflict: IntelligentMemoryConflict = "new_fact";
  const factKey = original.factKey === null ? target?.factKey ?? null : normalized(original.factKey);
  if (storesContent && !target && proposed !== null) {
    // The per-scope canonical stores are bounded to 100 entries. The same normalization
    // drives existing profile/role duplicates and this check for conversation entries.
    const { results } = await canonicalRows(db, actor, source, layer, null, 100).all<CanonicalRow>();
    const value = duplicateValue(proposed);
    if (value && results.some(row => duplicateValue(row.content) === value)) return passive("no_action", "duplicate");
    const from = original.validFrom ?? source.timestamp;
    const competing = factKey !== null ? results.filter(row => row.factKey === factKey
      && (row.validUntil === null || row.validUntil > from)
      && (original.validUntil === null || row.validFrom === null || original.validUntil > row.validFrom)) : [];
    if (competing.length > 1) return passive("clarification_required", "ambiguous");
    if (competing.length === 1) {
      target = competing[0];
      type = correction.test(source.content) ? "supersede" : "update";
    }
  }
  if (target && (type === "update" || type === "supersede")) {
    if (proposed !== null && normalized(target.content) === normalized(proposed)
      && (original.validFrom === null || original.validFrom === target.validFrom)
      && (original.validUntil === null || original.validUntil === target.validUntil)) return passive("no_action", "duplicate");
    if (original.validFrom !== null && Date.parse(original.validFrom) > Date.now()) return passive("clarification_required", "ambiguous");
    if (type === "supersede" && target.validFrom !== null
      && (original.validFrom ?? source.timestamp) <= target.validFrom) return passive("clarification_required", "ambiguous");
    conflict = type === "supersede" ? "time_change" : correction.test(source.content) ? "correction" : "conflict";
  }
  if (type === "merge" || type === "change_scope") conflict = "conflict";
  const sensitive = Boolean(target?.sensitive || isSensitiveMemoryEvidence((proposed ?? "") + " " + (target?.content ?? "")));
  const reason: IntelligentMemoryReason = sensitive ? "sensitive" : target?.explicit && origin === "automatic" ? "manual_priority"
    : origin === "explicit" ? "explicit" : conflict === "conflict" ? "ambiguous" : "needs_confirmation";
  const mandatory = reason !== "needs_confirmation" || original.confidence !== "high" || original.nature !== "fact"
    || !["create", "update", "supersede"].some(item => item === type)
    || (target !== null && (target.factKey === null || target.factKey !== factKey));
  return { conflict, reason, operation: { ...original, type, layer, factKey, targetId: target?.id ?? null,
    expectedRevision: target?.revision ?? null, oldContent: target?.content ?? null, newContent: proposed,
    requiresConfirmation: mandatory || original.requiresConfirmation } };
}

const proposalFields = "p.id,p.version,p.state,p.operation_json AS operationJson,p.conflict,p.reason,p.origin,p.provider,p.model,"
  + " p.task_id AS taskId,p.independent_cost AS independentCost,p.created_at AS createdAt,p.conversation_id AS conversationId,"
  + " p.branch_id AS branchId,p.source_message_id AS messageId,p.source_revision AS historyRevision,c.title,p.role_ref AS roleRef,"
  + " p.source_timestamp AS timestamp,p.source_position AS position,p.source_digest AS sourceDigest,p.request_digest AS requestDigest,"
  + " p.result_target_id AS resultTargetId";
const ownProposal = "p.user_id=?3 AND " + retrievalActor;
const proposalConversation = " JOIN conversations c ON c.id=p.conversation_id AND c.user_id=p.user_id";
const applyGuard = "EXISTS(SELECT 1 FROM ds_intelligent_memory_proposals p WHERE p.id=?1 AND p.apply_token=?2 AND p.user_id=?3)";

function viewProposal(row: ProposalRow): IntelligentMemoryProposal | undefined {
  const operation = row.operationJson === null ? null : parseIntelligentMemoryOperation(JSON.parse(row.operationJson));
  if (!operation) return undefined;
  return { id: row.id, version: row.version, state: row.state, operation, reason: row.reason, conflict: row.conflict,
    source: sourceView(row), origin: row.origin, provider: row.provider, model: row.model, taskId: row.taskId,
    independentCost: row.independentCost === 1, createdAt: row.createdAt };
}

function proposalById(db: D1Database, actor: EligibilityActor, id: string) {
  return query(db, actor, "SELECT " + proposalFields + " FROM ds_intelligent_memory_proposals p" + proposalConversation
    + " WHERE " + ownProposal + " AND p.id=?4", id).first<ProposalRow>();
}

function readLimit(filter: { limit?: number }) {
  const limit = filter.limit ?? 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return invalid();
  return limit;
}

export async function listMemoryProposals(db: D1Database, actor: EligibilityActor, filter: { limit?: number } = {}) {
  const { results } = await query(db, actor, "SELECT " + proposalFields + " FROM ds_intelligent_memory_proposals p" + proposalConversation
    + " WHERE " + ownProposal + " AND p.state='pending' AND c.archived_at IS NULL AND c.deleted_at IS NULL"
    + " AND c.active_branch_id=p.branch_id AND c.revision>=p.source_revision AND " + roleColumn + "=p.role_ref AND " + activeRole
    + " ORDER BY p.created_at DESC,p.id DESC LIMIT ?4", readLimit(filter)).all<ProposalRow>();
  return results.flatMap(row => {
    const proposal = viewProposal(row);
    return proposal ? [proposal] : [];
  });
}

const changeFields = "v.id,v.proposal_id AS proposalId,v.layer,v.target_id AS targetId,v.revision,v.operation,v.conflict,v.reason,"
  + " v.old_content AS oldContent,v.new_content AS newContent,v.undo_snapshot AS undoSnapshot,v.undone_by AS undoneBy,"
  + " v.prior_from AS priorFrom,v.prior_until AS priorUntil,v.valid_from AS validFrom,v.valid_until AS validUntil,"
  + " p.provider,p.model,p.task_id AS taskId,p.independent_cost AS independentCost,v.confirmed,v.created_at AS createdAt,"
  + " p.conversation_id AS conversationId,p.branch_id AS branchId,p.source_message_id AS messageId,p.source_revision AS historyRevision,"
  + " c.title,p.role_ref AS roleRef,p.source_timestamp AS timestamp,p.source_position AS position";
type ChangeWithSource = ChangeRow & Omit<IntelligentMemorySourceView, "content">;
const changeJoin = " FROM ds_intelligent_memory_changes v JOIN ds_intelligent_memory_proposals p ON p.id=v.proposal_id"
  + proposalConversation;
const ownedChange = "v.user_id=?3 AND " + ownProposal;

function viewChange(row: ChangeWithSource): IntelligentMemoryChange {
  const { id, proposalId, layer, targetId, revision, operation, conflict, reason,
    oldContent, newContent, provider, model, taskId, confirmed, independentCost, createdAt } = row;
  return { id, proposalId, layer, targetId, revision, operation, conflict, reason, oldContent, newContent, provider, model, taskId,
    previousValidity: row.oldContent === null ? null : { from: row.priorFrom, until: row.priorUntil },
    validity: row.newContent === null ? null : { from: row.validFrom, until: row.validUntil },
    source: sourceView(row), confirmed: confirmed === 1, independentCost: independentCost === 1,
    canUndo: row.undoSnapshot !== null && row.undoneBy === null, createdAt };
}

export async function listMemoryChanges(db: D1Database, actor: EligibilityActor, filter: { limit?: number } = {}) {
  const { results } = await query(db, actor, "SELECT " + changeFields + changeJoin + " WHERE " + ownedChange
    + " ORDER BY v.created_at DESC,v.rowid DESC LIMIT ?4", readLimit(filter)).all<ChangeWithSource>();
  return results.map(viewChange);
}

async function storedReceipt(db: D1Database, actor: EligibilityActor, row: ProposalRow): Promise<IntelligentMemoryReceipt> {
  const proposal = viewProposal(row);
  const change = row.state === "applied" ? await query(db, actor, "SELECT " + changeFields + changeJoin
    + " WHERE " + ownedChange + " AND p.id=?4 ORDER BY v.rowid DESC LIMIT 1", row.id).first<ChangeWithSource>() : null;
  return { status: row.state, reason: row.reason,
    ...(proposal ? { proposal } : {}), ...(change ? { change: viewChange(change) } : {}) };
}

async function automaticPolicy(db: D1Database, actor: EligibilityActor, layer: IntelligentMemoryLayer, revision: number,
  updates: boolean) {
  if (!isIntelligentMemoryRevision(revision)) return false;
  // 0044 can be rehearsed independently. Auto application remains closed while 0046 is absent.
  const available = await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ds_memory_automation_settings'").first();
  if (!available) return false;
  return Boolean(await query(db, actor, "SELECT 1 FROM ds_memory_automation_settings s WHERE s.user_id=?3 AND "
    + retrievalActor + " AND s.revision=?4 AND s.auto_extract=1 AND s.allow_" + layer + "=1 AND "
    + (updates ? "s.auto_update=1" : "s.confirm_new=0"), revision).first());
}

type Gate = { db: D1Database; proposalId: string; token: string; userId: string };
function guarded(gate: Gate, sql: string, ...bindings: Binding[]) {
  return gate.db.prepare(sql).bind(gate.proposalId, gate.token, gate.userId, ...bindings);
}

function abortIfMissingRevision(gate: Gate, layer: IntelligentMemoryLayer, id: string, revision: number, removed = false) {
  // A CHECK failure rolls back the whole D1 batch, including its claim and all ledgers.
  return guarded(gate, "UPDATE ds_intelligent_memory_proposals SET version=0 WHERE id=?1 AND apply_token=?2 AND user_id=?3"
    + " AND (changes()<>1 OR NOT EXISTS (SELECT 1 FROM " + tables[layer] + " WHERE id=?4 AND user_id=?3 AND revision=?5"
    + " AND deleted_at IS " + (removed ? "NOT " : "") + "NULL))", id, revision);
}

function storeMeta(gate: Gate, layer: IntelligentMemoryLayer, id: string, revision: number,
  source: IntelligentMemorySourceView, meta: CanonicalMeta) {
  return guarded(gate, "INSERT INTO ds_intelligent_memory_facts(layer,memory_id,user_id,scope_key,fact_key,valid_from,valid_until,"
    + "status,nature,source_conversation_id,source_branch_id,source_message_id,revision,confirmed)"
    + " SELECT ?4,?5,?3,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16 WHERE " + applyGuard
    + " ON CONFLICT(layer,memory_id) DO UPDATE SET scope_key=excluded.scope_key,fact_key=excluded.fact_key,valid_from=excluded.valid_from,"
    + " valid_until=excluded.valid_until,status=excluded.status,nature=excluded.nature,source_conversation_id=excluded.source_conversation_id,"
    + " source_branch_id=excluded.source_branch_id,source_message_id=excluded.source_message_id,revision=excluded.revision,confirmed=excluded.confirmed",
  layer, id, scopeFor(layer, source), meta.factKey, meta.validFrom, meta.validUntil, meta.status, meta.nature,
  source.conversationId, source.branchId, source.messageId, revision, Number(meta.confirmed));
}

async function createCanonical(gate: Gate, source: IntelligentMemorySourceView, layer: IntelligentMemoryLayer,
  content: string, meta: CanonicalMeta, origin: IntelligentMemoryOrigin): Promise<Write> {
  const id = crypto.randomUUID();
  const hash = await sha256(normalizeMemoryContent(content));
  const authorized = 1;
  const data = layer === "profile"
    ? {
      fields: "id,user_id,content,content_fingerprint,category,source_type,source_conversation_id,source_message_id,role_ref,"
        + "confidence,user_confirmed,authorized,sensitive,visibility,revision",
      values: "?4,?3,?5,?6,?12,?13,?7,?8,?9,'user_stated',1,?10,?11,'private',1",
      bindings: [id, content, hash, source.conversationId, source.messageId, source.roleRef, authorized,
        Number(isSensitiveMemoryEvidence(content)), profileCategory(content),
        origin === "explicit" ? "explicit" : meta.confirmed ? "proposed" : "automatic"],
      condition: "AND NOT EXISTS(SELECT 1 FROM ds_profile_memory_exclusions e WHERE e.user_id=?3"
        + " AND e.content_fingerprint=?6 AND e.expires_at>unixepoch())",
    } : layer === "role" ? {
      fields: "id,user_id,role_ref,role_version,content,content_fingerprint,category,event_at,source_type,source_conversation_id,"
        + "source_branch_id,source_message_id,authorized",
      values: "?4,?3,?5,(SELECT version FROM ds_roles WHERE user_id=?3 AND id=?5),?6,?7,?13,?8,'explicit',?9,?10,?11,?12",
      bindings: [id, source.roleRef, content, hash, meta.validFrom, source.conversationId, source.branchId, source.messageId,
        authorized, meta.nature === "fiction" ? "background" : /约定|约好|说好|\b(?:we agreed|our agreement)\b/iu.test(content) ? "agreement" : "fact"],
      condition: "",
    } : {
      fields: "id,user_id,conversation_id,branch_id,category,content,event_at,source_type,source_message_id,source_history_revision,authorized",
      values: "?4,?3,?5,?6,?7,?8,?9,'explicit',?10,?11,?12",
      bindings: [id, source.conversationId, source.branchId, meta.nature === "fiction" ? "story" : "fact",
        content, meta.validFrom, source.messageId, source.historyRevision, authorized],
      condition: "",
    };
  const insert = guarded(gate, "INSERT INTO " + tables[layer] + "(" + data.fields + ") SELECT " + data.values
    + " WHERE " + applyGuard + " " + data.condition, ...data.bindings);
  return { layer, id, revision: 1, statements: [insert, abortIfMissingRevision(gate, layer, id, 1), storeMeta(gate, layer, id, 1, source, meta)] };
}

function removeCanonical(gate: Gate, source: IntelligentMemorySourceView, target: CanonicalRow) {
  const layer = target.layer;
  const scrub = layer === "profile"
    ? "content=NULL,content_fingerprint=NULL,category='other',source_conversation_id=NULL,source_message_id=NULL,role_ref=NULL,sensitive=0,visibility='private',"
    : layer === "role" ? "content=NULL,content_fingerprint=NULL,category='fact',event_at=NULL,source_conversation_id=NULL,source_branch_id=NULL,source_message_id=NULL,"
      : "content=NULL,event_at=NULL,source_message_id=NULL,source_attempt_id=NULL,";
  const where = storedScope(layer, "?6", "?7", "?8");
  const statement = guarded(gate, "UPDATE " + tables[layer] + " AS m SET " + scrub + "authorized=0,deleted_at=" + nowSql
    + ",updated_at=" + nowSql + ",revision=revision+1 WHERE m.id=?4 AND m.revision=?5 AND m.user_id=?3 AND m.deleted_at IS NULL"
    + " AND " + where + " AND ?6<>'' AND ?7<>'' AND ?8<>'' AND " + applyGuard,
  target.id, target.revision, source.roleRef, source.conversationId, source.branchId);
  return { layer, id: target.id, revision: target.revision + 1,
    statements: [statement, abortIfMissingRevision(gate, layer, target.id, target.revision + 1, true)] };
}

async function updateCanonical(gate: Gate, source: IntelligentMemorySourceView, target: CanonicalRow, content: string,
  meta: CanonicalMeta, authorized: boolean, changeSource: boolean, preserveMetadata = false): Promise<Write> {
  const { layer, id } = target;
  const hash = await sha256(normalizeMemoryContent(content));
  const revision = target.revision + 1;
  const where = storedScope(layer, "?6", "?7", "?8");
  const fields = layer === "profile"
    ? "content=?9,content_fingerprint=?10,authorized=?11,visibility=CASE WHEN ?11=0 OR content<>?9 THEN 'private' ELSE visibility END,"
      + " user_confirmed=1,confidence='user_stated',sensitive=CASE WHEN sensitive=1 THEN 1 ELSE ?12 END,"
      + " source_conversation_id=CASE WHEN ?13=1 THEN ?7 ELSE source_conversation_id END,"
      + " source_message_id=CASE WHEN ?13=1 THEN ?14 ELSE source_message_id END,"
    : layer === "role" ? "content=?9,content_fingerprint=?10,authorized=?11,event_at=?12,"
      + " source_conversation_id=CASE WHEN ?13=1 THEN ?7 ELSE source_conversation_id END,"
      + " source_branch_id=CASE WHEN ?13=1 THEN ?8 ELSE source_branch_id END,"
      + " source_message_id=CASE WHEN ?13=1 THEN ?14 ELSE source_message_id END,"
      : "content=?9,authorized=?11,event_at=?12,category=CASE WHEN ?16=1 THEN 'story' ELSE category END,"
        + " source_message_id=CASE WHEN ?13=1 THEN ?14 ELSE source_message_id END,"
        + " source_attempt_id=CASE WHEN ?13=1 THEN NULL ELSE source_attempt_id END,"
        + " source_history_revision=CASE WHEN ?13=1 THEN ?15 ELSE source_history_revision END,";
  const base = [id, target.revision, source.roleRef, source.conversationId, source.branchId, content, hash, Number(authorized),
    layer === "profile" ? (preserveMetadata ? target.sensitive : Number(isSensitiveMemoryEvidence(content)))
      : (preserveMetadata ? target.eventAt : meta.validFrom ?? target.eventAt), Number(changeSource), source.messageId];
  const statement = guarded(gate, "UPDATE " + tables[layer] + " AS m SET " + fields + "revision=revision+1,updated_at=" + nowSql
    + " WHERE m.id=?4 AND m.revision=?5 AND m.user_id=?3 AND m.deleted_at IS NULL AND " + where
    + " AND ?6<>'' AND ?7<>'' AND ?8<>'' AND ?10<>'' AND " + applyGuard
    + (layer === "profile" ? " AND NOT EXISTS(SELECT 1 FROM ds_profile_memory_exclusions e WHERE e.user_id=?3"
      + " AND e.content_fingerprint=?10 AND e.expires_at>unixepoch())" : ""),
  ...base, ...(layer === "conversation" ? [source.historyRevision, Number(meta.nature === "fiction")] : []));
  return { layer, id, revision, statements: [statement, abortIfMissingRevision(gate, layer, id, revision),
    ...(authorized ? [storeMeta(gate, layer, id, revision, source, meta)] : [])] };
}

function liveProposalSource(extra: string) {
  return sourceLookup("p.conversation_id", "p.branch_id", "p.source_message_id", "p.source_revision", "1",
    " AND " + roleColumn + "=p.role_ref AND bm.position=p.source_position AND m.created_at=p.source_timestamp" + extra);
}

function contentForLayer(content: string, nature: IntelligentMemoryOperation["nature"]) {
  const value = nature === "fiction" && !content.startsWith("【虚构】") ? "【虚构】" + content : content;
  if (!isIntelligentMemoryText(value)) return invalid();
  return value;
}

function taskField(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || isIntelligentMemoryText(value, 160);
}

function knownD1Conflict(error: unknown) {
  return error instanceof Error && /UNIQUE constraint failed|CHECK constraint failed|FOREIGN KEY constraint failed/iu.test(error.message);
}

function newChange(gate: Gate, id: string, write: Write, operation: IntelligentMemoryChange["operation"],
  conflict: IntelligentMemoryConflict, reason: IntelligentMemoryReason, oldContent: string | null, newContent: string | null,
  snapshot: CanonicalRow | { created: true } | null, confirmed: boolean, meta: CanonicalMeta | null, prior: CanonicalRow | null) {
  return guarded(gate, "INSERT INTO ds_intelligent_memory_changes(id,proposal_id,user_id,layer,target_id,revision,operation,"
    + "conflict,reason,old_content,new_content,undo_snapshot,confirmed,prior_from,prior_until,valid_from,valid_until)"
    + " SELECT ?4,?1,?3,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18 WHERE " + applyGuard,
  id, write.layer, write.id, write.revision, operation, conflict, reason, oldContent, newContent,
  snapshot === null ? null : JSON.stringify(snapshot), Number(confirmed), prior?.validFrom ?? null,
  (operation === "supersede" ? meta?.validFrom : prior?.validUntil) ?? null, meta?.validFrom ?? null, meta?.validUntil ?? null);
}

async function applyProposal(db: D1Database, actor: EligibilityActor, row: ProposalRow, source: IntelligentMemorySourceView,
  operation: IntelligentMemoryOperation, confirmed: boolean, automaticRevision?: number) {
  const layer = operation.layer;
  if (!layer || !row.operationJson) return invalid();
  if (source.roleRef !== row.roleRef || source.position !== row.position || source.timestamp !== row.timestamp
    || await sha256(source.content) !== row.sourceDigest) return sourceUnavailable();
  const target = operation.targetId && operation.expectedRevision !== null
    ? await canonicalTarget(db, actor, source, layer, operation.targetId, operation.expectedRevision) : null;
  const linked = operation.relatedTargetId && operation.relatedExpectedRevision != null
    ? await canonicalTarget(db, actor, source, layer, operation.relatedTargetId, operation.relatedExpectedRevision) : null;
  const meta = operationMeta(operation, target, source, confirmed);
  const resultLayer = operation.type === "change_scope" ? operation.targetLayer ?? layer : layer;
  if (meta.nature === "fiction" && resultLayer === "profile") return invalid();
  const authorizationOnly = isAuthorizationOnlyMemoryOperation(operation.type);
  const rawContent = authorizationOnly ? target?.content ?? null : operation.newContent ?? target?.content ?? null;
  if (rawContent === null) return invalid();
  const content = authorizationOnly ? rawContent : contentForLayer(rawContent.trim(), meta.nature);
  const gate: Gate = { db, proposalId: row.id, token: crypto.randomUUID(), userId: actor.userId };
  const reason: IntelligentMemoryReason = confirmed ? "accepted" : "auto_authorized";
  let write: Write;
  const other: D1PreparedStatement[] = [];
  const undoable = operation.type === "create" || operation.type === "update" || operation.type === "supersede";
  const hideContents = ["delete", "revoke", "change_scope", "merge"].some(type => type === operation.type);
  const authorized = operation.type !== "revoke" && (target === null || operation.type === "confirm" || operation.type === "change_scope" || target.authorized === 1);
  if (operation.type === "create" || operation.type === "change_scope") {
    if (target && operation.type === "change_scope") other.push(...removeCanonical(gate, source, target).statements);
    write = await createCanonical(gate, source, resultLayer, content, meta, row.origin);
  } else if (target && operation.type === "delete") {
    write = removeCanonical(gate, source, target);
  } else if (target && ["update", "supersede", "merge", "revoke", "confirm"].some(type => type === operation.type)) {
    write = await updateCanonical(gate, source, target, content, meta, authorized,
      !authorizationOnly && target.sourceMessageId !== null, authorizationOnly);
    if (linked) other.push(...removeCanonical(gate, source, linked).statements);
  } else return invalid();

  const policy = automaticRevision === undefined ? "" : " AND EXISTS(SELECT 1 FROM ds_memory_automation_settings s"
    + " WHERE s.user_id=?3 AND s.revision=?10 AND s.auto_extract=1 AND s.allow_" + layer + "=1 AND "
    + (operation.type === "create" ? "s.confirm_new=0" : "s.auto_update=1") + ")";
  const claim = query(db, actor, "UPDATE ds_intelligent_memory_proposals AS p SET apply_token=?5 WHERE p.id=?4 AND "
    + ownProposal + " AND p.state='pending' AND p.version=?6 AND p.operation_json=?7 AND p.source_digest=?8"
    + " AND EXISTS(SELECT 1" + liveProposalSource(" AND m.content=?9") + ")" + policy + " RETURNING id",
  row.id, gate.token, row.version, row.operationJson, row.sourceDigest, source.content,
  ...(automaticRevision === undefined ? [] : [automaticRevision]));
  const changeId = crypto.randomUUID();
  const change = newChange(gate, changeId, write, operation.type as IntelligentMemoryChange["operation"], row.conflict, reason,
    hideContents ? null : target?.content ?? null, hideContents ? null : content,
    undoable && !(target?.authorized === 1 && !authorized) ? target ?? { created: true } : null, confirmed,
    hideContents ? null : meta, hideContents ? null : target);
  const finish = guarded(gate, "UPDATE ds_intelligent_memory_proposals SET state='applied',version=version+1,apply_token=NULL,"
    + "operation_json=NULL,reason=?4,result_target_id=?5,result_layer=?6 WHERE id=?1 AND apply_token=?2 AND user_id=?3",
  reason, write.id, write.layer);
  let applied;
  try {
    [applied] = await db.batch([claim, ...write.statements, ...other, change, finish]);
  } catch (error) {
    if (knownD1Conflict(error)) return stale();
    throw error;
  }
  const latest = await proposalById(db, actor, row.id);
  if (!latest) return sourceUnavailable();
  if (applied.results.length === 0 && latest.state === "pending") return stale();
  return storedReceipt(db, actor, latest);
}

function autoGrounded(source: IntelligentMemorySourceView, operation: IntelligentMemoryOperation) {
  if (!operation.newContent || !operation.evidence || !operation.factKey || operation.requiresConfirmation
    || operation.nature !== "fact" || operation.confidence !== "high" || operation.validUntil !== null
    || isSensitiveMemoryEvidence(source.content) || isTemporaryMemoryEvidence(source.content)
    || !autoDeclaration.test(source.content.trim())) return false;
  const assertion = (text: string) => duplicateValue(text).replace(/^(?:我(?!们|的)|i\s+)/iu, "");
  const value = assertion(operation.newContent);
  if (!value || assertion(operation.evidence) !== value
    || !source.content.split(/[。！？!?;；\r\n]+/u).some(sentence => assertion(sentence) === value)) return false;
  return operation.type === "create" || ((operation.type === "update" || operation.type === "supersede") && correction.test(source.content));
}

export async function submitMemoryProposal(db: D1Database, actor: EligibilityActor, input: ProposalInput): Promise<IntelligentMemoryReceipt> {
  const operation = parseIntelligentMemoryOperation(input.operation);
  if (!operation || !isIntelligentMemoryId(input.id) || (input.origin !== "automatic" && input.origin !== "explicit")
    || !taskField(input.provider) || !taskField(input.model) || !taskField(input.taskId)
    || (input.independentCost && (!input.taskId || !input.provider || !input.model))) return invalid();
  const source = await readIntelligentMemorySource(db, actor, input.source, { automatic: true });
  if (!source) return sourceUnavailable();
  const digest = await sha256(source.content);
  const requestDigest = await sha256(JSON.stringify({
    operation, source: input.source, digest, origin: input.origin,
    provider: input.provider ?? null, taskId: input.taskId ?? null, model: input.model ?? null,
    independentCost: Boolean(input.independentCost),
  }));
  const existing = await proposalById(db, actor, input.id);
  if (existing && existing.requestDigest !== requestDigest) return stale();
  if (existing && existing.state !== "pending") return storedReceipt(db, actor, existing);
  const result = await normalizeOperation(db, actor, source, operation, input.origin);
  if (!("operation" in result)) return result;

  const normalizedOp = result.operation;
  if (!existing) {
    await query(db, actor, "INSERT INTO ds_intelligent_memory_proposals(id,user_id,layer,role_ref,conversation_id,branch_id,"
      + "source_message_id,source_revision,source_timestamp,source_position,source_digest,target_id,linked_target_id,"
      + "operation_json,request_digest,conflict,reason,origin,provider,model,task_id,independent_cost)"
      + " SELECT ?4,?3,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24"
      + " WHERE (SELECT count(*) FROM ds_intelligent_memory_proposals WHERE user_id=?3 AND state='pending')<100"
      + " AND EXISTS(SELECT 1" + sourceLookup("?7", "?8", "?9", "?10", "1", " AND "
        + roleColumn + "=?6 AND bm.position=?12 AND m.created_at=?11 AND m.content=?25") + ")"
      + " ON CONFLICT(id) DO NOTHING",
    input.id, normalizedOp.layer, source.roleRef, source.conversationId, source.branchId, source.messageId, source.historyRevision,
    source.timestamp, source.position, digest, normalizedOp.targetId, normalizedOp.relatedTargetId ?? null, JSON.stringify(normalizedOp),
    requestDigest, result.conflict, result.reason, input.origin, input.provider ?? null, input.model ?? null, input.taskId ?? null,
    Number(input.independentCost === true), source.content).run();
  }
  const row = existing ?? await proposalById(db, actor, input.id);
  if (!row) return sourceUnavailable();
  if (row.requestDigest !== requestDigest) return stale();
  if (row.state === "pending" && row.origin === "automatic" && input.automaticSettingsRevision !== undefined
    && autoGrounded(source, normalizedOp) && await automaticPolicy(db, actor, normalizedOp.layer, input.automaticSettingsRevision,
      normalizedOp.type !== "create")) {
    return applyProposal(db, actor, row, source, normalizedOp, false, input.automaticSettingsRevision);
  }
  return storedReceipt(db, actor, row);
}

export async function decideMemoryProposal(db: D1Database, actor: EligibilityActor, id: string, version: number,
  action: "accept" | "reject", newContent?: string): Promise<IntelligentMemoryReceipt> {
  if (!isIntelligentMemoryId(id) || !isIntelligentMemoryRevision(version) || (action !== "accept" && action !== "reject")
    || (newContent !== undefined && (!isIntelligentMemoryText(newContent) || action === "reject"))) return invalid();
  const row = await proposalById(db, actor, id);
  if (!row) return missing();
  if (row.state !== "pending") {
    if (row.version === version + 1 && row.state === (action === "accept" ? "applied" : "rejected")) {
      return storedReceipt(db, actor, row);
    }
    return stale();
  }
  if (row.version !== version) return stale();
  if (action === "reject") {
    const closed = await query(db, actor, "UPDATE ds_intelligent_memory_proposals AS p SET operation_json=NULL,state='rejected',"
      + " reason='rejected',version=version+1 WHERE " + ownProposal + " AND p.id=?4 AND p.version=?5 AND p.state='pending' RETURNING id",
    id, version).first();
    if (!closed) return stale();
    return { status: "rejected", reason: "rejected" };
  }
  const saved = viewProposal(row);
  if (!saved) return stale();
  const source = await readIntelligentMemorySource(db, actor, saved.source, { automatic: true });
  if (!source) return sourceUnavailable();
  if (newContent !== undefined && !["create", "update", "supersede", "merge", "change_scope"].some(type => type === saved.operation.type)) {
    return invalid();
  }
  const operation = newContent === undefined ? saved.operation : { ...saved.operation, newContent: newContent.trim() };
  return applyProposal(db, actor, row, source, operation, true);
}

export async function undoMemoryChange(db: D1Database, actor: EligibilityActor, id: string): Promise<IntelligentMemoryReceipt> {
  if (!isIntelligentMemoryId(id)) return invalid();
  const record = await query(db, actor, "SELECT " + changeFields + changeJoin + " WHERE " + ownedChange
    + " AND v.id=?4", id).first<ChangeWithSource>();
  if (!record) return missing();
  if (record.undoneBy) {
    const reversal = await query(db, actor, "SELECT " + changeFields + changeJoin + " WHERE " + ownedChange
      + " AND v.id=?4", record.undoneBy).first<ChangeWithSource>();
    if (!reversal) return stale();
    return { status: "undone", reason: "undone", change: viewChange(reversal) };
  }
  if (!record.undoSnapshot) return stale();
  const source = await readIntelligentMemorySource(db, actor, sourceView(record), { automatic: true });
  if (!source) return sourceUnavailable();
  const target = await canonicalTarget(db, actor, source, record.layer, record.targetId, record.revision);
  const prior = JSON.parse(record.undoSnapshot) as CanonicalRow | { created: true };
  const remove = "created" in prior;
  const gate: Gate = { db, proposalId: record.proposalId, token: crypto.randomUUID(), userId: actor.userId };
  let write: Write;
  let restoredMeta: CanonicalMeta | null = null;
  let verificationSource: IntelligentMemorySourceView | null = null;
  if (remove) {
    write = removeCanonical(gate, source, target);
  } else {
    let restore = source;
    if (prior.sourceConversationId && prior.sourceMessageId && prior.sourceBranchId) {
      const formerSource = await readIntelligentMemorySource(db, actor, {
        conversationId: prior.sourceConversationId, branchId: prior.sourceBranchId,
        messageId: prior.sourceMessageId, historyRevision: prior.sourceHistoryRevision ?? 1,
      }, { automatic: true });
      if (!formerSource || formerSource.roleRef !== source.roleRef) return sourceUnavailable();
      restore = formerSource;
      verificationSource = formerSource;
    }
    restoredMeta = {
      factKey: prior.factKey, validFrom: prior.validFrom, validUntil: prior.validUntil,
      status: prior.factStatus ?? "current", nature: prior.nature, confirmed: true,
    };
    write = await updateCanonical(gate, restore, target, prior.content, restoredMeta, prior.authorized === 1, prior.sourceMessageId !== null);
  }
  const priorStillValid = verificationSource ? " AND EXISTS(SELECT 1" + sourceLookup("?8", "?9", "?10", "?11", "1",
    " AND " + roleColumn + "=p.role_ref AND m.content=?12") + ")" : "";
  const claim = query(db, actor, "UPDATE ds_intelligent_memory_proposals AS p SET apply_token=?5 WHERE p.id=?4 AND "
    + ownProposal + " AND p.state='applied' AND p.apply_token IS NULL"
    + " AND EXISTS(SELECT 1" + liveProposalSource(" AND m.content=?6") + ")" + priorStillValid
    + " AND EXISTS(SELECT 1 FROM ds_intelligent_memory_changes v WHERE v.proposal_id=p.id AND v.id=?7"
    + " AND v.user_id=?3 AND v.undo_snapshot IS NOT NULL AND v.undone_by IS NULL) RETURNING id",
  record.proposalId, gate.token, source.content, id,
  ...(verificationSource ? [verificationSource.conversationId, verificationSource.branchId, verificationSource.messageId,
    verificationSource.historyRevision, verificationSource.content] : []));
  const reversal = crypto.randomUUID();
  const change = newChange(gate, reversal, write, "undo", record.conflict, "undone",
    remove ? null : target.content, remove ? null : prior.content, null, true, restoredMeta, remove ? null : target);
  const close = guarded(gate, "UPDATE ds_intelligent_memory_changes SET undone_by=?5,undo_snapshot=NULL"
    + (remove ? ",old_content=NULL,new_content=NULL,prior_from=NULL,prior_until=NULL,valid_from=NULL,valid_until=NULL" : "") + " WHERE id=?4 AND proposal_id=?1 AND user_id=?3 AND " + applyGuard,
  id, reversal);
  const clear = guarded(gate, "UPDATE ds_intelligent_memory_proposals SET apply_token=NULL WHERE id=?1 AND apply_token=?2 AND user_id=?3");
  let claimed;
  try {
    [claimed] = await db.batch([claim, ...write.statements, change, close, clear]);
  } catch (error) {
    if (knownD1Conflict(error)) return stale();
    throw error;
  }
  if (!claimed.results.length) return stale();
  const written = await query(db, actor, "SELECT " + changeFields + changeJoin + " WHERE " + ownedChange
    + " AND v.id=?4", reversal).first<ChangeWithSource>();
  if (!written) return sourceUnavailable();
  return { status: "undone", reason: "undone", change: viewChange(written) };
}
