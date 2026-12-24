import { activeDsActor } from "../auth/store";
import { createToken, unixTime } from "../auth/tokens";
import { executionStatementVersion, type AerisMergeReceipt, type ArchiveSummary, type MergeHistoryItem, type MergeHistoryText,
  type MergeState } from "../contracts/ds-account-merge";
import { importedAttemptJoin } from "../ds-history/imported";
import { attemptTools, fileEvidenceJson, webEvidenceJoin } from "../ds-history/store";
import { hasRoleSchema } from "../ds-roles/store";
import type { OwnershipActor } from "../ds-ownership/store";
import type { PlanRow } from "../ds-merge-preview/store";

export interface MergeActor extends OwnershipActor { sandbox: string }
export interface Member {
  subject: string;
  userId: string;
  label: string;
  verifiedEmail: string;
  emailVerifiedAt: string;
  sessionVersion: number;
  securityVersion: number;
}

export interface Job {
  id: string;
  version: string;
  preview_id: string;
  sandbox_id: string;
  actor_user_id: string;
  actor_subject: string;
  issuer: string;
  keep_user_id: string;
  config_user_id: string;
  current_authorization: string | null;
  state: MergeState;
  resume_state: MergeState | null;
  error_code: string | null;
  revision: number;
  archive_summary: string | null;
  aeris_receipt: string | null;
}

export interface Authorization {
  id: string;
  session_digest: string;
  grant_id: string;
  preview_id: string;
  preview_version: string;
  proof_refs: string;
  expires_at: number;
  accepted_at: number | null;
}

export type LocalMember = Omit<Member, "label" | "sessionVersion" | "securityVersion">;

const identity = "j.actor_user_id=?3 AND j.issuer=?4 AND j.actor_subject=?5 AND j.sandbox_id=?6";
const actorGuard = `${activeDsActor} AND EXISTS (
  SELECT 1 FROM ds_sessions s JOIN users u ON u.id=s.user_id
  JOIN ds_account_merge_test_accounts a ON a.user_id=u.id AND a.sandbox_id=?6
  WHERE s.token_digest=?1 AND s.user_id=?3 AND s.issuer=?4 AND s.subject=?5 AND s.grant_id=?7
    AND u.email_verified_at<>'' AND trim(u.verified_email)<>''
)`;
const argsFor = (actor: MergeActor) => [actor.tokenDigest, unixTime(), actor.userId, actor.issuer,
  actor.subject, actor.sandbox, actor.grantId] as const;

// The selection is frozen on the job. Revocation, identity remapping, changed
// emails, or a new proof invalidating the previous proof all fail this guard.
const membersGuard = `NOT EXISTS (
  SELECT 1 FROM ds_account_merge_members m LEFT JOIN users u ON u.id=m.user_id
  LEFT JOIN ds_account_merge_test_accounts t ON t.user_id=m.user_id AND t.sandbox_id=j.sandbox_id
  LEFT JOIN aeris_identities i ON i.issuer=m.issuer AND i.subject=m.subject AND i.user_id=m.user_id
  WHERE m.merge_id=j.id AND (t.user_id IS NULL OR i.user_id IS NULL OR u.status='suspended'
    OR u.verified_email IS NOT m.verified_email OR u.email_verified_at IS NOT m.email_verified_at)
)`;
const planGuard = `p.user_id=?3 AND p.issuer=?4 AND p.actor_subject=?5 AND p.session_digest=?1 AND p.actor_grant=?7
  AND p.state='CONFIRMED' AND p.privilege_block=0 AND p.expires_at>unixepoch()
  AND (SELECT count(*) FROM ds_ownership_proofs proof
    JOIN ds_account_merge_members m ON m.merge_id=j.id AND m.issuer=proof.issuer AND m.subject=proof.target_subject
    WHERE proof.id IN (SELECT value FROM json_each(p.proof_refs))
      AND proof.issuer=?4 AND proof.user_id=?3 AND proof.actor_subject=?5 AND proof.session_digest=?1 AND proof.actor_grant=?7
      AND proof.expires_at>unixepoch() AND proof.revoked_at IS NULL AND proof.consumed_at IS NULL
      AND proof.target_security_version=m.security_version AND proof.target_session_version=m.session_version
  )=json_array_length(p.proof_refs)
  AND json_array_length(p.proof_refs)=(SELECT count(*)-1 FROM ds_account_merge_members WHERE merge_id=j.id)`;
const currentApproval = (accepted: boolean) => `EXISTS (
  SELECT 1 FROM ds_account_merge_authorizations a JOIN ds_merge_preview_plans p ON p.id=a.preview_id
  WHERE a.id=j.current_authorization AND a.merge_id=j.id AND a.session_digest=?1 AND a.grant_id=?7
    AND a.expires_at>unixepoch() AND a.preview_version=p.snapshot_version AND a.proof_refs=p.proof_refs
    ${accepted ? "AND a.accepted_at IS NOT NULL" : ""} AND ${planGuard}
) AND ${membersGuard}`;

export async function testAccount(db: D1Database, actor: MergeActor) {
  return Boolean(await db.prepare(`SELECT 1 AS ok WHERE ${actorGuard}`).bind(...argsFor(actor)).first());
}

export async function localMembers(db: D1Database, actor: MergeActor, subjects: string[]) {
  const result = await db.prepare(`SELECT i.subject,u.id AS userId,u.verified_email AS verifiedEmail,u.email_verified_at AS emailVerifiedAt
    FROM aeris_identities i JOIN users u ON u.id=i.user_id JOIN ds_account_merge_test_accounts t ON t.user_id=u.id
    WHERE ${actorGuard} AND t.sandbox_id=?6 AND i.issuer=?4 AND i.subject IN (SELECT value FROM json_each(?8))
      AND u.status<>'suspended' AND trim(u.verified_email)<>'' AND u.email_verified_at<>''
    ORDER BY i.subject`).bind(...argsFor(actor), JSON.stringify(subjects)).all<LocalMember>();
  return result.results;
}

export async function readJob(db: D1Database, actor: MergeActor, id: string) {
  return db.prepare(`SELECT j.* FROM ds_account_merges j WHERE ${identity} AND ${actorGuard} AND j.id=?8`)
    .bind(...argsFor(actor), id).first<Job>();
}

export async function participantJobs(db: D1Database, actor: MergeActor) {
  const result = await db.prepare(`SELECT j.* FROM ds_account_merges j WHERE ${actorGuard}
    AND j.sandbox_id=?6 AND j.issuer=?4 AND (j.actor_user_id=?3 AND j.actor_subject=?5 OR
      j.keep_user_id=?3 AND j.state='COMMITTED' AND EXISTS (
        SELECT 1 FROM ds_account_merge_members m WHERE m.merge_id=j.id AND m.user_id=?3 AND m.subject=?5
      )) ORDER BY j.changed_at DESC,j.id LIMIT 12`).bind(...argsFor(actor)).all<Job>();
  return result.results;
}

export async function jobMembers(db: D1Database, job: Job) {
  const result = await db.prepare(`SELECT subject,user_id AS userId,label,verified_email AS verifiedEmail,
    email_verified_at AS emailVerifiedAt,session_version AS sessionVersion,security_version AS securityVersion
    FROM ds_account_merge_members WHERE merge_id=? ORDER BY subject`).bind(job.id).all<Member>();
  return result.results;
}

export async function readAuthorization(db: D1Database, job: Job) {
  return db.prepare(`SELECT id,session_digest,grant_id,preview_id,preview_version,proof_refs,expires_at,accepted_at
    FROM ds_account_merge_authorizations WHERE id=? AND merge_id=?`)
    .bind(job.current_authorization, job.id).first<Authorization>();
}

export async function readAudit(db: D1Database, job: Job) {
  const result = await db.prepare(`SELECT state,reason,occurred_at AS occurredAt
    FROM ds_account_merge_events WHERE merge_id=? ORDER BY seq DESC LIMIT 20`)
    .bind(job.id).all<{ state: MergeState; reason: string | null; occurredAt: number }>();
  return result.results.reverse();
}

export async function createJob(db: D1Database, actor: MergeActor, plan: PlanRow, clientKey: string,
  version: string, keep: Member, config: Member, members: Member[]) {
  const id = createToken();
  await db.batch([
    db.prepare(`INSERT INTO ds_account_merges(id,preview_id,version,sandbox_id,client_key,actor_user_id,issuer,actor_subject,
      keep_user_id,config_user_id)
      SELECT ?8,?9,?10,?6,?11,?3,?4,?5,?12,?13 WHERE ${actorGuard}
        AND EXISTS (SELECT 1 FROM ds_merge_preview_plans p WHERE p.id=?9 AND p.snapshot_version=?14
          AND p.user_id=?3 AND p.issuer=?4 AND p.actor_subject=?5 AND p.session_digest=?1
          AND p.actor_grant=?7 AND p.state='CONFIRMED' AND p.privilege_block=0 AND p.expires_at>unixepoch())
      ON CONFLICT DO NOTHING`).bind(...argsFor(actor), id, plan.id, version, clientKey, keep.userId, config.userId, plan.snapshotVersion),
    db.prepare(`INSERT INTO ds_account_merge_members(merge_id,issuer,subject,user_id,label,verified_email,email_verified_at,
      session_version,security_version)
      SELECT ?1,?2,m.value->>'$.subject',m.value->>'$.userId',m.value->>'$.label',m.value->>'$.verifiedEmail',
        m.value->>'$.emailVerifiedAt',m.value->>'$.sessionVersion',m.value->>'$.securityVersion'
      FROM json_each(?3) m WHERE EXISTS (SELECT 1 FROM ds_account_merges WHERE id=?1)`)
      .bind(id, actor.issuer, JSON.stringify(members)),
  ]);
  return db.prepare(`SELECT j.* FROM ds_account_merges j WHERE ${identity} AND ${actorGuard}
    AND (j.client_key=?8 OR j.preview_id=?9) ORDER BY j.client_key=?8 DESC LIMIT 1`)
    .bind(...argsFor(actor), clientKey, plan.id).first<Job>();
}

export async function installAuthorization(db: D1Database, actor: MergeActor, job: Job, plan: PlanRow) {
  const existing = await readAuthorization(db, job);
  const now = unixTime();
  if (existing?.preview_id === plan.id && existing.session_digest === actor.tokenDigest && existing.grant_id === actor.grantId
    && existing.expires_at > now) return existing;
  const expiresAt = Math.min(now + 180, plan.expiresAt, actor.expiresAt);
  if (expiresAt <= now) return null;
  const id = createToken();
  const result = await db.batch([
    db.prepare(`INSERT INTO ds_account_merge_authorizations
      (id,merge_id,preview_id,preview_version,session_digest,grant_id,statement_version,proof_refs,created_at,expires_at)
      SELECT ?8,j.id,p.id,p.snapshot_version,?1,?7,?9,p.proof_refs,?2,?10
      FROM ds_account_merges j JOIN ds_merge_preview_plans p ON p.id=?11
      WHERE ${identity} AND ${actorGuard} AND j.id=?12 AND j.revision=?13
        AND j.state IN ('PREPARED','AUTHORIZATION_VERIFIED','APPLYING','VERIFYING','FAILED_RECOVERABLE','NEEDS_RECONCILIATION')
        AND p.snapshot_version=?14 AND ${membersGuard} AND ${planGuard} RETURNING id`)
      .bind(...argsFor(actor), id, executionStatementVersion, expiresAt, plan.id, job.id, job.revision, plan.snapshotVersion),
    db.prepare(`UPDATE ds_account_merges SET current_authorization=?2,revision=revision+1,changed_at=unixepoch()
      WHERE id=?1 AND revision=?3 AND EXISTS (SELECT 1 FROM ds_account_merge_authorizations WHERE id=?2 AND merge_id=?1)`)
      .bind(job.id, id, job.revision),
  ]);
  if (result[0].results.length) return readAuthorization(db, { ...job, current_authorization: id });
  const current = await readJob(db, actor, job.id);
  return current && readAuthorization(db, current);
}

export async function approved(db: D1Database, actor: MergeActor, job: Job) {
  return Boolean(await db.prepare(`SELECT 1 FROM ds_account_merges j WHERE ${identity} AND ${actorGuard}
    AND j.id=?8 AND j.revision=?9 AND ${currentApproval(true)}`).bind(...argsFor(actor), job.id, job.revision).first());
}

export async function acceptAuthorization(db: D1Database, actor: MergeActor, job: Job, auth: Authorization) {
  await db.batch([
    db.prepare(`UPDATE ds_account_merge_authorizations SET accepted_at=unixepoch()
      WHERE id=?8 AND accepted_at IS NULL AND EXISTS (SELECT 1 FROM ds_account_merges j
        WHERE j.id=?9 AND j.revision=?10 AND ${identity} AND ${actorGuard} AND j.current_authorization=?8
          AND ${currentApproval(false)})`).bind(...argsFor(actor), auth.id, job.id, job.revision),
    db.prepare(`UPDATE ds_account_merges AS j SET state=IIF(state='PREPARED','AUTHORIZATION_VERIFIED',state),
      revision=revision+1,changed_at=unixepoch()
      WHERE j.id=?8 AND j.revision=?9 AND ${identity} AND ${actorGuard} AND ${currentApproval(true)}`)
      .bind(...argsFor(actor), job.id, job.revision),
  ]);
  return readJob(db, actor, job.id);
}

export async function change(db: D1Database, actor: MergeActor, job: Job, state: MergeState, options: {
  reason?: string; resumeState?: MergeState; receipt?: AerisMergeReceipt; authorized?: boolean;
} = {}) {
  return db.prepare(`UPDATE ds_account_merges AS j SET state=?10,revision=revision+1,changed_at=unixepoch(),
    error_code=?11,resume_state=?12,aeris_receipt=coalesce(?13,aeris_receipt)
    WHERE j.id=?8 AND j.revision=?9 AND ${identity} AND ${actorGuard}
      ${options.authorized ? `AND ${currentApproval(true)}` : ""}
    RETURNING *`).bind(...argsFor(actor), job.id, job.revision, state, options.reason ?? null,
    options.resumeState ?? null, options.receipt ? JSON.stringify(options.receipt) : null).first<Job>();
}

const baseAttemptPayload = `json_object('text',a.answer,'thinking',a.thinking,'branchId',a.branch_id,'messageId',a.message_id,
  'retryOf',a.retry_of,'model',json(a.model_json),'persona',a.persona,'thinkingSelection',json(a.thinking_json),
  'state',a.state,'errorCode',a.error_code,'createdAt',a.created_at,'updatedAt',a.updated_at,
  'contextOmitted',a.context_omitted,'upstreamAcceptedAt',a.upstream_accepted_at)`;

function archiveRows({ web: includeWeb, files: includeFiles, imported: includeImported }: Awaited<ReturnType<typeof attemptTools>>,
  includeRoles: boolean, compareSnapshot = false) {
  const joinWeb = !includeWeb ? "" : webEvidenceJoin + (compareSnapshot ? ` AND EXISTS (
    SELECT 1 FROM ds_account_merge_history saved WHERE saved.merge_id=s.merge_id
      AND saved.kind='attempt' AND json_type(saved.payload,'$.webMode')='text'
  )` : "");
  const webPayload = !includeWeb ? baseAttemptPayload : `CASE WHEN we.requested_mode IS NULL THEN ${baseAttemptPayload}
    ELSE json_patch(${baseAttemptPayload},json_object('webMode',we.requested_mode,'web',json(we.public_json),
      'webContextOmitted',json(iif(we.context_omitted=1,'true','null')))) END`;
  const withFiles = `json_patch(${webPayload},json_object('files',json(nullif(${fileEvidenceJson},'[]'))))`;
  const attemptPayload = !includeFiles ? webPayload
    : compareSnapshot ? `CASE WHEN s.files_v1 THEN ${withFiles} ELSE ${webPayload} END` : withFiles;
  const versionedAttempt = includeRoles ? `CASE WHEN s.roles_v1 AND a.role_ref IS NOT NULL
    THEN json_patch(${attemptPayload},json_object('roleRef',a.role_ref,'roleVersion',a.role_version))
    ELSE ${attemptPayload} END` : attemptPayload;
  const sourceConversationJoin = includeImported ? " LEFT JOIN ds_deepseek_source_sessions ci ON ci.conversation_id=c.id" : "";
  const sourceMessageJoin = includeImported ? " LEFT JOIN ds_deepseek_source_messages im ON im.native_message_id=msg.id AND im.native_attempt_id IS NULL" : "";
  const conversationPayload = `CASE WHEN s.history_v2 THEN json_object('text',c.title,'createdAt',c.created_at,'updatedAt',c.updated_at,
      'activeBranchId',c.active_branch_id,'roleRef',c.role_ref,'revision',c.revision,'pinned',c.pinned,
      'archivedAt',c.archived_at,'deletedAt',c.deleted_at,'titleCustom',c.title_custom)
    ELSE json_object('text',c.title,'createdAt',c.created_at,'updatedAt',c.updated_at) END`;
  const messagePayload = "json_object('text',msg.content,'role',msg.role,'createdAt',msg.created_at)";
  function importedPayload(base: string, alias: string, metadata: string, additions = "") {
    if (!includeImported) return base;
    return `CASE WHEN s.imports_v1 AND ${alias}.conversation_id IS NOT NULL THEN json_set(${base},
      '$.imported',json_object('source','deepseek',${metadata},'original',json(${alias}.original_json))${additions}) ELSE ${base} END`;
  }
  const importedNode = "'messageId',im.source_message_id,'parentMessageId',im.parent_source_id,'sourceOrder',im.source_order";
  const rolesV1 = includeRoles && (!compareSnapshot || "j.archive_summary->>'$.roleArchiveVersion'=1");
  const roleRows = !includeRoles ? "" : `, role_rows AS (
    SELECT s.merge_id,s.user_id,'role_definition',r.id,NULL,r.id,
      json_object('roleRef',r.id,'version',r.version,'revision',r.revision,'status',r.status,
        'createdAt',r.created_at,'updatedAt',r.updated_at)
    FROM sources s JOIN ds_roles r ON r.user_id=s.user_id WHERE s.roles_v1
    UNION ALL
    SELECT s.merge_id,s.user_id,'role_version',json_array(v.role_id,v.version),NULL,r.id,
      json_object('roleRef',v.role_id,'roleVersion',v.version,'settings',json(v.settings_json),'createdAt',v.created_at)
    FROM sources s JOIN ds_roles r ON r.user_id=s.user_id
    JOIN ds_role_versions v ON v.role_id=r.id WHERE s.roles_v1
    UNION ALL
    SELECT s.merge_id,s.user_id,'role_default',s.user_id,NULL,d.role_ref,
      json_object('roleRef',d.role_ref)
    FROM sources s JOIN ds_default_roles d ON d.user_id=s.user_id WHERE s.roles_v1
  )`;
  return `WITH sources AS (
    SELECT m.merge_id,m.user_id,j.archive_summary IS NULL OR
      json_type(j.archive_summary,'$.branch') IS NOT NULL AS history_v2,
      j.archive_summary->>'$.fileEvidenceVersion'=1 AS files_v1,
      ${!includeImported ? "0" : compareSnapshot ? "j.archive_summary->>'$.importArchiveVersion'=1" : "1"} AS imports_v1,
      coalesce(${rolesV1 === true ? "1" : rolesV1 || "0"},0) AS roles_v1
    FROM ds_account_merge_members m JOIN ds_account_merges j ON j.id=m.merge_id
    WHERE m.merge_id=?8 AND m.user_id<>j.keep_user_id
  ), base_rows AS (
    SELECT s.merge_id,s.user_id,'conversation' AS kind,c.id,c.id AS conversation_id,c.role_key,
      ${importedPayload(conversationPayload, "ci", "'sessionId',ci.source_session_id")} AS payload
    FROM sources s JOIN conversations c ON c.user_id=s.user_id${sourceConversationJoin}
    UNION ALL
    SELECT s.merge_id,s.user_id,'message',msg.id,msg.conversation_id,c.role_key,
      ${importedPayload(messagePayload, "im", importedNode)}
    FROM sources s JOIN conversations c ON c.user_id=s.user_id JOIN chat_messages msg ON msg.conversation_id=c.id${sourceMessageJoin}
    UNION ALL
    SELECT s.merge_id,s.user_id,IIF(m.scope='conversation','conversation_memory',m.scope),m.id,m.conversation_id,m.role_key,
      json_object('text',m.content,'updatedAt',m.updated_at)
    FROM sources s JOIN memory_entries m ON m.user_id=s.user_id
  ), branch_rows AS (
    SELECT s.merge_id,s.user_id,'branch',b.id,c.id,c.role_key,
      json_object('parentBranchId',b.parent_branch_id,'forkMessageId',b.fork_message_id,'createdAt',b.created_at)
    FROM sources s JOIN conversations c ON c.user_id=s.user_id
    JOIN chat_history_branches b ON b.conversation_id=c.id
    WHERE s.history_v2
    UNION ALL
    SELECT s.merge_id,s.user_id,'branch_message',json_array(bm.branch_id,bm.message_id),c.id,c.role_key,
      json_object('branchId',bm.branch_id,'messageId',bm.message_id,'position',bm.position)
    FROM sources s JOIN conversations c ON c.user_id=s.user_id
    JOIN chat_history_branch_messages bm ON bm.conversation_id=c.id
    WHERE s.history_v2
    UNION ALL
    SELECT s.merge_id,s.user_id,'attempt',a.id,c.id,a.persona,
      ${importedPayload(versionedAttempt, "im", importedNode, ",'$.model',NULL,'$.persona',NULL,'$.thinkingSelection',NULL")}
    FROM sources s JOIN conversations c ON c.user_id=s.user_id
    JOIN chat_history_attempts a ON a.conversation_id=c.id${joinWeb}${includeImported ? importedAttemptJoin : ""}
    WHERE s.history_v2
    UNION ALL
    SELECT s.merge_id,s.user_id,'branch_attempt',json_array(ba.branch_id,ba.attempt_id),c.id,c.role_key,
      json_object('branchId',ba.branch_id,'messageId',ba.message_id,'attemptId',ba.attempt_id,'position',ba.position)
    FROM sources s JOIN conversations c ON c.user_id=s.user_id
    JOIN chat_history_branches b ON b.conversation_id=c.id
    JOIN chat_history_branch_attempts ba ON ba.branch_id=b.id
    WHERE s.history_v2
  )${roleRows}, original AS (
    SELECT * FROM base_rows UNION ALL SELECT * FROM branch_rows
    ${includeRoles ? "UNION ALL SELECT * FROM role_rows" : ""}
  )`;
}

export async function stageHistory(db: D1Database, actor: MergeActor, job: Job) {
  const args = [...argsFor(actor), job.id, job.revision] as const;
  const tools = await attemptTools(db);
  const roles = await hasRoleSchema(db);
  const archive = archiveRows(tools, roles);
  const [advanced] = await db.batch([
    db.prepare(`${archive}
      UPDATE ds_account_merges AS j SET state='APPLYING',revision=revision+1,changed_at=unixepoch(),
        archive_summary=(SELECT json_patch(json_object('conversation',count(*) FILTER (WHERE kind='conversation'),
          'message',count(*) FILTER (WHERE kind='message'),'profile',count(*) FILTER (WHERE kind='profile'),
          'role',count(*) FILTER (WHERE kind='role'),'conversation_memory',count(*) FILTER (WHERE kind='conversation_memory'),
          'branch',count(*) FILTER (WHERE kind='branch'),'branch_message',count(*) FILTER (WHERE kind='branch_message'),
          'attempt',count(*) FILTER (WHERE kind='attempt'),'branch_attempt',count(*) FILTER (WHERE kind='branch_attempt')
          ${tools.files ? ",'fileEvidenceVersion',1" : ""}
          ${tools.imported ? ",'importArchiveVersion',1" : ""}
          ${roles ? ",'roleArchiveVersion',1" : ""}),
          CASE WHEN count(*) FILTER(WHERE kind IN ('role_definition','role_version','role_default'))>0
            THEN json_object('role_definition',count(*) FILTER(WHERE kind='role_definition'),
              'role_version',count(*) FILTER(WHERE kind='role_version'),'role_default',count(*) FILTER(WHERE kind='role_default'))
            ELSE '{}' END)
          FROM original)
      WHERE id=?8 AND revision=?9 AND state='AUTHORIZATION_VERIFIED' AND ${identity} AND ${actorGuard}
        AND ${currentApproval(true)}
        AND (SELECT count(*)<=4000 AND coalesce(sum(length(CAST(payload AS BLOB))),0)<=12582912
          AND coalesce(max(length(CAST(payload AS BLOB))),0)<=1500000 FROM original)
      RETURNING *`).bind(...args),
    db.prepare(`${archive}
      INSERT INTO ds_account_merge_history(merge_id,source_user_id,kind,original_id,conversation_id,role_key,payload)
      SELECT * FROM original WHERE changes()=1 AND EXISTS (
        SELECT 1 FROM ds_account_merges j WHERE j.id=?8 AND j.state='APPLYING' AND j.revision=?9+1
        AND ${identity} AND ${actorGuard})
      ON CONFLICT DO NOTHING`).bind(...args),
  ]);
  return advanced.results[0] as Job | undefined;
}

export async function commitHistory(db: D1Database, actor: MergeActor, job: Job, receipt: AerisMergeReceipt) {
  const roles = await hasRoleSchema(db);
  const tools = await attemptTools(db);
  const archive = archiveRows(tools, roles, true);
  // A pre-Task 14 stage may resume only while its sources have no role data.
  const roleVerification = !roles ? "" : `AND NOT EXISTS (
    SELECT 1 FROM sources s WHERE NOT s.roles_v1 AND (
      EXISTS (SELECT 1 FROM ds_roles r WHERE r.user_id=s.user_id)
      OR EXISTS (SELECT 1 FROM ds_default_roles d WHERE d.user_id=s.user_id))
  )`;
  return db.prepare(`${archive}
    UPDATE ds_account_merges AS j SET state='COMMITTED',revision=revision+1,changed_at=unixepoch(),aeris_receipt=?10,
      error_code=NULL,resume_state=NULL
    WHERE id=?8 AND revision=?9 AND state='VERIFYING' AND ${identity} AND ${actorGuard}
      AND ${currentApproval(true)}
      AND EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE merge_id=?8 AND user_id=j.keep_user_id)
      AND NOT EXISTS (
        SELECT 1 FROM sources s JOIN conversations c ON c.user_id=s.user_id
        WHERE NOT s.history_v2 AND (c.revision<>1 OR c.active_branch_id IS NOT ('legacy:' || c.id)
          OR EXISTS (SELECT 1 FROM chat_history_attempts a WHERE a.conversation_id=c.id)
          OR EXISTS (SELECT 1 FROM chat_history_branches b WHERE b.conversation_id=c.id AND b.parent_branch_id IS NOT NULL))
      )
      ${roleVerification}
      ${tools.imported ? `AND NOT EXISTS (
        SELECT 1 FROM sources s JOIN ds_deepseek_source_sessions i ON i.user_id=s.user_id
        WHERE NOT coalesce(s.imports_v1,0)
      )` : ""}
      AND (SELECT count(*) FROM original)=(SELECT count(*) FROM ds_account_merge_history WHERE merge_id=?8)
      AND NOT EXISTS (
        SELECT * FROM original EXCEPT
        SELECT merge_id,source_user_id,kind,original_id,conversation_id,role_key,payload
        FROM ds_account_merge_history WHERE merge_id=?8
      )
    RETURNING *`).bind(...argsFor(actor), job.id, job.revision, JSON.stringify(receipt)).first<Job>();
}

export async function finishCompensation(db: D1Database, actor: MergeActor, job: Job) {
  const [result] = await db.batch([
    db.prepare(`UPDATE ds_account_merges AS j SET state=IIF(resume_state='PREPARED','CANCELLED','COMPENSATED'),
      revision=revision+1,changed_at=unixepoch(),resume_state=NULL,error_code=NULL
      WHERE j.id=?8 AND j.revision=?9 AND j.state='COMPENSATING' AND ${identity} AND ${actorGuard}
      RETURNING *`).bind(...argsFor(actor), job.id, job.revision),
    db.prepare(`UPDATE ds_account_merge_history SET payload=NULL
      WHERE merge_id=?1 AND EXISTS (SELECT 1 FROM ds_account_merges WHERE id=?1 AND revision=?2+1
        AND state IN ('COMPENSATED','CANCELLED'))`).bind(job.id, job.revision),
  ]);
  return result.results[0] as Job | undefined;
}

const archiveText = `CASE
  WHEN h.kind IN ('branch','branch_message','branch_attempt','role_definition','role_version','role_default') THEN h.payload
  WHEN h.kind='attempt' AND h.payload->>'$.thinking'<>'' THEN
    (h.payload->>'$.text') || char(10,10) || '公开思考内容' || char(10) || (h.payload->>'$.thinking')
  ELSE h.payload->>'$.text' END`;

export async function history(db: D1Database, actor: MergeActor, id: string, page: number) {
  const result = await db.prepare(`SELECT h.kind,h.original_id AS originalId,h.conversation_id AS conversationId,
    h.role_key AS roleKey,m.label AS source,substr(${archiveText},1,1200) AS text,
    length(${archiveText}) AS length
    FROM ds_account_merge_history h JOIN ds_account_merges j ON j.id=h.merge_id
    JOIN ds_account_merge_members m ON m.merge_id=j.id AND m.user_id=h.source_user_id
    WHERE j.id=?8 AND j.keep_user_id=?3 AND j.issuer=?4 AND j.sandbox_id=?6 AND j.state='COMMITTED' AND ${actorGuard}
      AND EXISTS (SELECT 1 FROM ds_account_merge_members k WHERE k.merge_id=j.id AND k.user_id=?3 AND k.subject=?5)
    ORDER BY h.conversation_id,h.kind,h.original_id LIMIT 21 OFFSET ?9`)
    .bind(...argsFor(actor), id, page * 20).all<MergeHistoryItem>();
  return { items: result.results.slice(0, 20), more: result.results.length > 20 };
}

export async function historyText(db: D1Database, actor: MergeActor, id: string, kind: keyof ArchiveSummary,
  record: string, offset: number): Promise<MergeHistoryText | null> {
  const row = await db.prepare(`SELECT substr(${archiveText},?11+1,16000) AS text,length(${archiveText}) AS length,
    CASE WHEN ?11=0 AND h.kind='attempt' THEN h.payload->'$.web' END AS webJson,
    CASE WHEN ?11=0 AND h.kind='attempt' THEN h.payload->>'$.webMode' END AS webMode,
    CASE WHEN ?11=0 AND h.kind='attempt' THEN h.payload->>'$.webContextOmitted' END AS webOmitted,
    CASE WHEN ?11=0 AND h.kind='attempt' THEN h.payload->'$.files' END AS filesJson,
    CASE WHEN ?11=0 THEN h.payload->>'$.roleRef' END AS roleRef,
    CASE WHEN ?11=0 THEN h.payload->>'$.roleVersion' END AS roleVersion
    FROM ds_account_merge_history h JOIN ds_account_merges j ON j.id=h.merge_id
    WHERE j.id=?8 AND j.keep_user_id=?3 AND j.issuer=?4 AND j.sandbox_id=?6 AND j.state='COMMITTED' AND ${actorGuard}
      AND h.kind=?9 AND h.original_id=?10
      AND EXISTS (SELECT 1 FROM ds_account_merge_members k WHERE k.merge_id=j.id AND k.user_id=?3 AND k.subject=?5)`)
    .bind(...argsFor(actor), id, kind, record, offset)
    .first<{ text: string; length: number; webJson: string | null; webMode: MergeHistoryText["webMode"] | null;
      webOmitted: number | null; filesJson: string | null; roleRef: string | null; roleVersion: number | null }>();
  if (!row) return null;
  const { webJson, webMode, webOmitted, filesJson, roleRef, roleVersion, ...text } = row;
  return { ...text, ...(webJson ? { web: JSON.parse(webJson) as MergeHistoryText["web"] } : {}),
    ...(filesJson ? { files: JSON.parse(filesJson) as MergeHistoryText["files"] } : {}),
    ...(webMode ? { webMode } : {}), ...(webOmitted === 1 ? { webContextOmitted: true } : {}),
    ...(roleRef === null ? {} : { roleRef }), ...(roleVersion === null ? {} : { roleVersion }) };
}
