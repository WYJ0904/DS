import type { BusinessFeature, BusinessOperations } from "../contracts/ds-business";
import type { ModelProvider } from "../contracts/ds-models";

export type { BusinessFeature } from "../contracts/ds-business";

export interface BusinessRange {
  start: number;
  end: number;
}

export const businessFeatures = ["chat", "web", "file", "media", "voice", "memory", "summary", "compression", "test", "other"] as const satisfies readonly BusinessFeature[];

export interface BusinessCallFilters {
  provider?: ModelProvider;
  model?: string;
  reasoning?: string;
  userId?: string;
  feature?: BusinessFeature;
  activity?: string;
  day?: string;
  pending?: boolean;
  pendingUsage?: boolean;
  page?: number;
}

const dayMs = 86_400_000;
const hkOffsetMs = 8 * 3_600_000;
const activityFeature = `CASE c.activity
  WHEN 'chat' THEN 'chat'
  WHEN 'search' THEN 'web' WHEN 'read' THEN 'web'
  WHEN 'parse' THEN 'file' WHEN 'ocr' THEN 'file'
  WHEN 'vision' THEN 'media' WHEN 'video_frames' THEN 'media' WHEN 'video_asr' THEN 'media' WHEN 'video_captions' THEN 'media'
  WHEN 'voice_asr' THEN 'voice' WHEN 'voice_tts' THEN 'voice'
  WHEN 'summarize' THEN 'summary' WHEN 'compress' THEN 'compression' WHEN 'compression' THEN 'compression'
  WHEN 'memory' THEN 'memory' WHEN 'interpret' THEN 'memory' WHEN 'extract' THEN 'memory' WHEN 'resolve_conflict' THEN 'memory'
  WHEN 'embedding' THEN 'memory' WHEN 'rerank' THEN 'memory' WHEN 'merge' THEN 'memory'
  WHEN 'model_test' THEN 'test'
  ELSE 'other' END`;

export const callSource = `SELECT c.*, COALESCE(c.actual_model, c.model) AS exact_model,
  ${activityFeature} AS feature, c.id GLOB 'legacy_*' AS is_legacy,
  CASE WHEN c.status='dispatched' AND c.started_at<(unixepoch()-1800)*1000 THEN 'reconciliation_required'
    ELSE c.evidence_state END AS effective_evidence
  FROM ds_supplier_calls c`;

const measuredTokens = "CAST(sum(token_total) FILTER (WHERE NOT is_legacy AND effective_evidence='measured') AS TEXT)";
const usesTool = "feature IN ('web','file','media','voice')";
const background = "feature IN ('memory','summary','compression','test')";
const hkDaySql = "date(started_at/1000, 'unixepoch', '+8 hours')";

const hkDay = (stamp: number) => new Date(stamp + hkOffsetMs).toISOString().slice(0, 10);

type Counts = Omit<BusinessOperations["usage"],"userMessages">;
type AccountCounts = Omit<BusinessOperations["accounts"],"active" | "chat">;
type CallDay = Omit<BusinessOperations["trend"][number],"userMessages">;
type MessageDay = Pick<BusinessOperations["trend"][number],"day" | "userMessages">;
type MessageCounts = { userMessages: number; chat: number; active: number };
type ModelUsage = BusinessOperations["models"][number];
type MeterUsage = BusinessOperations["meters"][number];

const callCounts = `SELECT count(*) FILTER (WHERE NOT is_legacy) AS calls,
  count(*) FILTER (WHERE NOT is_legacy AND exact_model IS NOT NULL) AS modelCalls,
  count(*) FILTER (WHERE NOT is_legacy AND ${usesTool}) AS toolCalls,
  count(*) FILTER (WHERE NOT is_legacy AND ${background}) AS backgroundCalls,
  ${measuredTokens} AS tokens,
  count(*) FILTER (WHERE NOT is_legacy AND exact_model IS NOT NULL
    AND (token_total IS NULL OR effective_evidence<>'measured')) AS tokenMissing,
  count(*) FILTER (WHERE effective_evidence<>'measured') AS pendingUsage,
  count(*) FILTER (WHERE is_legacy) AS legacyRecords
  FROM calls`;

const nativeMessages = `SELECT m.created_at, c.user_id FROM chat_messages m
  JOIN conversations c ON c.id=m.conversation_id
  WHERE m.role='user' AND m.created_at>=?3 AND m.created_at<?4
    AND NOT EXISTS (SELECT 1 FROM ds_deepseek_source_messages imported
      WHERE imported.conversation_id=m.conversation_id AND imported.native_message_id=m.id AND imported.native_attempt_id IS NULL)`;

export async function readBusinessOperations(db: D1Database, { start, end }: BusinessRange, termsVersion: string): Promise<BusinessOperations> {
  const from = new Date(start).toISOString();
  const to = new Date(end).toISOString();
  const scope = `WITH calls AS (${callSource} WHERE c.started_at>=?1 AND c.started_at<?2)`;
  const [accounts, messages, usage, callDays, messageDays, models, meters, coverage] = await db.batch([
    db.prepare(`WITH accounts AS (
      SELECT u.created_at, e.normalized_email IS NOT NULL AND a.user_id IS NOT NULL AND u.status<>'suspended' AS local_ready,
        EXISTS (SELECT 1 FROM ds_account_merge_members m JOIN ds_account_merges j ON j.id=m.merge_id
          WHERE m.user_id=u.id AND j.state NOT IN ('COMPENSATED','CANCELLED')
            AND (j.state<>'PREPARED' OR EXISTS (SELECT 1 FROM ds_account_merge_authorizations z
              WHERE z.id=j.current_authorization AND z.merge_id=j.id AND z.expires_at>unixepoch())
              OR EXISTS (SELECT 1 FROM ds_account_merge_locks l WHERE l.merge_id=j.id))) AS merge_review,
        EXISTS (SELECT 1 FROM users d WHERE d.id<>u.id AND d.email_verified_at IS NOT NULL
          AND d.email_verified_at<>'' AND lower(trim(d.verified_email))=e.normalized_email) AS duplicate
      FROM users u
      LEFT JOIN ds_eligibility_emails e ON e.owner_user_id=u.id AND e.normalized_email=lower(trim(u.verified_email))
        AND u.email_verified_at IS NOT NULL AND u.email_verified_at<>''
      LEFT JOIN ds_age_attestation a ON a.user_id=u.id AND a.revoked_at IS NULL AND a.declared_18_or_older=1 AND a.terms_version=?3
      WHERE EXISTS (SELECT 1 FROM aeris_identities i WHERE i.user_id=u.id)
    ) SELECT count(*) AS registered,
      count(*) FILTER (WHERE created_at>=?1 AND created_at<?2) AS registrations,
      count(*) FILTER (WHERE local_ready AND NOT merge_review AND NOT duplicate) AS eligibilityQualified,
      count(*) FILTER (WHERE local_ready AND merge_review) AS eligibilityReview FROM accounts`).bind(from, to, termsVersion),
    db.prepare(`${scope}, messages AS (${nativeMessages})
      SELECT count(*) AS userMessages, count(DISTINCT user_id) AS chat,
        (SELECT count(*) FROM (
          SELECT user_id FROM messages UNION
          SELECT account_id FROM calls WHERE NOT is_legacy AND feature IN ('chat','web','file','media','voice')
        )) AS active FROM messages`).bind(start, end, from, to),
    db.prepare(`${scope} ${callCounts}`).bind(start, end),
    db.prepare(`WITH calls AS (${callSource} WHERE c.started_at>=?1 AND c.started_at<?2)
      SELECT ${hkDaySql} AS day, count(*) AS calls, ${measuredTokens} AS tokens
      FROM calls WHERE NOT is_legacy GROUP BY day ORDER BY day`).bind(start - 7 * dayMs, end),
    db.prepare(`WITH messages AS (${nativeMessages})
      SELECT date(created_at,'+8 hours') AS day, count(*) AS userMessages
      FROM messages GROUP BY day ORDER BY day`).bind(start, end, from, to),
    db.prepare(`${scope} SELECT provider, exact_model AS model, thinking AS reasoning, count(*) AS calls, ${measuredTokens} AS tokens
      FROM calls WHERE NOT is_legacy AND exact_model IS NOT NULL
      GROUP BY provider, exact_model, thinking ORDER BY calls DESC, provider, model, reasoning LIMIT 101`).bind(start, end),
    db.prepare(`${scope} SELECT json_extract(j.value,'$.meter') AS meter, json_extract(j.value,'$.unit') AS unit,
      json_extract(j.value,'$.includedIn') AS includedIn,
      CAST(sum(CAST(json_extract(j.value,'$.units') AS INTEGER)) AS TEXT) AS units
      FROM calls, json_each(calls.meters_json) j
      WHERE NOT is_legacy AND effective_evidence='measured' AND json_extract(j.value,'$.unit')<>'token'
      GROUP BY meter,unit,includedIn ORDER BY meter,unit,includedIn`).bind(start, end),
    db.prepare("SELECT min(started_at) AS first FROM ds_supplier_calls WHERE id NOT GLOB 'legacy_*'"),
  ]);
  const messageCounts = messages.results[0] as unknown as MessageCounts;
  const modelRows = models.results as unknown as ModelUsage[];
  const callByDay = new Map((callDays.results as unknown as CallDay[]).map(row => [row.day, row]));
  const messageByDay = new Map((messageDays.results as unknown as MessageDay[]).map(row => [row.day, row.userMessages]));
  const firstCall = (coverage.results[0] as { first: number | null } | undefined)?.first ?? null;
  const now = Date.now();
  const trend = [];
  const volumeAnomalies = [];
  for (let stamp = start; stamp < end; stamp += dayMs) {
    const day = hkDay(stamp);
    const calls = callByDay.get(day)?.calls ?? 0;
    trend.push({ day, userMessages: messageByDay.get(day) ?? 0, calls, tokens: callByDay.get(day)?.tokens ?? null });
    if (firstCall === null || firstCall > stamp - 7 * dayMs || stamp + dayMs > now || calls < 30) continue;
    const previous = Array.from({ length: 7 }, (_, index) => callByDay.get(hkDay(stamp - (index + 1) * dayMs))?.calls ?? 0);
    const priorDailyAverage = previous.reduce((total, count) => total + count, 0) / previous.length;
    if (previous.filter(count => count > 0).length >= 3 && calls >= 3 * priorDailyAverage) {
      volumeAnomalies.push({ day, calls, priorDailyAverage });
    }
  }
  return {
    accounts: { ...accounts.results[0] as unknown as AccountCounts, active: messageCounts.active, chat: messageCounts.chat },
    usage: { ...usage.results[0] as unknown as Counts, userMessages: messageCounts.userMessages },
    trend,
    models: modelRows.slice(0, 100),
    modelsTruncated: modelRows.length > 100,
    meters: meters.results as unknown as MeterUsage[],
    volumeAnomalies,
  };
}
