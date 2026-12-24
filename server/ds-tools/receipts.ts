import { activeDsActor } from "../auth/store";
import { readMonthlyFreeUsage } from "../ds-chat/account-usage";
import type { ChatQuotaEnvironment } from "../ds-chat/quota";
import { unixTime } from "../auth/tokens";
import type { DsUsageActivity as Activity, DsUsageBillingState as BillingState, DsUsageMeter, DsUsageMeterName as Meter,
  DsUsageReceipt, DsUsageReceiptPage } from "../contracts/ds-usage";
import type { EligibilityActor } from "../ds-eligibility/store";
import { requireHistoryActor } from "../ds-history/auth";
import { qualifiedUsageScope } from "../ds-intelligent-memory/unbilled-runtime";
import { GenerationError } from "../ds-chat/providers";
import { sponsoredGenerationHoldsReady } from "./stock-fence";
import { walletSchemaReady } from "../ds-wallet/store";
import { walletReadAllowed } from "../ds-wallet/eligibility";
import { apiJson, bodyIsEmpty, methodNotAllowed } from "../http";
import { projectCallSale, type CallSaleViewRow } from "../ds-pricing/sale-view";

export type { DsUsageMeter, DsUsageReceipt, DsUsageReceiptPage } from "../contracts/ds-usage";

interface ReceiptRow {
  id: string;
  activity: Activity;
  createdAt: number;
  provider: DsUsageReceipt["provider"];
  model: string | null;
  state: string;
  adminSupplier: number;
  platformSponsored: number;
  usageJson: string | null;
  chargedMicros: string | null;
  holdState: string | null;
  settlementBasis: string | null;
}

interface ReceiptCursor { createdAt: number; activity: Activity; id: string }

const limit = 25;
const activityNames = new Set<Activity>(["chat", "search", "read", "ocr", "vision", "parse", "video_frames", "video_asr",
  "video_captions", "voice_asr", "voice_tts", "memory", "compression", "role_draft", "history_inheritance"]);
const idPattern = /^[A-Za-z0-9._:/-]{1,128}$/u;
const receiptId = /^[A-Za-z0-9._:/-]{1,256}$/u;
const unitPattern = /^(0|[1-9][0-9]{0,19})$/u;
const meterUnits = new Map<Meter, DsUsageMeter["unit"]>([
  ["input", "token"], ["cached_input", "token"], ["cache_write", "token"], ["uncached_input", "token"],
  ["output", "token"], ["reasoning", "token"], ["pages", "page"], ["successful_requests", "request"], ["audio_duration", "second"],
  ["characters", "character"],
]);

function decodeCursor(raw: string): ReceiptCursor | null {
  if (!/^[A-Za-z0-9_-]{1,512}$/u.test(raw)) return null;
  try {
    const data: unknown = JSON.parse(atob(raw.replaceAll("-", "+").replaceAll("_", "/")));
    if (!Array.isArray(data) || data.length !== 3) return null;
    const [createdAt, activity, id] = data;
    return Number.isSafeInteger(createdAt) && createdAt >= 0 && activityNames.has(activity) && typeof id === "string" && receiptId.test(id)
      ? { createdAt, activity, id } : null;
  } catch {
    return null;
  }
}

function encodeCursor({ createdAt, activity, id }: ReceiptCursor) {
  return btoa(JSON.stringify([createdAt, activity, id])).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function safeMeter(meter: unknown, quantity: unknown, unit?: unknown): DsUsageMeter[] {
  if (typeof meter !== "string") return [];
  const expected = meterUnits.get(meter as Meter);
  if (!expected || (unit !== undefined && unit !== expected)) return [];
  const units = typeof quantity === "number" && Number.isSafeInteger(quantity) && quantity >= 0 ? String(quantity) : quantity;
  return typeof units === "string" && unitPattern.test(units) ? [{ meter: meter as Meter, unit: expected, units }] : [];
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function postingAmount(micros: string | null): DsUsageReceipt["billing"]["chargedAmount"] {
  return micros !== null && unitPattern.test(micros)
    ? { currency: { code: "CNY", minorUnitExponent: 2 }, minorUnits: { numerator: micros, denominator: "10000" } } : null;
}

function project(row: ReceiptRow): DsUsageReceipt {
  const usage = fields(JSON.parse(row.usageJson ?? "null"));
  const meters = row.activity === "chat"
    ? ["input", "cached_input", "cache_write", "output", "reasoning"].flatMap(meter => safeMeter(meter, usage?.[meter]))
    : Array.isArray(usage.meters) ? usage.meters.flatMap((item: unknown) => {
      const entry = fields(item);
      const meter = fields(entry.meter);
      return safeMeter(meter.meter, entry.units, meter.unit);
    }) : [];
  let state: BillingState = "payment_disabled";
  const chargedAmount = row.platformSponsored === 1 ? null : postingAmount(row.chargedMicros);
  if (row.platformSponsored === 1) {
    state = row.state === "released" || row.state === "denied" ? "no_charge" : "platform_sponsored";
  } else if (chargedAmount) {
    state = row.settlementBasis === "customer_waiver" ? "customer_waiver" : "wallet_settled";
  } else if (row.holdState) {
    state = row.holdState === "released" ? "no_charge" : "unconfirmed";
  } else if (row.activity !== "chat") {
    if (row.state === "settled") state = row.adminSupplier === 1 ? "production_usage_recorded" : "synthetic_settlement";
    else if (row.state === "released" || row.state === "denied") state = "no_charge";
    else if (row.state !== "legacy_charge") state = "unconfirmed";
  } else if (row.adminSupplier === 1 && meters.length) {
    state = "production_usage_recorded";
  } else if (!meters.length && ["unknown", "failed", "timed_out", "canceled"].includes(row.state)) {
    state = "unconfirmed";
  }
  const status = ["started", "reserving", "reserved", "dispatched", "settlement_pending", "release_pending"].includes(row.state) ? "pending"
    : ["settled", "released", "completed", "legacy_charge"].includes(row.state) ? "completed"
    : row.state === "canceled" ? "canceled" : ["failed", "denied", "timed_out"].includes(row.state) ? "failed" : "unconfirmed";
  return { id: row.id, activity: row.activity, createdAt: row.createdAt, provider: row.provider,
    model: row.model && idPattern.test(row.model) ? row.model : null,
    status, meters, billing: { state, chargedAmount } };
}

/** The owner and active session are checked inside the same query as both activity sources. */
export async function readUsageReceipts(db: D1Database, actor: EligibilityActor, cursor?: string): Promise<DsUsageReceiptPage> {
  const after = cursor === undefined ? null : decodeCursor(cursor);
  if (cursor !== undefined && !after) throw new GenerationError("INVALID_CURSOR", 400);
  const [wallet, sponsored, unbilled, linkedWallet] = await Promise.all([walletSchemaReady(db), sponsoredGenerationHoldsReady(db),
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_unbilled_usage'").first(),
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_wallet_call_settlements'").first()]);
  const legacyHold = `(SELECT old.id FROM ds_wallet_holds old WHERE old.user_id=?3 AND old.usage_event_id=receipts.id
    AND old.activity=CASE receipts.activity WHEN 'chat' THEN 'chat' ELSE 'tool' END)`;
  const holdId = linkedWallet ? `coalesce((
    SELECT b.hold_id FROM ds_supplier_calls c JOIN ds_wallet_bound_calls b ON b.call_id=c.id
    WHERE c.account_id=?3 AND c.source_id=receipts.id AND c.activity=receipts.activity
      AND c.id=CASE receipts.activity WHEN 'chat' THEN 'generation:'||receipts.id||':1' ELSE 'tool_'||receipts.id END
  ),${legacyHold})` : legacyHold;
  const { results } = await db.prepare(`WITH receipts AS (
      SELECT e.id,'chat' AS activity,e.started_at*1000 AS createdAt,e.provider,e.external_model_id AS model,e.outcome AS state,
        CASE WHEN json_extract(e.thinking_config_json,'$.adminSupplierSelfTest')=1 THEN 1 ELSE 0 END AS adminSupplier,
        ${sponsored ? "CASE WHEN coalesce(json_extract(e.thinking_config_json,'$.walletPaid'),0)<>1"
          + " AND EXISTS (SELECT 1 FROM ds_sponsored_generation_holds sg WHERE sg.request_id=e.id"
          + " AND sg.account_id=e.user_id AND e.provider='deepseek') THEN 1 ELSE 0 END" : "0"} AS platformSponsored,
        json_object('input',e.input_tokens,'cached_input',e.cached_input_tokens,'cache_write',r.cache_write_tokens,
                    'output',e.output_tokens,'reasoning',e.thinking_tokens) AS usageJson
      FROM ds_generation_events e
      LEFT JOIN ds_openai_usage_reservations r ON r.request_id=e.id AND r.user_id=e.user_id AND r.state='settled'
      WHERE e.user_id=?3 AND e.purpose='chat'
      UNION ALL
      SELECT t.id,coalesce(t.activity,t.operation),t.created_at,'deepseek',NULL,t.state,
        CASE WHEN json_extract(t.quote_json,'$.fundingMode')='admin_supplier' THEN 1 ELSE 0 END,
        CASE WHEN json_extract(t.quote_json,'$.fundingMode')='platform_sponsored' THEN 1 ELSE 0 END,t.measured_json
      FROM ds_tool_charge_events t WHERE t.account_id=?3
      ${unbilled ? `UNION ALL
      SELECT u.id,u.activity,u.created_at,u.provider,u.model,u.state,1,0,u.usage_json
      FROM ds_unbilled_usage u WHERE u.account_id=?3` : ""}
      UNION ALL
      SELECT w.request_id||':standalone',CASE w.endpoint WHEN 'fetch' THEN 'read' ELSE 'search' END,
        w.reserved_at*1000,'deepseek',NULL,
        CASE w.state WHEN 'charged' THEN 'legacy_charge' WHEN 'no_charge' THEN 'released' ELSE w.state END,0,0,
        CASE WHEN w.state IN ('charged','no_charge') THEN json_object('meters',json_array(json_object(
          'meter',json_object('meter','successful_requests','unit','request'),'units',CASE w.state WHEN 'charged' THEN 1 ELSE 0 END))) END
      FROM ds_web_standalone_calls w JOIN ds_generation_events e ON e.id=w.request_id AND e.user_id=?3
      WHERE w.user_id=?3 AND e.purpose='chat'
    ) SELECT receipts.*, ${wallet ? "cast(p.amount_micros AS TEXT) AS chargedMicros,h.state AS holdState"
      : "NULL AS chargedMicros,NULL AS holdState"},
      ${linkedWallet && wallet ? "json_extract(cs.evidence_json,'$.basis')" : "NULL"} AS settlementBasis
      FROM receipts ${wallet ? `LEFT JOIN ds_wallet_holds h ON h.id=${holdId} AND h.user_id=?3 AND ${walletReadAllowed}
        LEFT JOIN ds_wallet_postings p ON p.kind='usage' AND p.hold_id=h.id AND p.user_id=h.user_id
        ${linkedWallet ? "LEFT JOIN ds_wallet_call_settlements cs ON cs.posting_id=p.id AND cs.hold_id=h.id" : ""}` : ""}
      WHERE ${activeDsActor}
      AND (?4 IS NULL OR (receipts.createdAt,receipts.activity,receipts.id)<(?4,?5,?6))
    ORDER BY receipts.createdAt DESC,receipts.activity DESC,receipts.id DESC LIMIT ?7`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, after?.createdAt ?? null, after?.activity ?? null, after?.id ?? null, limit + 1).all<ReceiptRow>();
  const page = results.slice(0, limit);
  return { records: page.map(project), nextCursor: results.length > limit ? encodeCursor(page[page.length - 1]) : null };
}

interface CallRow extends CallSaleViewRow {
  id: string; activity: Activity; createdAt: number; provider: DsUsageReceipt["provider"]; model: string | null;
  status: "dispatched" | "completed" | "canceled" | "failed" | "unknown"; meters: string | null; funded: number;
  chargedMicros: string | null; holdState: string | null; settlementBasis: string | null;
}

export async function readCallReceipts(db: D1Database, actor: EligibilityActor, cursor?: string): Promise<DsUsageReceiptPage> {
  const after = cursor === undefined ? null : decodeCursor(cursor);
  if (cursor !== undefined && !after) throw new GenerationError("INVALID_CURSOR", 400);
  const linkedWallet = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_wallet_call_settlements'").first();
  const { results } = await db.prepare(`WITH calls AS (
    SELECT c.id,c.started_at AS createdAt,c.provider,coalesce(c.actual_model,c.model) AS model,
      CASE WHEN c.activity='compress' THEN 'compression'
           WHEN c.activity IN ('interpret','extract','summarize','resolve_conflict','embedding','rerank','merge') THEN 'memory'
           ELSE c.activity END AS activity,c.status,c.meters_json AS meters,
      c.funding IN ('free','unbilled','platform_sponsored','admin_supplier','synthetic') AS funded,
      ${linkedWallet ? "CAST(p.amount_micros AS TEXT) AS chargedMicros,h.state AS holdState,"
        + "json_extract(cs.evidence_json,'$.basis') AS settlementBasis" : "NULL AS chargedMicros,NULL AS holdState,NULL AS settlementBasis"},
      s.state,s.estimated_json AS estimated,s.maximum_json AS maximum,s.calculated_json AS calculated,
      s.lines_json AS locks,s.measured_lines_json AS measured FROM ds_supplier_calls c
      JOIN ds_call_sales s ON s.call_id=c.id
      ${linkedWallet ? `LEFT JOIN (SELECT 1 AS allowed WHERE ${walletReadAllowed}) wallet_access ON TRUE
        LEFT JOIN ds_wallet_call_settlements cs ON wallet_access.allowed=1 AND cs.call_id=c.id
        LEFT JOIN ds_wallet_postings p ON p.id=cs.posting_id AND p.hold_id=cs.hold_id AND p.user_id=c.account_id AND p.kind='usage'
        LEFT JOIN ds_wallet_bound_calls b ON wallet_access.allowed=1 AND b.call_id=c.id AND b.account_id=c.account_id
        LEFT JOIN ds_wallet_holds h ON h.id=b.hold_id AND h.state='released'` : ""}
      WHERE c.account_id=?3 AND ${activeDsActor})
    SELECT * FROM calls WHERE activity IN (SELECT value FROM json_each(?7))
      AND (?4 IS NULL OR (createdAt,activity,id)<(?4,?5,?6))
    ORDER BY createdAt DESC,activity DESC,id DESC LIMIT ?8`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, after?.createdAt ?? null, after?.activity ?? null, after?.id ?? null,
      JSON.stringify([...activityNames]), limit + 1).all<CallRow>();
  const page = results.slice(0, limit);
  const records = page.map((row): DsUsageReceipt => {
    const meters = JSON.parse(row.meters ?? "[]") as { meter: string; units: string; unit: string }[];
    const chargedAmount = postingAmount(row.chargedMicros);
    return { id: row.id, activity: row.activity, provider: row.provider, model: row.model, createdAt: row.createdAt,
      status: row.status === "dispatched" ? "pending" : row.status === "unknown" ? "unconfirmed" : row.status,
      meters: meters.flatMap(meter => safeMeter(meter.meter, meter.units, meter.unit)),
      billing: { state: row.settlementBasis === "customer_waiver" ? "customer_waiver" : chargedAmount ? "wallet_settled"
        : row.funded || row.holdState === "released" ? "no_charge" : "unconfirmed", chargedAmount },
      sale: projectCallSale(row) };
  });
  return { records, nextCursor: results.length > limit ? encodeCursor(page[page.length - 1]) : null };
}

export async function usageReceiptsRoute(request: Request, env: Parameters<typeof requireHistoryActor>[1] & ChatQuotaEnvironment) {
  if (request.method !== "GET") return methodNotAllowed("GET");
  const query = new URL(request.url).searchParams;
  const cursors = query.getAll("cursor");
  const views = query.getAll("view");
  if (cursors.length > 1 || views.length > 1 || (views.length && views[0] !== "calls")
    || [...query.keys()].some(key => key !== "cursor" && key !== "view") || !await bodyIsEmpty(request)) {
    return apiJson({ error: "INVALID_REQUEST" }, 400);
  }
  try {
    const { db, actor } = await requireHistoryActor(request, env);
    const [receipts, scope] = await Promise.all([
      views[0] === "calls" ? readCallReceipts(db, actor, cursors[0]) : readUsageReceipts(db, actor, cursors[0]),
      env.DS_PLATFORM_USAGE_ONLY === "true" && cursors.length === 0
        ? qualifiedUsageScope(request, env, db, actor).catch(() => null) : null,
    ]);
    return apiJson({ ...receipts, ...(scope ? { freeQuota: await readMonthlyFreeUsage(db, scope) } : {}) });
  } catch (error) {
    if (error instanceof GenerationError) return apiJson({ error: error.code }, error.status);
    return apiJson({ error: "USAGE_RECEIPTS_UNAVAILABLE" }, 503);
  }
}
