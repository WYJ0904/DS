import type { AerisAdapter } from "../auth/native-aeris";
import { digest, isOpaqueToken, unixTime } from "../auth/tokens";
import { executionStatementVersion, type AerisMergeReceipt, type ArchiveSummary, type FinanceConflict,
  type MergeStatus, type MergeView } from "../contracts/ds-account-merge";
import { collectEvidence, readCandidates } from "../ds-merge-preview/evidence";
import { planChoice, readPlan } from "../ds-merge-preview/store";
import { revokeMergedGrants } from "../ds-eligibility/service";
import {
  acceptAuthorization, approved, change, commitHistory, createJob, finishCompensation, installAuthorization,
  jobMembers, localMembers, participantJobs, readAudit, readAuthorization, readJob, stageHistory,
  type Job, type Member, type MergeActor,
} from "./store";

export class MergeError extends Error {
  constructor(readonly code: string, readonly status = 409) {
    super(code);
  }
}

const stale = () => new MergeError("MERGE_AUTHORIZATION_CHANGED");
const missing = () => new MergeError("MERGE_NOT_FOUND", 404);
const privilege = () => new MergeError("PRIVILEGED_REVIEW_REQUIRED", 403);
const dsPrivilegeConstraint = (failure: unknown) => failure instanceof Error
  && failure.message.includes("PRIVILEGED_REVIEW_REQUIRED");
const activePhases = new Set(["AUTHORIZATION_VERIFIED", "APPLYING", "VERIFYING"]);
const reconciliation = new Set(["merge09_scope_limit", "merge09_membership_review_required", "merge09_data_changed",
  "merge09_data_or_authority_changed", "merge09_finance_review_required", "privileged_review_required"]);

export async function bridge(adapter: AerisAdapter, op: string, input: Record<string, unknown>, actor?: MergeActor) {
  let response: Awaited<ReturnType<AerisAdapter["call"]>>;
  try {
    response = await adapter.call("merge09_" + op, input, actor ? { grant: actor.grantId } : {});
  } catch {
    throw new MergeError("AERIS_BRIDGE_UNAVAILABLE", 503);
  }
  if (response.status !== 200) {
    const code = response.data.error;
    throw new MergeError(typeof code === "string" && /^(merge09_[a-z_]+|privileged_review_required)$/.test(code)
      ? code : "AERIS_BRIDGE_REJECTED", response.status);
  }
  return response.data;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new MergeError("AERIS_BRIDGE_INVALID", 503);
  return value as Record<string, unknown>;
}

function numeric(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function account(value: unknown) {
  const { subject, label, sessionVersion, securityVersion, proofId, role } = object(value);
  if (role === "admin" || role === "super_admin") throw privilege();
  if (role !== "user" || typeof subject !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(subject)
    || typeof label !== "string" || !label || label.length > 40 || !numeric(sessionVersion) || sessionVersion < 1
    || !numeric(securityVersion) || securityVersion < 1 || (proofId !== null && !isOpaqueToken(proofId))) {
    throw new MergeError("AERIS_BRIDGE_INVALID", 503);
  }
  return { subject, label, sessionVersion, securityVersion, proofId };
}

function receipt(value: Record<string, unknown>): AerisMergeReceipt {
  const { state, digest: fingerprint, conflicts, finance, membership, allConsented } = value;
  if (state !== "REGISTERED" && state !== "STAGED" && state !== "COMMITTED" && state !== "COMPENSATED") {
    throw new MergeError("AERIS_BRIDGE_INVALID", 503);
  }
  if (!Array.isArray(conflicts) || conflicts.length > 300
    || (fingerprint !== null && (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)))
    || (allConsented !== undefined && typeof allConsented !== "boolean")) throw new MergeError("AERIS_BRIDGE_INVALID", 503);
  const safeConflicts: FinanceConflict[] = conflicts.map(item => {
    const { id, kind, state, blocking, suggestion, decision, reviewedAt } = object(item);
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || typeof kind !== "string" || !/^[A-Z_]{1,64}$/.test(kind)
      || (state !== "NEEDS_REVIEW" && state !== "REVIEWED") || (blocking !== 0 && blocking !== 1)
      || suggestion !== "KEEP_DISTINCT_OR_STOP" || (decision !== null && decision !== "KEEP_DISTINCT")
      || (reviewedAt !== null && !numeric(reviewedAt))) throw new MergeError("AERIS_BRIDGE_INVALID", 503);
    return { id, kind, state, blocking, suggestion, decision, reviewedAt };
  });
  const base: Omit<AerisMergeReceipt, "finance" | "membership"> = { state, digest: fingerprint, conflicts: safeConflicts, allConsented };
  if (state === "REGISTERED" || state === "COMPENSATED") return { ...base, finance: null, membership: null };
  const f = object(finance);
  const m = object(membership);
  const { originals, active, distinct, duplicates, archived } = f;
  const { originalGrants, archived: membershipArchived, coverage } = m;
  if (!fingerprint || !numeric(originals) || !numeric(active) || !numeric(distinct) || !numeric(duplicates) || !numeric(archived)
    || originals !== active + archived || active !== distinct + duplicates
    || !numeric(originalGrants) || !numeric(membershipArchived) || membershipArchived > originalGrants
    || !Array.isArray(coverage) || coverage.length > 100) throw new MergeError("AERIS_BRIDGE_INVALID", 503);
  return { ...base, finance: { originals, active, distinct, duplicates, archived },
    membership: { originalGrants, archived: membershipArchived, coverage: coverage.map(item => {
      const { code, expiresAt } = object(item);
      if (typeof code !== "string" || !/^[a-z_]{1,64}$/.test(code)
        || (expiresAt !== null && (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))))) {
        throw new MergeError("AERIS_BRIDGE_INVALID", 503);
      }
      return { code, expiresAt };
    }) } };
}

const previewContext = (actor: MergeActor) => digest("ds-merge-preview-context-v1:" + actor.tokenDigest);
const publicContext = (actor: MergeActor) => digest("ds-account-merge-context-v1:" + actor.tokenDigest);

async function planEvidence(db: D1Database, adapter: AerisAdapter, actor: MergeActor, id: string, version: string) {
  const plan = await readPlan(db, actor, id);
  if (!plan || plan.snapshotVersion !== version || plan.expiresAt <= unixTime()) throw stale();
  if (plan.privilegeBlock) throw privilege();
  if (plan.state !== "CONFIRMED") throw new MergeError("MERGE_PREVIEW_CONFIRMATION_REQUIRED");
  const choice = planChoice(plan);
  const candidates = await readCandidates(db, adapter, actor, await previewContext(actor));
  const evidence = await collectEvidence(actor, candidates, choice);
  if (evidence?.privilegeBlock) throw privilege();
  if (!evidence || evidence.snapshotVersion !== plan.snapshotVersion) throw stale();
  const selected = candidates.candidates.filter(item => item.public.key === "current" || choice.sourceAccountKeys.includes(item.public.key));
  const inspected = await bridge(adapter, "inspect", { refs: evidence.proofRefs }, actor);
  if (!Array.isArray(inspected.sources) || inspected.sources.length !== evidence.proofRefs.length) throw stale();
  const authorities = [account(inspected.actor), ...inspected.sources.map(account)];
  if (authorities[0].subject !== actor.subject) throw stale();
  for (const row of authorities) {
    if (!selected.some(item => item.subject === row.subject && item.proofId === row.proofId && item.public.username === row.label)) throw stale();
  }
  const local = await localMembers(db, actor, authorities.map(row => row.subject));
  if (local.length !== selected.length || new Set(local.map(row => row.userId)).size !== selected.length) {
    throw new MergeError("MERGE_VERIFIED_TEST_ACCOUNTS_REQUIRED", 403);
  }
  const bySubject = new Map(authorities.map(row => [row.subject, row]));
  const members = local.map(row => {
    const remote = bySubject.get(row.subject);
    if (!remote) throw stale();
    return { ...row, label: remote.label, sessionVersion: remote.sessionVersion, securityVersion: remote.securityVersion };
  });
  const lookup = (key: string) => members.find(member => member.subject === selected.find(item => item.public.key === key)?.subject);
  const keep = lookup(choice.keepAccountKey);
  const config = lookup(choice.configAccountKey);
  if (!keep || !config || !members.some(row => row.subject === actor.subject && row.userId === actor.userId)) throw stale();
  return { plan, members, keep, config, proofs: evidence.proofRefs };
}

const fixedMember = (row: Member) => [row.subject, row.userId, row.verifiedEmail, row.emailVerifiedAt,
  row.sessionVersion, row.securityVersion];
const scope = (job: Job) => ({ id: job.id, version: job.version });

export async function prepare(db: D1Database, adapter: AerisAdapter, actor: MergeActor,
  input: { planId: string; snapshotVersion: string; clientKey?: string; id?: string }) {
  const { plan, keep, config, members, proofs } = await planEvidence(db, adapter, actor, input.planId, input.snapshotVersion);
  const version = await digest(JSON.stringify([executionStatementVersion, actor.issuer, actor.userId, plan.id, plan.snapshotVersion,
    keep.subject, config.subject, members.map(fixedMember)]));
  const job = input.id ? await readJob(db, actor, input.id)
    : await createJob(db, actor, plan, input.clientKey!, version, keep, config, members);
  if (!job) throw missing();
  if ((!input.id && (job.preview_id !== plan.id || job.version !== version))
    || job.keep_user_id !== keep.userId || job.config_user_id !== config.userId) throw stale();
  if (["COMMITTED", "COMPENSATING", "COMPENSATED", "CANCELLED"].includes(job.state)) return job;
  const frozen = await jobMembers(db, job);
  if (JSON.stringify(frozen.map(fixedMember)) !== JSON.stringify(members.map(fixedMember))) throw stale();
  const result = await bridge(adapter, "register", { ...scope(job), refs: proofs, keep: keep.subject, config: config.subject }, actor);
  if (result.registered !== true) throw new MergeError("AERIS_BRIDGE_INVALID", 503);
  const challenge = await installAuthorization(db, actor, job, plan);
  if (!challenge) throw stale();
  return await readJob(db, actor, job.id) ?? job;
}

async function recoverable(db: D1Database, actor: MergeActor, job: Job, issue: MergeError) {
  if (!activePhases.has(job.state)) return job;
  const blocked = reconciliation.has(issue.code);
  return await change(db, actor, job, blocked ? "NEEDS_RECONCILIATION" : "FAILED_RECOVERABLE", {
    reason: issue.code, resumeState: job.state,
  }) ?? await readJob(db, actor, job.id) ?? job;
}

export async function execute(db: D1Database, adapter: AerisAdapter, actor: MergeActor,
  input: { id: string; version: string; authorizationId: string }): Promise<Job> {
  const initial = await readJob(db, actor, input.id);
  if (!initial || initial.version !== input.version) throw missing();
  let job: Job = initial;
  const authorization = await readAuthorization(db, job);
  if (!authorization || authorization.id !== input.authorizationId || authorization.grant_id !== actor.grantId
    || authorization.session_digest !== actor.tokenDigest) throw stale();
  if (job.state === "COMMITTED" && authorization.accepted_at) return job;
  if (["COMPENSATING", "COMPENSATED", "CANCELLED"].includes(job.state)) throw stale();
  if (authorization.expires_at <= unixTime()) throw stale();
  const refs = JSON.parse(authorization.proof_refs) as string[];
  if (!authorization.accepted_at || job.state === "PREPARED") {
    const live = await bridge(adapter, "inspect", { refs }, actor);
    const actorProfile = account(live.actor);
    if (actorProfile.subject !== actor.subject) throw stale();
    if ((await bridge(adapter, "status", scope(job), actor)).allConsented !== true) {
      throw new MergeError("MERGE_FINANCE_CONSENT_REQUIRED");
    }
    try {
      job = await acceptAuthorization(db, actor, job, authorization) ?? job;
    } catch (failure) {
      if (dsPrivilegeConstraint(failure)) throw privilege();
      if (failure instanceof Error && failure.message.includes("DS_WALLET_MERGE_CONSENT_REQUIRED")) {
        throw new MergeError("DS_WALLET_MERGE_CONSENT_REQUIRED");
      }
      if (failure instanceof Error && failure.message.includes("DS_HISTORY_GENERATION_IN_PROGRESS")) {
        throw new MergeError("MERGE_HISTORY_GENERATION_IN_PROGRESS", 409);
      }
      if (failure instanceof Error && failure.message.includes("DS_FILE_DELETE_PENDING")) {
        throw new MergeError("MERGE_FILES_PENDING_DELETE", 409);
      }
      if (failure instanceof Error && /ds_account_merge_locks\.user_id|source retains a committed archive/.test(failure.message)) {
        await change(db, actor, job, job.state, { reason: "MERGE_ACCOUNT_ALREADY_CLAIMED" });
        throw new MergeError("MERGE_ACCOUNT_ALREADY_CLAIMED");
      }
      throw failure;
    }
  }
  // A D1 revision fences each step. The Aeris journal is idempotent by ID and
  // version, so a lost response can be retried without reapplying either side.
  for (let attempt = 0; attempt < 7; attempt++) {
    if (job.state === "COMMITTED" || job.current_authorization !== authorization.id) return job;
    if (!await approved(db, actor, job)) {
      const latest = await readJob(db, actor, job.id);
      if (latest && latest.revision !== job.revision) { job = latest; continue; }
      return recoverable(db, actor, job, stale());
    }
    const input = { ...scope(job), refs };
    try {
      let next: Job | null | undefined;
      switch (job.state) {
        case "AUTHORIZATION_VERIFIED":
          next = await stageHistory(db, actor, job);
          if (!next && await approved(db, actor, job)) {
            return recoverable(db, actor, job, new MergeError("MERGE_HISTORY_SCOPE_LIMIT"));
          }
          break;
        case "APPLYING": {
          const staged = receipt(await bridge(adapter, "stage", input, actor));
          if (staged.state !== "STAGED" && staged.state !== "COMMITTED") throw new MergeError("AERIS_BRIDGE_INVALID", 503);
          next = await change(db, actor, job, "VERIFYING", { authorized: true, receipt: staged });
          break;
        }
        case "VERIFYING": {
          const staged = receipt(await bridge(adapter, "status", scope(job), actor));
          if (staged.conflicts.some(item => item.blocking && item.state === "NEEDS_REVIEW")) {
            return await change(db, actor, job, "NEEDS_RECONCILIATION", {
              reason: "merge09_finance_review_required", resumeState: "VERIFYING", receipt: staged,
            }) ?? await readJob(db, actor, job.id) ?? job;
          }
          const committed = receipt(await bridge(adapter, "commit", input, actor));
          if (committed.state !== "COMMITTED" || committed.digest !== staged.digest) throw new MergeError("AERIS_BRIDGE_INVALID", 503);
          try {
            next = await commitHistory(db, actor, job, committed);
          } catch (failure) {
            if (failure instanceof Error && failure.message.includes("DS_WALLET_MERGE_CONSENT_REQUIRED")) {
              return compensate(db, adapter, actor, job, false, "DS_WALLET_MERGE_CONSENT_REQUIRED");
            }
            if (!dsPrivilegeConstraint(failure)) throw failure;
            return compensate(db, adapter, actor, job, false, "PRIVILEGED_REVIEW_REQUIRED");
          }
          if (!next) {
            const latest = await readJob(db, actor, job.id);
            if (!latest) throw stale();
            if (latest.revision !== job.revision) { job = latest; continue; }
            // The remote projection is reversible. Hide it through a fenced
            // compensation decision if local authorization or originals moved.
            return compensate(db, adapter, actor, job, false, "MERGE_FINAL_VERIFICATION_FAILED");
          }
          // The commit already revoked local administrator sessions. A failed
          // Aeris call leaves a durable pending revocation for the keeper.
          await revokeMergedGrants(db, adapter, [job.id]).catch(() => false);
          break;
        }
        case "FAILED_RECOVERABLE":
        case "NEEDS_RECONCILIATION":
          if (!job.resume_state || (job.state === "NEEDS_RECONCILIATION" && job.error_code !== "merge09_finance_review_required")) return job;
          next = await change(db, actor, job, job.resume_state, { authorized: true });
          break;
        default:
          return job;
      }
      const latest = next ?? await readJob(db, actor, job.id);
      if (!latest) throw stale();
      job = latest;
    } catch (failure) {
      const issue = failure instanceof MergeError ? failure : new MergeError("MERGE_D1_STEP_FAILED", 503);
      return recoverable(db, actor, job, issue);
    }
  }
  return job;
}

export async function compensate(db: D1Database, adapter: AerisAdapter, actor: MergeActor, initial: Job,
  cancelling: boolean, reason = "MERGE_ROLLBACK_REQUESTED") {
  let job = initial;
  const terminal = cancelling ? "CANCELLED" : "COMPENSATED";
  if (job.state === terminal) {
    if (!cancelling) await revokeMergedGrants(db, adapter, [job.id]).catch(() => false);
    return job;
  }
  if (job.state === "COMPENSATING" && cancelling !== (job.resume_state === "PREPARED")) throw stale();
  if (job.state !== "COMPENSATING") {
    if (cancelling !== (job.state === "PREPARED") || ["CANCELLED", "COMPENSATED"].includes(job.state)) throw stale();
    const claimed = await change(db, actor, job, "COMPENSATING", { reason, resumeState: job.resume_state ?? job.state })
      .catch((failure: unknown) => {
        if (failure instanceof Error && failure.message.includes("DS_WALLET_MERGE_RECONCILIATION_REQUIRED")) {
          throw new MergeError("DS_WALLET_MERGE_RECONCILIATION_REQUIRED");
        }
        throw failure;
      });
    if (!claimed) return await readJob(db, actor, job.id) ?? job;
    job = claimed;
  }
  try {
    const result = await bridge(adapter, "undo", scope(job));
    if (result.state !== "COMPENSATED") throw new MergeError("AERIS_BRIDGE_INVALID", 503);
    const finished = await finishCompensation(db, actor, job) ?? await readJob(db, actor, job.id) ?? job;
    if (finished.state === "COMPENSATED") await revokeMergedGrants(db, adapter, [job.id]).catch(() => false);
    return finished;
  } catch {
    if (job.error_code === "MERGE_COMPENSATION_RETRY_REQUIRED") return job;
    return await change(db, actor, job, "COMPENSATING", {
      reason: "MERGE_COMPENSATION_RETRY_REQUIRED", resumeState: job.resume_state!,
    }) ?? await readJob(db, actor, job.id) ?? job;
  }
}

export async function present(db: D1Database, actor: MergeActor, job: Job): Promise<MergeView> {
  const initiatedByYou = job.actor_user_id === actor.userId && job.actor_subject === actor.subject;
  const retainedByYou = job.keep_user_id === actor.userId;
  const [members, auth, audit] = await Promise.all([jobMembers(db, job), initiatedByYou ? readAuthorization(db, job) : null, readAudit(db, job)]);
  const label = (userId: string) => members.find(row => row.userId === userId)?.label ?? "";
  const aeris = job.aeris_receipt ? JSON.parse(job.aeris_receipt) as AerisMergeReceipt : null;
  if (aeris?.membership) {
    aeris.membership.coverage = aeris.membership.coverage.filter(row => row.expiresAt === null || Date.parse(row.expiresAt) > Date.now());
  }
  const { fileEvidenceVersion: _fileEvidenceVersion, roleArchiveVersion: _roleArchiveVersion,
    importArchiveVersion: _importArchiveVersion, ...summary } = job.archive_summary
    ? JSON.parse(job.archive_summary) as ArchiveSummary & {
      fileEvidenceVersion?: number; roleArchiveVersion?: number; importArchiveVersion?: number;
    } : {};
  return { id: job.id, version: job.version, previewId: job.preview_id, state: job.state, reason: job.error_code,
    target: label(job.keep_user_id), sources: members.filter(row => row.userId !== job.keep_user_id).map(row => row.label),
    config: label(job.config_user_id), initiatedByYou, retainedByYou,
    compensationIsCancellation: job.state === "COMPENSATING" && job.resume_state === "PREPARED",
    challenge: auth?.session_digest === actor.tokenDigest && auth.grant_id === actor.grantId && auth.expires_at > unixTime()
      ? { id: auth.id, expiresAt: auth.expires_at, accepted: auth.accepted_at !== null } : null,
    archive: job.archive_summary ? summary as ArchiveSummary : null, aeris, audit };
}

export async function status(db: D1Database, actor: MergeActor): Promise<MergeStatus> {
  const jobs = await participantJobs(db, actor);
  return { userId: actor.userId, context: await publicContext(actor),
    jobs: await Promise.all(jobs.map(job => present(db, actor, job))) };
}

export async function availableFinance(adapter: AerisAdapter, actor: MergeActor, job: Job) {
  return receipt(await bridge(adapter, "status", scope(job), actor));
}

export { publicContext };
