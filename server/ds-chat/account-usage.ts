import { taskActorSql, type TaskAuthority } from "../auth/store";
import type { DsUsageQualification } from "../contracts/ds-eligibility";
import type { DsUsageActivity, DsUsageReceipt } from "../contracts/ds-usage";
import type { EligibilityActor } from "../ds-eligibility/store";
import { GenerationError } from "./providers";
import { chatUsagePolicy, freeChatScope, freeMonth, freeUsageTotals, monthlyFree, staffGeneration, type ChatQuotaEnvironment, type FreeScope } from "./quota";

export function freeUsageScope(env: ChatQuotaEnvironment, qualification: DsUsageQualification, staff: boolean): FreeScope | null {
  const policy = chatUsagePolicy(env, staff);
  if (policy.mode === "staff" || policy.mode === "isolated" || policy.mode === "legacy") return null;
  if (policy.mode !== "free") throw new GenerationError("FREE_CHAT_UNAVAILABLE", 503);
  const { userKey, emailKey, sourceUserKeys, relatedEmailKeys } = qualification;
  return { ...freeChatScope(env), userKey, emailKey,
    users: [userKey, ...sourceUserKeys], emails: [emailKey, ...relatedEmailKeys], tokenHold: 0 };
}

export async function readMonthlyFreeUsage(db: D1Database, scope: FreeScope) {
  const month = freeMonth(new Date(), scope.timeZone);
  const usage = await db.prepare(freeUsageTotals.replaceAll("?12", "?1"))
    .bind(JSON.stringify({ ...scope, month })).first<{ questions: number; tokens: number }>();
  return { month, timeZone: scope.timeZone, questions: usage?.questions ?? 0, tokens: usage?.tokens ?? 0,
    questionLimit: monthlyFree.questions, tokenLimit: monthlyFree.billedTokens };
}

interface UnbilledInput {
  activity: Exclude<DsUsageActivity, "chat">;
  provider: DsUsageReceipt["provider"];
  model?: string;
  key: string;
  eventId?: string;
  tokenHold: number;
  scope: FreeScope | null;
  parentRequestId?: string;
  perAccountPerDay?: number;
}

export async function reserveUnbilledUsage(db: D1Database, actor: Pick<EligibilityActor, "userId" | "tokenDigest"> & TaskAuthority, input: UnbilledInput) {
  const now = Date.now();
  const id = input.eventId ?? crypto.randomUUID();
  const scope = input.scope;
  const free = scope ? JSON.stringify({ ...scope, month: freeMonth(new Date(now), scope.timeZone) }) : null;
  const result = await db.prepare(`INSERT INTO ds_unbilled_usage
    (id,account_id,operation_key,activity,provider,model,created_at,state,token_hold,free_month,free_user_key,free_email_key)
    SELECT ?4,?3,?5,?6,?7,?8,?9,'dispatched',?10,json_extract(?12,'$.month'),
      json_extract(?12,'$.userKey'),json_extract(?12,'$.emailKey')
    WHERE ${taskActorSql(actor)}
      AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)
      AND (?12 IS NULL OR EXISTS (SELECT 1 FROM (${freeUsageTotals}) WHERE
        (questions<?13 OR (questions=?13 AND EXISTS (
          SELECT 1 FROM ds_generation_events WHERE id=?11 AND user_id=?3 AND access_class='free'
            AND free_month=json_extract(?12,'$.month') AND outcome='started' AND stop_requested_at IS NULL
        ))) AND tokens<?14 AND tokens+?10<=?14))
      AND (?15 IS NULL OR (SELECT count(*) FROM ds_unbilled_usage
        WHERE account_id=?3 AND activity=?6 AND created_at>?9-86400000)<?15)
    ON CONFLICT(account_id,activity,operation_key) DO NOTHING RETURNING id`)
    .bind(actor.tokenDigest, Math.floor(now / 1000), actor.userId, id, input.key, input.activity,
      input.provider, input.model ?? null, now, input.tokenHold, input.parentRequestId ?? null, free,
      monthlyFree.questions, monthlyFree.billedTokens, input.perAccountPerDay ?? null).first<string>("id");
  if (result) return result;
  if (await db.prepare("SELECT 1 FROM ds_unbilled_usage WHERE account_id=? AND activity=? AND operation_key=?")
    .bind(actor.userId, input.activity, input.key).first()) throw new GenerationError("DUPLICATE_REQUEST", 409);
  const active = await db.prepare(`SELECT ${staffGeneration} AS staff WHERE ${taskActorSql(actor)}
    AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)`)
    .bind(actor.tokenDigest, Math.floor(now / 1000), actor.userId).first();
  if (!active) throw new GenerationError("SESSION_INVALID", 401);
  if (input.perAccountPerDay !== undefined) {
    const recent = await db.prepare(`SELECT count(*) AS total FROM ds_unbilled_usage
      WHERE account_id=? AND activity=? AND created_at>?`).bind(actor.userId, input.activity, now - 86_400_000).first<number>("total");
    if (recent !== null && recent >= input.perAccountPerDay) throw new GenerationError("ROLE_MODEL_LIMIT", 429);
  }
  throw new GenerationError(scope ? "FREE_MONTHLY_LIMIT" : "CHAT_UNAVAILABLE", scope ? 429 : 503);
}

export function finishUnbilledUsage(db: D1Database, id: string, state: "settled" | "released" | "reconciliation_required",
  evidence?: { tokens?: number; usage?: unknown; supplierCost?: unknown; supplierRequestId?: string | null }) {
  return db.prepare(`UPDATE ds_unbilled_usage SET state=?,tokens=?,usage_json=?,supplier_request_id=?
    WHERE id=? AND state='dispatched'`).bind(state, evidence?.tokens ?? null,
    evidence?.usage || evidence?.supplierCost ? JSON.stringify({ meters: evidence.usage, supplierCost: evidence.supplierCost }) : null,
    evidence?.supplierRequestId ?? null, id).run();
}
