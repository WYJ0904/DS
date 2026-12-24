import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { applyFixtureMigrations } from "../db/task27/schema.mjs";

const migration = await readFile(new URL("../../migrations/0078_ds_supplier_dispatch_limits.sql", import.meta.url), "utf8");
const { outputFiles } = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), contents: [
    'export * from "./server/ds-pricing/authorities";',
    'export * from "./server/ds-pricing/store";',
    'export * from "./server/ds-usage/calls";',
  ].join("\n") },
  bundle: true, format: "esm", write: false,
});
const ds = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

test("operational supplier admission shares capacity and cost across staff and users", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() },
    script: "export default {}", outboundService() { assert.fail("Supplier guard uses only synthetic evidence"); },
  }));
  t.after(() => app.dispose());
  const diagnostics = t.mock.method(console, "warn", () => undefined);
  const db = await app.getD1Database("DB");
  await applyFixtureMigrations(db, "0077_ds_abuse_reports.sql");
  await db.batch(unstable_splitSqlQuery(migration).map(sql => db.prepare(sql)));
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES('user','active'),('staff','active')"),
    db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES('staff','admin')"),
    db.prepare("INSERT INTO ds_supplier_dispatch_policies(provider,max_per_minute,max_concurrent) VALUES('deepseek',3,2)"),
  ]);

  const meter = ds.publicScopes.find(({ meter }) => meter.service === "standalone_search").meter;
  const firstDay = ds.beijingPricingDay(Date.now());
  let clockMs = firstDay + 60_000;
  const clock = () => clockMs;
  const seedPrice = checkedAt => ds.publishPriceObservation(db, {
    dayStart: ds.beijingPricingDay(checkedAt), checkedAt, state: "verified",
    snapshotSha256: createHash("sha256").update("verified-synthetic-price").digest("hex"),
    tariffs: [{ meter, rates: [{ id: "example", basis: "list", priceForUnits: "1000",
      priceMinorUnits: { numerator: "100", denominator: "1" } }] }],
  });
  const call = (id, accountId = "user") => ({ id, accountId, requestId: id, sourceId: id,
    provider: "deepseek", model: null, activity: "search", funding: accountId === "staff" ? "unbilled" : "free",
    saleCaps: [{ meter, units: "1" }] });
  const begin = (id, accountId) => ds.beginSupplierCall(db, call(id, accountId), clock);

  const concurrent = await Promise.allSettled(Array.from({ length: 15 }, (_, i) => begin("concurrent" + i, i % 2 ? "staff" : "user")));
  const admitted = concurrent.flatMap((result, i) => result.status === "fulfilled" ? ["concurrent" + i] : []);
  assert.equal(admitted.length, 2);
  assert.ok(concurrent.every(result => result.status === "fulfilled"
    || result.reason instanceof ds.SupplierDispatchDenied && result.reason.code === "SUPPLIER_CAPACITY"));

  await ds.finishSupplierCall(db, admitted[0], { status: "completed", meters: [{ meter: meter.meter, unit: meter.unit, units: "1" }] });
  await begin("third", "staff");
  await ds.finishSupplierCall(db, admitted[1], { status: "failed" });
  await assert.rejects(begin("minute"), { code: "SUPPLIER_CAPACITY" });
  await db.prepare("UPDATE ds_supplier_dispatch_policies SET enabled=0 WHERE provider='deepseek'").run();
  await assert.rejects(begin("paused", "staff"), { code: "SUPPLIER_PAUSED" });
  await ds.finishSupplierCall(db, "third", { status: "failed" });
  await db.prepare(`UPDATE ds_supplier_dispatch_policies SET enabled=1,max_per_minute=NULL,max_concurrent=1
    WHERE provider='deepseek'`).run();
  await ds.beginSupplierCall(db, { ...call("live-speech"), activity: "voice_tts" }, clock);
  clockMs += 13 * 60_000;
  await assert.rejects(begin("speech-still-active"), { code: "SUPPLIER_CAPACITY" });
  clockMs += 20 * 60_000;
  await begin("speech-lease-recovered");
  await ds.finishSupplierCall(db, "speech-lease-recovered", { status: "completed" });

  await db.prepare(`UPDATE ds_supplier_dispatch_policies SET enabled=1,max_per_minute=NULL,max_concurrent=NULL,
    daily_budget_micros=1000,currency='CNY',billing_scope='verified-scope',max_billing_age_seconds=3600 WHERE provider='deepseek'`).run();
  await assert.rejects(begin("missing-price", "staff"), { code: "SUPPLIER_BUDGET_UNAVAILABLE" });
  await seedPrice(clockMs);
  const billing = (id, scope, finished) => db.prepare(`INSERT INTO ds_billing_syncs(
    id,provider,source,scope,trigger,started_at,finished_at,status) VALUES(?,'deepseek','synthetic',?,'manual',?,?,'posted')`)
    .bind(id, scope, finished, finished).run();
  await billing("other-project", "different-scope", clockMs / 1000);
  await assert.rejects(begin("wrong-scope"), { code: "SUPPLIER_BUDGET_UNAVAILABLE" });
  await billing("old", "verified-scope", clockMs / 1000 - 3700);
  await assert.rejects(begin("stale"), { code: "SUPPLIER_BUDGET_UNAVAILABLE" });
  await billing("recent", "verified-scope", clockMs / 1000);
  await assert.rejects(ds.beginSupplierCall(db, { ...call("unbounded"), unboundedSupplierMeters: true }, clock),
    { code: "SUPPLIER_BUDGET_UNAVAILABLE" });
  const competing = await Promise.allSettled([begin("priced-user"), begin("priced-staff", "staff")]);
  const admittedBudget = competing.findIndex(item => item.status === "fulfilled");
  assert.ok([0, 1].includes(admittedBudget));
  assert.equal(competing[1 - admittedBudget].reason?.code, "SUPPLIER_BUDGET_EXCEEDED");
  const admittedBudgetId = ["priced-user", "priced-staff"][admittedBudget];
  assert.deepEqual((await db.prepare("SELECT reserved_micros AS held FROM ds_supplier_dispatch_cost_bounds").all()).results, [{ held: 1000 }]);
  await ds.finishSupplierCall(db, admittedBudgetId, { status: "failed", notDispatched: true });
  await begin("pending-spend");
  await ds.finishSupplierCall(db, "pending-spend", { status: "canceled" });
  assert.equal(await db.prepare("SELECT cost_amount FROM ds_supplier_calls WHERE id='pending-spend'").first("cost_amount"), null);
  await assert.rejects(begin("over-budget", "staff"), { code: "SUPPLIER_BUDGET_EXCEEDED" });

  clockMs += 86_400_000;
  await seedPrice(clockMs);
  await billing("next-day", "verified-scope", clockMs / 1000);
  await assert.rejects(begin("unreconciled-next-day"), { code: "SUPPLIER_BUDGET_EXCEEDED" });
  await db.prepare(`INSERT INTO ds_supplier_call_reviews(id,call_id,amount,currency,source_reference,verified_by,verified_at)
    VALUES('review','pending-spend','0.001','CNY','synthetic-provider-proof','staff',?)`).bind(clockMs / 1000).run();
  await begin("resumed-next-day", "staff");
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings").first("n"), 0);
  const messages = diagnostics.mock.calls.map(({ arguments: [message] }) => JSON.parse(message));
  assert.deepEqual(new Set(messages.map(event => event.code)),
    new Set(["SUPPLIER_PAUSED", "SUPPLIER_BUDGET_UNAVAILABLE", "SUPPLIER_BUDGET_EXCEEDED"]));
  assert.ok(messages.every(event => event.event === "ds_supplier_dispatch_denied" && event.provider === "deepseek"
    && event.activity === "search" && Object.keys(event).length === 4));
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
});
