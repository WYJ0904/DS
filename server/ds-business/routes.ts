import { accountEligibilityTerms, type AuthEnvironment } from "../auth/native-aeris";
import { activeAdmin, adminArgs, adminContext, adminRequestAllowed, requireAdmin } from "../ds-admin/actor";
import { apiJson, methodNotAllowed } from "../http";
import type { BusinessCommerceView } from "../contracts/ds-business";
import { businessBillingKinds, readBusinessFinance, type BusinessFinanceQuery } from "./finance";
import { readBusinessCommerce } from "./commerce";
import { businessDayStart, businessRange } from "./range";
import { readBusinessCall, readBusinessCalls } from "./call-report";
import { businessFeatures, readBusinessOperations, type BusinessCallFilters } from "./usage";

const root = "/api/admin/business/";
const error = (code: string, status: number) => apiJson({ error: code }, status);
const rangeKeys = ["preset", "from", "to"];
const reportKeys = ["provider", "page"];
const callKeys = ["model", "reasoning", "userId", "feature", "activity", "day", "pending"];
const financeKeys = ["currency", "scope", "kind", "fullBucketsOnly"];
const idPattern = /^[A-Za-z0-9_.:-]{1,256}$/u;

export async function businessRoute(request: Request, env: AuthEnvironment, path: string) {
  const report = path.slice(root.length);
  let callId: string | null = null;
  if (report.startsWith("calls/")) {
    try {
      callId = decodeURIComponent(report.slice(6));
    } catch {
      return error("NOT_FOUND", 404);
    }
  }
  if (callId ? !idPattern.test(callId) : !["operations", "calls", "finance", "commerce", "commerce/export"].includes(report)) {
    return error("NOT_FOUND", 404);
  }
  if (request.method !== "GET") return methodNotAllowed("GET");
  if (!await adminRequestAllowed(request)) return error("CSRF_REJECTED", 403);
  const financial = report !== "operations";
  const ledgerReport = report === "commerce" || report === "commerce/export";
  const exporting = report === "commerce/export";
  let actorId: string | undefined;
  try {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    const { db, actor } = auth;
    actorId = actor.userId;
    if (request.headers.get("X-DS-Admin-Context") !== await adminContext(actor)) {
      return error("ACCOUNT_CONTEXT_CHANGED", 409);
    }
    if (financial && actor.role !== "super_admin") {
      console.info(JSON.stringify({ event: "ds_business_access", actorId, report: callId ? "call" : report, outcome: "denied" }));
      return error("FINANCE_READ_REQUIRED", 403);
    }

    const query = new URL(request.url).searchParams;
    const allowed = callId ? [] : report === "operations" || ledgerReport ? rangeKeys : [
      ...rangeKeys, ...reportKeys, ...(report === "calls" ? callKeys : financeKeys),
    ];
    const keys = [...query.keys()];
    if (new Set(keys).size !== keys.length || keys.some(key => !allowed.includes(key))) return error("INVALID_REQUEST", 400);
    const range = businessRange(query, Date.now());
    if (!range) return error("INVALID_REQUEST", 400);

    const filter = (name: string) => query.get(name) ?? undefined;
    const provider = filter("provider");
    const pageParam = filter("page");
    const page = Number(pageParam ?? "1");
    if ((provider !== undefined && provider !== "deepseek" && provider !== "openai" && provider !== "google")
      || (pageParam !== undefined && !/^[1-9]\d{0,3}$/.test(pageParam))) return error("INVALID_REQUEST", 400);
    let result: unknown;
    const stillAllowed = () => db.prepare(`SELECT 1 WHERE ${activeAdmin}
      AND EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role=?4
        ${exporting ? "AND billing_reconcile=1" : ""})
      ${exporting ? `AND NOT EXISTS(SELECT 1 FROM ds_admin_deletions WHERE user_id=?3 AND restored_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)` : ""}`).bind(...adminArgs(actor), actor.role).first();
    if (exporting) {
      const ready = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='ds_wallet_realized_revenue'").first();
      if (!ready || !await stillAllowed()) return error("FINANCE_EXPORT_REQUIRED", 403);
    }
    if (report === "operations") {
      result = { range, ...await readBusinessOperations(db, range, accountEligibilityTerms(env).version) };
    } else if (ledgerReport) {
      const commerce = await readBusinessCommerce(db, range);
      result = exporting ? commerce : { ...commerce, marginLabel: "已核验调用毛利" } satisfies BusinessCommerceView;
    } else if (callId) {
      result = await readBusinessCall(db, callId);
    } else if (report === "calls") {
      const model = filter("model"), reasoning = filter("reasoning"), userId = filter("userId");
      const featureParam = filter("feature"), activity = filter("activity"), day = filter("day"), pending = filter("pending");
      const feature = businessFeatures.find(item => item === featureParam);
      if ([model, reasoning, activity].some(value => value !== undefined && (value.length > 256 || /\p{Cc}/u.test(value)))
        || (userId !== undefined && !/^[A-Za-z0-9_-]{1,120}$/u.test(userId))
        || (featureParam !== undefined && feature === undefined) || (pending !== undefined && pending !== "1" && pending !== "usage")
        || (day !== undefined && (businessDayStart(day) === null || day < range.from || day > range.to))) {
        return error("INVALID_REQUEST", 400);
      }
      const filters: BusinessCallFilters = { provider, model, reasoning, userId, feature, activity, day, pending: pending === "1", pendingUsage: pending === "usage", page };
      result = { range, ...await readBusinessCalls(db, range, filters) };
    } else {
      const currency = filter("currency"), scope = filter("scope"), kind = filter("kind");
      const fullBucketsOnly = filter("fullBucketsOnly");
      const selectedKind = businessBillingKinds.find(item => item === kind);
      if ((currency !== undefined && !/^[A-Z]{3}$/u.test(currency)) || (scope !== undefined && (!scope || scope.length > 256 || /\p{Cc}/u.test(scope)))
        || (kind !== undefined && !selectedKind) || (fullBucketsOnly !== undefined && fullBucketsOnly !== "1")) {
        return error("INVALID_REQUEST", 400);
      }
      const filters: BusinessFinanceQuery = { ...range, provider, page, currency, scope, kind: selectedKind, fullBucketsOnly: fullBucketsOnly === "1" };
      result = { range, ...await readBusinessFinance(db, filters) };
    }
    if (!await stillAllowed()) return error(exporting ? "FINANCE_EXPORT_REQUIRED" : "ADMIN_REQUIRED", 403);
    if (financial) {
      console.info(JSON.stringify({ event: "ds_business_access", actorId, role: actor.role,
        report: callId ? "call" : report, callId, from: callId ? undefined : range.from,
        to: callId ? undefined : range.to, provider, page, filters: keys.filter(key => !rangeKeys.includes(key)),
        outcome: result === null ? "not_found" : exporting ? "exported" : "read" }));
    }
    return result === null ? error("NOT_FOUND", 404) : apiJson(result);
  } catch (cause) {
    console.error(JSON.stringify({ event: "ds_business_unavailable", actorId, report: callId ? "call" : report,
      error: cause instanceof Error ? cause.name : "UnknownError" }));
    return error("BUSINESS_UNAVAILABLE", 503);
  }
}
