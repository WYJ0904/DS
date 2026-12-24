import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { syntheticDeepSeekUsdPricing } from "./ds-price-catalog-fixtures.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const sourceUrl = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md";
const beijingMidnight = Date.parse("2026-11-27T16:00:00Z");
const tomorrow = 86_400_000;
const currency = { code: "CNY", minorUnitExponent: 2 };

function syntheticCny({ search = "1元", sourceNoise = "", badSearch = false } = {}) {
  const currencyCell = badSearch ? "1 USD" : search;
  return `# 模型 & 价格
## 模型细节
| 模型 | 模型 | 模型 | deepseek-flash(1) | deepseek-v4-pro |
| --- | --- | --- | --- | --- |
| 价格(2) | 百万tokens输入 / （缓存命中） | 空闲时段 | 0.15元 | 0.18元 |
| 价格(2) | 百万tokens输入 / （缓存命中） | 高峰时段 | 0.21元 | 0.40元 |
| 价格(2) | 百万tokens输入 / （缓存未命中） | 空闲时段 | 0.7元 | 1.5元 |
| 价格(2) | 百万tokens输入 / （缓存未命中） | 高峰时段 | 1.1元 | 3.0元 |
| 价格(2) | 百万tokens输出 | 空闲时段 | 1.1元 | 2.7元 |
| 价格(2) | 百万tokens输出 | 高峰时段 | 3.65元 | 5.45元 |
## Search 与 Fetch API 价格
| 项目 | 计费单位 | 价格 |
| --- | --- | --- |
| Search API（文字） | 每 1,000 次成功请求 | ${currencyCell} |
| Fetch API | 每 1,000 次成功请求 | 1.2元 |
## 文件解析与 OCR 价格
| 项目 | 计费单位 | 价格 |
| --- | --- | --- |
| [文件解析](https://api-docs.deepseek.com/test-docs)、[OCR API](https://api-docs.deepseek.com/test-ocr) | 每 1,000 页 | 0.25元 |
## 语音价格
| API | 计费单位 | 刊例价 | 限时折扣价（5 折） |
| --- | --- | --- | --- |
| [语音合成（TTS）](https://api-docs.deepseek.com/test-tts) | 每 10,000 字符 | 0.9元 | 0.45元 |
| [语音识别（ASR）](https://api-docs.deepseek.com/test-asr) | 每小时音频 | 0.83元 | 0.43元 |
${sourceNoise}`;
}

async function compiled() {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: root, loader: "ts", contents: `
        export * from "./server/ds-pricing/deepseek.ts";
        export * from "./server/ds-pricing/store.ts";
        export * from "./server/ds-pricing/sync.ts";
        export * from "./server/ds-pricing/routes.ts";
        export { deepSeekVisionMeter } from "./server/ds-tools/charging.ts";
        export { quoteDsMeter, calculateQuotedSale } from "./server/contracts/ds-pricing.ts";
      `,
    },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

function markdownResponse(body, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": "text/markdown; charset=utf-8" } });
}

test("price catalog verifies daily CNY source, closes stale/missing quotes, and keeps immutable per-meter versions", async t => {
  const sync = await compiled();
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18", d1Databases: { DB: "ds-pricing-tests" },
    script: "export default { fetch() { return new Response(null); } };",
    outboundService() { assert.fail("Pricing verification tests use only synthetic documentation fixtures"); },
  }));
  t.after(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  const migration = await readFile(new URL("../../migrations/0054_ds_price_catalog.sql", import.meta.url), "utf8");
  await db.batch(unstable_splitSqlQuery(migration).map(statement => db.prepare(statement)));

  let outbound = 0;
  const importDay = (day, markdown, status = 200, delay = 2_000) => sync.synchronizeDeepSeekPrices(db, day, async (url, init) => {
    assert.equal(url, sourceUrl);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.Accept, "text/markdown");
    assert.equal(Object.hasOwn(init.headers, "Authorization"), false);
    outbound++;
    return markdownResponse(markdown, status);
  }, () => day + delay);
  const versionsAt = day => sync.loadCurrentReviewedPrices(db, day + 3_000);
  const publicAt = day => sync.readPublicPriceCatalog(db, day + 3_000);
  const findSearch = rows => rows.find(row => row.service === "standalone_search");
  const priceAt = day => db.prepare("SELECT COUNT(*) AS versions FROM ds_price_catalog_versions WHERE effective_from_ms<?").bind(day).first("versions");

  assert.equal(sync.dsPricingCron, "0 16 * * *");
  assert.equal(sync.beijingPricingDay(beijingMidnight - 1), beijingMidnight - tomorrow);
  assert.deepEqual(await sync.loadCurrentReviewedPrices(db, beijingMidnight + 3_000), []);
  assert.ok((await publicAt(beijingMidnight)).rows.every(row => row.state === "unavailable"));
  await assert.rejects(importDay(beijingMidnight + 1, syntheticCny()), { message: "PRICE_SYNC_SCHEDULE_INVALID" });
  assert.equal(outbound, 0);

  const first = await importDay(beijingMidnight, syntheticCny());
  assert.deepEqual(first, { state: "verified", recorded: true, changedScopes: 12, verifiedScopes: 12, unavailableScopes: 0 });
  const firstPrices = await versionsAt(beijingMidnight);
  const firstPublic = await publicAt(beijingMidnight);
  assert.equal(firstPublic.verifiedAt, beijingMidnight + 2_000);
  assert.equal(firstPublic.validUntil, beijingMidnight + tomorrow);
  assert.deepEqual(firstPublic.unavailableProviders, ["google", "openai"]);
  assert.equal(findSearch(firstPublic.rows).amount, "2");
  assert.equal(firstPublic.rows.find(item => item.service === "standalone_asr").amount, "1.66");
  assert.doesNotMatch(JSON.stringify(firstPublic), /api-docs|sourceUrl|snapshotSha256|priceMinorUnits|officialRate|procurement|supplierCost|grossMargin|promotion/iu);

  // The official Vision guide prices Flash images in the same model tokens.
  // Check the real charging helper resolves exactly one authoritative tariff
  // per input/output meter, with no alternate per-image/second token line.
  for (const meter of ["cached_input", "uncached_input", "output"]) {
    const vision = sync.deepSeekVisionMeter(meter);
    const published = firstPublic.rows.filter(row => row.model === vision.model && row.service === vision.service
      && row.meter === vision.meter && row.unit === vision.unit);
    assert.equal(published.length, 1);
    assert.equal(published[0].state, "published");
    const locked = sync.quoteDsMeter(firstPrices, vision, currency, beijingMidnight + 3_000);
    assert.equal(locked.status, "quoted");
    assert.equal(locked.quote.versionId, published[0].priceVersion);
    assert.ok(sync.calculateQuotedSale(locked.quote, published[0].units));
  }
  assert.ok(firstPublic.rows.filter(row => row.provider === "deepseek" && row.meter === "reasoning").every(row => row.state === "unavailable"));
  assert.equal(firstPublic.rows.filter(row => row.service === "standalone_asr").length, 1);
  const initialSearch = firstPrices.find(version => version.meter.service === "standalone_search");
  assert.equal((await importDay(beijingMidnight, syntheticCny({ search: "3元" }))).recorded, false);
  assert.equal(findSearch((await publicAt(beijingMidnight)).rows).amount, "2");

  const unchanged = beijingMidnight + tomorrow;
  assert.deepEqual(await sync.loadCurrentReviewedPrices(db, unchanged), []);
  const renewed = await importDay(unchanged, syntheticCny({ sourceNoise: "unrelated editorial change" }));
  assert.equal(renewed.changedScopes, 0);
  const renewedSearch = (await versionsAt(unchanged)).find(item => item.id === initialSearch.id);
  assert.equal(renewedSearch.effectiveFrom, initialSearch.effectiveFrom);
  assert.ok(renewedSearch.reviewedAt > initialSearch.reviewedAt);
  assert.notEqual(renewedSearch.terms.rates[0].receipt.snapshotSha256, initialSearch.terms.rates[0].receipt.snapshotSha256);
  assert.equal(await priceAt(unchanged + tomorrow), 12);

  const drifted = unchanged + tomorrow;
  const partial = await importDay(drifted, syntheticCny({ badSearch: true }));
  assert.equal(partial.unavailableScopes, 1);
  assert.equal(partial.changedScopes, 0);
  assert.equal(findSearch((await publicAt(drifted)).rows).state, "unavailable");
  assert.equal((await versionsAt(drifted)).length, 11);

  const newer = drifted + tomorrow;
  const changed = await importDay(newer, syntheticCny({ search: "1.07元" }));
  assert.equal(changed.changedScopes, 1);
  const changedPrice = findSearch((await publicAt(newer)).rows);
  assert.equal(changedPrice.amount, "2.14");
  assert.notEqual(changedPrice.priceVersion, initialSearch.id);
  assert.equal(await priceAt(newer + tomorrow), 13);
  const originalRow = await db.prepare("SELECT terms_json FROM ds_price_catalog_versions WHERE id=?").bind(initialSearch.id).first();
  assert.match(originalRow.terms_json, /"numerator":"100"/u);
  await assert.rejects(db.prepare("UPDATE ds_price_catalog_versions SET effective_from_ms=0 WHERE id=?").bind(initialSearch.id).run(),
    /PRICE_VERSION_IMMUTABLE/u);

  const reversion = newer + tomorrow;
  assert.equal((await importDay(reversion, syntheticCny())).changedScopes, 1);
  const revertedPrice = findSearch((await publicAt(reversion)).rows);
  assert.equal(revertedPrice.amount, "2");
  assert.notEqual(revertedPrice.priceVersion, initialSearch.id);
  assert.notEqual(revertedPrice.priceVersion, changedPrice.priceVersion);

  const errorDay = reversion + tomorrow;
  assert.equal((await importDay(errorDay, null, 302)).state, "source_unavailable");
  assert.ok((await publicAt(errorDay)).rows.every(row => row.state === "unavailable" && !Object.hasOwn(row, "amount")));
  assert.equal((await importDay(errorDay, "# 403 Access denied")).state, "format_changed");
  assert.equal((await importDay(errorDay, syntheticCny())).state, "verified");
  assert.equal((await publicAt(errorDay)).rows.filter(row => row.state === "published").length, 12);
  assert.equal(await priceAt(errorDay + tomorrow), 14);

  const rejecting = await sync.publicPriceCatalogRoute(new Request("https://example.test/api/prices?provider=deepseek"), { DB: db });
  assert.equal(rejecting.status, 400);
  const unsupported = await sync.publicPriceCatalogRoute(new Request("https://example.test/api/prices", { method: "POST" }), { DB: db });
  assert.equal(unsupported.status, 405);
  const anonymous = await sync.publicPriceCatalogRoute(new Request("https://example.test/api/prices"), {});
  assert.equal(anonymous.status, 200);
  assert.ok((await anonymous.json()).rows.every(row => row.state === "unavailable"));

  // The already-applied D1 schema persists CNY only. Selecting USD on a
  // D1-backed request cannot borrow a current CNY version.
  assert.deepEqual(await sync.loadCurrentReviewedPrices(db, errorDay + 3_000, "USD"), []);
  const usdUrl = "https://api-docs.deepseek.com/quick_start/pricing.md";
  const outboundUrls = [];
  const publicFetcher = async (url, init) => {
    assert.ok(url === sourceUrl || url === usdUrl);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.Accept, "text/markdown");
    assert.equal(Object.hasOwn(init.headers, "Authorization"), false);
    outboundUrls.push(url);
    return markdownResponse(url === usdUrl ? syntheticDeepSeekUsdPricing() : syntheticCny());
  };
  const justBeforeMidnight = errorDay + tomorrow - 2_000;
  const usdPrices = await sync.loadOfficialDeepSeekPrices("USD", publicFetcher, () => justBeforeMidnight);
  assert.equal(usdPrices.length, 12);
  assert.ok(usdPrices.every(price => price.currency.code === "USD" && price.effectiveUntil === errorDay + tomorrow
    && price.terms.rates.every(rate => rate.receipt.sourceUrl === usdUrl && /^[a-f0-9]{64}$/u.test(rate.receipt.snapshotSha256))));
  const usdAsr = usdPrices.find(row => row.meter.service === "standalone_asr");
  const usdQuery = usdPrices.find(row => row.meter.service === "standalone_search");
  const usdCode = { code: "USD", minorUnitExponent: 2 };
  const lock = sync.quoteDsMeter(usdPrices, usdQuery.meter, usdCode, justBeforeMidnight);
  assert.equal(lock.status, "quoted");
  assert.deepEqual(sync.calculateQuotedSale(lock.quote, "1000").minorUnits, { numerator: "94", denominator: "1" });
  assert.equal(sync.quoteDsMeter(usdPrices, usdQuery.meter, usdCode, errorDay + tomorrow).status, "blocked");
  assert.equal(sync.quoteDsMeter(usdPrices, usdQuery.meter, currency, justBeforeMidnight).status, "blocked");
  assert.equal(sync.quoteDsMeter(usdPrices, usdAsr.meter, usdCode, justBeforeMidnight).status, "quoted");
  assert.equal(sync.canonicalDeepSeekPriceModel("deepseek-v4-flash-vision-exp"), "deepseek-flash");
  assert.equal(sync.canonicalDeepSeekPriceModel("third-party-flash"), undefined);

  const readAt = errorDay + 30_000;
  const coldCny = await sync.loadOfficialDeepSeekPrices("CNY", publicFetcher, () => readAt);
  assert.equal(coldCny.length, 12);
  assert.ok(coldCny.every(price => price.currency.code === "CNY" && price.effectiveUntil === readAt + 5 * 60_000
    && price.terms.rates.every(rate => rate.receipt.sourceUrl === sourceUrl)));
  assert.deepEqual(await sync.loadOfficialDeepSeekPrices("EUR", publicFetcher, () => readAt), []);
  assert.deepEqual(outboundUrls, [usdUrl, sourceUrl]);
  assert.deepEqual(await sync.loadOfficialDeepSeekPrices("USD", async () => markdownResponse(syntheticCny()), () => readAt), []);
  assert.deepEqual(await sync.loadOfficialDeepSeekPrices("USD", async () => markdownResponse(null, 302), () => readAt), []);
  const changedLocale = await sync.loadOfficialDeepSeekPrices("USD", async () => markdownResponse(syntheticDeepSeekUsdPricing({ badSearch: true })), () => readAt);
  assert.equal(changedLocale.length, 11);
  assert.ok(!changedLocale.some(price => price.meter.service === "standalone_search"));
  assert.ok((await publicAt(errorDay)).rows.filter(row => row.state === "published").every(row => row.currency === "CNY" && row.provider === "deepseek"));
  assert.equal(await priceAt(errorDay + tomorrow), 14, "Cold-start sources do not write private USD or duplicate CNY D1 rows");
});
