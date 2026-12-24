import { activeDsActor } from "../auth/store";
import { digest } from "../auth/tokens";
import { commercialEligibilityTerms, formalEligibilityTerms } from "../contracts/ds-eligibility";
import { staffGeneration } from "../ds-chat/quota";
import { uuidPattern } from "../ds-history/store";
import { walletTestCreditExists } from "../ds-wallet/test-account";
import { VoiceError } from "./body";

const daySeconds = 86_400;
const reserveLeaseSeconds = 12;
const dispatchLeaseSeconds = 60;
const utcDay = `(unixepoch()/${daySeconds})`;

export interface ProductionVoiceActor {
  userId: string;
  tokenDigest: string;
  termsVersion?: string;
}

interface RequestAdmission {
  requestId: string;
  version: string;
  operation: "asr" | "tts";
  usdMicros: number;
  cnyMicros: number;
}

export interface ProductionVoiceReservation {
  requestId: string;
  leaseId: string;
  actorKey: string;
  version: string;
}

export type ProductionVoiceOutcome = "succeeded" | "failed" | "unknown";

// D1 evaluates the same clock for every time expression in a statement.
// An edge request delayed in transit cannot prolong a lease or log a prior day.
const voiceSession = activeDsActor.replace("?2", "unixepoch()").replace("?3", "?2");
const staffActor = `(${voiceSession}) AND (${staffGeneration.replace("?3", "?2")})`;
const accountQualification = `EXISTS (
  SELECT 1 FROM users u JOIN ds_age_attestation a ON a.user_id=u.id
  JOIN ds_eligibility_emails email ON email.owner_user_id=u.id AND email.normalized_email=lower(trim(u.verified_email))
  WHERE u.id=?2 AND u.email_verified_at IS NOT NULL AND u.email_verified_at<>''
    AND a.declared_18_or_older=1 AND a.terms_version=?3 AND a.revoked_at IS NULL
)`;
const qualifiedActor = `${staffActor} AND ${accountQualification}`;
const qualifiedWalletActor = `${voiceSession} AND ${accountQualification}`;
const activeConsent = "user_id=?2 AND policy_version=?4 AND revoked_at IS NULL";
const currentConsentRevision = `CASE WHEN ?3='${commercialEligibilityTerms.version}' THEN (
    SELECT confirmed_at FROM ds_age_attestation WHERE user_id=?2 AND terms_version=?3
      AND declared_18_or_older=1 AND revoked_at IS NULL)
  ELSE (SELECT revision FROM ds_voice_production_consents WHERE ${activeConsent}) END`;
const controlReady = `id=1 AND enabled=1 AND actor_daily_requests>0 AND site_daily_requests>0
  AND actor_daily_usd_micros>0 AND site_daily_usd_micros>0 AND actor_daily_cny_micros>0 AND site_daily_cny_micros>0`;
const readyControl = `EXISTS (SELECT 1 FROM ds_voice_production_control WHERE ${controlReady})`;
const busyRequest = "status IN ('reserved','dispatched') AND lease_expires_at>unixepoch()";

const disabled = () => new VoiceError("VOICE_DISABLED", 404);
const consentRequired = () => new VoiceError("VOICE_CONSENT_REQUIRED", 409);
const duplicateRequest = () => new VoiceError("VOICE_DUPLICATE_REQUEST", 409);

function actorValues(actor: ProductionVoiceActor, version: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,63}$/u.test(version)) throw new VoiceError("VOICE_INVALID_REQUEST", 400);
  return [actor.tokenDigest, actor.userId, actor.termsVersion ?? formalEligibilityTerms.version, version] as const;
}
const actorKeyFor = ({ userId }: ProductionVoiceActor) => digest("ds-voice-production-actor-v1:" + userId);

export async function readProductionVoiceGate(db: D1Database, actor: ProductionVoiceActor, version: string, wallet = false) {
  const permitted = wallet ? qualifiedWalletActor : qualifiedActor;
  const row = await db.prepare(`SELECT
    (${permitted} AND ${readyControl}) AS enabled,
    (${wallet ? voiceSession : staffActor} AND (${currentConsentRevision}) IS NOT NULL) AS consented`)
    .bind(...actorValues(actor, version)).first<{ enabled: number; consented: number }>();
  return { enabled: row?.enabled === 1, consented: row?.consented === 1 };
}

export async function readProductionVoiceConsent(db: D1Database, actor: ProductionVoiceActor, version: string) {
  const row = await db.prepare(`SELECT EXISTS (SELECT 1 FROM ds_voice_production_consents WHERE ${activeConsent}) AS accepted
    WHERE ${voiceSession}`)
    .bind(...actorValues(actor, version)).first<{ accepted: number }>();
  if (!row) throw new VoiceError("SESSION_INVALID", 401);
  return { version, accepted: row.accepted === 1 };
}

export async function setProductionVoiceConsent(db: D1Database, actor: ProductionVoiceActor, version: string, accepted: boolean,
  usageOnly = false) {
  const values = actorValues(actor, version);
  const permitted = !accepted ? voiceSession : usageOnly ? qualifiedWalletActor : qualifiedActor + " AND " + readyControl;
  const write = accepted
    ? db.prepare(`INSERT INTO ds_voice_production_consents(user_id,policy_version,granted_at,revision)
        SELECT ?2,?4,unixepoch(),coalesce((SELECT max(revision) FROM ds_voice_production_consents
          WHERE user_id=?2 AND policy_version=?4),0)+1
        WHERE ${permitted} AND NOT EXISTS (SELECT 1 FROM ds_voice_production_consents WHERE ${activeConsent})`)
    : db.prepare(`UPDATE ds_voice_production_consents SET revoked_at=max(granted_at,unixepoch())
        WHERE ${activeConsent} AND ${permitted}`);
  const [, result] = await db.batch<{ allowed: number }>([
    write.bind(...values),
    db.prepare(`SELECT (${permitted}) AS allowed, ?4 AS policyVersion`).bind(...values),
  ]);
  if (result.results[0]?.allowed !== 1) throw accepted ? disabled() : new VoiceError("SESSION_INVALID", 401);
  return { version, accepted };
}

const reserveGate = (permitted: string, wallet: boolean, unlimitedTest: boolean) => `WITH totals AS (
  SELECT count(*) AS site_count,coalesce(sum(usd_micros),0) AS site_usd,coalesce(sum(cny_micros),0) AS site_cny,
    count(*) FILTER (WHERE actor_key=?6) AS actor_count,
    coalesce(sum(usd_micros) FILTER (WHERE actor_key=?6),0) AS actor_usd,
    coalesce(sum(cny_micros) FILTER (WHERE actor_key=?6),0) AS actor_cny
  FROM ds_voice_production_requests WHERE day=${utcDay}
)
SELECT revision AS controlRevision,
  (${permitted} AND ${controlReady}) AS enabled,
  (${currentConsentRevision}) AS consentRevision,
  (EXISTS (SELECT 1 FROM ds_voice_production_requests WHERE request_id=?5) OR EXISTS (
    SELECT 1 FROM ds_unbilled_usage WHERE account_id=?2 AND operation_key=?5 AND activity IN ('voice_asr','voice_tts')
  )) AS duplicate,
  (SELECT count(*) FROM ds_voice_production_requests WHERE ${busyRequest}) >= max_concurrent_requests
    OR EXISTS (SELECT 1 FROM ds_voice_production_requests WHERE actor_key=?6 AND
      ((${busyRequest}) OR reserved_at>unixepoch()-min_actor_interval_seconds)) AS rateLimited,
  (site_count>=site_daily_requests OR (actor_count>=actor_daily_requests
    ${unlimitedTest ? `AND NOT ${walletTestCreditExists("?2")}` : ""})
    OR site_usd>site_daily_usd_micros-?7 OR site_cny>site_daily_cny_micros-?8
    ${wallet ? "" : "OR actor_usd>actor_daily_usd_micros-?7 OR actor_cny>actor_daily_cny_micros-?8"}) AS budgetLimited,
  (${utcDay}+1)*${daySeconds}-unixepoch() AS budgetRetryAfter,
  max(min_actor_interval_seconds,${dispatchLeaseSeconds}) AS rateRetryAfter
FROM ds_voice_production_control CROSS JOIN totals WHERE id=1`;

interface ReserveGate {
  enabled: number;
  consentRevision: number | null;
  duplicate: number;
  rateLimited: number;
  budgetLimited: number;
  budgetRetryAfter: number;
  rateRetryAfter: number;
}

export async function reserveProductionVoiceRequest(db: D1Database, actor: ProductionVoiceActor, input: RequestAdmission,
  wallet = false, unlimitedTest = false) {
  if (!uuidPattern.test(input.requestId) || !["asr", "tts"].includes(input.operation)
    || !Number.isSafeInteger(input.usdMicros) || input.usdMicros <= 0
    || !Number.isSafeInteger(input.cnyMicros) || input.cnyMicros <= 0) throw new VoiceError("VOICE_INVALID_REQUEST", 400);
  const leaseId = crypto.randomUUID();
  const actorKey = await actorKeyFor(actor);
  const gateQuery = reserveGate(wallet ? qualifiedWalletActor : qualifiedActor, wallet, wallet && unlimitedTest);
  const values = [...actorValues(actor, input.version), input.requestId, actorKey, input.usdMicros, input.cnyMicros] as const;
  const [, reservation, diagnosis] = await db.batch<ReserveGate>([
    db.prepare(`UPDATE ds_voice_production_requests SET status='unknown',settled_at=unixepoch()
      WHERE status IN ('reserved','dispatched') AND lease_expires_at<=unixepoch()`),
    db.prepare(`INSERT INTO ds_voice_production_requests(request_id,actor_key,operation,policy_version,
        consent_revision,control_revision,usd_micros,cny_micros,reserved_at,day,lease_id,lease_expires_at,status)
      SELECT ?5,?6,?9,?4,g.consentRevision,g.controlRevision,?7,?8,
        unixepoch(),${utcDay},?10,unixepoch()+${reserveLeaseSeconds},'reserved'
      FROM (${gateQuery}) g WHERE g.enabled=1 AND g.consentRevision IS NOT NULL
        AND g.duplicate=0 AND g.rateLimited=0 AND g.budgetLimited=0
      ON CONFLICT(request_id) DO NOTHING`)
      .bind(...values, input.operation, leaseId),
    db.prepare(gateQuery).bind(...values),
  ]);
  if (reservation.meta.changes === 1) {
    return { requestId: input.requestId, leaseId, actorKey, version: input.version } satisfies ProductionVoiceReservation;
  }
  const gate = diagnosis.results[0];
  if (gate?.enabled !== 1) throw disabled();
  if (gate.consentRevision === null) throw consentRequired();
  if (gate.duplicate === 1) throw duplicateRequest();
  if (gate.budgetLimited === 1) throw new VoiceError("VOICE_BUDGET_LIMIT", 429, gate.budgetRetryAfter);
  if (gate.rateLimited === 1) throw new VoiceError("VOICE_RATE_LIMIT", 429, gate.rateRetryAfter);
  throw new VoiceError("VOICE_UNAVAILABLE", 503);
}

export async function claimProductionVoiceDispatch(db: D1Database, actor: ProductionVoiceActor, reservation: ProductionVoiceReservation,
  wallet = false) {
  if (reservation.actorKey !== await actorKeyFor(actor)) throw disabled();
  const permitted = wallet ? qualifiedWalletActor : qualifiedActor;
  const values = [...actorValues(actor, reservation.version), reservation.requestId, reservation.actorKey, reservation.leaseId] as const;
  const readyRevision = `EXISTS (SELECT 1 FROM ds_voice_production_control c WHERE ${controlReady} AND c.revision=r.control_revision)`;
  const consentRevision = `coalesce((${currentConsentRevision})=r.consent_revision,0)`;
  const matches = "r.request_id=?5 AND r.actor_key=?6 AND r.lease_id=?7 AND r.policy_version=?4";
  const [claim, diagnosis] = await db.batch<{ enabled: number; consented: number }>([
    db.prepare(`UPDATE ds_voice_production_requests AS r
      SET status='dispatched',dispatched_at=unixepoch(),lease_expires_at=unixepoch()+${dispatchLeaseSeconds}
      WHERE ${matches} AND r.status='reserved' AND r.lease_expires_at>unixepoch() AND r.day=${utcDay}
        AND ${permitted} AND ${readyRevision} AND ${consentRevision}`)
      .bind(...values),
    db.prepare(`SELECT (${permitted} AND ${readyRevision}) AS enabled, ${consentRevision} AS consented
      FROM ds_voice_production_requests AS r WHERE ${matches}`).bind(...values),
  ]);
  if (claim.meta.changes === 1) return;
  const gate = diagnosis.results[0];
  if (gate?.enabled !== 1) throw disabled();
  if (gate.consented !== 1) throw consentRequired();
  throw duplicateRequest();
}

export async function settleProductionVoiceRequest(db: D1Database, reservation: ProductionVoiceReservation, outcome: ProductionVoiceOutcome) {
  await db.prepare(`UPDATE ds_voice_production_requests SET status=?1,settled_at=max(unixepoch(),coalesce(dispatched_at,reserved_at))
    WHERE request_id=?2 AND actor_key=?3 AND lease_id=?4 AND policy_version=?5
      AND (status='dispatched' OR (status='reserved' AND ?1<>'succeeded'))`)
    .bind(outcome, reservation.requestId, reservation.actorKey, reservation.leaseId, reservation.version).run();
}
