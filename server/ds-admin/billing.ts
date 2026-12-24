import type { AuthEnvironment } from "../auth/native-aeris";
import { apiJson, methodNotAllowed, readJsonObject } from "../http";
import { adminContext, adminRequestAllowed, requireAdmin, activeAdmin, adminArgs, type AdminActor } from "./actor";
import { confirmOpenAiGrant, openAiGrantPeriods } from "../ds-billing/openai-grants";
import { readBillingDashboard } from "../ds-billing/service";
import { projectCallSale, type CallSaleViewRow } from "../ds-pricing/sale-view";

interface BillingEnvironment extends AuthEnvironment {
  DS_SUPPLIER_BILLING?: Fetcher;
}
const providers = ["deepseek", "openai", "gemini"];
const invalid = () => apiJson({ error: "INVALID_REQUEST" }, 400);
const day = 86400000;
const dimensions = { provider: "provider", model: "COALESCE(actual_model,model)", activity: "activity", account: "account_id" };
const unreviewedCost = "(cost_amount IS NULL AND NOT EXISTS (SELECT 1 FROM ds_supplier_call_reviews WHERE call_id=ds_supplier_calls.id))";
function filters(url: URL) {
  const q = url.searchParams;
  const keys = [...q.keys()];
  if (new Set(keys).size !== keys.length || keys.some(key => !["from","to","group","page","pending",...Object.keys(dimensions)].includes(key))) return null;
  const now = Date.now();
  const start = Number(q.get("from") ?? now - 30 * day);
  const end = Number(q.get("to") ?? now + 1);
  const group = q.get("group") ?? "provider";
  const page = Number(q.get("page") ?? 1);
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end <= start || end-start > 366*day
    || !Number.isSafeInteger(page) || page < 1 || page > 100000 || !Object.hasOwn(dimensions, group)
    || (q.has("pending") && q.get("pending") !== "1")) return null;
  const clauses = ["started_at>=?", "started_at<?"];
  const values: (string|number)[] = [start,end];
  for (const [key,column] of Object.entries(dimensions)) {
    const value = q.get(key);
    if (!value) continue;
    if (value.length > 256) return null;
    clauses.push(column+"=?");
    values.push(value);
  }
  return { clause: clauses.join(" AND "), values, group: dimensions[group as keyof typeof dimensions], page, pending: q.has("pending") };
}

async function dashboard(db: D1Database, actor: AdminActor, params: NonNullable<ReturnType<typeof filters>>) {
  const { clause, values, group, page } = params;
  const hasSales = !!await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_call_sales'").first();
  const salePending = hasSales ? " OR EXISTS (SELECT 1 FROM ds_call_sales WHERE call_id=ds_supplier_calls.id AND state='reconciliation_required')" : "";
  const base = "FROM ds_supplier_calls WHERE "+activeAdmin+" AND "+clause+
    (params.pending ? ` AND (evidence_state<>'measured' OR ${unreviewedCost}${salePending})` : "");
  const args = [...adminArgs(actor), ...values];
  const [calls, groups, meters, budgets, reviews, sales] = await db.batch([
    db.prepare(`SELECT id, account_id AS account, provider, COALESCE(actual_model,model) AS model, activity,
      model AS requestedModel, actual_model AS actualModel,
      CASE WHEN provider='google' AND actual_model IS NOT NULL AND model IS NOT NULL
        THEN actual_model<>model END AS modelRedirected,
      json_extract(raw_usage_json,'$.response_evidence.service_tier') AS serviceTier,
      (SELECT json_extract(m.value,'$.units') FROM json_each(ds_supplier_calls.meters_json) m
        WHERE json_extract(m.value,'$.meter')='cached_input' LIMIT 1) AS cachedInput,
      (SELECT json_extract(m.value,'$.units') FROM json_each(ds_supplier_calls.meters_json) m
        WHERE json_extract(m.value,'$.meter')='uncached_input' LIMIT 1) AS uncachedInput,
      started_at AS startedAt,status,CASE WHEN status='dispatched' AND started_at < (unixepoch()-1800)*1000
        THEN 'reconciliation_required' ELSE evidence_state END AS evidence,cost_amount AS amount,currency,request_id AS requestId,
      raw_usage_json AS rawUsage,legacy_evidence_json AS legacyEvidence,
      supplier_request_id AS supplierRequestId, thinking, funding, price_version_id AS priceVersion,
      reservation_id AS reservation, settlement_id AS settlement, meters_json AS meters,
      (SELECT amount || ' ' || currency FROM ds_supplier_call_reviews
        WHERE call_id=ds_supplier_calls.id ORDER BY verified_at DESC,rowid DESC LIMIT 1) AS reviewedCost
      ${base} ORDER BY started_at DESC,id DESC LIMIT 26 OFFSET ?`).bind(...args,(page-1)*25),
    db.prepare(`SELECT ${group} AS label,count(*) FILTER (WHERE legacy_evidence_json IS NULL AND id NOT GLOB 'legacy_*') AS calls,
      count(*) FILTER (WHERE id GLOB 'legacy_*') AS legacyRecords,
      sum(evidence_state<>'measured') AS pendingUsage, sum(${unreviewedCost}) AS pendingCost
      ${base} GROUP BY label ORDER BY calls DESC,label LIMIT 101`).bind(...args),
    db.prepare(`WITH selected AS (SELECT ${group} AS label,meters_json ${base})
      SELECT label,json_extract(j.value,'$.meter') AS meter,json_extract(j.value,'$.unit') AS unit,
        json_extract(j.value,'$.includedIn') AS includedIn,
        CAST(SUM(CAST(json_extract(j.value,'$.units') AS INTEGER)) AS TEXT) AS units
      FROM selected,json_each(selected.meters_json) j GROUP BY label,meter,unit,includedIn ORDER BY label,meter LIMIT 501`).bind(...args),
    openAiGrantPeriods(db, actor),
    db.prepare(`SELECT r.call_id AS callId,r.amount,r.currency,r.source_reference AS source,r.verified_by AS reviewer,r.verified_at AS verifiedAt
      FROM ds_supplier_call_reviews r WHERE ${activeAdmin} ORDER BY r.verified_at DESC,r.rowid DESC LIMIT 25`).bind(...adminArgs(actor)),
    ...(hasSales ? [db.prepare(`WITH page AS (SELECT id ${base} ORDER BY started_at DESC,id DESC LIMIT 25 OFFSET ?)
      SELECT s.call_id AS callId,s.state,s.reason,s.quoted_at AS quotedAt,s.estimated_json AS estimated,
        s.maximum_json AS maximum,s.calculated_json AS calculated,s.lines_json AS locks,s.measured_lines_json AS measured
      FROM page JOIN ds_call_sales s ON s.call_id=page.id`).bind(...args,(page-1)*25)] : []),
  ]);
  const billing = await readBillingDashboard(db);
  if (!(await db.prepare(`SELECT 1 WHERE ${activeAdmin}`).bind(...adminArgs(actor)).first())) return apiJson({error:"ADMIN_REQUIRED"},403);
  const saleViews = (sales?.results ?? []) as unknown as (CallSaleViewRow & {callId:string;reason:string|null;quotedAt:number})[];
  return apiJson({ calls:calls.results.slice(0,25), sales:Object.fromEntries(saleViews.map(row => [row.callId,
    { ...projectCallSale(row), quotedAt:row.quotedAt, reason:row.reason }])), hasMore:calls.results.length>25, groups:groups.results.slice(0,100),
    meters:meters.results.slice(0,500), truncated:groups.results.length>100 || meters.results.length>500,
    budgets:budgets.results.map(row => {
      const period = row as Record<string, unknown>;
      return { ...period, enabled: period.enabled === 1 };
    }),reviews:reviews.results,billing });
}
export async function billingRoute(request: Request, env: BillingEnvironment) {
  if (!["GET","POST"].includes(request.method)) return methodNotAllowed("GET, POST");
  if (!await adminRequestAllowed(request)) return apiJson({error:"CSRF_REJECTED"},403);
  try {
    const auth = await requireAdmin(request,env);
    if (auth instanceof Response) return auth;
    const {actor,db} = auth;
    if (request.headers.get("X-DS-Admin-Context") !== await adminContext(actor)) return apiJson({error:"ACCOUNT_CONTEXT_CHANGED"},409);
    const url = new URL(request.url);
    if (request.method === "GET") {
      const params = filters(url);
      return params ? await dashboard(db,actor,params) : invalid();
    }
    if (url.search) return invalid();
    const body = await readJsonObject(request, 1536);
    if (!body) return invalid();
    if (body.action === "confirm_openai_grant") return await confirmOpenAiGrant(db, actor, body);
    if (body.action === "refresh" && typeof body.provider === "string" && providers.includes(body.provider)) {
      if (!env.DS_SUPPLIER_BILLING) return apiJson({error:"BILLING_SYNC_UNCONFIGURED"},503);
      const response = await env.DS_SUPPLIER_BILLING.fetch("https://billing.internal/refresh/"+body.provider,{method:"POST"});
      if (!response.ok) return apiJson({error:"BILLING_SYNC_FAILED"},503);
      const result = await response.json<{status:string}>();
      return apiJson({status:result.status});
    }
    if (body.action !== "review" || typeof body.callId !== "string" || body.callId.length>256
      || typeof body.amount !== "string" || !/^(0|[1-9]\d{0,12})(\.\d{1,12})?$/.test(body.amount)
      || typeof body.currency !== "string" || !/^[A-Z]{3}$/.test(body.currency)
      || typeof body.source !== "string" || !/^[\p{L}\p{N} ._/#-]{1,160}$/u.test(body.source) || !body.source.trim()) return invalid();
    const added = await db.prepare(`INSERT INTO ds_supplier_call_reviews(id,call_id,amount,currency,source_reference,verified_by)
      SELECT ?4,id,?6,?7,?8,?3 FROM ds_supplier_calls WHERE id=?5 AND cost_amount IS NULL AND ${activeAdmin}
      ON CONFLICT(call_id,source_reference) DO NOTHING`).bind(...adminArgs(actor),crypto.randomUUID(),body.callId,body.amount,body.currency,body.source.trim()).run();
    return added.meta.changes ? apiJson({saved:true}) : apiJson({error:"REVIEW_CONFLICT"},409);
  } catch {
    return apiJson({ error:"BILLING_UNAVAILABLE" },503);
  }
}
