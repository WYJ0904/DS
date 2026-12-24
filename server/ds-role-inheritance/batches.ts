import { commercialAdmissionEnabled } from "../auth/native-aeris";
import { taskActorSql } from "../auth/store";
import { digest } from "../auth/tokens";
import type { InheritanceRun, InheritanceSuggestion } from "../contracts/ds-role-inheritance";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { query } from "../ds-history/store";
import { backgroundActor } from "../ds-intelligent-memory/background-actor";
import { runRoleTask, type RoleModelEnvironment } from "../ds-roles/role-model";
import { runtimePaused } from "../ds-security/switches";
import { inheritanceModelInput, importedBranches, readInheritanceBatch, type InheritanceBatchSource } from "./sources";
import {
  expirationSeconds, findRun, inheritanceLive, ownRun, readInheritanceRun, requireInheritanceScope, runningFence, viewInheritanceRun,
  type InheritanceRow,
} from "./store";
import { batchedInheritanceGuide, parseInheritanceSuggestions } from "./suggestions";

const pageSize = 24;
const retrySeconds = 5 * 60;
const leaseSeconds = 90;
const budgetErrors = new Set([
  "WALLET_BALANCE_INSUFFICIENT", "WALLET_BUDGET_INSUFFICIENT", "WALLET_AUTHORIZATION_REQUIRED", "WALLET_UNAVAILABLE",
  "DEEPSEEK_BALANCE_UNAVAILABLE", "DEEPSEEK_BALANCE_INSUFFICIENT", "PRICE_QUOTE_UNAVAILABLE",
  "ROLE_MODEL_UNAVAILABLE", "AUTH_UNAVAILABLE", "SESSION_INVALID", "ELIGIBILITY_REQUIRED",
]);
const selectable = `${importedBranches} AND (?7 IS NULL OR c.id IN (SELECT value FROM json_each(?7)))`;
const currentBatch = `j.id=?4 AND j.lease=?5 AND ${ownRun} AND ${runningFence}`;
const sourcePosition = `coalesce((SELECT max(bm.position) FROM chat_history_branch_messages bm
  WHERE bm.branch_id=importedBranch.native_branch_id),0)`;

export async function prepareBatchedInheritance(db: D1Database, actor: EligibilityActor, selection: string[] | null,
  roleId: string | null, requestId: string) {
  const target = await requireInheritanceScope(db, actor, roleId);
  const key = await digest(JSON.stringify(["role-inheritance-v2", actor.userId, requestId]));
  const selectionScope = await digest(JSON.stringify([roleId, selection && [...selection].sort()]));
  const id = crypto.randomUUID();
  const picks = selection ? JSON.stringify(selection) : null;
  await db.batch([
    query(db, actor, `WITH matches AS (SELECT count(*) AS n,count(DISTINCT c.id) AS conversations ${selectable})
      INSERT INTO ds_role_inheritance_runs(id,user_id,session_digest,selection_digest,source_count,target_role_id,
        target_revision,target_version,selection_scope,execution,status,created_at,updated_at,expires_at)
      SELECT ?4,?3,?1,?5,n,?6,?8,?9,?10,'batched','queued',?2,?2,?2+${expirationSeconds}
      FROM matches WHERE n>0 AND (?7 IS NULL OR conversations=json_array_length(?7))
      ON CONFLICT(user_id,selection_digest) DO NOTHING`,
    id, key, roleId, picks, target?.revision ?? null, target?.version ?? null, selectionScope),
    query(db, actor, `INSERT INTO ds_role_inheritance_sources(run_id,conversation_id,branch_id,import_revision)
      SELECT DISTINCT ?4,c.id,c.active_branch_id,s.revision ${selectable}
      AND EXISTS (SELECT 1 FROM ds_role_inheritance_runs WHERE id=?4 AND selection_digest=?5 AND target_role_id IS ?6)`,
    id, key, roleId, picks),
    query(db, actor, `INSERT INTO ds_role_inheritance_branch_work(run_id,conversation_id,branch_id,through_position)
      SELECT ?4,c.id,importedBranch.native_branch_id,${sourcePosition} ${selectable}
      AND EXISTS (SELECT 1 FROM ds_role_inheritance_runs WHERE id=?4 AND selection_digest=?5 AND target_role_id IS ?6)`,
    id, key, roleId, picks),
  ]);
  const row = await findRun(db, actor, key, "selection_digest");
  if (!row) throw new HistoryError("INHERITANCE_SOURCE_UNAVAILABLE", 409);
  if (row.selectionScope !== selectionScope) throw new HistoryError("INHERITANCE_RUN_CONFLICT", 409);
  return row;
}

export async function startBatchedInheritance(db: D1Database, actor: EligibilityActor, id: string) {
  await query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='queued',next_at=?2,updated_at=?2,session_digest=?1
    WHERE j.id=?4 AND execution='batched' AND j.status IN ('ready','paused') AND ${ownRun} AND ${inheritanceLive}`, id).run();
  return readInheritanceRun(db, actor, id);
}

export async function readBatchedInheritanceView(db: D1Database, actor: EligibilityActor, row: InheritanceRow,
  offset: number): Promise<InheritanceRun> {
  const view = viewInheritanceRun(row, actor);
  if (row.execution !== "batched" || row.status !== "review") return view;
  const { results } = await query(db, actor, `SELECT e.suggestion_json AS suggestion
    FROM ds_role_inheritance_entries e JOIN ds_role_inheritance_runs j ON j.id=e.run_id
    WHERE j.id=?4 AND ${ownRun} AND ${inheritanceLive} ORDER BY e.position,e.id LIMIT ?5 OFFSET ?6`,
  row.id, pageSize + 1, offset).all<{ suggestion: string }>();
  return { ...view, suggestions: results.slice(0, pageSize).map(entry => JSON.parse(entry.suggestion) as InheritanceSuggestion),
    nextSuggestionOffset: results.length > pageSize ? offset + pageSize : null };
}

export async function readBatchedChoices(db: D1Database, actor: EligibilityActor, id: string, choices: { id: string }[]) {
  const { results } = await query(db, actor, `SELECT e.suggestion_json AS suggestion
    FROM ds_role_inheritance_entries e JOIN ds_role_inheritance_runs j ON j.id=e.run_id
    WHERE j.id=?4 AND ${ownRun} AND j.status='review' AND ${inheritanceLive}
      AND e.id IN (SELECT value FROM json_each(?5))`,
  id, JSON.stringify(choices.map(choice => choice.id))).all<{ suggestion: string }>();
  return results.map(entry => JSON.parse(entry.suggestion) as InheritanceSuggestion);
}

async function readNextSource(db: D1Database, actor: EligibilityActor, id: string, lease: string) {
  return query(db, actor, `SELECT c.id AS conversationId,c.title,c.updated_at AS updatedAt,b.branch_id AS branchId,b.run_id AS runId,
    s.import_revision AS importRevision,b.through_position AS throughPosition,b.cursor_position AS position,
    b.cursor_kind AS kind,b.cursor_offset AS offset
    FROM ds_role_inheritance_branch_work b JOIN ds_role_inheritance_runs j ON j.id=b.run_id
    JOIN ds_role_inheritance_sources s ON s.run_id=j.id AND s.conversation_id=b.conversation_id
    JOIN conversations c ON c.id=b.conversation_id AND c.user_id=j.user_id
    WHERE ${currentBatch} AND b.processed=0 ORDER BY c.created_at,b.conversation_id,b.branch_id LIMIT 1`, id, lease).first<InheritanceBatchSource>();
}

function nextStatus(db: D1Database, id: string, lease: string, status: "paused" | "failed" | "review", reason: string | null) {
  return db.prepare(`UPDATE ds_role_inheritance_runs SET status=?,error_code=?,lease=NULL,lease_until=NULL,next_at=unixepoch()+?,updated_at=unixepoch()
    WHERE id=? AND lease=? AND status='running'`).bind(status, reason, retrySeconds, id, lease).run();
}

function entryKey(item: InheritanceSuggestion) {
  return item.kind === "roleField" ? "field:" + item.field
    : [item.kind, item.nature, item.content.normalize("NFKC").toLocaleLowerCase("und").replace(/[^\p{L}\p{N}]+/gu, "")].join(":");
}

function saveBatch(db: D1Database, actor: EligibilityActor, id: string, lease: string, source: InheritanceBatchSource,
  batch: Awaited<ReturnType<typeof readInheritanceBatch>>, suggestions: InheritanceSuggestion[],
  receipt: Awaited<ReturnType<typeof runRoleTask>> | undefined) {
  const normalized = suggestions.map(item => ({ item, key: entryKey(item) }));
  const writes = [
    query(db, actor, `INSERT INTO ds_role_inheritance_entries(run_id,id,deduplication_key,position,source_time,suggestion_json)
      SELECT j.id,item.value->>'$.item.id',item.value->>'$.key',j.batch_count+1,
        item.value->>'$.item.source.createdAt',item.value->'$.item'
      FROM ds_role_inheritance_runs j JOIN json_each(?6) item WHERE ${currentBatch}
      ON CONFLICT(run_id,deduplication_key) DO UPDATE SET id=excluded.id,position=excluded.position,
        source_time=excluded.source_time,suggestion_json=excluded.suggestion_json
      WHERE excluded.source_time>ds_role_inheritance_entries.source_time`, id, lease, JSON.stringify(normalized)),
    query(db, actor, `UPDATE ds_role_inheritance_branch_work SET cursor_position=?7,cursor_kind=?8,cursor_offset=?9,processed=?10
      WHERE run_id=?4 AND conversation_id=?6 AND branch_id=?11
        AND EXISTS(SELECT 1 FROM ds_role_inheritance_runs j WHERE ${currentBatch})`,
    id, lease, source.conversationId, batch.cursor.position, batch.cursor.kind, batch.cursor.offset, Number(batch.finished), source.branchId),
  ];
  if (receipt) writes.push(query(db, actor, `INSERT INTO ds_role_inheritance_batches(run_id,ordinal,supplier_call_id,charged_micros)
    SELECT j.id,j.batch_count+1,?6,?7 FROM ds_role_inheritance_runs j WHERE ${currentBatch}`,
  id, lease, receipt.usageId, receipt.chargedMicros));
  writes.push(query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET
    status=CASE WHEN EXISTS(SELECT 1 FROM ds_role_inheritance_branch_work WHERE run_id=j.id AND processed=0) THEN 'queued' ELSE 'review' END,
    lease=NULL,lease_until=NULL,batch_count=batch_count+?6,updated_at=?2,next_at=?2,expires_at=?2+${expirationSeconds},
    usage_id=coalesce(?7,usage_id),error_code=NULL
    WHERE ${currentBatch}`, id, lease, Number(Boolean(receipt)), receipt?.usageId ?? null));
  return db.batch(writes);
}

async function priorPhysicalCall(db: D1Database, actor: EligibilityActor, id: string, ordinal: number) {
  const key = await digest(JSON.stringify([actor.userId, "history_inheritance", `${id}:${ordinal}`]));
  return db.prepare("SELECT 1 FROM ds_supplier_calls WHERE id=? AND account_id=?").bind("role:" + key, actor.userId).first();
}

async function processRun(db: D1Database, env: RoleModelEnvironment, id: string, userId: string, tokenDigest: string) {
  const context = await backgroundActor(db, env, userId, tokenDigest).catch(() => null);
  if (!context) {
    await db.prepare(`UPDATE ds_role_inheritance_runs SET status='paused',error_code='SESSION_INVALID',
      lease=NULL,lease_until=NULL,next_at=unixepoch()+? WHERE id=?
      AND ((status IN ('queued','paused') AND next_at<=unixepoch()) OR (status='running' AND lease_until<=unixepoch()))`)
      .bind(retrySeconds, id).run();
    return;
  }
  const { actor, request, recheckGrant } = context;
  const lease = crypto.randomUUID();
  const job = await query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='running',lease=?5,
    lease_until=?2+${leaseSeconds},updated_at=?2,session_digest=?1
    WHERE j.id=?4 AND j.execution='batched' AND ${ownRun} AND ${inheritanceLive}
      AND ((j.status IN ('queued','paused') AND next_at<=?2) OR (j.status='running' AND lease_until<=?2))
    RETURNING batch_count AS batches`, id, lease).first<{ batches: number }>();
  if (!job) {
    await db.prepare(`UPDATE ds_role_inheritance_runs SET next_at=unixepoch()+?
      WHERE id=? AND ((status IN ('queued','paused')) OR (status='running' AND lease_until<=unixepoch()))`)
      .bind(retrySeconds, id).run();
    return;
  }
  try {
    const source = await readNextSource(db, actor, id, lease);
    if (!source) return await nextStatus(db, id, lease, "review", null);
    const ordinal = job.batches + 1;
    if (await priorPhysicalCall(db, actor, id, ordinal)) {
      return await nextStatus(db, id, lease, "failed", "ROLE_MODEL_RECONCILIATION_REQUIRED");
    }
    const batch = await readInheritanceBatch(db, actor, source);
    const receipt = batch.excerpts.length ? await runRoleTask({
      request, env, db, actor, taskId: `${id}:${ordinal}`, kind: "history_inheritance",
      system: batchedInheritanceGuide, user: inheritanceModelInput(batch.excerpts), maxOutputTokens: 4096,
      admission: { select: taskActorSql(actor, `SELECT 1 FROM ds_role_inheritance_runs j WHERE ${currentBatch}`), bindings: [id, lease] },
      beforeDispatch: async () => Boolean(await query(db, actor, `SELECT 1 FROM ds_role_inheritance_runs j WHERE ${currentBatch}`,
        id, lease).first()) && await recheckGrant(),
    }) : undefined;
    const suggestions = receipt ? parseInheritanceSuggestions(receipt.output, batch.excerpts, true) : [];
    await saveBatch(db, actor, id, lease, source, batch, suggestions, receipt);
  } catch (error) {
    const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "INHERITANCE_UNAVAILABLE";
    await nextStatus(db, id, lease, budgetErrors.has(code) ? "paused" : "failed", code);
  }
}

export async function advanceInheritanceJobs(db: D1Database, env: RoleModelEnvironment) {
  if (env.DS_CONTEXT_BACKGROUND_ENABLED !== "true" || !commercialAdmissionEnabled(env) || runtimePaused(env, "memory")) return;
  // Keep each invocation below the existing maintenance interval and make one physical call at a time.
  const deadline = Date.now() + 180_000;
  for (let step = 0; step < 24 && Date.now() < deadline; step++) {
    const job = await db.prepare(`SELECT j.id,j.user_id AS userId,j.session_digest AS tokenDigest FROM ds_role_inheritance_runs j
      WHERE execution='batched' AND expires_at>unixepoch() AND next_at<=unixepoch()
        AND (status IN ('queued','paused') OR (status='running' AND lease_until<=unixepoch()))
        AND (j.error_code IS NOT 'SESSION_INVALID' OR EXISTS (SELECT 1 FROM ds_sessions s
          WHERE s.token_digest=j.session_digest AND s.user_id=j.user_id AND s.revoked_at IS NULL
            AND coalesce(s.grant_expires_at,s.expires_at)>unixepoch()))
      ORDER BY updated_at,id LIMIT 1`).first<{ id: string; userId: string; tokenDigest: string }>();
    if (!job) return;
    await processRun(db, env, job.id, job.userId, job.tokenDigest);
  }
}
