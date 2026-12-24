import type { ModelProvider } from "../contracts/ds-models";
import { callSaleMatches, calculateCallSale, observeCallSale, prepareCallSale,
  type CallSaleCap, type CallSaleLine, type CallSaleScope, type PreparedCallSale } from "../ds-pricing/usage-sale";
import { rethrowSupplierDispatchError, supplierBudgetCurrency, supplierCostBound } from "./dispatch";

export { SupplierDispatchDenied } from "./dispatch";

export interface SupplierMeter {
  meter: string;
  unit: string;
  units: string;
  includedIn?: string;
  priceVersionId?: string;
}

export interface SupplierCallAdmission {
  select: string;
  bindings: readonly (string | number | null)[];
}

interface SupplierCall {
  id: string;
  accountId: string;
  requestId: string;
  sourceId: string;
  provider: ModelProvider;
  model: string | null;
  activity: string;
  thinking?: string | null;
  funding?: string;
  priceVersionId?: string | null;
  reservationId?: string | null;
  sale?: PreparedCallSale;
  saleCaps?: readonly CallSaleCap[];
  supplierCaps?: readonly CallSaleCap[];
  admission?: SupplierCallAdmission;
  unboundedSupplierMeters?: true;
}

async function supplierCallTables(db: D1Database) {
  const { results } = await db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND name IN ('ds_call_sales','ds_supplier_dispatch_policies')`).all<{ name: string }>();
  return { sales: results.some(row => row.name === "ds_call_sales"),
    policies: results.some(row => row.name === "ds_supplier_dispatch_policies") };
}

export async function beginSupplierCall(db: D1Database, call: SupplierCall, now = Date.now) {
  const quotedAt = now();
  const { sales, policies } = await supplierCallTables(db);
  let sale = call.sale;
  if (sales) {
    sale ??= call.saleCaps?.length
      ? await prepareCallSale(db, call.accountId, call.saleCaps, quotedAt).catch(() => undefined) ?? undefined : undefined;
    if (sale && !callSaleMatches(sale, call, now())) {
      if (call.sale) throw new Error("CALL_SALE_QUOTE_MISMATCH");
      sale = undefined;
    }
    sale ??= await observeCallSale(db, call, quotedAt) ?? undefined;
  } else if (sale) {
    throw new Error("CALL_SALE_QUOTE_UNAVAILABLE");
  }
  const currency = policies ? await supplierBudgetCurrency(db, call.provider) : null;
  const caps = call.supplierCaps ?? call.saleCaps ?? call.sale?.lines.flatMap(line => line.units === null ? []
    : [{ meter: line.reference.meter, units: line.units }]);
  const bound = currency && !call.unboundedSupplierMeters
    ? await supplierCostBound(db, call, caps, currency, quotedAt) : null;
  const startedAt = now();
  const writes: D1PreparedStatement[] = [];
  if (bound && currency && bound.validUntil > startedAt) {
    writes.push(db.prepare(`INSERT INTO ds_supplier_dispatch_cost_bounds(
      call_id,provider,currency,started_at,price_valid_until,reserved_micros,pricing_json) VALUES(?,?,?,?,?,?,?)`)
      .bind(call.id, call.provider, currency, startedAt, bound.validUntil, bound.micros, JSON.stringify(bound.prices)));
  }
  const values = "?,?,?,?,?,?,?,?,?,?,'dispatched','pending',?,?";
  const admission = call.admission;
  const insert = "INSERT INTO ds_supplier_calls "
    + "(id,account_id,request_id,source_id,provider,model,activity,thinking,funding,"
    + " started_at,status,evidence_state,price_version_id,reservation_id)";
  const dispatch = db.prepare(admission ? "WITH admitted AS (" + admission.select + ") " + insert
    + " SELECT " + values + " FROM admitted" : insert + " VALUES (" + values + ")")
    .bind(...(admission?.bindings ?? []), call.id, call.accountId, call.requestId, call.sourceId, call.provider, call.model, call.activity,
      call.thinking ?? null, call.funding ?? "unbilled", startedAt, call.priceVersionId ?? null,
      call.reservationId ?? null);
  const dispatchIndex = writes.length;
  writes.push(dispatch);
  if (sales) {
    writes.push(db.prepare(`INSERT INTO ds_call_sales
      (call_id,quoted_at,valid_until,lines_json,estimated_json,maximum_json,state)
      SELECT ?1,?2,?3,?4,?5,?6,'pending' WHERE EXISTS (SELECT 1 FROM ds_supplier_calls WHERE id=?1)`)
      .bind(call.id, sale?.quotedAt ?? quotedAt, sale?.validUntil ?? null, JSON.stringify(sale?.lines ?? []),
        sale?.estimated ? JSON.stringify(sale.estimated) : null, sale?.maximum ? JSON.stringify(sale.maximum) : null));
  }
  if (admission && dispatchIndex !== 0) {
    writes.push(db.prepare(`DELETE FROM ds_supplier_dispatch_cost_bounds WHERE call_id=?1
      AND NOT EXISTS(SELECT 1 FROM ds_supplier_calls WHERE id=?1)`).bind(call.id));
  }
  try {
    return (await db.batch(writes))[dispatchIndex].meta.changes === 1;
  } catch (error) {
    rethrowSupplierDispatchError(error, call);
  }
}

export interface SupplierCallResult {
  status: "completed" | "failed" | "canceled";
  /** The server has proof that the outbound request never started. */
  notDispatched?: true;
  rawUsage?: unknown;
  tokens?: number | null;
  meters?: readonly SupplierMeter[];
  /** Weighted original text sent for a completed DeepSeek TTS sale. */
  submittedTtsCharacters?: number;
  requestId?: string | null;
  actualModel?: string | null;
  supplierCost?: {amount: string; currency: string};
  settlementId?: string | null;
  incomplete?: boolean;
  terminalUsage?: boolean;
  standardTier?: boolean;
  serviceTier?: string | null;
}

const openAiServiceTiers = new Set(["auto", "default", "standard", "flex", "scale", "priority", "fast", "ultrafast"]);
export const openAiResponseServiceTier = (value: unknown) =>
  typeof value === "string" && openAiServiceTiers.has(value) ? value : null;

export const supplierIdentifier = (value: unknown, secrets: readonly string[] = []) =>
  typeof value === "string" && /^[\w./:-]{1,256}$/u.test(value)
    && !/^(?:sk-|AIza|gh[pousr]_)/u.test(value)
    && !secrets.some(secret => secret && value.includes(secret)) ? value : null;

export async function finishSupplierCall(db: D1Database, id: string, result: SupplierCallResult) {
  const terminal = result.status === "completed" || result.terminalUsage === true;
  const measured = result.meters?.length && !result.incomplete && terminal;
  const serviceTier = openAiResponseServiceTier(result.serviceTier);
  const ttsSale = result.status === "completed" && !result.incomplete ? result.submittedTtsCharacters : undefined;
  const rawUsage = serviceTier === null && result.terminalUsage !== true && ttsSale === undefined ? result.rawUsage : {
    ...(result.rawUsage && typeof result.rawUsage === "object" && !Array.isArray(result.rawUsage) ? result.rawUsage : {}),
    ...(ttsSale === undefined ? {} : { submitted_characters: ttsSale, customer_sale_basis: "submitted_tts_v1" }),
    ...(serviceTier === null && result.terminalUsage !== true ? {} : { response_evidence: {
      ...(serviceTier === null ? {} : { service_tier: serviceTier }),
      ...(result.terminalUsage === true ? { terminal_usage: true } : {}),
    } }),
  };
  const finish = db.prepare(`UPDATE ds_supplier_calls SET finished_at=?,status=?,evidence_state=?,supplier_request_id=?,
    raw_usage_json=?,meters_json=?,actual_model=?,cost_amount=?,currency=?,settlement_id=?,token_total=?
    WHERE id=? AND status='dispatched'`).bind(Date.now(), result.status, measured ? "measured" : "reconciliation_required",
    supplierIdentifier(result.requestId), rawUsage == null ? null : JSON.stringify(rawUsage),
    result.meters?.length ? JSON.stringify(result.meters) : null, supplierIdentifier(result.actualModel),
    result.supplierCost?.amount ?? null, result.supplierCost?.currency ?? null, result.settlementId ?? null, result.tokens ?? null, id);
  const { sales, policies } = await supplierCallTables(db);
  const release = policies && result.notDispatched === true ? [db.prepare(`DELETE FROM ds_supplier_dispatch_cost_bounds
    WHERE call_id=? AND EXISTS(SELECT 1 FROM ds_supplier_calls WHERE id=? AND status='dispatched')`).bind(id, id)] : [];
  if (!sales) {
    await db.batch([...release, finish]);
    return;
  }
  const row = await db.prepare(`SELECT c.account_id AS accountId,c.provider,c.model,c.activity,s.quoted_at AS quotedAt,s.lines_json AS lines
    FROM ds_supplier_calls c JOIN ds_call_sales s ON s.call_id=c.id WHERE c.id=? AND c.status='dispatched' AND s.state='pending'`)
    .bind(id).first<CallSaleScope & { quotedAt: number; lines: string }>();
  if (!row) {
    // A dispatch that predates the migration can still close without acquiring a retrospective quote.
    await db.batch([...release, finish]);
    return;
  }
  const sale = await calculateCallSale(db, row, result, JSON.parse(row.lines) as CallSaleLine[], row.quotedAt);
  // A competing completion either wins both evidence writes, or changes neither.
  await db.batch([...release, db.prepare(`UPDATE ds_call_sales SET state=?,reason=?,calculated_json=?,measured_lines_json=?
    WHERE call_id=? AND state='pending' AND EXISTS(SELECT 1 FROM ds_supplier_calls WHERE id=? AND status='dispatched')`)
    .bind(sale.state, sale.reason, sale.amount ? JSON.stringify(sale.amount) : null,
      sale.lines ? JSON.stringify(sale.lines) : null, id, id), finish]);
}
