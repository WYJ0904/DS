import { chatLimits } from "../contracts/task11-chat";
import { activeDsActor } from "../auth/store";
import { activeAdmin, adminArgs, readAdminRole } from "../ds-admin/actor";
import { GenerationError } from "../ds-chat/providers";
import type { EligibilityActor } from "../ds-eligibility/store";
import { commercialAgreement } from "../ds-wallet/eligibility";
import { approvedWalletTestAccount } from "../ds-wallet/test-account";
import {
  calculateOpenAiMicros, coversReviewedOpenAiRates, estimateOpenAiMicros, exactNonnegative, openAiPriceFields,
  type OpenAiPrice, type OpenAiUsageEvidence,
} from "./openai-price";
import { openAIModelMetadata } from "./openai-catalog";
import { openAiOrganizationId, openAiProjectId, type OpenAiBudgetScope } from "./openai-budget-scope";
import type { ResolvedModel } from "./store";

interface OpenAiAttemptBudget {
  requestId: string;
  externalModelId: string;
  inputTokenBound: number;
  outputTokenCap: number;
  purpose: "chat" | "model_test";
}


type ModelVersion = Pick<ResolvedModel, "id" | "revision" | "credentialRevision" | "discoveryGeneration" | "connectionRevision">;
type BudgetView = {
  enabled: number;
  starts_at: number;
  ends_at: number;
  verified: number;
  pending_micros: number;
  monthly_remaining: number;
  daily_remaining: number;
  gift_remaining: number;
  concurrent_remaining: number;
  request_limit_micros: number;
};

export const openAiBudgetDefaults = {
  monthlyBudgetMicros: 90_000_000, dailyBudgetMicros: 5_000_000, requestLimitMicros: 500_000, maxConcurrent: 2,
} as const;
const expirySeconds = Math.ceil(chatLimits.timeoutMs / 1000) + 30;
const fail = (code: string, status = 503): never => { throw new GenerationError(code, status); };
const paidChatAccess = (testAccess: boolean) => `${testAccess ? approvedWalletTestAccount : `${activeDsActor} AND ${commercialAgreement("?3")}`}
  AND EXISTS (SELECT 1 FROM ds_generation_events g JOIN ds_models m ON m.id=g.model_id
    JOIN ds_model_connections c ON c.provider=m.provider
    ${testAccess ? "" : "JOIN ds_openai_rollout scope ON scope.model_id=m.id AND scope.credential_revision=c.credential_revision"}
    WHERE g.id=?4 AND g.user_id=?3 AND g.purpose='chat' AND g.provider='openai'
      AND g.outcome='started' AND g.stop_requested_at IS NULL AND g.lease_until>?2
      AND json_extract(g.thinking_config_json,'$.walletPaid')=1
      AND m.revision=g.model_revision AND c.credential_revision=g.credential_revision
      AND c.discovery_generation=g.discovery_generation AND m.enabled=1 AND m.available=1
      AND m.removed=0 AND c.state='enabled' AND m.verified_at IS NOT NULL
      AND m.verified_credential_revision=c.credential_revision
      ${testAccess ? "" : "AND (scope.mode='all' OR scope.percent>0)"})`;

const charge = `CASE WHEN r.state='settled' THEN r.settled_micros
  WHEN r.state IN ('dispatched','unknown') OR (r.state='reserved' AND r.expires_at>?2) THEN r.reserved_micros ELSE 0 END`;

// Period counters and admission share the same D1 write statement. An administrator's manual
// upstream amount covers usage through its verified timestamp. Use the higher of that amount and
// local charges already finalized by that time, then add charges and pending holds outside it.
export const openAiBudgetTotals = `WITH usage_totals AS (
  SELECT p.id,coalesce(sum(${charge}),0) AS period_spend,
    coalesce(sum(CASE WHEN r.state!='settled' THEN ${charge} ELSE 0 END),0) AS pending_micros,
    coalesce(sum(CASE WHEN r.day=date(?2,'unixepoch') THEN ${charge} ELSE 0 END),0) AS daily_spend,
    coalesce(sum(CASE WHEN r.state='settled' AND r.finished_at<=p.balance_verified_at THEN r.settled_micros ELSE 0 END),0) AS verified_local,
    coalesce(sum(CASE WHEN r.state='unknown' OR (r.state='dispatched' AND r.expires_at<=?2) THEN r.reserved_micros ELSE 0 END),0) AS unknown_micros,
    count(CASE WHEN r.state IN ('reserved','dispatched') AND r.expires_at>?2 THEN 1 END) AS concurrent
  FROM ds_openai_budget_periods p LEFT JOIN ds_openai_usage_reservations r ON r.period_id=p.id
  GROUP BY p.id
), budgets AS (
  SELECT p.*,t.period_spend,t.daily_spend,t.unknown_micros,t.pending_micros,t.concurrent,
    p.monthly_budget_micros-t.period_spend AS monthly_remaining,
    p.daily_budget_micros-t.daily_spend AS daily_remaining,
    min(p.granted_micros,100000000)-max(p.confirmed_upstream_usage_micros,t.verified_local)-(t.period_spend-t.verified_local) AS gift_remaining,
    p.max_concurrent-t.concurrent AS concurrent_remaining,
    coalesce(p.balance_verified_at BETWEEN p.starts_at AND ?2 AND p.balance_verified_at<p.ends_at,0) AS verified
  FROM ds_openai_budget_periods p JOIN usage_totals t ON t.id=p.id
)`;

const latestPriceWithScope = `SELECT lp.*,b.organization_id AS organizationId,b.project_id AS projectId FROM (
  SELECT ${openAiPriceFields} FROM ds_openai_price_versions WHERE model_external_id=? AND verified_at<=?
  ORDER BY verified_at DESC,created_at DESC,version DESC LIMIT 1
) lp LEFT JOIN ds_openai_budget_periods b ON b.enabled=1`;

function budgetReason(period: BudgetView | null, now: number, expires: number, needed: number) {
  if (!period?.verified || period.starts_at > now) return "OPENAI_BUDGET_UNVERIFIED";
  if (period.ends_at <= now) return "OPENAI_BUDGET_PERIOD_UNAVAILABLE";
  if (!period.enabled) return "OPENAI_BUDGET_UNVERIFIED";
  if (period.ends_at < expires) return "OPENAI_BUDGET_CLOSING";
  if (needed > period.request_limit_micros) return "OPENAI_REQUEST_BUDGET_EXCEEDED";
  if (needed > period.gift_remaining) return needed <= period.gift_remaining + period.pending_micros
    ? "OPENAI_BUDGET_HELD" : "OPENAI_GIFT_BUDGET_EXCEEDED";
  if (needed > period.monthly_remaining) return "OPENAI_MONTHLY_BUDGET_EXCEEDED";
  if (needed > period.daily_remaining) return "OPENAI_DAILY_BUDGET_EXCEEDED";
  if (period.concurrent_remaining < 1) return "OPENAI_CONCURRENT_LIMIT";
  return null;
}

// Advisory only. Never authorize a dispatch from this read or return the scope or amounts.
export async function openAiBudgetReason(db: D1Database, now: number, duration = expirySeconds, needed = 1) {
  const period = await db.prepare(`${openAiBudgetTotals} SELECT * FROM budgets
    ORDER BY (enabled=1 AND starts_at<=?2 AND ends_at>?2) DESC,starts_at DESC LIMIT 1`)
    .bind(null,now).first<BudgetView>();
  return budgetReason(period, now, now + duration, needed);
}

export function failOpenAiBudget(code: string): never {
  return fail(code, code === "OPENAI_BUDGET_CHANGED" ? 409 :
    ["OPENAI_BUDGET_UNVERIFIED", "OPENAI_BUDGET_PERIOD_UNAVAILABLE", "OPENAI_BUDGET_CLOSING"].includes(code) ? 503 : 429);
}

export async function reserveOpenAiBudget(db: D1Database, actor: EligibilityActor, attempt: OpenAiAttemptBudget,
  paidChat = false, testAccess = false) {
  const args = adminArgs(actor);
  const now = args[1];
  const expires = now + expirySeconds;
  const paid = paidChat && attempt.purpose === "chat";
  const access = paid ? paidChatAccess(testAccess) : activeAdmin;
  const accessArgs = paid ? [...args, attempt.requestId] : args;
  const permitted = () => paid ? db.prepare(`SELECT 1 WHERE ${access}`).bind(...accessArgs).first() : readAdminRole(db, actor);
  if (!await permitted()) return fail(paid ? "OPENAI_DISPATCH_UNAVAILABLE" : "ADMIN_REQUIRED", 403);
  const price = await db.prepare(latestPriceWithScope).bind(attempt.externalModelId, now).first<OpenAiPrice & OpenAiBudgetScope>();
  const reviewed = openAIModelMetadata(attempt.externalModelId);
  if (!price || !reviewed || !coversReviewedOpenAiRates(attempt.externalModelId, price)) {
    return fail("OPENAI_PRICE_UNVERIFIED");
  }
  const { inputTokenBound, outputTokenCap } = attempt;
  if (!exactNonnegative(inputTokenBound) || !exactNonnegative(outputTokenCap) || outputTokenCap < 1
    || outputTokenCap > price.maxOutputTokens || inputTokenBound > Math.min(reviewed.priceInputTokenLimit, price.contextTokens - outputTokenCap)) {
    return fail("OPENAI_CONTEXT_LIMIT", 400);
  }
  const estimate = estimateOpenAiMicros(price, inputTokenBound, outputTokenCap, attempt.externalModelId);
  if (estimate === null) return fail("OPENAI_PRICE_UNVERIFIED");
  if (!openAiOrganizationId(price.organizationId) || !openAiProjectId(price.projectId)) {
    if (price.organizationId == null && price.projectId == null) {
      const reason = await openAiBudgetReason(db, now, expirySeconds, estimate);
      if (reason) failOpenAiBudget(reason);
    }
    return fail("OPENAI_BUDGET_UNVERIFIED");
  }
  const results = await db.batch([
    db.prepare(`UPDATE ds_openai_usage_reservations SET state=CASE WHEN state='reserved' THEN 'released' ELSE 'unknown' END,
      finished_at=?2 WHERE state IN ('reserved','dispatched') AND expires_at<=?2 AND ${access}`).bind(...accessArgs),
    db.prepare(`${openAiBudgetTotals}
      INSERT INTO ds_openai_usage_reservations(request_id,period_id,user_id,model_external_id,price_version,
        started_at,day,expires_at,reserved_micros,purpose)
      SELECT ?4,b.id,?3,?5,?6,?2,date(?2,'unixepoch'),?7,?8,?9 FROM budgets b
      WHERE ${access} AND b.enabled=1 AND b.verified=1 AND b.starts_at<=?2 AND b.ends_at>=?7
        AND ?6=(SELECT version FROM ds_openai_price_versions WHERE model_external_id=?5 AND verified_at<=?2
          ORDER BY verified_at DESC,created_at DESC,version DESC LIMIT 1)
        AND b.request_limit_micros>=?8 AND b.daily_remaining>=?8 AND b.monthly_remaining>=?8
        AND b.gift_remaining>=?8 AND b.concurrent_remaining>0 AND b.organization_id=?10 AND b.project_id=?11
      ON CONFLICT(request_id) DO NOTHING`)
      .bind(...args, attempt.requestId, attempt.externalModelId, price.version, expires, estimate, attempt.purpose,
        price.organizationId, price.projectId),
  ]);
  if (results[1].meta.changes === 1) return { reservedMicros: estimate, priceVersion: price.version };
  if (!await permitted()) return fail(paid ? "OPENAI_DISPATCH_UNAVAILABLE" : "ADMIN_REQUIRED", 403);
  if (await db.prepare("SELECT 1 FROM ds_openai_usage_reservations WHERE request_id=? AND user_id=?")
    .bind(attempt.requestId, actor.userId).first()) return fail("DUPLICATE_REQUEST", 409);
  const period = await db.prepare(`${openAiBudgetTotals} SELECT * FROM budgets WHERE enabled=1 AND ${access}`)
    .bind(...accessArgs).first<BudgetView>();
  return failOpenAiBudget(budgetReason(period, now, expires, estimate) ?? "OPENAI_BUDGET_CHANGED");
}

export async function dispatchOpenAiBudget(db: D1Database, actor: EligibilityActor, requestId: string, model: ModelVersion,
  paidChat = false, testAccess = false) {
  const args = adminArgs(actor);
  const access = paidChat ? paidChatAccess(testAccess) : activeAdmin;
  // Validate existing periods created before the admin scope validation was unified.
  const candidate = await db.prepare(`SELECT p.organization_id AS organizationId,p.project_id AS projectId
    FROM ds_openai_usage_reservations r JOIN ds_openai_budget_periods p ON p.id=r.period_id
    WHERE r.request_id=?4 AND r.user_id=?3 AND r.state='reserved' AND ${access}`)
    .bind(...args, requestId).first<OpenAiBudgetScope>();
  if (candidate && (!openAiOrganizationId(candidate.organizationId) || !openAiProjectId(candidate.projectId))) {
    return fail("OPENAI_BUDGET_UNVERIFIED");
  }
  const scope = await db.prepare(`${openAiBudgetTotals}
    UPDATE ds_openai_usage_reservations AS r SET state='dispatched'
    WHERE r.request_id=?4 AND r.user_id=?3 AND r.state='reserved' AND r.expires_at>?2
      AND r.day=date(?2,'unixepoch') AND ${access}
      AND r.price_version=(SELECT version FROM ds_openai_price_versions WHERE model_external_id=r.model_external_id AND verified_at<=?2
        ORDER BY verified_at DESC,created_at DESC,version DESC LIMIT 1)
      AND EXISTS (SELECT 1 FROM budgets b WHERE b.id=r.period_id AND b.enabled=1 AND b.verified=1
        AND b.starts_at<=?2 AND b.ends_at>=r.expires_at AND b.request_limit_micros>=r.reserved_micros
        AND b.daily_remaining>=0 AND b.monthly_remaining>=0 AND b.gift_remaining>=0 AND b.concurrent_remaining>=0
        AND b.organization_id=?9 AND b.project_id=?10)
      AND EXISTS (SELECT 1 FROM ds_models m JOIN ds_model_connections c ON c.provider=m.provider
        WHERE m.id=?5 AND m.provider='openai' AND m.external_id=r.model_external_id
          AND m.revision=?6 AND c.credential_revision=?7 AND c.discovery_generation=?8 AND c.revision=?11
          AND m.available=1 AND m.removed=0 AND m.mode='admins'
          AND m.chat_compatibility='text_chat' AND c.state<>'removed'
          AND (r.purpose='model_test' OR (m.enabled=1 AND c.state='enabled' AND m.verified_at IS NOT NULL
            AND m.verified_credential_revision=c.credential_revision)))
    RETURNING (SELECT organization_id FROM ds_openai_budget_periods p WHERE p.id=period_id) AS organizationId,
      (SELECT project_id FROM ds_openai_budget_periods p WHERE p.id=period_id) AS projectId`)
    .bind(...args, requestId, model.id, model.revision, model.credentialRevision, model.discoveryGeneration,
      candidate?.organizationId ?? null, candidate?.projectId ?? null, model.connectionRevision).first<OpenAiBudgetScope>();
  if (scope) return scope;
  if (!paidChat && !await readAdminRole(db, actor)) return fail("ADMIN_REQUIRED", 403);
  return fail("OPENAI_DISPATCH_UNAVAILABLE", 409);
}

function cleanEvidence(usage: OpenAiUsageEvidence | null) {
  const input = exactNonnegative(usage?.inputTokens) ? usage.inputTokens : null;
  const output = exactNonnegative(usage?.outputTokens) ? usage.outputTokens : null;
  const cache = exactNonnegative(usage?.cachedInputTokens) && input !== null && usage.cachedInputTokens <= input
    ? usage.cachedInputTokens : null;
  const write = exactNonnegative(usage?.cacheWriteTokens) && input !== null && usage.cacheWriteTokens <= input - (cache ?? 0)
    ? usage.cacheWriteTokens : null;
  const reasoning = exactNonnegative(usage?.thinkingTokens) && output !== null && usage.thinkingTokens <= output
    ? usage.thinkingTokens : null;
  const candidate = usage?.upstreamId;
  const upstreamId = typeof candidate === "string" && /^[A-Za-z0-9._-]{1,160}$/u.test(candidate) && !/^(sk-|sess-)/u.test(candidate)
    ? candidate : null;
  return [upstreamId, input, cache, write, output, reasoning] as const;
}

export async function finishOpenAiBudget(db: D1Database, requestId: string, usage: OpenAiUsageEvidence | null,
  deniedBeforeTransport = false) {
  if (deniedBeforeTransport) {
    await db.prepare(`UPDATE ds_openai_usage_reservations SET state='released',finished_at=unixepoch()
      WHERE request_id=? AND state IN ('reserved','dispatched')`).bind(requestId).run();
    return;
  }
  const price = usage && await db.prepare(`SELECT ${openAiPriceFields},model_external_id AS externalModelId FROM ds_openai_price_versions
    WHERE (model_external_id,version)=(SELECT model_external_id,price_version FROM ds_openai_usage_reservations
      WHERE request_id=? AND state IN ('dispatched','unknown'))`).bind(requestId).first<OpenAiPrice & { externalModelId: string }>();
  const actual = price && usage ? calculateOpenAiMicros(price, usage, price.externalModelId) : null;
  const evidence = cleanEvidence(usage);
  // Release only a request that never passed the upstream dispatch fence. Late complete usage may
  // settle an unknown hold with its original immutable price, including any previous expiry sweep.
  await db.prepare(`UPDATE ds_openai_usage_reservations SET
    state=CASE WHEN state='reserved' THEN 'released' WHEN ?2 IS NULL THEN 'unknown' ELSE 'settled' END,
    settled_micros=CASE WHEN state='reserved' THEN NULL ELSE ?2 END,
    upstream_request_id=coalesce(?3,upstream_request_id),input_tokens=coalesce(?4,input_tokens),
    cached_input_tokens=CASE WHEN ?4 IS NULL THEN cached_input_tokens ELSE ?5 END,
    cache_write_tokens=CASE WHEN ?4 IS NULL THEN cache_write_tokens ELSE ?6 END,
    output_tokens=coalesce(?7,output_tokens),reasoning_tokens=CASE WHEN ?7 IS NULL THEN reasoning_tokens ELSE ?8 END,
    finished_at=CASE WHEN state='unknown' AND ?2 IS NULL THEN coalesce(finished_at,unixepoch()) ELSE unixepoch() END
    WHERE request_id=?1 AND state IN ('reserved','dispatched','unknown')`)
    .bind(requestId, actual, ...evidence).run();
}
