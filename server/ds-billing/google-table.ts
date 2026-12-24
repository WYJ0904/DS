import { decimal, fail, field, json, list, object, total, type BillingLine, type Sample } from "./common";

const needed = ["billing_account_id","project","service","sku","invoice","usage_start_time","export_time",
  "currency","cost_type","cost","credits","adjustment_info"];
interface Column { name: string; mode?: string; fields?: Column[] }
const nested = (value: unknown) => value == null ? {} : object(value);

function decode(row: unknown, fields: Column[]): Record<string, unknown> {
  const cells = list(object(row).f);
  if (cells.length !== fields.length) return fail("INVALID_TABLE_ROW");
  return Object.fromEntries(fields.map((column, i) => {
    const value = object(cells[i]).v;
    const unpack = (item: unknown) => item === null || !column.fields ? item : decode(item, column.fields);
    return [column.name, column.mode === "REPEATED" ? list(value ?? []).map(cell => unpack(object(cell).v)) : unpack(value)];
  }));
}

export function googleCategory(service: string) {
  if (["Gemini API", "Generative Language API", "Generative Language"].includes(service)) return "model_api";
  if (["Cloud Build", "Cloud Logging", "Cloud Monitoring", "Compute Engine", "Cloud Storage", "BigQuery", "Artifact Registry"].includes(service)) return "infrastructure";
  return "unclassified";
}

export async function readStandardTable(table: string, project: string, location: string, now: number, headers: HeadersInit,
  fetcher: typeof fetch): Promise<Sample> {
  const pattern = /^([a-z][a-z0-9-]{4,28}[a-z0-9])\.([A-Za-z_][A-Za-z0-9_]{0,127})\.(gcp_billing_export_v1_([0-9A-F]{6}_[0-9A-F]{6}_[0-9A-F]{6}))$/u;
  const match = pattern.exec(table) ?? fail("INVALID_BILLING_TABLE");
  const [, exportProject, dataset, tableId, account] = match;
  const base = "https://bigquery.googleapis.com/bigquery/v2/projects/" + exportProject + "/datasets/" + dataset + "/tables/" + tableId;
  const metaUrl = base + "?fields=etag,numRows,location,type,schema";
  const meta = await json(fetcher, metaUrl, { headers });
  const rowCount = Number(meta.numRows);
  if (!Number.isSafeInteger(rowCount) || rowCount < 0 || meta.location !== location || meta.type !== "TABLE"
    || !meta.etag) return fail("INVALID_BILLING_TABLE");
  const fields = (list(object(meta.schema).fields) as Column[]).filter(f => needed.includes(f.name));
  if (fields.length !== needed.length) return fail("INVALID_TABLE_SCHEMA");
  const periodEnd = Math.floor(now / 86400) * 86400, periodStart = periodEnd - 31 * 86400;
  const groups = new Map<string, BillingLine>();
  const pageUrl = new URL(base + "/data");
  pageUrl.searchParams.set("selectedFields", fields.map(f => f.name).join(","));
  pageUrl.searchParams.set("maxResults", "500");
  pageUrl.searchParams.set("prettyPrint", "false");
  pageUrl.searchParams.set("formatOptions.useInt64Timestamp", "true");
  let read = 0, throughAt: number | null = null;
  const cursors = new Set<string>();
  while (read < rowCount) {
    const reply = await json(fetcher, pageUrl, { headers });
    const rows = list(reply.rows);
    if (!rows.length || Number(reply.totalRows) !== rowCount) return fail("INCOMPLETE_PAGE");
    for (const row of rows) {
      const data = decode(row, fields);
      if (data.billing_account_id !== account.replaceAll("_", "-")) return fail("SCOPE_MISMATCH");
      if (nested(data.project).id !== project) continue;
      const started = Number(data.usage_start_time) / 1e6;
      if (!Number.isFinite(started)) return fail("INVALID_TABLE_ROW");
      if (started < periodStart || started >= periodEnd) continue;
      const exported = Math.floor(Number(data.export_time) / 1e6);
      if (!Number.isSafeInteger(exported) || exported <= 0) return fail("INVALID_TABLE_ROW");
      throughAt = Math.max(throughAt ?? 0, exported);
      const day = Math.floor(started / 86400) * 86400;
      const service = field(nested(data.service).description), sku = field(nested(data.sku).description,512);
      const currency = field(data.currency,3);
      const costType = field(data.cost_type);
      if (!/^[A-Z]{3}$/u.test(currency)) return fail("INVALID_AMOUNT");
      const add = (metric: string, amount: unknown, credit?: Record<string,unknown>) => {
        const evidence = { project, serviceId: field(nested(data.service).id), service, skuId: field(nested(data.sku).id), sku,
          invoice: field(nested(data.invoice).month), costType, creditId: credit?.id ?? null, creditType: credit?.type ?? null,
          adjustmentId: nested(data.adjustment_info).id ?? null };
        const key = JSON.stringify([day, currency, metric, evidence]);
        const existing = groups.get(key);
        const quantity = decimal(amount);
        if (existing) {
          existing.quantity = total([existing.quantity, quantity]);
          existing.evidence.exportTime = Math.max(Number(existing.evidence.exportTime), exported);
        } else {
          groups.set(key, { periodStart: day, periodEnd: day + 86400, category: googleCategory(service), metric, quantity,
            currency, unit: "currency", label: [service, sku, credit?.type ?? costType].join(" / "), evidence: { ...evidence, exportTime: exported } });
        }
      };
      add("posted_cost", data.cost);
      for (const credit of list(data.credits ?? [])) add("posted_credit", object(credit).amount, object(credit));
    }
    read += rows.length;
    if (!reply.pageToken) break;
    const cursor = field(reply.pageToken, 4096);
    if (cursors.has(cursor) || read >= rowCount) return fail("INCOMPLETE_PAGE");
    cursors.add(cursor);
    pageUrl.searchParams.set("pageToken", cursor);
  }
  const end = await json(fetcher, base + "?fields=etag,numRows", { headers });
  if (read !== rowCount || meta.etag !== end.etag || Number(end.numRows) !== rowCount) return fail("EXPORT_CHANGED");
  return { scope: project, periodStart, periodEnd, throughAt, lines: [...groups.values()] };
}
