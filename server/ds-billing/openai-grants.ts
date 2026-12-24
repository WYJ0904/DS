import { activeAdmin, adminArgs, type AdminActor } from "../ds-admin/actor";
import { openAiBudgetTotals } from "../ds-models/openai-budget";
import { openAiOrganizationId, openAiProjectId } from "../ds-models/openai-budget-scope";
import { exactNonnegative } from "../ds-models/openai-price";
import { apiJson } from "../http";

// Upstream usage is recorded as USD micro-units through the administrator's observation time.
// The original budget CTE incorporates newer reservations and settlements exactly once.
export function openAiGrantPeriods(db: D1Database, actor: AdminActor) {
  return db.prepare(`${openAiBudgetTotals}, observed AS (
      SELECT *, verified=1 AND balance_verified_at<ends_at AS known FROM budgets
    )
    SELECT id,revision,organization_id AS organization,project_id AS project,
      starts_at AS startsAt,ends_at AS endsAt,enabled,monthly_budget_micros AS monthlyMicros,
      CASE WHEN ends_at<=?2 THEN 'expired' WHEN starts_at>?2 THEN 'future'
        WHEN known THEN 'active' ELSE 'unverified' END AS status,
      CASE WHEN known THEN granted_micros END AS grantMicros,
      CASE WHEN known THEN confirmed_upstream_usage_micros END AS confirmedUpstreamUsageMicros,
      CASE WHEN known THEN max(0,granted_micros-confirmed_upstream_usage_micros) END AS snapshotRemainingMicros,
      CASE WHEN ends_at<=?2 OR starts_at>?2 THEN 0 WHEN known THEN max(0,gift_remaining) END AS availableGrantMicros,
      CASE WHEN known THEN balance_verified_at END AS balanceVerifiedAt,
      updated_by AS updatedBy,'manual_upstream_confirmation' AS source
    FROM observed WHERE ${activeAdmin} ORDER BY starts_at DESC,id`).bind(...adminArgs(actor));
}

const inputFields = new Set(["action","organization","project","startsAt","endsAt","grantMicros",
  "confirmedUpstreamUsageMicros","verifiedAt","id","revision"]);
const positive = (value: unknown): value is number => exactNonnegative(value) && value > 0;

export async function confirmOpenAiGrant(db: D1Database, actor: AdminActor, body: Record<string, unknown>) {
  const { organization, project, startsAt, endsAt, grantMicros, confirmedUpstreamUsageMicros, verifiedAt, id, revision } = body;
  const args = adminArgs(actor);
  if (Object.keys(body).some(key => !inputFields.has(key))
    || !openAiOrganizationId(organization) || !openAiProjectId(project)
    || !positive(startsAt) || !positive(endsAt) || endsAt <= startsAt
    || !positive(verifiedAt) || verifiedAt < startsAt || verifiedAt >= endsAt || verifiedAt > args[1]
    || !exactNonnegative(grantMicros) || !exactNonnegative(confirmedUpstreamUsageMicros)
    || (id === undefined ? revision !== undefined
      : typeof id !== "string" || id.length === 0 || id.length > 128 || !positive(revision))) {
    return apiJson({ error: "INVALID_REQUEST" }, 400);
  }
  const values = [...args, id ?? crypto.randomUUID(), organization, project, startsAt, endsAt, grantMicros,
    confirmedUpstreamUsageMicros, verifiedAt];
  const statement = id === undefined
    ? db.prepare(`INSERT INTO ds_openai_budget_periods (
        id,organization_id,project_id,starts_at,ends_at,granted_micros,confirmed_upstream_usage_micros,balance_verified_at,
        monthly_budget_micros,daily_budget_micros,request_limit_micros,enabled,created_by,updated_by)
        SELECT ?4,?5,?6,?7,?8,?9,?10,?11,0,0,0,0,?3,?3 WHERE ${activeAdmin}
        AND EXISTS (SELECT 1 FROM ds_openai_budget_periods WHERE organization_id=?5 AND project_id=?6)
        AND NOT EXISTS (SELECT 1 FROM ds_openai_budget_periods WHERE organization_id=?5 AND starts_at<?8 AND ends_at>?7)`)
      .bind(...values)
    : db.prepare(`UPDATE ds_openai_budget_periods SET granted_micros=?9,confirmed_upstream_usage_micros=?10,
        balance_verified_at=?11,updated_by=?3,revision=revision+1
      WHERE id=?4 AND revision=?12 AND organization_id=?5 AND project_id=?6 AND starts_at=?7 AND ends_at=?8
        AND monthly_budget_micros<=?9 AND (balance_verified_at IS NULL OR balance_verified_at<=?11) AND ${activeAdmin}`)
      .bind(...values,revision);
  const result = await statement.run();
  return result.meta.changes === 1 ? apiJson({ saved: true }) : apiJson({ error: "OPENAI_GRANT_CONFLICT" }, 409);
}
