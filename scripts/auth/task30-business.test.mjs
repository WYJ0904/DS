import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { buildWorker, cookies, now, request, startPages } from "./harness.mjs";
import { fixturePassword, startProvider } from "./native-provider.mjs";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedFixtureState, temporaryDirectory } from "../db/test-database.mjs";

const prefix = "/api/admin/business/";
const start = Date.parse("2026-01-15T00:00:00Z") / 1_000;
const day = 86_400;
const range = "preset=custom&from=2026-01-15&to=2026-01-16";
const scope = "org-task30/proj-task30";

async function seed(db, readAdmin, financeAdmin) {
  const second = now();
  const posted = db.prepare(`INSERT INTO ds_billing_syncs(id,provider,source,scope,trigger,started_at,finished_at,
    period_start,period_end,status) VALUES(?,'gemini','synthetic_google',?,'scheduled',?,?,?,?,'posted')`);
  const line = db.prepare(`INSERT INTO ds_billing_lines
    (sync_id,line_no,period_start,period_end,category,metric,quantity,unit,currency,label,evidence_json)
    VALUES(?,?,?,?,?,?,?,'currency','USD','Synthetic posting',?)`);
  const posting = (sync, idx, at, category, metric, amount, evidence) =>
    line.bind(sync, idx, at, at + day, category, metric, amount, JSON.stringify({
      exportTime: second - 20, excludedSecret: "synthetic-hidden-value", ...evidence,
    }));
  const period = db.prepare(`INSERT INTO ds_openai_budget_periods(id,organization_id,project_id,starts_at,ends_at,
    granted_micros,confirmed_upstream_usage_micros,balance_verified_at,monthly_budget_micros,daily_budget_micros,
    request_limit_micros,enabled) VALUES(?,'org-task30','proj-task30',?,?,?,?,?,24000000,5000000,1000000,?)`);
  const price = db.prepare(`INSERT INTO ds_price_sync_receipts
     (id,source_id,day_start_ms,checked_at_ms,state,snapshot_sha256)
     VALUES('task30-expired-price','deepseek_cny',?,?,'verified',?)`);
  const hkToday = (Math.floor((second + 28_800) / day) * day - 28_800) * 1_000;
  await db.batch([
    db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin'),(?,'super_admin')").bind(readAdmin, financeAdmin),
    posted.bind("old", scope, second - 50, second - 49, start, start + day * 2),
    posted.bind("new", scope, second - 12, second - 11, start, start + day * 2),
    posted.bind("other-scope", "org-task30/proj-other", second - 10, second - 9, start, start + day),
    posting("old", 1, start, "model_api", "posted_cost", "81", {costType: "regular"}),
    posting("old", 2, start + day, "model_api", "posted_cost", "82", {costType: "regular"}),
    posting("new", 1, start, "model_api", "posted_cost", "0.100000000000", {costType: "regular"}),
    posting("new", 2, start, "model_api", "posted_cost", "0.200000000001", {costType: "regular"}),
    posting("new", 3, start, "infrastructure", "posted_cost", "1", {costType: "regular"}),
    posting("new", 4, start, "model_api", "posted_credit", "-0.090000000001", {creditType: "PROMOTION"}),
    posting("new", 5, start, "model_api", "posted_cost", "-0.01", {costType: "adjustment", adjustmentId: "source-42"}),
    posting("new", 6, start + day, "model_api", "posted_cost", "83", {costType: "regular"}),
    posting("other-scope", 1, start, "model_api", "posted_cost", "2", {costType: "regular"}),
    db.prepare(`INSERT INTO ds_billing_syncs(id,provider,source,scope,trigger,started_at,finished_at,status,error_code)
      VALUES('latest-fault','gemini','synthetic_google',?,'scheduled',?,?,'failed','MOCK_ERROR')`)
      .bind(scope, second - 1, second),
    period.bind("observed-period", second - 3_600, second + day, 70_000_000, 4_000_001, second - 1, 1),
    period.bind("future-period", second + day, second + day * 2, 70_000_000, 0, null, 0),
    price.bind(hkToday - day * 1_000, hkToday - day * 1_000 + 1, "a".repeat(64)),
    db.prepare(`INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,model,activity,
      funding,started_at,status,evidence_state) VALUES('generation:task30:1',?,'request','source','openai',
      'models/task30','chat','unbilled',?,'completed','reconciliation_required')`).bind(readAdmin, start * 1_000),
  ]);
}

test("compiled business reports enforce DS roles and reconcile exact, scope-bound supplier evidence", { timeout: 150_000 }, async t => {
  const cleanup = [];
  t.after(async () => { for (const stop of cleanup.reverse()) await stop(); });
  const directory = await temporaryDirectory(t);
  await cp(projectConfig, join(directory, "wrangler.jsonc"));
  const [, statePath, identity] = await Promise.all([buildWorker(directory), migratedFixtureState(directory), startProvider(cleanup)]);
  const origin = await startPages(cleanup, directory, statePath, "local", local => identity.bindings(local));
  identity.register(origin);

  async function login(username) {
    const response = await request(origin, "/api/auth/login", { method: "POST",
      body: JSON.stringify({ username, secret: fixturePassword }), headers: { "Content-Type": "application/json" } });
    assert.equal(response.status, 200);
    const cookie = cookies(response).filter(value => value.startsWith("__Host-ds-session="));
    const session = await request(origin, "/api/auth/session", { cookie });
    assert.equal(session.status, 200);
    return { cookie, userId: (await session.json()).userId };
  }
  const [readAdmin, financeAdmin, ordinary] = await Promise.all(["ops", "finance", "ordinary"].map(role => login("task30-" + role)));
  await withLocalDatabase({ statePath }, db => seed(db, readAdmin.userId, financeAdmin.userId));
  for (const actor of [readAdmin, financeAdmin]) {
    const session = await request(origin, "/api/admin/session", { cookie: actor.cookie, headers: { "X-DS-CSRF": "1" } });
    assert.equal(session.status, 200);
    actor.context = (await session.json()).context;
  }

  const read = (path, actor, headers = {}, method = "GET") => request(origin, prefix + path, {
    cookie: actor?.cookie, headers: { "X-DS-CSRF": "1", "X-DS-Admin-Context": actor?.context ?? "", ...headers }, method,
  });
  async function result(path, actor, status = 200, headers, method) {
    const response = await read(path, actor, headers, method);
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return body;
  }
  await t.test("anonymous, Aeris-only, stale-context and forged finance requests fail", async () => {
    assert.equal((await result("operations", null, 401)).error, "AUTHENTICATION_REQUIRED");
    assert.equal((await result("finance", ordinary, 403)).error, "ADMIN_REQUIRED");
    assert.equal((await result("finance", readAdmin, 403)).error, "FINANCE_READ_REQUIRED");
    assert.equal((await result("commerce", readAdmin, 403)).error, "FINANCE_READ_REQUIRED");
    assert.equal((await result("commerce/export", financeAdmin, 403)).error, "FINANCE_EXPORT_REQUIRED");
    assert.equal((await result("commerce?provider=openai", financeAdmin, 400)).error, "INVALID_REQUEST");
    const commerce = await result("commerce?" + range, financeAdmin);
    assert.equal(commerce.currency, "CNY");
    assert.equal(commerce.grossMarginCny, null);
    assert.equal(commerce.marginLabel, "已核验调用毛利");
    assert.equal((await result("calls/inaccessible", readAdmin, 403)).error, "FINANCE_READ_REQUIRED");
    assert.equal((await result("operations", readAdmin, 409, { "X-DS-Admin-Context": financeAdmin.context })).error,
      "ACCOUNT_CONTEXT_CHANGED");
    assert.equal((await result("operations", readAdmin, 403, { "X-DS-CSRF": "0" })).error, "CSRF_REJECTED");
    assert.equal((await result("finance", financeAdmin, 405, {}, "POST")).error, "METHOD_NOT_ALLOWED");
    assert.equal((await result("export", financeAdmin, 404)).error, "NOT_FOUND");
    assert.equal((await result("calls/unknown", financeAdmin, 404)).error, "NOT_FOUND");
    assert.equal((await result("calls/generation%3Atask30%3A1", financeAdmin)).id, "generation:task30:1");
    assert.equal((await result("calls/generation%2Ftask30", financeAdmin, 404)).error, "NOT_FOUND");
  });

  await t.test("dates use inclusive Hong Kong civil days and accept no mixed or malformed parameters", async () => {
    const operations = await result("operations?" + range, readAdmin);
    assert.deepEqual(operations.range, { from: "2026-01-15", to: "2026-01-16",
      start: Date.parse("2026-01-14T16:00:00Z"), end: Date.parse("2026-01-16T16:00:00Z") });
    assert.deepEqual(operations.trend.map(row => row.day), ["2026-01-15", "2026-01-16"]);
    assert.equal(operations.usage.tokens, null);
    assert.ok(!JSON.stringify(operations).includes("proj-task30"));
    for (const invalid of ["operations?preset=today&from=2026-01-15", "operations?preset=today&preset=month",
      "operations?preset=custom&from=2026-02-30&to=2026-03-01", "operations?preset=custom&from=2024-01-01&to=2026-01-16",
      "calls?" + range + "&day=2026-01-14", "finance?" + range + "&currency=usd", "finance?" + range + "&kind=profit"]) {
      await result(invalid, financeAdmin, 400);
    }
  });

  await t.test("latest posted snapshot, credits, adjustments and UTC boundary reconcile to receipts", async () => {
    const data = await result("finance?" + range, financeAdmin);
    assert.deepEqual(data.amounts.find(row => row.scope === scope), {
      provider: "google", scope, currency: "USD", projectCost: null, modelCost: "0.300000000001",
      platformCost: "1", unclassifiedCost: null, credits: "-0.090000000001", adjustments: "-0.01",
      taxes: null, rounding: null,
    });
    assert.equal(data.amounts.find(row => row.scope !== scope).modelCost, "2");
    assert.ok(data.lines.some(row => !row.fullBucket && row.quantity === "83"));
    assert.ok(!data.lines.some(row => row.syncId === "old"));
    assert.ok(!JSON.stringify(data).includes("synthetic-hidden-value"));
    assert.ok(data.anomalies.some(event => event.code === "BILLING_FAILED" && event.reference === "latest-fault"));
    assert.ok(data.anomalies.some(event => event.code === "PRICE_EXPIRED"));
    const filters = new URLSearchParams({ provider: "google", scope, currency: "USD", kind: "modelCost", fullBucketsOnly: "1" });
    const drilldown = await result("finance?" + range + "&" + filters, financeAdmin);
    assert.deepEqual(drilldown.lines.map(row => [row.syncId, row.lineNo, row.quantity, row.fullBucket]), [
      ["new", 1, "0.100000000000", true], ["new", 2, "0.200000000001", true],
    ]);
    assert.equal(drilldown.lines[0].periodStart, start);
    assert.equal(drilldown.lines[0].periodEnd, start + day);
    assert.ok(drilldown.lines[0].postedAt);
  });

  await t.test("verified grant is period-bound, budget separate, and report reads leave money untouched", async () => {
    const active = await result("finance?preset=today&provider=openai", financeAdmin);
    const grant = active.budgets.find(row => row.id === "observed-period");
    assert.equal(grant.grantMicros, "70000000");
    assert.equal(grant.monthlyBudgetMicros, "24000000");
    assert.equal(grant.confirmedUpstreamUsageMicros, "4000001");
    assert.equal(grant.availableGrantMicros, "65999999");
    assert.ok(!active.budgets.some(row => row.id === "future-period" && row.grantMicros === "70000000"));
    const callReport = await result("calls?" + range, financeAdmin);
    assert.equal(callReport.totals.sales.calculated, null);
    const pendingUsage = await result("calls?" + range + "&pending=usage", financeAdmin);
    assert.equal(pendingUsage.totals.calls, 1);
    assert.equal(pendingUsage.calls[0].id, "generation:task30:1");
    assert.ok(!Object.keys(callReport.totals).some(key => /profit|revenue|income/i.test(key)));
    const budget = await withLocalDatabase({ statePath }, db => db.prepare(
      "SELECT monthly_budget_micros AS amount FROM ds_openai_budget_periods WHERE id='observed-period'").first());
    assert.equal(budget.amount, 24_000_000);
  });
  await t.test("DS role revocation invalidates an already-open report", async () => {
    const revoke = await request(origin, "/api/admin/roles", { method: "POST", cookie: financeAdmin.cookie,
      body: JSON.stringify({ action: "revoke_admin", userId: readAdmin.userId }),
      headers: { "Content-Type": "application/json", "X-DS-CSRF": "1", "X-DS-Admin-Context": financeAdmin.context },
    });
    assert.equal(revoke.status, 200, await revoke.text());
    assert.equal((await result("operations", readAdmin, 401)).error, "SESSION_INVALID");
    const signedInAgain = await login("task30-ops");
    assert.equal((await result("operations", signedInAgain, 403)).error, "ADMIN_REQUIRED");
  });

  const ledgerReady = await withLocalDatabase({ statePath }, db => db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='view' AND name='ds_wallet_realized_revenue'").first());
  await t.test("HK commercial report and independently authorized export reconcile to posted wallets", { skip: !ledgerReady }, async () => {
    const boundary = Date.parse("2026-01-15T00:00:00+08:00");
    const outside = Date.parse("2026-01-17T00:00:00+08:00");
    const rows = [
      { id: "before", amount: 6_000_000, bonus: 0, date: boundary - 1, hash: "a" },
      { id: "in-range", amount: 888_000_000, bonus: 112_000_000, date: boundary, hash: "b" },
      { id: "outside", amount: 30_000_000, bonus: 0, date: outside, hash: "c" },
    ];
    await withLocalDatabase({ statePath }, db => db.batch([
      db.prepare("UPDATE ds_access_roles SET billing_reconcile=1 WHERE user_id=?").bind(financeAdmin.userId),
      ...rows.flatMap(({ id, amount, bonus, date, hash }) => [
        db.prepare(`INSERT INTO ds_wallet_orders(id,user_id,provider,amount_micros,operation_key,created_at,gift_bonus_micros)
          VALUES(?,?,'alipay',?,?,?,?)`).bind(id, ordinary.userId, amount, id, date - 20, bonus),
        db.prepare(`INSERT INTO ds_wallet_order_reviews(order_id,reviewer_user_id,decision,receiving_account_digest,
          transaction_digest,verification_digest,received_at,reviewed_at) VALUES(?,?,'confirmed',?,?,?,?,?)`)
          .bind(id, financeAdmin.userId, "d".repeat(64), hash.repeat(64), hash.repeat(63) + "0", date, date),
      ]),
    ]));
    const data = await result("commerce?" + range, financeAdmin);
    const movement = { cashReceivedMicros: "888000000", cashReversedMicros: "0", realizedRevenueMicros: "0",
      promotionUsedMicros: "0", walletRefundMicros: "0", walletRefundReversedMicros: "0",
      paidLiabilityChangeMicros: "888000000", giftBalanceChangeMicros: "112000000", testUsageMicros: "0" };
    assert.deepEqual(data.ledger, {
      openingPaidLiabilityMicros: "6000000", closingPaidLiabilityMicros: "894000000",
      movement, days: [{ day: "2026-01-15", ...movement }],
    });
    assert.equal(data.grossMarginCny, null);
    assert.ok(data.purchase.pendingCost > 0);
    const exported = await result("commerce/export?" + range, financeAdmin);
    const { marginLabel, ...amounts } = data;
    assert.equal(marginLabel, "已核验调用毛利");
    assert.deepEqual(exported, amounts);
    for (const privateField of [ordinary.userId, "in-range", "receiving_account_digest", "verification_digest"]) {
      assert.ok(!JSON.stringify(exported).includes(privateField));
    }
    await withLocalDatabase({ statePath }, db => db.prepare("UPDATE ds_access_roles SET billing_reconcile=0 WHERE user_id=?")
      .bind(financeAdmin.userId).run());
    assert.equal((await result("commerce/export?" + range, financeAdmin, 403)).error, "FINANCE_EXPORT_REQUIRED");
    assert.deepEqual((await result("commerce?" + range, financeAdmin)).ledger, data.ledger);
  });
});
