import type { AerisAdapter } from "../auth/native-aeris";
import { digest } from "../auth/tokens";
import { dsUsagePolicy, type DsUsageQualification, type EligibilityReason, type EligibilityStatus,
  type EligibilityTerms } from "../contracts/ds-eligibility";
import { normalizeEmail } from "../ds-email/policy";
import { claimEmail, markRevoked, pastMerge, relatedEmailKeys, revocations, snapshot, synchronize,
  type EligibilityActor, type MergeEvidence } from "./store";

export const eligibilityContext = (actor: EligibilityActor) => digest("ds-eligibility-context-v1:" + actor.tokenDigest);
const userKey = (userId: string) => "ds-user-v1:" + userId;

export async function aerisVerifiedEmail(adapter: AerisAdapter, actor: EligibilityActor) {
  const { status, data } = await adapter.call("security", {}, { grant: actor.grantId });
  const email = status === 200 ? normalizeEmail(data.email) : null;
  const proof = typeof data.email_verified_at === "string" ? Date.parse(data.email_verified_at) : NaN;
  return email && Number.isFinite(proof) && proof <= Date.now() ? { email, verifiedAt: new Date(proof).toISOString() } : null;
}

async function verifyMerge(adapter: AerisAdapter, actor: EligibilityActor, sandbox: string | undefined, merge: MergeEvidence) {
  const { id, version, state, members, issuer, keepUserId, actorUserId } = merge;
  const keep = members.find(member => member.userId === keepUserId);
  if (state !== "COMMITTED" || !merge.audited || !merge.reconciled || !merge.digest || !sandbox
    || merge.sandbox !== sandbox || issuer !== actor.issuer || keep?.subject !== actor.subject
    || members.length < 2 || members.length > 17 || !members.some(member => member.userId === actorUserId)
    || members.some(member => !member.valid)) return "MERGE_REVALIDATION_REQUIRED";

  const response = await adapter.call("eligibility10_verify_merge", { id, version }, { grant: actor.grantId }).catch(() => null);
  if (response?.data.error === "privileged_review_required") return "PRIVILEGED_REVIEW_REQUIRED";
  const result = response?.data;
  if (response?.status !== 200 || !result || result.id !== id || result.version !== version || result.issuer !== issuer
    || result.keepSubject !== keep.subject || result.digest !== merge.digest
    || !Array.isArray(result.members) || result.members.length !== members.length) return "MERGE_REVALIDATION_REQUIRED";
  const remoteMembers: unknown[] = result.members;
  return members.every(member => remoteMembers.some(value => {
    if (!value || typeof value !== "object") return false;
    const entry = value as Record<string, unknown>;
    return entry.subject === member.subject && entry.sessionVersion === member.sessionVersion
      && entry.securityVersion === member.securityVersion;
  })) ? null : "MERGE_REVALIDATION_REQUIRED";
}

export async function revokeMergedGrants(db: D1Database, adapter: AerisAdapter, mergeIds: string[], keeper?: string) {
  const pending = (await revocations(db, mergeIds, keeper)).results;
  const results = await Promise.allSettled(pending.map(async grant => {
    await adapter.revokeGrant(grant);
    await markRevoked(db, grant);
  }));
  return pending.length < 17 && results.every(result => result.status === "fulfilled");
}

function mergeView(merge: MergeEvidence, actor: EligibilityActor): EligibilityStatus["merge"] {
  return {
    id: merge.id, version: merge.version, status: merge.state,
    role: merge.keepUserId === actor.userId ? "retained" : "source",
    keepUsername: merge.members.find(member => member.userId === merge.keepUserId)?.label,
  };
}

interface Options {
  terms: EligibilityTerms;
  sandbox?: string;
  claim?: boolean;
  issueUsage?: boolean;
}

export async function evaluateEligibility(db: D1Database, adapter: AerisAdapter, actor: EligibilityActor, options: Options) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await snapshot(db, actor);
    if (!current) return null;
    const { raw, data } = current;
    const { verifiedAt, declaration, terms, merges, duplicates, reservation } = data;
    const email = verifiedAt ? normalizeEmail(data.email) : null;
    const mergeIds = merges.map(merge => merge.id);
    const reasons: EligibilityReason[] = [];
    const keeper = merges.every(merge => merge.keepUserId === actor.userId);
    if (!email) reasons.push("EMAIL_UNVERIFIED");
    if (declaration !== 1) reasons.push("AGE_DECLARATION_REQUIRED");
    if (terms !== options.terms.version) reasons.push("TERMS_REQUIRED");

    let mergeReasons: EligibilityReason[] = [];
    if (merges.some(merge => merge.members.some(member => member.userId !== merge.keepUserId && member.role === "super_admin"))) {
      mergeReasons = ["PRIVILEGED_REVIEW_REQUIRED"];
    } else if (!keeper) {
      mergeReasons = [merges.some(merge => merge.state === "COMMITTED") ? "MERGED_SOURCE" : "MERGE_REVALIDATION_REQUIRED"];
    } else if (merges.length > 8) {
      mergeReasons = ["MERGE_REVALIDATION_REQUIRED"];
    } else {
      const mergeChecks = await Promise.all(merges.map(merge => verifyMerge(adapter, actor, options.sandbox, merge)));
      mergeReasons = mergeChecks.filter(reason => reason !== null);
    }
    const trusted = mergeReasons.length === 0;
    const sourceLinks = new Map<string, string>();
    if (trusted) for (const merge of merges) {
      for (const member of merge.members) if (member.userId !== actor.userId) sourceLinks.set(member.userId, merge.id);
    }
    const sourceMergeId = reservation && sourceLinks.get(reservation.owner) || null;
    if (email && (duplicates.some(id => !sourceLinks.has(id))
      || (reservation && reservation.owner !== actor.userId && !sourceMergeId))) reasons.push("DUPLICATE_EMAIL");
    if ((await snapshot(db, actor))?.raw !== raw) continue;

    const needsSync = merges.some(merge => !merge.synced);
    if (options.claim && trusted && needsSync) {
      await synchronize(db, actor, raw, merges.filter(merge => !merge.synced));
      continue;
    }
    const pending = trusted && !needsSync ? (await revocations(db, mergeIds, actor.userId)).results : [];
    if (pending.length && options.claim && await revokeMergedGrants(db, adapter, mergeIds, actor.userId)) continue;
    if (pending.length) mergeReasons.push("SECURITY_REVALIDATION_REQUIRED");
    reasons.push(...mergeReasons);

    if (options.claim && reasons.length === 0 && email && reservation?.owner !== actor.userId) {
      await claimEmail(db, actor, raw, email, sourceMergeId);
      continue;
    }
    const ready = reasons.length === 0 && !needsSync && reservation?.owner === actor.userId;
    if (reasons.length === 0 && !ready) reasons.push("CLAIM_REQUIRED");
    const blocked = mergeReasons.length > 0 || reasons.includes("DUPLICATE_EMAIL");
    const decision: EligibilityStatus = {
      userId: actor.userId, context: await eligibilityContext(actor), status: ready ? "READY" : blocked ? "BLOCKED" : "ACTION_REQUIRED",
      reasons: [...new Set(reasons)], emailVerified: Boolean(email), declared18OrOlder: declaration === 1,
      acceptedTermsVersion: terms, terms: options.terms,
      merge: merges[0] ? mergeView(merges[0], actor) : await pastMerge(db, actor),
    };
    let usage: DsUsageQualification | null = null;
    if (options.issueUsage && ready) {
      const sources = [...sourceLinks.keys()].sort();
      const related = await relatedEmailKeys(db, actor, raw, [actor.userId, ...sources]);
      if (!related) continue;
      usage = {
        policy: dsUsagePolicy, userKey: userKey(actor.userId), emailKey: reservation.key,
        sourceUserKeys: sources.map(userKey), relatedEmailKeys: related,
        merges: merges.map(({ id, version }) => ({ id, version })),
      };
    }
    if ((await snapshot(db, actor))?.raw !== raw) continue;
    return { decision, usage, eligibilitySnapshot: raw };
  }
  return null;
}
