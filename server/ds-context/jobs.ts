import type { ContextSummaryScope } from "../contracts/ds-context";
import { commercialAdmissionEnabled } from "../auth/native-aeris";
import type { EligibilityActor } from "../ds-eligibility/store";
import { owner, query } from "../ds-history/store";
import { backgroundActor } from "../ds-intelligent-memory/background-actor";
import { automaticMemoryFunding, qualifiedMemoryUsage } from "../ds-intelligent-memory/unbilled-runtime";
import type { RoleModelEnvironment } from "../ds-roles/role-model";
import { resolveFlashModel } from "../ds-roles/role-model";
import { runtimePaused } from "../ds-security/switches";
import type { ProductionAdminToolEnvironment } from "../ds-tools/production-admission";
import type { WalletSpendingEnvironment } from "../ds-wallet/spending";
import { runFlashContextCompression } from "./runtime";
import { contextScopeBindings, summaryConversationEnabled, summaryOwner, summaryRole } from "./settings";

export interface ContextJobEnvironment {
  DS_CONTEXT_BACKGROUND_ENABLED?: string;
}

type CompressionWorkerEnvironment = RoleModelEnvironment & ContextJobEnvironment
  & WalletSpendingEnvironment & ProductionAdminToolEnvironment;

interface CompressionJob {
  userId: string;
  conversationId: string;
  branchId: string;
  revision: number;
  roleRef: string;
  beforePosition: number;
}

const leaseSeconds = 150;
const pausedRetrySeconds = 5 * 60;
const queueKey = "user_id=?1 AND conversation_id=?2 AND branch_id=?3";
const activeGeneration = (conversation: string) => `EXISTS (SELECT 1 FROM chat_history_attempts a
  JOIN ds_generation_events e ON e.id=a.id WHERE a.conversation_id=${conversation}
    AND a.state IN ('pending','streaming') AND e.outcome='started' AND e.lease_until>unixepoch())`;

export async function enqueueContextCompression(db: D1Database, actor: EligibilityActor, scope: ContextSummaryScope) {
  const { beforePosition } = scope;
  if (beforePosition === undefined || beforePosition <= 1 || scope.beforeTimestamp) return;
  await query(db, actor, `INSERT INTO ds_context_compression_jobs AS j(user_id,conversation_id,branch_id,role_ref,before_position)
    SELECT c.user_id,c.id,c.active_branch_id,${summaryRole},?8 FROM conversations c
    WHERE ${summaryOwner} AND ${summaryConversationEnabled}
      AND EXISTS (SELECT 1 FROM ds_context_compression_settings p WHERE p.user_id=c.user_id AND p.enabled=1 AND p.authorized=1)
      AND NOT EXISTS (SELECT 1 FROM ds_temporary_attachment_scopes t WHERE t.conversation_id=c.id)
    ON CONFLICT(user_id,conversation_id,branch_id) DO UPDATE SET
      before_position=excluded.before_position,
      state=CASE WHEN j.state='done' THEN 'queued' ELSE j.state END,
      next_at=CASE WHEN j.state='done' THEN unixepoch() ELSE j.next_at END,updated_at=unixepoch()
    WHERE j.role_ref=excluded.role_ref AND excluded.before_position>j.before_position`,
  ...contextScopeBindings(scope), beforePosition).run();
}

export async function prioritizeContextCompression(db: D1Database, actor: EligibilityActor, conversationId: string, branchId: string) {
  await query(db, actor, `UPDATE ds_context_compression_jobs AS j
    SET priority_at=max(priority_at+1,CAST(unixepoch('subsec')*1000 AS INTEGER)),
      next_at=CASE WHEN state='paused' AND reason IN ('SESSION_INVALID','CONVERSATION_BUSY',
        'WALLET_BUDGET_INSUFFICIENT','WALLET_BALANCE_INSUFFICIENT') THEN ?2 ELSE next_at END
    WHERE j.user_id=?3 AND j.conversation_id=?4 AND j.branch_id=?5 AND j.state IN ('queued','paused','running')
      AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=j.conversation_id AND ${owner}
        AND c.active_branch_id=j.branch_id AND c.archived_at IS NULL AND c.deleted_at IS NULL)`,
  conversationId, branchId).run();
}

export async function readContextCompressionJob(db: D1Database, actor: EligibilityActor, scope: ContextSummaryScope) {
  return query(db, actor, `SELECT j.state,j.reason FROM ds_context_compression_jobs j
    JOIN conversations c ON c.id=j.conversation_id AND c.user_id=j.user_id
    WHERE ${summaryOwner} AND ${summaryConversationEnabled} AND j.branch_id=?5
      AND j.state<>'done' AND j.role_ref=${summaryRole}`,
  ...contextScopeBindings(scope)).first<{ state: "queued" | "running" | "paused" | "failed"; reason: string | null }>();
}

function jobParams(job: CompressionJob) {
  return [job.userId, job.conversationId, job.branchId] as const;
}

function settleQueue(db: D1Database, job: CompressionJob, token: string, claimedPriority: number,
  state: "queued" | "paused" | "done" | "failed", reason: string | null = null) {
  const grace = state === "paused" ? pausedRetrySeconds : 0;
  return db.prepare(`UPDATE ds_context_compression_jobs SET state=
      CASE WHEN ?5='done' AND before_position>?6 THEN 'queued' ELSE ?5 END,
    reason=?7, lease_token=NULL,lease_until=NULL,next_at=unixepoch()+?8,updated_at=unixepoch(),
    priority_at=CASE WHEN priority_at<=?9 THEN 0 ELSE priority_at END
    WHERE ${queueKey} AND state='running' AND lease_token=?4`)
    .bind(...jobParams(job), token, state, job.beforePosition, reason, grace, claimedPriority).run();
}

async function runJob(db: D1Database, env: CompressionWorkerEnvironment, job: CompressionJob) {
  const token = crypto.randomUUID();
  const claim = await db.prepare(`UPDATE ds_context_compression_jobs SET state='running',lease_token=?4,lease_until=unixepoch()+?5
    WHERE ${queueKey} AND (((state='queued' OR state='paused') AND next_at<=unixepoch())
      OR (state='running' AND lease_until<=unixepoch())) RETURNING priority_at AS priority`)
    .bind(...jobParams(job), token, leaseSeconds).first<{ priority: number }>();
  if (!claim) return;
  const finish = (state: "paused" | "done" | "failed" | "queued", reason?: string) =>
    settleQueue(db, job, token, claim.priority, state, reason);
  try {
    const context = await backgroundActor(db, env, job.userId);
    if (!context) return await finish("paused", "SESSION_INVALID");
    const { actor, request, recheckGrant } = context;
    const { usage, eligibilitySnapshot, staff } = await qualifiedMemoryUsage(request, env, db, actor);
    const funding = staff ? undefined : automaticMemoryFunding(env, new URL(request.url).origin, actor, usage, eligibilitySnapshot);
    if (!staff && !funding) return await finish("paused", "WALLET_AUTHORIZATION_REQUIRED");
    const model = await resolveFlashModel(db, env, actor);
    if (!model || runtimePaused(env, "compression", model)) return await finish("paused", "ROLE_MODEL_UNAVAILABLE");
    const current = async (afterDispatch = false) => Boolean(await db.prepare(`SELECT 1 FROM ds_context_compression_jobs j
      WHERE j.user_id=?1 AND j.conversation_id=?2 AND j.branch_id=?3 AND j.lease_token=?4 AND j.lease_until>unixepoch()
        AND (?5=1 OR NOT ${activeGeneration("j.conversation_id")})`).bind(...jobParams(job), token, Number(afterDispatch)).first());
    if (!await current()) return await finish("paused", "CONVERSATION_BUSY");
    const result = await runFlashContextCompression(db, actor, job, model, funding, staff,
      async afterDispatch => await current(afterDispatch) && await recheckGrant());
    if (!result) return await finish("done");
    if (result.status === "completed" && result.proposalId) return await finish("queued");
    if (result.status === "authorization_required" || result.status === "canceled")
      return await finish("paused", result.reason ?? "WALLET_AUTHORIZATION_REQUIRED");
    return await finish("failed", result.reason ?? "COMPRESSION_RECONCILIATION_REQUIRED");
  } catch (error) {
    const reason = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "COMPRESSION_UNAVAILABLE";
    return finish("paused", reason);
  }
}

export async function advanceContextCompressionJobs(db: D1Database, env: CompressionWorkerEnvironment) {
  if (env.DS_CONTEXT_BACKGROUND_ENABLED !== "true" || !commercialAdmissionEnabled(env) || runtimePaused(env, "compression")) return;
  const attempted: (readonly string[])[] = [];
  // Re-evaluate at each safe batch boundary so a page opened during the
  // current model call can move ahead of other jobs in this same sweep.
  while (attempted.length < 3) {
    const job = await db.prepare(`SELECT j.user_id AS userId,j.conversation_id AS conversationId,j.branch_id AS branchId,
      j.role_ref AS roleRef,j.before_position AS beforePosition,c.revision FROM ds_context_compression_jobs j
      JOIN conversations c ON c.id=j.conversation_id AND c.user_id=j.user_id AND c.active_branch_id=j.branch_id
      JOIN ds_context_compression_settings p ON p.user_id=j.user_id AND p.enabled=1 AND p.authorized=1
      WHERE c.deleted_at IS NULL AND c.archived_at IS NULL AND j.role_ref=${summaryRole}
        AND ${summaryConversationEnabled} AND NOT ${activeGeneration("c.id")}
        AND NOT EXISTS (SELECT 1 FROM json_each(?1) WHERE value=json_array(j.user_id,j.conversation_id,j.branch_id))
        AND ((j.state IN ('queued','paused') AND j.next_at<=unixepoch()) OR (j.state='running' AND j.lease_until<=unixepoch()))
      ORDER BY j.priority_at DESC,j.updated_at,j.conversation_id LIMIT 1`).bind(JSON.stringify(attempted)).first<CompressionJob>();
    if (!job) return;
    attempted.push(jobParams(job));
    await runJob(db, env, job);
  }
}
