import {
  parseIntelligentMemoryOperation, type IntelligentMemoryCandidate, type IntelligentMemoryReceipt,
  type IntelligentMemorySource, type IntelligentMemorySourceView,
} from "../contracts/ds-intelligent-memory";
import { classifyMemoryIntent } from "../contracts/ds-memory-intent";
import { scheduledGrant } from "../auth/store";
import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import type {
  MemoryAutomationSettings, MemoryAutomationTaskKind, MemoryAutomationTaskView,
} from "../contracts/ds-memory-automation";
import type { ChatModel } from "../contracts/ds-models";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { query } from "../ds-history/store";
import { searchVerifiedHistory } from "../ds-history-retrieval/search";
import { readRetrievalSettings, retrievalActor } from "../ds-history-retrieval/settings";
import { listChatModels } from "../ds-models/store";
import { hasUntrustedMemoryInstruction, isExtractionCandidate, isSensitiveMemoryEvidence, memoryInterpretationCandidate } from "./evidence";
import {
  listIntelligentMemoryCandidates, readIntelligentMemorySource, submitMemoryProposal,
} from "./operations";
import { memoryManagementEnabled, readMemoryAutomationSettings, type MemoryAutomationEnvironment } from "./settings";
import { runtimePaused, type RuntimeSwitchEnvironment } from "../ds-security/switches";

type TaskStatus = MemoryAutomationTaskView["status"];

export type MemoryDispatchInput = {
  id: string;
  kind: MemoryAutomationTaskKind;
  accountId: string;
  source: IntelligentMemorySourceView;
  settings: MemoryAutomationSettings;
  model: Pick<ChatModel, "id" | "provider" | "externalId">;
  candidates: readonly IntelligentMemoryCandidate[];
  history: readonly { text: string; timestamp: string; messageId: string | null }[];
  recheckAuthorization: () => Promise<boolean>;
  recordProposal: (result: unknown, usageEventId: string) => Promise<IntelligentMemoryReceipt | undefined>;
};

/** Task 25–28 supplies the real wallet/dispatch adapter. Only controlled runtimes inject a port in Task 22. */
export interface MemoryAutomationRuntime {
  dispatch(input: MemoryDispatchInput): Promise<{ state: TaskStatus; receipt?: IntelligentMemoryReceipt }>;
  cancel?(accountId: string, taskId: string): Promise<TaskStatus | undefined>;
}

export type MemoryRuntimeEnvironment = MemoryAutomationEnvironment & RuntimeSwitchEnvironment & {
  DS_MODEL_KEYS?: string;
  DS_HISTORY_RETRIEVAL_ENABLED?: string;
  DS_INTELLIGENT_MEMORY_RUNTIME?: MemoryAutomationRuntime;
  DS_USER_MEMORY_ENABLED?: string;
  DS_ROLE_MEMORY_ENABLED?: string;
  DS_CONVERSATION_MEMORY_ENABLED?: string;
};

export function independentMemoryRuntime(env: MemoryRuntimeEnvironment) {
  if ((env.DS_ENV === "local" || env.DS_ENV === "preview" || env.DS_PLATFORM_USAGE_ONLY === "true"
      || env.DS_TERMS_VERSION === commercialEligibilityTerms.version)
    && memoryManagementEnabled(env)) {
    return env.DS_INTELLIGENT_MEMORY_RUNTIME;
  }
}

const sourceProjection = "c.id AS conversationId,c.active_branch_id AS branchId,c.revision AS historyRevision,"
  + "m.id AS messageId,b.position";

const automaticSourceTables = `FROM conversations c
    JOIN ds_memory_automation_settings p ON p.user_id=c.user_id AND p.auto_extract=1
    JOIN chat_history_branch_messages b ON b.conversation_id=c.id AND b.branch_id=c.active_branch_id
    JOIN chat_messages m ON m.id=b.message_id AND m.conversation_id=c.id
    LEFT JOIN ds_memory_automation_cursors a ON a.user_id=c.user_id AND a.conversation_id=c.id AND a.branch_id=b.branch_id`;
const pendingSource = `c.deleted_at IS NULL AND c.archived_at IS NULL
      AND m.role='user' AND b.position>coalesce(a.through_position,0) AND julianday(m.created_at)>=julianday(p.enabled_since)
      AND EXISTS(SELECT 1 FROM chat_history_attempts a
        JOIN chat_history_branch_attempts ba ON ba.attempt_id=a.id AND ba.branch_id=b.branch_id
        JOIN ds_generation_events e ON e.id=a.id AND e.user_id=c.user_id
        WHERE a.message_id=m.id AND a.state IN ('done','length'))
      AND NOT EXISTS(SELECT 1 FROM ds_temporary_attachment_scopes tmp WHERE tmp.conversation_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM ds_deepseek_source_messages i WHERE i.native_message_id=m.id)
      AND NOT EXISTS(SELECT 1 FROM ds_deepseek_source_sessions i WHERE i.conversation_id=c.id)`;
const currentTermsSource = `EXISTS(SELECT 1 FROM ds_age_attestation t WHERE t.user_id=c.user_id AND t.revoked_at IS NULL
  AND t.declared_18_or_older=1 AND t.terms_version='${commercialEligibilityTerms.version}' AND unixepoch(m.created_at)>=t.confirmed_at)`;

export async function readQueuedMemoryConversations(db: D1Database) {
  const { results } = await db.prepare(`WITH first_pending AS (
    SELECT c.id AS conversationId,c.user_id AS userId,c.updated_at AS updatedAt,
      b.branch_id AS branchId,m.id AS messageId,min(b.position)
    ${automaticSourceTables}
    WHERE ${pendingSource}
      AND NOT EXISTS(SELECT 1 FROM users u WHERE u.id=c.user_id AND u.status='suspended')
      AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id=c.user_id)
      AND EXISTS(SELECT 1 FROM ds_sessions s WHERE s.user_id=c.user_id AND s.revoked_at IS NULL
        AND coalesce(s.grant_expires_at,s.expires_at)>unixepoch())
      AND ${currentTermsSource}
      AND NOT EXISTS(SELECT 1 FROM chat_history_attempts a JOIN ds_generation_events e ON e.id=a.id
        WHERE a.conversation_id=c.id AND a.state IN ('pending','streaming') AND e.outcome='started' AND e.lease_until>unixepoch())
    GROUP BY c.id
  )
  SELECT conversationId,userId FROM first_pending j
  WHERE NOT EXISTS(SELECT 1 FROM ds_intelligent_memory_tasks t WHERE t.account_id=j.userId AND t.conversation_id=j.conversationId
    AND t.branch_id=j.branchId AND t.message_id=j.messageId AND t.task IN ('extract','interpret')
    AND (t.status IN ('dispatched','reconciliation_required') OR
      (t.status='authorization_required' AND t.updated_at>(unixepoch()-240)*1000)))
  ORDER BY updatedAt,conversationId LIMIT 12`).all<{ conversationId: string; userId: string }>();
  return results;
}

async function nextSources(db: D1Database, actor: EligibilityActor, conversationId: string, settingsRevision: number, pageSize: number) {
  const { results } = await query(db, actor, `SELECT ${sourceProjection} ${automaticSourceTables}
    WHERE c.id=?4 AND c.user_id=?3 AND p.revision=?5 AND ${retrievalActor} AND ${pendingSource}
      ${actor[scheduledGrant] ? "AND " + currentTermsSource : ""}
    ORDER BY b.position LIMIT ?6`, conversationId, settingsRevision, pageSize).all<IntelligentMemorySource & { position: number }>();
  return results;
}

async function saveCursor(db: D1Database, actor: EligibilityActor, source: IntelligentMemorySource & { position: number },
  revision: number) {
  await query(db, actor, `INSERT INTO ds_memory_automation_cursors(user_id,conversation_id,branch_id,through_position,settings_revision)
    SELECT ?3,?4,?5,?6,?7 WHERE ${retrievalActor}
      AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=?4 AND c.user_id=?3 AND c.active_branch_id=?5
        AND c.revision=?8 AND c.deleted_at IS NULL AND c.archived_at IS NULL)
      AND EXISTS(SELECT 1 FROM ds_memory_automation_settings WHERE user_id=?3 AND revision=?7 AND auto_extract=1)
    ON CONFLICT(user_id,conversation_id,branch_id) DO UPDATE SET through_position=max(through_position,excluded.through_position),
      settings_revision=excluded.settings_revision`, source.conversationId, source.branchId, source.position, revision, source.historyRevision).run();
}

async function taskModel(db: D1Database, actor: EligibilityActor, env: MemoryRuntimeEnvironment,
  source: IntelligentMemorySource, settings: MemoryAutomationSettings) {
  const current = await query(db, actor, `SELECT e.model_id AS id,e.provider
    FROM chat_history_branch_attempts b JOIN chat_history_attempts a ON a.id=b.attempt_id
    JOIN ds_generation_events e ON e.id=a.id AND e.user_id=?3
    WHERE b.message_id=?4 AND b.branch_id=?5 AND a.conversation_id=?6 AND a.state IN ('done','length')
      AND ${retrievalActor} ORDER BY b.position DESC LIMIT 1`, source.messageId, source.branchId, source.conversationId)
    .first<{ id: string; provider: ChatModel["provider"] }>();
  if (!current) return;
  if (env.DS_TERMS_VERSION === commercialEligibilityTerms.version) {
    return (await listChatModels(db, actor)).find(model => model.provider === "deepseek"
      && model.externalId === "deepseek-flash" && model.availability === "ready");
  }
  const selected = settings.modelId === "current" ? current.id : settings.modelId;
  return (await listChatModels(db, actor, env.DS_OPENAI_GENERATION_ENABLED === "true")).find(model =>
    model.id === selected && model.availability === "ready" && (model.provider === current.provider || settings.allowCrossProvider));
}

function allowedLayers(env: MemoryRuntimeEnvironment, settings: MemoryAutomationSettings) {
  return {
    profile: settings.layers.profile && env.DS_USER_MEMORY_ENABLED === "true",
    role: settings.layers.role && env.DS_ROLE_MEMORY_ENABLED === "true",
    conversation: settings.layers.conversation && env.DS_CONVERSATION_MEMORY_ENABLED === "true",
  };
}

function privacyRisk(text: string) {
  return /身份证|护照|银行卡|账户密码|私钥|诊断|病历|性取向|宗教信仰|passport|password|private key|credit card|medical record|social security|sexual orientation/iu.test(text)
    || /(?:\d[ -]?){13,}/u.test(text);
}

export { memoryInterpretationCandidate } from "./evidence";

async function earlierEvidence(db: D1Database, actor: EligibilityActor, env: MemoryRuntimeEnvironment,
  source: IntelligentMemorySourceView) {
  if (env.DS_HISTORY_RETRIEVAL_ENABLED !== "true") return [];
  const { mode } = await readRetrievalSettings(db, actor, source.roleRef);
  if (mode === "off") return [];
  const { items } = await searchVerifiedHistory(db, actor, source.content.slice(0, 160), {
    mode, roleRef: source.roleRef, conversationId: source.conversationId, branchId: source.branchId,
    revision: source.historyRevision, beforePosition: source.position, beforeTimestamp: source.timestamp,
    layers: { profile: false, role: false, conversation: false, summary: false },
  }, 4);
  return items.filter(item => item.source.kind === "message" && item.source.origin === "ds"
    && item.source.status !== "unverified" && !privacyRisk(item.snippet)
    && !hasUntrustedMemoryInstruction(item.snippet))
    .map(item => ({ text: item.snippet, timestamp: item.source.timestamp, messageId: item.source.messageId }));
}

async function identity(accountId: string, source: IntelligentMemorySourceView, kind: MemoryAutomationTaskKind) {
  const bytes = new TextEncoder().encode(JSON.stringify([
    "ds-intelligent-memory-v1", accountId, source.conversationId, source.branchId, source.messageId, kind, source.content,
  ]));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
}

const idle = { state: "authorization_required" as const };

export async function processIntelligentMemorySource(db: D1Database, actor: EligibilityActor, env: MemoryRuntimeEnvironment,
  sourceRef: IntelligentMemorySource, kind: MemoryAutomationTaskKind, settings?: MemoryAutomationSettings,
): Promise<{ state: TaskStatus; receipt?: IntelligentMemoryReceipt }> {
  if (runtimePaused(env, "memory")) return idle;
  const runtime = independentMemoryRuntime(env);
  if (!runtime) return idle;
  const selected = settings ?? await readMemoryAutomationSettings(db, actor);
  if (!selected.autoExtract) return idle;
  const layers = allowedLayers(env, selected);
  if (!Object.values(layers).some(Boolean)) return idle;
  const source = await readIntelligentMemorySource(db, actor, sourceRef, { automatic: true });
  if (!source) throw new HistoryError("MEMORY_SOURCE_UNAVAILABLE", 409);
  if (classifyMemoryIntent(source.content) || privacyRisk(source.content) || hasUntrustedMemoryInstruction(source.content)
    || (selected.sensitive === "skip" && isSensitiveMemoryEvidence(source.content))
    || (kind === "extract" && !isExtractionCandidate(source.content) && !memoryInterpretationCandidate(source.content))) {
    return { state: "completed" };
  }
  const model = await taskModel(db, actor, env, source, selected);
  if (!model || runtimePaused(env, "memory", model)) return idle;
  const id = await identity(actor.userId, source, kind);
  const context = async () => {
    const [memory, history] = await Promise.all([
      listIntelligentMemoryCandidates(db, actor, sourceRef, layers),
      kind === "interpret" ? earlierEvidence(db, actor, env, source) : [],
    ]);
    return { candidates: memory.filter(candidate => !privacyRisk(candidate.content)), history };
  };
  const captured = await context();
  const { candidates, history } = captured;
  const capturedEvidence = JSON.stringify(captured);
  const recheckAuthorization = async () => {
    const current = await readMemoryAutomationSettings(db, actor);
    if (!current.autoExtract || current.revision !== selected.revision) return false;
    const live = await readIntelligentMemorySource(db, actor, sourceRef, { automatic: true });
    if (!live || live.content !== source.content || live.timestamp !== source.timestamp || live.position !== source.position) return false;
    const permitted = await taskModel(db, actor, env, source, current);
    return permitted?.id === model.id && permitted.provider === model.provider && permitted.externalId === model.externalId
      && JSON.stringify(await context()) === capturedEvidence;
  };
  const recordProposal = async (result: unknown, usageEventId: string) => {
    const operation = parseIntelligentMemoryOperation(result);
    if (operation?.newContent && selected.sensitive === "skip" && isSensitiveMemoryEvidence(operation.newContent)) {
      return { status: "no_action", reason: "sensitive" } as const;
    }
    if (!operation
      || (operation.layer && !layers[operation.layer])
      || (operation.targetLayer && !layers[operation.targetLayer])
      || (operation.targetId && !candidates.some(row => row.id === operation.targetId && row.layer === operation.layer
        && row.revision === operation.expectedRevision))
      || (operation.relatedTargetId && !candidates.some(row => row.id === operation.relatedTargetId && row.layer === operation.layer
        && row.revision === operation.relatedExpectedRevision))) {
      return { status: "clarification_required", reason: "ambiguous" } as const;
    }
    if (!await recheckAuthorization()) return;
    return submitMemoryProposal(db, actor, {
      id: taskProposalId(id), source: sourceRef, operation, origin: kind === "extract" ? "automatic" : "explicit",
      automaticSettingsRevision: kind === "extract" ? selected.revision : undefined,
      provider: model.provider, model: model.externalId, taskId: usageEventId, independentCost: true,
    });
  };
  if (!await recheckAuthorization()) return idle;
  return runtime.dispatch({ id, kind, accountId: actor.userId, source, settings: { ...selected, layers },
    model, candidates, history, recheckAuthorization, recordProposal });
}

function taskProposalId(id: string) {
  return id.slice(0, 8) + "-" + id.slice(8, 12) + "-4" + id.slice(13, 16)
    + "-8" + id.slice(17, 20) + "-" + id.slice(20, 32);
}

export async function advanceMemoryAutomation(db: D1Database, actor: EligibilityActor, env: MemoryRuntimeEnvironment,
  conversationId: string, pageSize = 4) {
  if (runtimePaused(env, "memory") || !independentMemoryRuntime(env)) return { processed: 0, state: idle.state };
  const settings = await readMemoryAutomationSettings(db, actor);
  if (!settings.autoExtract) return { processed: 0, state: idle.state };
  let processed = 0;
  for (const source of await nextSources(db, actor, conversationId, settings.revision, pageSize)) {
    let state: TaskStatus;
    try {
      const raw = await readIntelligentMemorySource(db, actor, source, { automatic: true });
      const kind = raw && memoryInterpretationCandidate(raw.content) ? "interpret" : "extract";
      state = (await processIntelligentMemorySource(db, actor, env, source, kind, settings)).state;
    } catch (error) {
      if (!(error instanceof HistoryError && error.code === "MEMORY_SOURCE_UNAVAILABLE")) throw error;
      state = "canceled";
    }
    if (state !== "completed" && state !== "failed" && state !== "canceled") return { processed, state };
    await saveCursor(db, actor, source, settings.revision);
    processed++;
  }
  return { processed, state: "completed" as const };
}
