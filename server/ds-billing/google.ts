import { googleCategory, readStandardTable } from "./google-table";
import { base64Url } from "../auth/tokens";
import { decimal, fail, field, json, list, object, type BillingEnvironment, type BillingLine, type Sample } from "./common";

const oauthUrl = "https://oauth2.googleapis.com/token";

const encoded = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));

async function billingToken(secret: string, now: number, fetcher: typeof fetch) {
  const account = object(JSON.parse(secret));
  const email = field(account.client_email);
  if (!email.endsWith(".gserviceaccount.com") || account.type !== "service_account") return fail("INVALID_SERVICE_ACCOUNT");
  const pem = fieldPem(account.private_key);
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), ch => ch.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const assertion = encoded({ alg: "RS256", typ: "JWT" }) + "." + encoded({
    iss: email, scope: "https://www.googleapis.com/auth/bigquery.readonly", aud: oauthUrl, iat: now, exp: now + 600 });
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(assertion));
  const reply = await json(fetcher, oauthUrl, { method: "POST", body: new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: assertion + "." + base64Url(new Uint8Array(signature)),
  }) });
  return field(reply.access_token, 8192);
}

function fieldPem(value: unknown) {
  if (typeof value !== "string" || value.length > 8192) return fail("INVALID_SERVICE_ACCOUNT");
  const match = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----\s*$/u.exec(value);
  return match?.[1].replace(/\s/gu, "") ?? fail("INVALID_SERVICE_ACCOUNT");
}

// The base amount and each individual credit are emitted in separate rows. UNNESTing both
// together would multiply the original cost when a SKU has more than one credit.
export function billingExportQuery(table: string) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]\.[A-Za-z0-9_]{1,128}\.[A-Za-z0-9_]{1,128}$/u.test(table)) return fail("INVALID_BILLING_TABLE");
  return `WITH scoped AS (
    SELECT project.id AS project,service.id AS service_id,service.description AS service,
      sku.id AS sku_id,sku.description AS sku,invoice.month AS invoice_month,
      DATE(usage_start_time,'UTC') AS day,export_time,cost_type,currency,cost,credits,adjustment_info.id AS adjustment_id
    FROM \`${table}\` WHERE project.id=@project AND usage_start_time>=TIMESTAMP_SECONDS(@start)
      AND usage_start_time<TIMESTAMP_SECONDS(@end)
  ), items AS (
    SELECT scoped.* EXCEPT(cost,credits), 'cost' AS kind,'' AS credit_id,'' AS credit_type,CAST(cost AS NUMERIC) AS amount FROM scoped
    UNION ALL
    SELECT scoped.* EXCEPT(cost,credits), 'credit',COALESCE(c.id,''),COALESCE(c.type,''),CAST(c.amount AS NUMERIC)
      FROM scoped CROSS JOIN UNNEST(credits) c
  )
  SELECT project,service_id,service,sku_id,sku,invoice_month,CAST(day AS STRING),currency,cost_type,
    kind,credit_id,credit_type,IFNULL(adjustment_id,''),CAST(SUM(amount) AS STRING),UNIX_SECONDS(MAX(export_time))
    FROM items GROUP BY project,service_id,service,sku_id,sku,invoice_month,day,currency,cost_type,kind,credit_id,credit_type,adjustment_id`;
}

export function googleLine(cells: unknown, project: string, start: number, end: number) {
  const values = list(cells).map(cell => object(cell).v);
  if (values.length !== 15 || values[0] !== project) return fail("SCOPE_MISMATCH");
  const [, serviceId, service, skuId, sku, invoice, day, currency, costType, kind, creditId, creditType, adjustmentId, amount, watermark] = values;
  const periodStart = Date.parse(field(day) + "T00:00:00Z") / 1000;
  const throughAt = Number(watermark);
  if (!Number.isSafeInteger(periodStart) || periodStart < start || periodStart >= end || !Number.isSafeInteger(throughAt)
    || throughAt <= 0 || !/^[A-Z]{3}$/u.test(field(currency, 3)) || (kind !== "credit" && kind !== "cost")) return fail("INVALID_RESPONSE");
  const name = field(service);
  const category = googleCategory(name);
  const evidence = { project, serviceId: field(serviceId), service: name, skuId: field(skuId), sku: field(sku, 512),
    invoice: field(invoice), costType: field(costType), creditId, creditType, adjustmentId, exportTime: throughAt };
  const line: BillingLine = { periodStart, periodEnd: periodStart + 86400, category,
    metric: kind === "credit" ? "posted_credit" : "posted_cost", quantity: decimal(amount), currency: field(currency, 3),
    unit: "currency", label: [name, evidence.sku, creditType || costType].join(" / "), evidence };
  return { line, throughAt };
}

export async function googleBilling(env: BillingEnvironment, now: number, fetcher: typeof fetch): Promise<Sample> {
  const account = env.DS_GOOGLE_BILLING_SERVICE_ACCOUNT || fail("MISSING_GOOGLE_READER");
  const table = env.DS_GOOGLE_BILLING_TABLE || fail("MISSING_BILLING_EXPORT");
  const project = env.DS_GOOGLE_BILLING_PROJECT || fail("MISSING_GOOGLE_PROJECT");
  const location = env.DS_GOOGLE_BILLING_LOCATION || fail("MISSING_EXPORT_LOCATION");
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(project)) return fail("INVALID_PROJECT");
  const query = billingExportQuery(table);
  const headers = { Authorization: "Bearer " + await billingToken(account, now, fetcher), "Content-Type": "application/json" };
  if (table.split(".")[2].startsWith("gcp_billing_export_v1_")) return readStandardTable(table, project, location, now, headers, fetcher);
  const periodEnd = Math.floor(now / 86400) * 86400, periodStart = periodEnd - 31 * 86400;
  const parameter = (name: string, type: string, value: string | number) =>
    ({ name, parameterType: { type }, parameterValue: { value: String(value) } });
  const base = "https://bigquery.googleapis.com/bigquery/v2/projects/" + project + "/queries";
  let page = await json(fetcher, base, { method: "POST", headers, body: JSON.stringify({
    query, location, useLegacySql: false, parameterMode: "NAMED", maximumBytesBilled: "104857600",
    timeoutMs: 10000, maxResults: 500, requestId: crypto.randomUUID(),
    queryParameters: [parameter("project", "STRING", project), parameter("start", "INT64", periodStart), parameter("end", "INT64", periodEnd)],
  }) });
  const reference = object(page.jobReference);
  if (reference.projectId !== project || reference.location !== location) return fail("SCOPE_MISMATCH");
  const jobUrl = new URL(base + "/" + encodeURIComponent(field(reference.jobId, 1024)));
  jobUrl.searchParams.set("location", location);
  jobUrl.searchParams.set("maxResults", "500");
  jobUrl.searchParams.set("timeoutMs", "10000");
  const lines: BillingLine[] = [];
  let throughAt: number | null = null;
  const cursors = new Set<string>();
  for (let reads = 0; reads < 20; reads++) {
    if (page.jobComplete === true) {
      for (const row of list(page.rows ?? [])) {
        const item = googleLine(object(row).f, project, periodStart, periodEnd);
        lines.push(item.line);
        throughAt = Math.max(throughAt ?? 0, item.throughAt);
      }
      if (!page.pageToken) {
        if (Number(page.totalRows) !== lines.length) return fail("INCOMPLETE_PAGE");
        return { scope: project, periodStart, periodEnd, throughAt, lines };
      }
      const cursor = field(page.pageToken, 2048);
      if (cursors.has(cursor)) return fail("INCOMPLETE_PAGE");
      cursors.add(cursor);
      jobUrl.searchParams.set("pageToken", cursor);
    } else if (page.jobComplete !== false || page.rows) return fail("INVALID_RESPONSE");
    page = await json(fetcher, jobUrl, { headers });
  }
  return fail("INCOMPLETE_PAGE");
}
