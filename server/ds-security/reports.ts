import type { AuthEnvironment } from "../auth/native-aeris";
import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import { abuseReportMaxLength, abuseReportPath, type AbuseReport, type AbuseReportPage } from "../contracts/ds-abuse-reports";
import { activeAdmin, adminArgs, adminContext, adminRequestAllowed, requireAdmin } from "../ds-admin/actor";
import { HistoryError, requireHistoryActor } from "../ds-history/auth";
import { apiJson, methodNotAllowed, readJsonObject } from "../http";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const dailyLimit = 10;
const pageSize = 20;
const invalid = () => apiJson({ error: "INVALID_REQUEST" }, 400);

async function submitReport(request: Request, env: AuthEnvironment) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  if (new URL(request.url).search) return invalid();
  const { db, actor } = await requireHistoryActor(request, env);
  const input = await readJsonObject(request, 8192).catch(() => null);
  if (!input || Object.keys(input).length !== 2 || typeof input.requestId !== "string" || !uuid.test(input.requestId)
    || typeof input.description !== "string") return invalid();
  const description = input.description.trim();
  if (!description || description.length > abuseReportMaxLength || /(?![\r\n\t])\p{Cc}/u.test(description)) return invalid();

  const args = [actor.tokenDigest, unixTime(), actor.userId] as const;
  const id = crypto.randomUUID();
  const created = await db.prepare(`INSERT INTO ds_abuse_reports(id,reporter_user_id,request_id,description)
    SELECT ?4,?3,?5,?6 WHERE ${activeDsActor}
      AND (SELECT count(*) FROM ds_abuse_reports WHERE reporter_user_id=?3 AND created_at>unixepoch()-86400)<?7
    ON CONFLICT(reporter_user_id,request_id) DO NOTHING RETURNING id`)
    .bind(...args, id, input.requestId, description, dailyLimit).first<{ id: string }>();
  if (created) return apiJson({ id: created.id }, 201);

  const previous = await db.prepare(`SELECT r.id,r.description FROM (SELECT 1) AS authorized
    LEFT JOIN ds_abuse_reports r ON r.reporter_user_id=?3 AND r.request_id=?4 WHERE ${activeDsActor}`)
    .bind(...args, input.requestId).first<{ id: string | null; description: string | null }>();
  if (!previous) return apiJson({ error: "SESSION_INVALID" }, 401);
  if (!previous.id) return apiJson({ error: "ABUSE_REPORT_RATE_LIMITED" }, 429);
  return previous.description === description
    ? apiJson({ id: previous.id }) : apiJson({ error: "ABUSE_REPORT_CHANGED" }, 409);
}

async function adminReports(request: Request, env: AuthEnvironment) {
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");
  if (!await adminRequestAllowed(request)) return apiJson({ error: "CSRF_REJECTED" }, 403);
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  const { actor, db } = auth;
  if (request.headers.get("X-DS-Admin-Context") !== await adminContext(actor)) {
    return apiJson({ error: "ACCOUNT_CONTEXT_CHANGED" }, 409);
  }
  const query = new URL(request.url).searchParams;
  const args = adminArgs(actor);
  if (request.method === "GET") {
    const keys = [...query.keys()];
    const state = query.get("state") ?? "open";
    const page = query.get("page") ?? "1";
    if (keys.some(key => key !== "state" && key !== "page") || new Set(keys).size !== keys.length
      || (state !== "open" && state !== "resolved") || !/^[1-9][0-9]{0,3}$/.test(page)) return invalid();
    const queue = state === "open" ? "resolved_at IS NULL ORDER BY created_at,id"
      : "resolved_at IS NOT NULL ORDER BY resolved_at DESC,created_at DESC,id DESC";
    const [authority, rows] = await db.batch<AbuseReport>([
      db.prepare(`SELECT 1 WHERE ${activeAdmin}`).bind(...args),
      db.prepare(`SELECT id,reporter_user_id AS reporterId,description,created_at AS createdAt,
        resolved_at AS resolvedAt,resolved_by AS resolvedBy FROM ds_abuse_reports
        WHERE ${activeAdmin} AND ${queue} LIMIT ?4 OFFSET ?5`).bind(...args, pageSize + 1, (Number(page) - 1) * pageSize),
    ]);
    if (!authority.results.length) return apiJson({ error: "ADMIN_REQUIRED" }, 403);
    return apiJson({ reports: rows.results.slice(0, pageSize),
      hasMore: rows.results.length > pageSize } satisfies AbuseReportPage);
  }

  if (query.size) return invalid();
  const input = await readJsonObject(request, 256).catch(() => null);
  if (!input || Object.keys(input).length !== 1 || typeof input.id !== "string" || !uuid.test(input.id)) return invalid();
  // A replay returns the first resolution without rewriting its operator or timestamp.
  const [, result] = await db.batch<{ resolvedAt: number | null }>([
    db.prepare(`UPDATE ds_abuse_reports SET resolved_at=unixepoch(),resolved_by=?3
      WHERE id=?4 AND resolved_at IS NULL AND ${activeAdmin}`).bind(...args, input.id),
    db.prepare(`SELECT r.resolved_at AS resolvedAt FROM (SELECT 1) AS authorized
      LEFT JOIN ds_abuse_reports r ON r.id=?4 WHERE ${activeAdmin}`).bind(...args, input.id),
  ]);
  const [report] = result.results;
  if (!report) return apiJson({ error: "ADMIN_REQUIRED" }, 403);
  return report.resolvedAt === null ? apiJson({ error: "REPORT_NOT_FOUND" }, 404) : apiJson({ resolved: true });
}

export async function abuseReportRoute(request: Request, env: AuthEnvironment) {
  try {
    return new URL(request.url).pathname.replace(/\/$/, "") === abuseReportPath
      ? await submitReport(request, env) : await adminReports(request, env);
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    console.error(JSON.stringify({ event: "ds_abuse_reports_unavailable" }));
    return apiJson({ error: "ABUSE_REPORT_UNAVAILABLE" }, 503);
  }
}
