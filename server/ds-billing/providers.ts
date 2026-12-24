import { digest } from "../auth/tokens";
import { openAiOrganizationId, openAiProjectId } from "../ds-models/openai-budget-scope";
import { balanceEndpoint, balanceFields } from "./deepseek-balance";
import { decimal, fail, field, json, list, object, type BillingEnvironment, type BillingLine, type Sample } from "./common";
import { openAiBillingFeeds, openAiBillingReader, type OpenAiBillingFeed } from "./openai-request";

export async function deepSeekBalance(env: BillingEnvironment, now: number, fetcher: typeof fetch): Promise<Sample> {
  const key = env.DS_DEEPSEEK_BALANCE_KEY || fail("MISSING_BALANCE_KEY");
  const payload = await json(fetcher, balanceEndpoint, { headers: { Authorization: "Bearer " + key } });
  const seen = new Set<string>();
  const lines: BillingLine[] = [];
  if (typeof payload.is_available !== "boolean") return fail("INVALID_RESPONSE");
  for (const item of list(payload.balance_infos)) {
    const source = object(item);
    const row = balanceFields(source);
    if (!row || seen.has(row.currency)) return fail("INVALID_BALANCE");
    seen.add(row.currency);
    for (const metric of ["total_balance", "granted_balance", "topped_up_balance"]) {
      lines.push({ periodStart: now, periodEnd: now, category: "balance", metric, quantity: decimal(source[metric]),
        unit: "currency", currency: row.currency, label: metric,
        evidence: { currency: row.currency, [metric]: source[metric], is_available: payload.is_available } });
    }
  }
  if (!lines.length) return fail("INVALID_BALANCE");
  return { scope: "balance-key:" + (await digest(key)).slice(0, 16), periodStart: now, periodEnd: now, throughAt: now, lines };
}

const openAiBase = "https://api.openai.com/v1/organization/";

async function feedLines(feed: OpenAiBillingFeed, project: string, periodStart: number, periodEnd: number,
  read: ReturnType<typeof openAiBillingReader>) {
  const cost = feed === "costs";
  const url = new URL(openAiBase + feed);
  for (const [key, value] of Object.entries({ start_time: periodStart, end_time: periodEnd, bucket_width: "1d", limit: 31 })) {
    url.searchParams.set(key, String(value));
  }
  url.searchParams.set("project_ids", project);
  for (const group of ["project_id", cost ? "line_item" : "model"]) url.searchParams.append("group_by", group);
  const cursors = new Set<string>();
  const buckets = new Set<number>();
  const lines: BillingLine[] = [];
  for (;;) {
    const page = await read(feed, url);
    if (page.object !== "page" || typeof page.has_more !== "boolean") return fail("INVALID_PAGE");
    for (const raw of list(page.data)) {
      const bucket = object(raw);
      const start = Number(bucket.start_time), end = Number(bucket.end_time);
      if (bucket.object !== "bucket" || !Number.isSafeInteger(start) || end !== start + 86400
        || start < periodStart || end > periodEnd || buckets.has(start)) return fail("INVALID_BUCKET");
      buckets.add(start);
      for (const rawResult of list(bucket.results)) {
        const result = object(rawResult);
        if (result.project_id !== project || result.object !== "organization." + feed.replace("/", ".") + ".result") {
          return fail("SCOPE_MISMATCH");
        }
        const label = field((cost ? result.line_item : result.model) ?? "unallocated");
        if (cost) {
          const amount = object(result.amount);
          const currency = field(amount.currency, 3).toUpperCase();
          if (!/^[A-Z]{3}$/u.test(currency)) return fail("INVALID_AMOUNT");
          lines.push({ periodStart: start, periodEnd: end, category: "project_cost", metric: "posted_amount",
            currency, unit: "currency", quantity: decimal(amount.value), label, evidence: {
              object: result.object, project_id: project, line_item: result.line_item, amount,
              quantity: result.quantity ?? null, quantity_unit: result.quantity_unit ?? null } });
        } else {
          const metrics = Object.entries(result).filter(([key]) => key === "num_model_requests" || key === "seconds"
            || key === "characters" || /^[a-z][a-z_]*tokens$/u.test(key));
          if (!metrics.some(([k]) => k === "num_model_requests")) return fail("INVALID_USAGE");
          for (const [metric, quantity] of metrics) {
            if (quantity === null) continue;
            if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 0) return fail("INVALID_USAGE");
            const unit = metric === "num_model_requests" ? "requests" : metric.endsWith("tokens") ? "tokens" : metric;
            lines.push({ periodStart: start, periodEnd: end, category: "project_usage", metric, quantity: String(quantity),
              currency: null, unit, label, evidence: { object: result.object, project_id: project, model: result.model, [metric]: quantity } });
          }
        }
      }
    }
    if (!page.has_more) {
      if (page.next_page != null) return fail("INVALID_PAGE");
      break;
    }
    const cursor = field(page.next_page, 1024);
    if (cursors.has(cursor) || cursors.size >= 15) return fail("INCOMPLETE_PAGE");
    cursors.add(cursor);
    url.searchParams.set("page", cursor);
  }
  return lines;
}

export async function openAiBilling(env: BillingEnvironment, now: number, fetcher: typeof fetch): Promise<Sample> {
  const key = env.DS_OPENAI_ADMIN_KEY || fail("MISSING_ADMIN_KEY");
  const budget = await env.DB.prepare("SELECT organization_id,project_id FROM ds_openai_budget_periods WHERE enabled=1")
    .first<{ organization_id: string; project_id: string }>();
  const org = env.DS_OPENAI_ORGANIZATION_ID ?? budget?.organization_id;
  const project = env.DS_OPENAI_PROJECT_ID ?? budget?.project_id;
  if (!openAiOrganizationId(org) || !openAiProjectId(project)) return fail("MISSING_OPENAI_SCOPE");
  if (budget && (budget.organization_id !== org || budget.project_id !== project)) return fail("BUDGET_SCOPE_MISMATCH");
  const headers = { Authorization: "Bearer " + key, "OpenAI-Organization": org };
  const read = openAiBillingReader(fetcher, headers);
  const meta = await read("project", openAiBase + "projects/" + project);
  if (meta.id !== project || meta.object !== "organization.project") return fail("SCOPE_MISMATCH");
  // Request whole UTC days and rescan late postings on each refresh.
  const periodEnd = Math.floor(now / 86400) * 86400, periodStart = periodEnd - 31 * 86400;
  const lines: BillingLine[] = [];
  // Serialize organization requests to avoid burst traffic at the scheduled sync.
  for (const feed of openAiBillingFeeds) {
    lines.push(...await feedLines(feed, project, periodStart, periodEnd, read));
  }
  return { scope: org + "/" + project, periodStart, periodEnd, throughAt: null, lines };
}
