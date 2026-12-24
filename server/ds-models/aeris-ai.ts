import { authenticatedPayload } from "../auth/aeris-payload";
import type { AuthEnvironment } from "../auth/native-aeris";
import { unixTime } from "../auth/tokens";
import { apiJson, methodNotAllowed } from "../http";
import { dsResourceCatalog } from "../ds-pricing/task69";
import { sharedOwner } from "../ds-wallet/shared";
import { finishOpenAiBudget, openAiBudgetReason, openAiBudgetTotals } from "./openai-budget";
import { openAiOrganizationId, openAiProjectId, type OpenAiBudgetScope } from "./openai-budget-scope";
import { coversReviewedOpenAiRates, estimateOpenAiMicros, exactNonnegative, openAiPriceFields, type OpenAiPrice } from "./openai-price";

type Environment = AuthEnvironment & { DS_SHARED_WALLET_ENABLED?: string; DS_SHARED_WALLET_SECRET?: string;
  DS_ACCOUNT_ERASURE_SECRET?: string; TASK70_AI_ENABLED?: string };
type Intent = Record<string, unknown> & { issuer: string; subject: string };
const gpt = "gpt-5.4-mini";
const models = new Map([
  [gpt, ["openai","responses"]], ["deepseek-flash", ["deepseek","chat_completions"]],
  ["gemini-3.1-flash-lite", ["google","generate_content"]],
] as const);
// Slot 2 is always server time in openAiBudgetTotals.
const owner = sharedOwner.replaceAll("?2", "?3");
const active = "enabled=1 AND verified=1 AND starts_at<=?2 AND ends_at>=?2+120";
const denied = { ok: false, error: "OPENAI_ACCESS_DENIED" } as const;
const priceUnavailable = { ok: false, error: "OPENAI_PRICE_UNVERIFIED" } as const;

// No prompts, keys, user-supplied rates or retail amounts cross this boundary.
export async function aerisAi(db: D1Database, p: Intent) {
  const now = unixTime();
  const args = [p.issuer, now, p.subject];
  const model = p.model;
  if (model !== gpt && model !== "deepseek-flash" && model !== "gemini-3.1-flash-lite") return denied;
  if (model === gpt && p.paidMember !== true && p.action !== "finish") return denied;
  if (p.action === "catalog") {
    if (!await db.prepare(sharedOwner).bind(p.issuer,p.subject).first()) return denied;
    if (model === gpt) {
      const error = await openAiBudgetReason(db, now, 120);
      if (error) return { ok: false, error };
    }
    const [provider, service] = models.get(model)!;
    try {
      const prices = await dsResourceCatalog(db, ["uncached_input","output"].map(meter =>
        ({ provider, service, model, meter, unit: "token" })));
      return { ok: true, prices };
    } catch (error) {
      if (model !== gpt || !(error instanceof Error) || !["NO_CURRENT_OFFICIAL_RATE", "PRICE_VERSION_CONFLICT",
        "PRICE_UNVERIFIED", "FX_UNVERIFIED", "USE_PARENT_METER"].includes(error.message)) throw error;
      return priceUnavailable;
    }
  }
  if (model !== gpt || typeof p.id !== "string" || !/^[a-f0-9]{64}$/u.test(p.id)) return denied;
  const id = "aeris:" + p.id;
  if (p.action === "finish") {
    const { input, cached, output, reasoning, upstream } = p;
    if (!exactNonnegative(input) || !exactNonnegative(cached) || !exactNonnegative(output) || !exactNonnegative(reasoning)
      || cached > input || reasoning > output || !input || typeof upstream !== "string" || !/^resp_[a-zA-Z0-9_-]{1,150}$/u.test(upstream)) return denied;
    if (!await db.prepare(`SELECT 1 FROM ds_openai_usage_reservations WHERE request_id=?3 AND user_id=(${sharedOwner})`)
      .bind(p.issuer,p.subject,id).first()) return denied;
    await finishOpenAiBudget(db, id, { inputTokens: input, cachedInputTokens: cached, outputTokens: output,
      thinkingTokens: reasoning, upstreamId: upstream });
    const result = await db.prepare(`SELECT settled_micros AS usdMicros FROM ds_openai_usage_reservations
      WHERE request_id=? AND state='settled' AND upstream_request_id=? AND input_tokens=? AND cached_input_tokens=?
      AND output_tokens=? AND reasoning_tokens=?`).bind(id,upstream,input,cached,output,reasoning).first();
    return result ? { ok: true, ...result } : denied;
  }
  if (p.action !== "dispatch" || !exactNonnegative(p.input) || !exactNonnegative(p.output)
    || !p.input || !p.output || p.input > 272000) return denied;
  if (!await db.prepare(sharedOwner).bind(p.issuer,p.subject).first()) return denied;
  const latest = "FROM ds_openai_price_versions WHERE model_external_id=?5 AND verified_at<=?2 ORDER BY verified_at DESC,created_at DESC,version DESC LIMIT 1";
  const price = await db.prepare(`SELECT ${openAiPriceFields} ${latest}`).bind(...args,id,gpt).first<OpenAiPrice>();
  if (!price || !coversReviewedOpenAiRates(gpt, price)) return priceUnavailable;
  if (p.output > price.maxOutputTokens || p.input + p.output > price.contextTokens)
    return { ok: false, error: "OPENAI_CONTEXT_LIMIT" };
  const amount = estimateOpenAiMicros(price,p.input,p.output,gpt);
  if (!amount) return priceUnavailable;
  const period = await db.prepare(`${openAiBudgetTotals} SELECT organization_id AS organizationId,project_id AS projectId
    FROM budgets WHERE ${active}`).bind(null,now).first<OpenAiBudgetScope>();
  if (!period) return { ok: false, error: await openAiBudgetReason(db, now, 120, amount) ?? "OPENAI_BUDGET_CHANGED" };
  if (!openAiOrganizationId(period.organizationId) || !openAiProjectId(period.projectId))
    return { ok: false, error: "OPENAI_CONFIG_UNAVAILABLE" };
  // Single-use dispatch, including in a race with native DS. Lost responses stay held.
  const result = await db.prepare(`${openAiBudgetTotals}
    INSERT INTO ds_openai_usage_reservations(request_id,period_id,user_id,model_external_id,price_version,
      started_at,day,expires_at,reserved_micros,purpose,state)
    SELECT ?4,b.id,(${owner}),?5,?6,?2,date(?2,'unixepoch'),?2+120,?7,'chat','dispatched'
    FROM budgets b WHERE ${active} AND organization_id=?8 AND project_id=?9 AND EXISTS(${owner})
      AND ?6=(SELECT version ${latest}) AND concurrent_remaining>0
      AND min(request_limit_micros,monthly_remaining,daily_remaining,gift_remaining)>=?7
    ON CONFLICT(request_id) DO NOTHING`).bind(...args,id,gpt,price.version,amount,period.organizationId,period.projectId).run();
  if (result.meta.changes === 1) return { ok: true, ...period };
  if (!await db.prepare(sharedOwner).bind(p.issuer,p.subject).first()) return denied;
  if (await db.prepare("SELECT 1 FROM ds_openai_usage_reservations WHERE request_id=?").bind(id).first())
    return { ok: false, error: "DUPLICATE_REQUEST" };
  return { ok: false, error: await openAiBudgetReason(db, now, 120, amount) ?? "OPENAI_BUDGET_CHANGED" };
}

export async function aerisAiRoute(request: Request, env: Environment) {
  if (env.TASK70_AI_ENABLED !== "true" || env.DS_SHARED_WALLET_ENABLED !== "true") return apiJson(denied, 404);
  if (request.method !== "POST") return methodNotAllowed("POST");
  const p = await authenticatedPayload(request, env, "aeris-ai-v1").catch(() => null);
  if (!p || !env.DB) return apiJson(denied, 403);
  try { return apiJson(await aerisAi(env.DB, p)); }
  catch { return apiJson(denied, 503); }
}
