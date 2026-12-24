import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { withLocalDatabase } from "./local.mjs";
import { migratedState, temporaryDirectory } from "./test-database.mjs";

const bundle = await build({ stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
  contents: 'export * from "./server/ds-billing/service"; export * from "./server/ds-billing/common"; export * from "./server/ds-billing/google-table"; export { default as billingWorker } from "./cloudflare/ds-billing-worker";' },
  format: "esm", platform: "node", bundle: true, write: false });
const { refreshBilling, readBillingDashboard, total, decimal, readStandardTable, billingWorker } = await import("data:text/javascript;base64," +
  Buffer.from(bundle.outputFiles[0].text).toString("base64"));
const project = "proj_fixture", org = "org-fixture", now = Math.floor(Date.now() / 1000);
const periodEnd = Math.floor(now / 86400) * 86400, start = periodEnd - 2 * 86400;
const json = obj => Response.json(obj);
const balances = (total_balance, granted_balance, topped_up_balance) =>
  json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance, granted_balance, topped_up_balance }] });
const apiKey = "synthetic-read-only";
const openai = { DS_OPENAI_ADMIN_KEY: apiKey, DS_OPENAI_PROJECT_ID: project, DS_OPENAI_ORGANIZATION_ID: org };
const jsonThrottle = (code, retryAfter) => Response.json({ error: { code, message: "Upstream private data: " + apiKey } },
  { status: 429, headers: { "Retry-After": retryAfter } });

function openAiFixture(wrongScope = false) {
  return async (input, init) => {
    const url = new URL(input);
    assert.equal(init.redirect, "manual");
    assert.equal(url.origin, "https://api.openai.com");
    assert.equal(init.headers.Authorization, "Bearer " + apiKey);
    assert.equal(init.headers["OpenAI-Organization"], org);
    if (url.pathname.endsWith("/projects/" + project)) return json({ object: "organization.project", id: project });
    assert.equal(url.searchParams.get("project_ids"), project);
    assert.ok(url.searchParams.getAll("group_by").includes("project_id"));
    const feed = url.pathname.split("/").at(-1);
    const result = { project_id: wrongScope ? "proj_other" : project };
    const next = url.searchParams.has("page");
    const pageStart = next ? start + 86400 : start;
    const item = feed === "costs" ? { ...result, object: "organization.costs.result",
      line_item: next ? "provider adjustment" : "model usage", amount: { value: next ? -0.000000001 : 0.000001, currency: "usd" } }
      : { ...result, object: "organization.usage." + feed + ".result", model: "fixture-model", num_model_requests: 1, input_tokens: 10 };
    const more = feed === "costs" && !next;
    return json({ object: "page", data: [{ object: "bucket", start_time: pageStart, end_time: pageStart + 86400, results: [item] }],
      has_more: more, next_page: more ? "second" : null });
  };
}

test("supplier amounts retain sub-micro credits and signed amounts", () => {
  assert.equal(decimal(-1e-9), "-0.000000001");
  assert.equal(total(["0.000001", "-0.000000001"]), "0.000000999");
});

test("isolated D1 preserves posted evidence across errors, scopes, missing credentials, and concurrent refresh", async t => {
  const statePath = await migratedState(await temporaryDirectory(t));
  await withLocalDatabase({ statePath }, async DB => {
    const env = { DB, DS_DEEPSEEK_BALANCE_KEY: apiKey };
    await t.test("separate DeepSeek grants and top-ups, serialize refresh and retain previous read", async () => {
      const first = async () => balances("3.5", "2", "1.5");
      const started = await refreshBilling(env, "deepseek", "manual", first, now - 50);
      assert.equal(started.status, "posted");
      let enter;
      let release;
      const entered = new Promise(r => { enter = r; });
      const gate = new Promise(r => { release = r; });
      const pending = refreshBilling(env, "deepseek", "scheduled", async () => { enter(); await gate; return balances("3", "1.5", "1.5"); }, now - 30);
      await entered;
      try {
        const second = await refreshBilling(env, "deepseek", "manual", first, now - 29);
        assert.equal(second.status, "running");
      } finally { release(); }
      assert.equal((await pending).status, "posted");
      const failed = await refreshBilling(env, "deepseek", "manual", async () => balances("10", "3", "4"), now - 10);
      assert.equal(failed.errorCode, "INVALID_BALANCE");
      const view = await readBillingDashboard(DB);
      assert.equal(view.syncs[0].status, "failed");
      assert.equal(view.lines.find(l => l.metric === "total_balance").quantity, "3");
      assert.equal(view.comparison[0].balanceChange, "0.5");
      assert.equal(view.comparison[0].officialAmount, null);
      assert.equal(view.comparison[0].localCalls, 0);
      assert.ok(!JSON.stringify(view).includes(apiKey));
    });
    await t.test("OpenAI project pagination, signed adjustment and no official posting watermark", async () => {
      const first = await refreshBilling({ ...openai, DB }, "openai", "manual", openAiFixture(), now - 10);
      assert.equal(first.status, "posted");
      const failed = await refreshBilling({ ...openai, DB }, "openai", "manual", openAiFixture(true), now);
      assert.equal(failed.errorCode, "SCOPE_MISMATCH");
      const view = await readBillingDashboard(DB);
      const c = view.comparison.find(row => row.provider === "openai");
      assert.deepEqual([c.scope, c.officialAmount, c.localAmount, c.difference], [org + "/" + project, "0.000000999", null, null]);
      assert.equal(view.syncs.find(row => row.id === first.id).throughAt, null);
      assert.equal((await refreshBilling({ DB }, "openai", "manual")).status, "unconfigured");
    });
    await t.test("OpenAI retries the exact throttled feed in sequence and preserves posted totals", async t => {
      const logs = [];
      t.mock.method(console, "warn", entry => logs.push(JSON.parse(entry)));
      const base = openAiFixture();
      const requested = [];
      const sync = await refreshBilling({ ...openai, DB }, "openai", "scheduled", async (input, init) => {
        const feed = new URL(input).pathname.split("/").at(-1);
        requested.push(feed);
        if (feed === "completions" && requested.length === 2) {
          return jsonThrottle("rate_limit_exceeded", "0");
        }
        return base(input, init);
      }, now);
      assert.equal(sync.status, "posted");
      assert.deepEqual(requested, [project, "completions", "completions", "audio_transcriptions", "audio_speeches", "costs", "costs"]);
      assert.deepEqual(logs, [{ event: "ds_openai_billing_http_error", endpoint: "usage/completions", status: 429,
        category: "rate_limit", attempt: 1, retryAfterMs: 0, retryInMs: 0 }]);
      const view = await readBillingDashboard(DB);
      assert.equal(view.comparison.find(row => row.provider === "openai").officialAmount, "0.000000999");
    });
    await t.test("OpenAI distinguishes quota and long backoff, caps retries, and keeps the last verified evidence", async t => {
      const logs = [];
      for (const method of ["warn", "error"]) t.mock.method(console, method, entry => logs.push(JSON.parse(entry)));
      for (const [code, retryAfter, expected, expectedCalls] of [
        ["insufficient_quota", "0", "QUOTA", 1],
        ["rate_limit_exceeded", "120", "RATE_LIMIT", 1],
        ["private-unclassified-code", "0", "UNKNOWN", 3],
      ]) {
        const requested = [];
        const base = openAiFixture();
        const sync = await refreshBilling({ ...openai, DB }, "openai", "scheduled", async (input, init) => {
          const feed = new URL(input).pathname.split("/").at(-1);
          requested.push(feed);
          return feed === "audio_speeches" ? jsonThrottle(code, retryAfter) : base(input, init);
        }, now);
        assert.equal(sync.status, "failed");
        assert.equal(sync.errorCode, "OPENAI_USAGE_AUDIO_SPEECHES_HTTP_429_" + expected);
        assert.deepEqual(requested, [project, "completions", "audio_transcriptions", ...Array(expectedCalls).fill("audio_speeches")]);
        const view = await readBillingDashboard(DB);
        assert.equal(view.syncs.find(row => row.id === sync.id).errorCode, sync.errorCode);
        assert.equal(view.comparison.find(row => row.provider === "openai").officialAmount, "0.000000999");
      }
      assert.deepEqual(logs.map(({ category, retryInMs }) => [category, retryInMs]), [
        ["quota", null], ["rate_limit", null], ["unknown", 0], ["unknown", 0], ["unknown", null],
      ]);
      assert.ok(!JSON.stringify(logs).includes(apiKey));
      assert.ok(!JSON.stringify(logs).includes("private-unclassified-code"));
    });
    await t.test("Google signs a scoped assertion, collects job pages, and separates credits and infrastructure", async () => {
      const gcProject = "test-project", location = "US", jobId = "test_job", exportAt = now - 100;
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" } });
      const scope = { DB, DS_GOOGLE_BILLING_PROJECT: gcProject, DS_GOOGLE_BILLING_LOCATION: location,
        DS_GOOGLE_BILLING_TABLE: gcProject + ".exports.scoped_ds_costs", DS_GOOGLE_BILLING_SERVICE_ACCOUNT: JSON.stringify({
          type: "service_account", client_email: "fixture@test-project.iam.gserviceaccount.com", private_key: privateKey }) };
      const row = (service, kind, amount) => ({ f: [gcProject, "svc-id", service, "sku-id", "SKU", "202612",
        new Date(start * 1000).toISOString().slice(0, 10), "USD", "regular", kind, kind === "cost" ? "" : "promotional-credit",
        kind === "cost" ? "" : "PROMOTION", "", amount, String(exportAt)].map(v => ({ v })) });
      const result = await refreshBilling(scope, "gemini", "scheduled", async (input, init) => {
        const url = new URL(input);
        if (url.hostname === "oauth2.googleapis.com") {
          const claim = JSON.parse(Buffer.from(init.body.get("assertion").split(".")[1], "base64url"));
          assert.equal(claim.scope, "https://www.googleapis.com/auth/bigquery.readonly");
          return json({ access_token: "test-access" });
        }
        assert.equal(url.origin, "https://bigquery.googleapis.com");
        if (init.method === "POST") {
          const payload = JSON.parse(init.body);
          assert.equal(payload.useLegacySql, false);
          assert.equal(payload.queryParameters[0].parameterValue.value, gcProject);
          assert.match(payload.query, /project.id=@project/u);
          assert.match(payload.query, /SELECT scoped\.\* EXCEPT\(cost,credits\), 'credit'/u);
          return json({ jobComplete: false, jobReference: { projectId: gcProject, location, jobId } });
        }
        const next = url.searchParams.has("pageToken");
        return json({ jobComplete: true, rows: next ? [row("Cloud Build", "cost", "9"), row("Cloud Storage", "cost", "1")]
          : [row("Gemini API", "cost", "0.5"), row("Gemini API", "credit", "-0.1")], totalRows: "4", pageToken: next ? null : "next" });
      }, now);
      assert.equal(result.status, "posted");
      const view = await readBillingDashboard(DB);
      const lines = view.lines.filter(l => l.provider === "gemini");
      assert.equal(lines.filter(l => l.category === "infrastructure").length, 2);
      assert.equal(lines.find(l => l.metric === "posted_credit").quantity, "-0.1");
      assert.equal(view.comparison.find(l => l.provider === "gemini").officialAmount, "0.5");
      assert.equal(view.syncs.find(l => l.id === result.id).throughAt, exportAt);
    });
  });
});

test("midnight billing schedule reports failures and continues to later providers", async t => {
  const statePath = await migratedState(await temporaryDirectory(t));
  await withLocalDatabase({ statePath }, async DB => {
    const events = [];
    for (const method of ["info", "error"]) t.mock.method(console, method, entry => events.push([method, JSON.parse(entry)]));
    t.mock.method(globalThis, "fetch", input => {
      const url = new URL(input);
      if (url.hostname === "api.deepseek.com") return Promise.resolve(balances("3.5", "2", "1.5"));
      assert.equal(url.hostname, "api.openai.com");
      return Promise.resolve(new Response("synthetic upstream response", { status: 500 }));
    });
    const env = { DB, ...openai, DS_DEEPSEEK_BALANCE_KEY: apiKey };
    const scheduledTime = Date.parse("2026-12-03T16:00:00Z");
    await billingWorker.scheduled({ cron: "17 1 * * *", scheduledTime }, env);
    assert.deepEqual(events, []);
    await billingWorker.scheduled({ cron: "0 16 * * *", scheduledTime }, env);
    const scheduled = events.filter(([, event]) => event.event === "ds_supplier_billing_scheduled");
    assert.deepEqual(scheduled.map(([level, event]) => [level, event.provider, event.status, event.scheduledTime]), [
      ["info", "deepseek", "posted", scheduledTime],
      ["error", "openai", "failed", scheduledTime],
      ["error", "gemini", "unconfigured", scheduledTime],
    ]);
    assert.equal(scheduled[1][1].errorCode, "OPENAI_PROJECT_HTTP_500_UNKNOWN");
    assert.equal(events.find(([, event]) => event.event === "ds_openai_billing_http_error")[1].endpoint, "project");
    assert.ok(!JSON.stringify(events).includes(apiKey));
    const { syncs } = await readBillingDashboard(DB);
    assert.equal(syncs.length, 3);
    assert.equal(syncs.filter(row => row.trigger === "scheduled").length, 3);
  });
});

test("standard export reader filters the project, verifies table stability and preserves multiple credits", async () => {
  const table = "example-project.billing.gcp_billing_export_v1_123456_ABCDEF_012345";
  const col = name => ({ name }), record = (name, ...children) => ({ name, fields: children.map(col) });
  const fields = [col("billing_account_id"), record("project","id"), record("service","id","description"),
    record("sku","id","description"), record("invoice","month"), col("usage_start_time"), col("export_time"),
    col("currency"), col("cost_type"), col("cost"), { ...record("credits","id","type","amount"), mode: "REPEATED" },
    record("adjustment_info","id")];
  const f = (...cells) => ({ f: cells.map(v => ({ v })) });
  const row = (id, service) => f("123456-ABCDEF-012345",f(id),f("service",service),f("sku","tokens"),
    f("202612"),String(start*1e6),String(now*1e6),"USD","regular","1.23",
    [{v:f("credit1","PROMOTION","-0.1")},{v:f("credit2","DISCOUNT","-0.02")}],null);
  async function run(changed) {
    return readStandardTable(table,"test-project","US",now,{},async input => {
      const url = new URL(input);
      if (!url.pathname.endsWith("/data")) return json({ location:"US",etag:changed && !url.searchParams.get("fields").includes("schema") ? "v2" : "v1",
        numRows:"3",type:"TABLE",schema:{fields} });
      if (url.searchParams.has("pageToken")) return json({totalRows:"3",rows:[row("test-project","Cloud Logging")]});
      return json({totalRows:"3",rows:[row("other-project","Gemini API"),row("test-project","Gemini API")],pageToken:"next"});
    });
  }
  const view = await run(false);
  assert.equal(view.lines.filter(l=>l.category==="infrastructure").length,3);
  assert.deepEqual(view.lines.filter(l=>l.category==="model_api").map(l=>l.quantity),["1.23","-0.1","-0.02"]);
  await assert.rejects(run(true),/EXPORT_CHANGED/u);
});
