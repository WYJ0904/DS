import type { AuthEnvironment } from "../auth/native-aeris";
import { authenticatedPayload } from "../auth/aeris-payload";
import { apiJson, methodNotAllowed } from "../http";

const day = 86_400_000;
const offset = 8 * 3_600_000;
const unavailable = { ok: false };
type Environment = AuthEnvironment & { DS_OPERATIONS_ENABLED?: string; DS_OPERATIONS_SECRET?: string };

// No DS browser endpoint. The signed Aeris service authenticates and audits the admin.
export async function operationsRoute(request: Request, env: Environment) {
  if (env.DS_OPERATIONS_ENABLED !== "true" || !env.DB) return apiJson(unavailable, 404);
  if (request.method !== "POST") return methodNotAllowed("POST");
  const p = await authenticatedPayload(request, env, "aeris-operations-v1").catch(() => null);
  if (!p || p.subject !== "operations" || typeof p.days !== "number" || ![7,30,90].includes(p.days)
    || p.end !== Math.floor((Date.now()+offset)/day)*day-offset) return apiJson(unavailable,403);
  try {
    const data = await operationsSummary(env.DB, p.end, p.days);
    return apiJson({ ok: true, end: p.end, days: p.days, observed: Date.now(), ...data });
  } catch { return apiJson(unavailable,503); }
}

export async function operationsSummary(db: D1Database, end: number, days: number) {
  const width = days*day;
  const queries = [end,end-width,end-365*day].map(stop => db.prepare(`
    WITH members AS (
      SELECT user_id, max(started_at>=?1/1000) current_window, max(started_at<?1/1000) previous_window
      FROM ds_generation_events WHERE started_at>=(?1-?3)/1000 AND started_at<?2/1000 GROUP BY user_id
    )
    SELECT (SELECT count(*) FROM members WHERE current_window) AS active,
           (SELECT count(*) FROM members WHERE previous_window) AS cohort,
           (SELECT count(*) FROM members WHERE current_window AND previous_window) AS retained,
           (SELECT count(*) FROM users WHERE created_at>=?4 AND created_at<?5) AS signups,
           (SELECT count(*) FROM ds_generation_events WHERE started_at>=?1/1000 AND started_at<?2/1000) AS generations,
           (SELECT count(*) FROM ds_supplier_calls WHERE started_at>=?1 AND started_at<?2 AND cost_amount IS NULL) AS unpriced,
           coalesce(sum(amount_micros) FILTER(WHERE kind='funding'),0) AS funding,
           coalesce(sum(amount_micros) FILTER(WHERE kind='usage' AND product='ds'),0) AS dsUsage,
           coalesce(sum(amount_micros) FILTER(WHERE kind='usage' AND product='aeris'),0) AS aerisUsage
    FROM ds_wallet_journal WHERE created_at>=?1 AND created_at<?2
  `)
    .bind(stop-width,stop,width,new Date(stop-width).toISOString(),new Date(stop).toISOString()));
  const results = await db.batch<Record<string,number>>([...queries,db.prepare(`
    WITH journal AS (
      SELECT m.owner_id,
        sum((j.amount_micros-j.gift_micros)*CASE j.credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END) paid,
        sum(j.gift_micros*CASE j.credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END) gift
      FROM ds_wallet_journal j JOIN ds_wallet_owners m ON m.user_id=j.user_id GROUP BY m.owner_id
    ), lots AS (
      SELECT owner_id,sum(remaining) total,sum(locked) held,
        sum(CASE WHEN expires_at<=CAST(round(unixepoch('subsec')*1000) AS INTEGER) THEN remaining-locked ELSE 0 END) expired
      FROM ds_wallet_lot_funds GROUP BY owner_id
    )
    SELECT coalesce(sum(paid_micros),0) paid,coalesce(sum(gift_micros),0) gift,
           coalesce(sum(reserved_micros),0) reserved,
           count(*) FILTER(WHERE paid_micros+gift_micros<>available_micros+reserved_micros
             OR min(paid_available_micros,gift_available_micros)<0
             OR b.paid_micros<>coalesce(j.paid,0) OR b.gift_micros+coalesce(l.expired,0)<>coalesce(j.gift,0)
             OR coalesce(l.total,0)<>coalesce(j.gift,0) OR coalesce(l.held,0)<>b.gift_reserved_micros) AS mismatches,
           (SELECT count(*) FROM ds_wallet_holds WHERE state='unknown') AS unknown,
           (SELECT coalesce(sum(maximum_micros),0) FROM ds_wallet_holds WHERE state='unknown') AS unknownAmount,
           (SELECT count(*) FROM ds_abuse_reports WHERE resolved_at IS NULL) AS reports,
           (SELECT coalesce(max(started_at),0)*1000 FROM ds_generation_events) AS lastGeneration
    FROM ds_wallet_split_balances b LEFT JOIN journal j USING(owner_id) LEFT JOIN lots l USING(owner_id)`),
    db.prepare(`SELECT CAST((started_at-?1)/86400 AS INTEGER) AS position,count(DISTINCT user_id) AS active
      FROM ds_generation_events WHERE started_at>=?1 AND started_at<?2 GROUP BY position ORDER BY position`)
      .bind((end-width)/1000,end/1000)]);
  const rows=results.slice(0,4).map(result=>result.results[0]);
  if (rows.some(row=>!row || Object.values(row).some(n=>!Number.isSafeInteger(n)))) throw Error("incomplete");
  return { periods: rows.slice(0,3), snapshot: rows[3], daily:results[4].results };
}
