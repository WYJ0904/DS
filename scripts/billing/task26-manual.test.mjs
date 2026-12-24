import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const compiled = await build({ entryPoints: ["server/ds-pricing/manual-review.ts"], bundle: true, platform: "node",
  write: false, format: "esm" });
const { manualReviewPrice, priceReviewRoute } = await import("data:text/javascript;base64,"
  + Buffer.from(compiled.outputFiles[0].contents).toString("base64"));

const origin = "https://ds.example";
const route = origin + "/api/admin/prices/review";
const sourceUrl = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md";
const scope = (model, meter) => JSON.stringify(["deepseek", "chat_completions", model, meter, "token"]);
const body = { sourceId: "deepseek_cny", scopeKey: scope("deepseek-flash", "output"), currency: "CNY",
  complete: true, sourceUrl, snapshotSha256: "a".repeat(64),
  rates: [{ id: "list", basis: "list", priceForUnits: "1000000", priceMinorUnits: { numerator: "100", denominator: "1" } }] };
const shouldNotFetch = () => assert.fail("Invalid review made an outbound request");

test("staff review rejects incomplete evidence, wrong currency, scope, URL, or inclusion before fetching", async () => {
  for (const fields of [{ complete: false }, { currency: "USD" }, { snapshotSha256: "wrong" },
    { sourceUrl: "https://example.test/" }, { rates: [] }, { scopeKey: scope("unknown-model", "output") },
    { billedInScopeKey: scope("deepseek-v4-pro", "output") },
    { sourceId: "deepseek_usage", sourceUrl: "https://api-docs.deepseek.com/api/create-chat-completion.md",
      scopeKey: scope("deepseek-flash", "reasoning") },
    { sourceId: "deepseek_usage", sourceUrl: "https://api-docs.deepseek.com/api/create-chat-completion.md",
      scopeKey: scope("deepseek-flash", "reasoning"), billedInScopeKey: scope("deepseek-v4-pro", "output") }]) {
    const res = await manualReviewPrice(null, null, { ...body, ...fields }, shouldNotFetch);
    assert.equal(res.status, 400);
  }
  const drift = await manualReviewPrice(null, null, body, () => new Response("changed", { headers: { "Content-Type": "text/markdown" } }));
  assert.equal(drift.status, 409);
  assert.equal((await drift.json()).error, "PRICE_REVIEW_SOURCE_CHANGED");
});

test("price review route requires a staff write request with same-origin CSRF and a session", async () => {
  const req = (method, headers = {}) => new Request(route, { method, headers });
  assert.equal((await priceReviewRoute(req("GET"), {})).status, 405);
  assert.equal((await priceReviewRoute(req("POST"), {})).status, 403);
  assert.equal((await priceReviewRoute(req("POST", { Origin: "https://other.test", "X-DS-CSRF": "1" }), {})).status, 403);
  assert.equal((await priceReviewRoute(req("POST", { Origin: origin, "X-DS-CSRF": "1", "Content-Type": "application/json" }), {})).status, 401);
});
