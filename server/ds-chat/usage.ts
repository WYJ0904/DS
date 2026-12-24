import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import type { ChatWebMode } from "../contracts/ds-tools";
import { chatLimits, type ChatFinish, type ChatThinkingSelection } from "../contracts/task11-chat";
import type { EligibilityActor } from "../ds-eligibility/store";
import type { ResolvedModel } from "../ds-models/store";
import type { ThinkingParameters } from "../ds-models/thinking";
import type { SupplierCallAdmission } from "../ds-usage/calls";
import { GenerationError, type GenerationEvidence } from "./providers";
import { freeMonth, freeUsageTotals, legacyFreeUsageTotals, legacyTrialLimits, monthlyFree, staffGeneration,
  type ChatAccess, type FreeScope } from "./quota";

export interface GenerationConfiguration {
  selection: ChatThinkingSelection;
  parameters: ThinkingParameters;
  outputTokenCap: number;
  webMode?: ChatWebMode;
  usageOnly?: boolean;
}

type GenerationAdmissionLimits = {
  userPerMinute: number | null;
  userConcurrent: number | null;
  concurrent: number | null;
};

export interface GenerationAdmissionEnvironment {
  DS_CHAT_MAX_USER_PER_MINUTE?: string;
  DS_CHAT_MAX_USER_CONCURRENT?: string;
  DS_CHAT_MAX_CONCURRENT?: string;
}

function configuredLimit(value: string | undefined) {
  if (value === undefined || value === "") return null;
  if (!/^[1-9][0-9]{0,5}$/u.test(value)) throw new GenerationError("CHAT_UNAVAILABLE", 503);
  return Number(value);
}

export function generationAdmissionLimits(env: GenerationAdmissionEnvironment) {
  return { admissionLimits: {
    userPerMinute: configuredLimit(env.DS_CHAT_MAX_USER_PER_MINUTE),
    userConcurrent: configuredLimit(env.DS_CHAT_MAX_USER_CONCURRENT),
    concurrent: configuredLimit(env.DS_CHAT_MAX_CONCURRENT),
  } };
}

interface Attempt {
  id: string;
  model: ResolvedModel;
  purpose: "chat" | "model_test";
  usageOnly?: boolean;
  regeneration?: true;
  retryOf?: string | null;
  configuration: GenerationConfiguration;
  access: ChatAccess;
  admissionLimits?: GenerationAdmissionLimits;
  adminToolSelfTest?: true;
  platformSponsoredTools?: true;
}

interface HistoryReservation {
  conversationId: string;
  revision: number;
  role?: { id: string; version: number };
  writes: D1PreparedStatement[];
  expectedLastChanges: number;
}

export async function reserveGeneration(db: D1Database, actor: EligibilityActor, attempt: Attempt, history?: HistoryReservation) {
  const now = Math.floor(Date.now() / 1000);
  const lease = now + (attempt.usageOnly ? generationLeaseSeconds : Math.ceil(chatLimits.timeoutMs / 1000) + 30);
  const totals = attempt.usageOnly ? freeUsageTotals : legacyFreeUsageTotals;
  const paid = attempt.access.mode === "paid";
  const accessClass = attempt.access.mode === "paid" ? "legacy" : attempt.access.mode;
  const limits = {
    userPerMinute: attempt.admissionLimits?.userPerMinute ?? (attempt.usageOnly && !paid && attempt.access.mode !== "staff" ? null : chatLimits.userPerMinute),
    userConcurrent: attempt.admissionLimits?.userConcurrent ?? (attempt.usageOnly && !paid && attempt.access.mode !== "staff" ? null : 1),
    concurrent: attempt.admissionLimits?.concurrent ?? (attempt.usageOnly && !paid && attempt.access.mode !== "staff" ? null : chatLimits.concurrent),
  };
  const { selection, parameters, outputTokenCap } = attempt.configuration;
  const auditedParameters = attempt.adminToolSelfTest && attempt.purpose === "chat" && attempt.access.mode === "staff"
    ? { ...parameters, adminSupplierSelfTest: true }
    : attempt.platformSponsoredTools && attempt.purpose === "chat"
      ? { ...parameters, platformSponsoredTools: true } : parameters;
  const usageParameters = {
    ...auditedParameters,
    ...(paid ? { walletPaid: true } : {}),
    ...(attempt.usageOnly && attempt.regeneration ? { quotaMessage: false } : {}),
  };
  const role = history?.role;
  const trialCutoff = now - legacyTrialLimits.windowSeconds;
  const free = attempt.access.mode === "free"
    ? JSON.stringify({ ...attempt.access.scope, month: freeMonth(new Date(now * 1000), attempt.access.scope.timeZone) }) : null;
  // The conditional write, ownership, and limit checks run as one SQLite statement.
  const insert = db.prepare(`INSERT INTO ds_generation_events
      (id,user_id,model_id,provider,purpose,started_at,lease_until,model_revision,credential_revision,
        retry_of,external_model_id,thinking_protocol,thinking_requested,thinking_config_json,
        thinking_capability_version,output_token_cap,discovery_generation,access_class,
        free_month,free_user_key,free_email_key,free_token_hold)
      SELECT ?4,?3,?5,?6,?7,?2,?8,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?11,
        json_extract(?12,'$.month'),json_extract(?12,'$.userKey'),
        json_extract(?12,'$.emailKey'),json_extract(?12,'$.tokenHold')
      WHERE ${activeDsActor}
        AND (?11='isolated' OR ( ?11='staff' )=(${staffGeneration}))
        AND (?7='chat' OR ${staffGeneration})
        AND (?15 IS NULL OR EXISTS (
          SELECT 1 FROM ds_generation_events WHERE id=?15 AND user_id=?3 AND purpose='chat'
        ))
        AND (?12 IS NULL OR EXISTS (SELECT 1 FROM (${totals})
          WHERE questions<?27 AND (tokens+json_extract(?12,'$.tokenHold')<=?28
            OR (json_extract(?12,'$.chatOnly')=1 AND questions=0 AND tokens=0))))
        AND (?11<>'legacy' OR ?33=1 OR (
          NOT EXISTS (SELECT 1 FROM ds_generation_events WHERE user_id=?3 AND started_at>?29
            AND json_extract(thinking_config_json,'$.walletPaid') IS NOT 1 LIMIT 1 OFFSET ?30)
          AND NOT EXISTS (SELECT 1 FROM ds_generation_events WHERE started_at>?29
            AND json_extract(thinking_config_json,'$.walletPaid') IS NOT 1 LIMIT 1 OFFSET ?31)
        ))
        AND (?9 IS NULL OR (SELECT count(*) FROM ds_generation_events WHERE user_id=?3 AND purpose=?7 AND started_at>?2-60) < ?9)
        AND (?10 IS NULL OR (SELECT count(*) FROM ds_generation_events WHERE outcome='started' AND lease_until>?2) < ?10)
        AND (?32 IS NULL OR (SELECT count(*) FROM ds_generation_events WHERE user_id=?3 AND outcome='started' AND lease_until>?2) < ?32)
        AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)
        AND (?23 IS NULL OR EXISTS (SELECT 1 FROM conversations WHERE id=?23 AND user_id=?3 AND revision=?24
          AND archived_at IS NULL AND deleted_at IS NULL AND (?25 IS NULL OR role_ref=?25)))
        AND (?25 IS NULL OR EXISTS (SELECT 1 FROM ds_roles WHERE id=?25 AND user_id=?3 AND status='active' AND version=?26))
      ON CONFLICT(id) DO NOTHING`)
    .bind(actor.tokenDigest, now, actor.userId, attempt.id, attempt.model.id, attempt.model.provider, attempt.purpose,
      lease, limits.userPerMinute, limits.concurrent, accessClass, free,
      attempt.model.revision, attempt.model.credentialRevision, attempt.retryOf ?? null, attempt.model.externalId,
      attempt.model.thinkingCapability.protocol, String(selection.choice), JSON.stringify(usageParameters),
      selection.version, outputTokenCap, attempt.model.discoveryGeneration,
      history?.conversationId ?? null, history?.revision ?? null, role?.id ?? null, role?.version ?? null,
      monthlyFree.questions, monthlyFree.billedTokens,
      trialCutoff, legacyTrialLimits.userPerDay - 1, legacyTrialLimits.totalPerDay - 1, limits.userConcurrent, Number(paid));
  const result = await db.batch<{ id?: string; applied?: number }>([
    db.prepare(`UPDATE ds_generation_events
      SET outcome='unknown',finished_at=?1,error_code='UNCONFIRMED_OUTCOME'
      WHERE outcome='started' AND lease_until<=?1`).bind(now),
    insert,
    ...(history?.writes ?? []),
    // D1 change metadata can include writes from derived-data triggers.
    // SQLite changes() reports the affected rows of the preceding statement.
    ...(history ? [db.prepare("SELECT changes() AS applied")] : []),
  ]);
  if (result[1].meta.changes === 1) {
    if (history && (result[2].results.length !== 1 || result[2].results[0].id !== history.conversationId
      || result.at(-1)?.results[0]?.applied !== history.expectedLastChanges)) {
      throw new GenerationError("HISTORY_SAVE_FAILED", 503);
    }
    return;
  }
  const previous = await db.prepare("SELECT 1 FROM ds_generation_events WHERE id=? AND user_id=?")
    .bind(attempt.id, actor.userId).first();
  if (previous) throw new GenerationError("DUPLICATE_REQUEST", 409);
  const access = await db.prepare(`SELECT ${staffGeneration} AS staff WHERE ${activeDsActor}`)
    .bind(actor.tokenDigest, now, actor.userId).first<{ staff: number }>();
  if (!access) throw new GenerationError("SESSION_INVALID", 401);
  if (attempt.access.mode !== "isolated" && Boolean(access.staff) !== (attempt.access.mode === "staff")) {
    throw new GenerationError("CHAT_ACCESS_CHANGED", 409);
  }
  if (history) {
    const writable = await db.prepare(`SELECT 1 FROM conversations WHERE id=? AND user_id=? AND revision=?
      AND archived_at IS NULL AND deleted_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM ds_account_merge_locks WHERE user_id=conversations.user_id
      )`).bind(history.conversationId, actor.userId, history.revision).first();
    if (!writable) throw new GenerationError("HISTORY_CONFLICT", 409);
  }
  if (role) {
    const version = await activeRoleVersion(db, actor.userId, role.id);
    if (version === null) throw new GenerationError("ROLE_UNAVAILABLE", 409);
    if (version !== role.version) throw new GenerationError("ROLE_CONFLICT", 409);
  }
  if (attempt.retryOf) {
    const retryTarget = await db.prepare("SELECT 1 FROM ds_generation_events WHERE id=? AND user_id=? AND purpose='chat'")
      .bind(attempt.retryOf, actor.userId).first();
    if (!retryTarget) throw new GenerationError("RETRY_TARGET_UNAVAILABLE", 409);
  }
  if (free && attempt.access.mode === "free") {
    const { questions, tokens } = (await db.prepare(totals.replaceAll("?12", "?1"))
      .bind(free).first<{ questions: number; tokens: number }>())!;
    if (questions >= monthlyFree.questions || tokens + attempt.access.scope.tokenHold > monthlyFree.billedTokens) {
      throw new GenerationError("FREE_MONTHLY_LIMIT", 429);
    }
  }
  if (attempt.access.mode === "legacy") {
    const retry = await db.prepare(`SELECT max(coalesce((
      SELECT started_at FROM ds_generation_events WHERE user_id=?1 AND started_at>?2
        AND json_extract(thinking_config_json,'$.walletPaid') IS NOT 1
      ORDER BY started_at DESC LIMIT 1 OFFSET ?3
    ), ?2), coalesce((
      SELECT started_at FROM ds_generation_events WHERE started_at>?2
        AND json_extract(thinking_config_json,'$.walletPaid') IS NOT 1
      ORDER BY started_at DESC LIMIT 1 OFFSET ?4
    ), ?2)) AS retry_at`).bind(actor.userId, trialCutoff, legacyTrialLimits.userPerDay - 1, legacyTrialLimits.totalPerDay - 1)
      .first<number>("retry_at");
    if (retry !== null && retry > trialCutoff) {
      throw new GenerationError("GENERATION_LIMIT", 429, false, retry - trialCutoff);
    }
  }
  if (attempt.usageOnly && Object.values(limits).every(limit => limit === null)) {
    throw new GenerationError("GENERATION_BUSY", 409);
  }
  const { ownLease, ownActiveCount, nextLease, activeCount, recentCount, oldest } = (await db.prepare(`SELECT
    (SELECT min(lease_until) FROM ds_generation_events WHERE user_id=?1 AND outcome='started' AND lease_until>?2) AS ownLease,
    (SELECT count(*) FROM ds_generation_events WHERE user_id=?1 AND outcome='started' AND lease_until>?2) AS ownActiveCount,
    (SELECT min(lease_until) FROM ds_generation_events WHERE outcome='started' AND lease_until>?2) AS nextLease,
    (SELECT count(*) FROM ds_generation_events WHERE outcome='started' AND lease_until>?2) AS activeCount,
    (SELECT count(*) FROM ds_generation_events WHERE user_id=?1 AND purpose=?3 AND started_at>?2-60) AS recentCount,
    (SELECT min(started_at) FROM ds_generation_events WHERE user_id=?1 AND purpose=?3 AND started_at>?2-60) AS oldest`)
    .bind(actor.userId, now, attempt.purpose)
    .first<{ ownLease: number | null; ownActiveCount: number; nextLease: number | null; activeCount: number; recentCount: number; oldest: number | null }>())!;
  if (ownLease !== null && limits.userConcurrent !== null && ownActiveCount >= limits.userConcurrent) {
    throw new GenerationError("GENERATION_IN_PROGRESS", 409, false, ownLease - now);
  }
  if (oldest !== null && limits.userPerMinute !== null && recentCount >= limits.userPerMinute) {
    throw new GenerationError("GENERATION_RATE_LIMIT", 429, false, oldest + 60 - now);
  }
  if (nextLease !== null && limits.concurrent !== null && activeCount >= limits.concurrent) {
    throw new GenerationError("GENERATION_BUSY", 429, false, nextLease - now);
  }
  throw new GenerationError("GENERATION_BUSY", 429, false, 1);
}

const generationLeaseSeconds = 120;

/** Expired leases recover interrupted work; active streams renew before expiry. */
export function renewGenerationLease(db: D1Database, actor: EligibilityActor, id: string) {
  return db.prepare(`UPDATE ds_generation_events SET lease_until=unixepoch()+? WHERE id=? AND user_id=?
    AND outcome='started' AND stop_requested_at IS NULL AND lease_until>unixepoch()`)
    .bind(generationLeaseSeconds, id, actor.userId).run();
}

export async function adjustGenerationTokenHold(db: D1Database, actor: EligibilityActor, id: string,
  scope: FreeScope, tokenHold: number) {
  const result = await db.prepare(`UPDATE ds_generation_events AS e SET free_token_hold=?3
    WHERE e.id=?1 AND e.user_id=?2 AND e.access_class='free' AND e.outcome='started'
      AND e.lease_until>unixepoch() AND EXISTS (SELECT 1 FROM (${freeUsageTotals.replaceAll("?12", "json_set(?4,'$.month',e.free_month)")})
        WHERE tokens-e.free_token_hold+?3<=?5
          OR (json_extract(?4,'$.chatOnly')=1 AND questions<=1 AND tokens=e.free_token_hold))`)
    .bind(id, actor.userId, tokenHold, JSON.stringify(scope), monthlyFree.billedTokens).run();
  if (result.meta.changes !== 1) throw new GenerationError("FREE_MONTHLY_LIMIT", 429);
}

function activeRoleVersion(db: D1Database, userId: string, id: string) {
  return db.prepare("SELECT version FROM ds_roles WHERE id=? AND user_id=? AND status='active'")
    .bind(id, userId).first<number>("version");
}

const readyFiles = `(SELECT count(*) FROM chat_history_attempt_files link
  JOIN chat_history_files f ON f.id=link.file_id WHERE link.attempt_id=?4
    AND f.user_id=?3 AND f.state='ready' AND f.expiry_unverified=0 AND f.expires_at>?2)=?6`;

export function generationDispatchAdmission(actor: EligibilityActor, id: string, expectedFiles: number,
  temporary?: { id: string; fileIds: readonly string[] }): SupplierCallAdmission {
  // This query runs in the supplier receipt's write, after all awaited pricing
  // and provider admission. The payload is sent only if the write matched.
  const files = !expectedFiles ? "1" : temporary ? `EXISTS (SELECT 1 FROM ds_temporary_attachment_scopes t
    WHERE t.conversation_id=?5 AND t.expires_at>?2)
    AND (SELECT count(*) FROM chat_history_files f WHERE f.user_id=?3 AND f.conversation_id=?5
      AND f.state='ready' AND f.expiry_unverified=0 AND f.expires_at>?2
      AND f.id IN (SELECT value FROM json_each(?7)))=?6` : readyFiles;
  return {
    select: `SELECT 1 FROM ds_generation_events e WHERE e.id=?4 AND e.user_id=?3 AND e.outcome='started'
      AND e.lease_until>?2 AND e.stop_requested_at IS NULL AND ${activeDsActor}
      AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3) AND ${files}`
      .replaceAll("?2", "max(?2,unixepoch())"),
    bindings: [actor.tokenDigest, unixTime(), actor.userId, id,
      ...(expectedFiles ? [temporary?.id ?? null, expectedFiles] : []),
      ...(temporary && expectedFiles ? [JSON.stringify(temporary.fileIds)] : [])],
  };
}

export async function recordDispatch(db: D1Database, actor: EligibilityActor, id: string, requireStaff = false, roleId?: string,
  expectedFiles = 0) {
  const args = [actor.tokenDigest, Math.floor(Date.now() / 1000), actor.userId, id, roleId ?? null, expectedFiles] as const;
  const result = await db.prepare(`UPDATE ds_generation_events SET attempts=attempts+1
    WHERE id=?4 AND user_id=?3 AND outcome='started' AND stop_requested_at IS NULL
      AND lease_until>?2 AND attempts<2 AND ${activeDsActor}
      AND (${requireStaff ? "0" : "access_class<>'staff'"} OR ${staffGeneration})
      AND (?5 IS NULL OR EXISTS (SELECT 1 FROM ds_roles WHERE id=?5 AND user_id=?3 AND status='active'))
      AND (?6=0 OR ${readyFiles})`).bind(...args).run();
  if (result.meta.changes === 1) return;
  const stopped = await db.prepare("SELECT 1 FROM ds_generation_events WHERE id=? AND stop_requested_at IS NOT NULL")
    .bind(id).first();
  if (stopped) throw new GenerationError("GENERATION_CANCELED", 409);
  if (await db.prepare(`SELECT 1 FROM ds_generation_events WHERE id=?4 AND user_id=?3
      AND (${requireStaff ? "1" : "access_class='staff'"}) AND ${activeDsActor} AND NOT ${staffGeneration}`)
    .bind(...args.slice(0, 4)).first()) throw new GenerationError("CHAT_ACCESS_CHANGED", 409);
  if (roleId && await activeRoleVersion(db, actor.userId, roleId) === null) {
    throw new GenerationError("ROLE_UNAVAILABLE", 409);
  }
  if (expectedFiles && !await db.prepare(`SELECT 1 WHERE ${readyFiles} AND ${activeDsActor}`).bind(...args).first()) {
    throw new GenerationError("FILE_UNAVAILABLE", 409);
  }
  throw new GenerationError("SESSION_INVALID", 401);
}

export function finishGenerationStatement(
  db: D1Database, id: string, outcome: "completed" | "failed" | "timed_out" | "canceled",
  code: string | null, evidence: GenerationEvidence, reason: ChatFinish | null, honorStop = false,
) {
  const stopped = honorStop ? "stop_requested_at IS NOT NULL" : "0";
  return db.prepare(`UPDATE ds_generation_events SET
    outcome=CASE WHEN ${stopped} THEN 'canceled' ELSE ?1 END,
    error_code=CASE WHEN ${stopped} THEN 'GENERATION_CANCELED' ELSE ?2 END,finished_at=unixepoch(),
    upstream_id=?3,input_tokens=?4,output_tokens=?5,cached_input_tokens=?6,thinking_tokens=?7,finish_reason=?9,upstream_status=?10
    WHERE id=?8 AND outcome='started'`)
    .bind(outcome, code, evidence.upstreamId, evidence.inputTokens, evidence.outputTokens,
      evidence.cachedInputTokens, evidence.thinkingTokens, id, reason, evidence.upstreamStatus);
}

export function finishGeneration(
  db: D1Database, id: string, outcome: "completed" | "failed" | "timed_out" | "canceled",
  code: string | null, evidence: GenerationEvidence, reason: ChatFinish | null,
) {
  return finishGenerationStatement(db, id, outcome, code, evidence, reason).run();
}
