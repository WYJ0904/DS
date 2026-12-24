import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { projectMigrations } from "./local.mjs";
import { migrationNames } from "./migrations.mjs";

const bundle = await build({ stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
  contents: 'export * from "./server/ds-business/finance";' }, format: "esm", platform: "node", bundle: true, write: false });
const { readBusinessFinance } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));

const day = 86_400;
const monthStart = Date.parse("2026-12-01T00:00:00Z") / 1_000;
const now = monthStart + day * 4;
const range = { start: (monthStart - 8 * 3_600) * 1_000, end: (monthStart + 3 * day - 8 * 3_600) * 1_000 };
const openAiScope = "org-fixture/proj_fixture";
const googleScope = "fixture-project";
const sourceNames = { deepseek: "DeepSeek /user/balance", openai: "OpenAI Projects / Usage / Costs", gemini: "Google Cloud Billing Export / BigQuery" };

function sync(db, { id, provider, scope, status = "posted", started = now - 500,
  start = monthStart - day, end = monthStart + 3 * day, through = null, comparison = null }) {
  return db.prepare(`INSERT INTO ds_billing_syncs(id, provider, source, scope, trigger, started_at, finished_at,
    period_start, period_end, through_at, status, comparison_json) VALUES(?,?,?,?,'scheduled',?,?,?,?,?,?,?)`)
    .bind(id, provider, sourceNames[provider], scope, started, started + 100, start, end, through, status, comparison && JSON.stringify(comparison));
}

function line(db, { id, no, start = monthStart, end = start + day, category, metric, amount, label = "fixture", currency = "USD", evidence = {} }) {
  return db.prepare(`INSERT INTO ds_billing_lines(sync_id,line_no,period_start,period_end,category,metric,quantity,unit,currency,label,evidence_json)
    VALUES(?,?,?,?,?,?,?,'currency',?,?,?)`).bind(id, no, start, end, category, metric, amount, currency, label, JSON.stringify(evidence));
}

function budget(db, id, start, end, verified, grant, usage, enabled) {
  return db.prepare(`INSERT INTO ds_openai_budget_periods(id,organization_id,project_id,starts_at,ends_at,granted_micros,
    confirmed_upstream_usage_micros,balance_verified_at,monthly_budget_micros,daily_budget_micros,request_limit_micros,enabled)
    VALUES(?,'org-fixture','proj_fixture',?,?,?,?,?,40000000,5000000,200000,?)`)
    .bind(id, start, end, grant, usage, verified, enabled);
}

async function isolatedDatabase(t) {
  const runtime = new Miniflare(convertV4MiniflareOptions({ compatibilityDate: "2026-11-18",
    modules: true, script: "export default {}", d1Databases: { DB: randomUUID() } }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  for (const name of await migrationNames(projectMigrations)) {
    const migration = await readFile(join(projectMigrations, name), "utf8");
    await db.batch(unstable_splitSqlQuery(migration).map(statement => db.prepare(statement)));
  }
  return db;
}

test("business finance selects one posted UTC snapshot per scope and keeps supplier amounts and receipts exact", async t => {
  const db = await isolatedDatabase(t);
  {
    const g = (no, category, metric, amount, evidence = {}) => line(db, { id: "google-posted", no, category, metric, amount,
      evidence: { project: googleScope, exportTime: now - 1_000, invoice: "202612", costType: "regular", ...evidence } });
    const o = (id, no, start, amount, currency = "USD") => line(db, { id, no, start, category: "project_cost", metric: "posted_amount",
      amount, currency, evidence: { project_id: "proj_fixture", amount: { currency, value: amount, private_field: "supplier-secret-fixture" },
        unlisted: "supplier-secret-fixture" } });
    const snapshot = { provider: "openai", scope: openAiScope, periodStart: monthStart, periodEnd: monthStart + day,
      currency: "USD", officialAmount: "0.000000999", localAmount: "0.000001", difference: "-0.000000001", status: "aggregate_difference" };
    await db.batch([
      sync(db, { id: "old-openai", provider: "openai", scope: openAiScope, started: now - 800 }),
      o("old-openai", 0, monthStart, "99"), o("old-openai", 1, monthStart + day, "15"),
      sync(db, { id: "openai-posted", provider: "openai", scope: openAiScope, comparison: [snapshot] }),
      o("openai-posted", 0, monthStart, "0.000001"), o("openai-posted", 1, monthStart, "-0.000000001"),
      o("openai-posted", 2, monthStart - day, "97"), o("openai-posted", 3, monthStart + 2 * day, "98"),
      o("openai-posted", 4, monthStart, "2", "EUR"),
      sync(db, { id: "openai-failed", provider: "openai", scope: null, status: "failed", started: now - 300 }),
      sync(db, { id: "openai-other", provider: "openai", scope: "other-project", started: now - 600 }),
      o("openai-other", 0, monthStart, "3"),
      sync(db, { id: "google-posted", provider: "gemini", scope: googleScope, through: now - 1_000 }),
      g(0, "model_api", "posted_cost", "2"), g(1, "model_api", "posted_cost", "0.000000000000000001"),
      g(2, "model_api", "posted_credit", "-0.2", { creditType: "PROMOTION" }),
      g(3, "infrastructure", "posted_cost", "1"), g(4, "model_api", "posted_cost", "-0.4", { adjustmentId: "correction" }),
      g(5, "model_api", "posted_cost", "0.1", { costType: "tax" }),
      g(6, "infrastructure", "posted_cost", "0.01", { costType: "rounding_error" }),
      g(7, "unclassified", "posted_cost", "0.4"),
      sync(db, { id: "deepseek-posted", provider: "deepseek", scope: "balance-key:synthetic-private", start: now - 700, end: now - 700 }),
      ...["total_balance", "granted_balance", "topped_up_balance"].map((metric, no) => line(db, {
        id: "deepseek-posted", no, start: now - 700, end: now - 700, category: "balance", metric,
        currency: "CNY", amount: ["3.5", "2", "1.5"][no], evidence: { currency: "CNY", is_available: false },
      })),
      budget(db, "september-closed", monthStart - 61 * day, monthStart - 31 * day, monthStart - 32 * day, 61_000_000, 10_000_000, 0),
      budget(db, "december-verified", monthStart, monthStart + 31 * day, now - 1, 70_000_000, 10_000_001, 1),
      budget(db, "january-unverified", monthStart + 31 * day, monthStart + 62 * day, null, 70_000_000, 0, 0),
    ]);
    const businessDay = monthStart * 1_000 - 8 * 3_600_000;
    const failed = db.prepare(`INSERT INTO ds_price_sync_receipts(id,source_id,day_start_ms,checked_at_ms,state)
      VALUES(?,?,?,?,'source_unavailable')`);
    await db.batch([
      failed.bind("stale-deepseek", "deepseek_cny", businessDay + day * 2_000, businessDay + day * 2_000 + 1),
      failed.bind("today-openai", "openai_usd", businessDay + day * 4_000, businessDay + day * 4_000 + 1),
    ]);

    const view = await readBusinessFinance(db, range, now * 1_000);
    const openai = view.amounts.find(row => row.scope === openAiScope && row.currency === "USD");
    assert.equal(openai.projectCost, "0.000000999");
    assert.equal(openai.credits, null);
    assert.equal(view.amounts.find(row => row.scope === openAiScope && row.currency === "EUR").projectCost, "2");
    assert.equal(view.amounts.find(row => row.scope === "other-project").projectCost, "3");
    const google = view.amounts.find(row => row.scope === googleScope);
    assert.deepEqual([google.modelCost, google.platformCost, google.credits, google.adjustments, google.taxes, google.rounding, google.unclassifiedCost],
      ["2.000000000000000001", "1", "-0.2", "-0.4", "0.1", "0.01", "0.4"]);
    assert.equal(view.amounts.some(row => row.provider === "deepseek"), false);
    assert.equal(view.suppliers.find(row => row.provider === "deepseek").balances[0].observedAt, now - 700);
    assert.equal(view.suppliers.find(row => row.provider === "openai").lastSync.status, "failed");
    assert.equal(view.suppliers.find(row => row.provider === "openai").lastPosted.id, "openai-posted");
    assert.deepEqual(view.anomalies.filter(row => ["BILLING_FAILED", "COST_DIFFERENCE", "BALANCE_UNAVAILABLE"].includes(row.code)).map(row => row.code),
      ["BILLING_FAILED", "COST_DIFFERENCE", "BALANCE_UNAVAILABLE"]);
    assert.equal(view.pricing.find(row => row.id === "deepseek_cny").status, "expired");
    assert.equal(view.pricing.find(row => row.id === "openai_usd").status, "failed");
    assert.equal(view.lines.find(row => row.provider === "google").postedAt, now - 1_000);
    assert.equal(view.lines.find(row => row.provider === "openai").postedAt, null);
    assert.equal(JSON.stringify(view).includes("supplier-secret-fixture"), false);
    assert.equal(JSON.stringify(view).includes("synthetic-private"), false);
    assert.deepEqual(view.lines.filter(row => row.provider === "openai" && !row.fullBucket).map(row => row.quantity), ["98", "97"]);
    assert.deepEqual(view.coverage.find(row => row.scope === openAiScope), { provider: "openai", scope: openAiScope, coveredUtcDays: 2, expectedUtcDays: 2 });

    const drilldown = await readBusinessFinance(db, { ...range, provider: "openai", scope: openAiScope, currency: "USD",
      kind: "projectCost", fullBucketsOnly: true }, now * 1_000);
    assert.deepEqual(drilldown.lines.map(row => [row.syncId, row.lineNo, row.quantity]),
      [["openai-posted", 0, "0.000001"], ["openai-posted", 1, "-0.000000001"]]);
    assert.equal(drilldown.budgets[0].grantMicros, "70000000");
    assert.equal(drilldown.budgets[0].availableGrantMicros, "59999999");
    assert.equal(drilldown.budgets[0].monthlyBudgetMicros, "40000000");

    const january = now + 31 * day;
    const next = await readBusinessFinance(db, { start: (january - day) * 1_000, end: (january + day) * 1_000,
      provider: "openai" }, january * 1_000);
    assert.deepEqual(next.amounts, []);
    assert.equal(next.budgets.find(item => item.id === "january-unverified").grantMicros, null);
    assert.equal(next.budgets.find(item => item.id === "december-verified").availableGrantMicros, null);
    assert.ok(next.anomalies.some(item => item.code === "GRANT_UNVERIFIED"));
  }
});
