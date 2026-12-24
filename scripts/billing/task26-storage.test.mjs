import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { fixture, user, identity } from "../db/fixtures.mjs";
import { migrateLocal, projectMigrations, withLocalDatabase } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";
import { migrationProject, temporaryDirectory } from "../db/test-database.mjs";
import { applyFixtureMigrations } from "../db/task27/schema.mjs";
import { syntheticFxDocument } from "./ds-price-catalog-fixtures.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const modules = ["catalog-store", "daily", "deepseek", "fx", "manual-review", "routes", "sync"];
const { outputFiles } = await build({
  stdin: { resolveDir: root, contents: modules.map(name => 'export * from "./server/ds-pricing/' + name + '"').join("\n")
    + '\nexport { default as stagingMaintenance } from "./cloudflare/ds-chat-file-staging-maintenance";' },
  bundle: true, write: false, platform: "node", format: "esm",
});
const service = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const dayMs = 86_400_000;
const first = Date.parse("2026-11-27T16:00:00Z");
const model = "gemini-3.1-flash-lite";
const googleMeter = { provider: "google", service: "generate_content", model, meter: "output", unit: "token" };
const googleUrl = "https://aistudio.google.com/docs/pricing.md";

const deepseekDoc = [
  "# 模型 & 价格", "## Search 与 Fetch API 价格", "| 项目 | 计费单位 | 价格 |", "| --- | --- | --- |",
  "| Search API（文字） | 每 1,000 次成功请求 | 1元 |", "| Fetch API | 每 1,000 次成功请求 | 2元 |",
].join("\n");
function googleDoc(output, input = "$1") {
  return ["# Gemini Developer API pricing", '## Flash Lite {% id="' + model + '" %}',
    "[\x60" + model + "\x60](/docs/models/" + model + ")", '{% tab title="Standard" %}', "{% table %}",
    "* Feature", "* Free Tier", "* Paid Tier, per 1M tokens in USD", "---", "* Input price", "* Free", "* " + input,
    "---", "* Output price (including thinking tokens)", "* Free", "* " + output, "{% /table %}", "{% /tab %}"].join("\n");
}
function dailyFetcher({ fxDoc = syntheticFxDocument("2026-11-27", "1.4", "0.2"), output = "$2", input = "$1" } = {}) {
  return async url => {
    if (url === service.fxSourceUrl) return fxDoc ? Response.json(fxDoc) : new Response(null, { status: 503 });
    const document = url === service.deepSeekPricingSource ? deepseekDoc : url === googleUrl ? googleDoc(output, input) : null;
    return document ? new Response(document, { headers: { "content-type": "text/markdown" } }) : new Response(null, { status: 503 });
  };
}
const reference = ({ price, fx }) => ({ meter: price.meter, quotedAt: price.quotedAt, priceVersion: price.versionId,
  fxVersion: fx?.id ?? null, billedPriceVersion: price.kind === "included" ? price.billedPriceVersionId : null });

test("the Worker assigns a delayed midnight price and FX Cron to its Hong Kong business day", async t => {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default { fetch() { return new Response(null); } }",
    compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() }, r2Buckets: ["DS_CHAT_FILE_STAGING"], cf: false,
    outboundService() { assert.fail("The storage fixture cannot access the network"); },
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  await applyFixtureMigrations(db, "0068_ds_price_authorities.sql");
  const bucket = await runtime.getR2Bucket("DS_CHAT_FILE_STAGING");
  const day = Date.parse("2026-12-02T16:00:00Z");
  const delayed = day + 49_000;
  const checkedAt = delayed + 1755;
  t.mock.method(Date, "now", () => checkedAt);
  const realFetch = globalThis.fetch;
  const readPriceFixture = dailyFetcher({ fxDoc: syntheticFxDocument("2026-12-02", "1.4", "0.2") });
  let priceReads = 0;
  t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
    priceReads++;
    return readPriceFixture(url.href);
  });
  const installation = randomUUID();
  await db.prepare("INSERT INTO chat_file_staging_maintenance_guard (id,environment,installation_id,enabled)"
    + " VALUES (1,'production',?,1)").bind(installation).run();
  await bucket.put("ds-chat-file-control/v1/maintenance-scope", "production\n" + installation + "\nchat-file-staging");
  const env = {
    DB: db, DS_ENV: "production", DS_PRICING_SYNC_ENABLED: "true", DS_CHAT_FILE_STAGING: bucket,
    DS_CHAT_FILE_STAGING_MAINTENANCE_SCOPE_ID: installation,
  };
  const invoke = scheduledTime => {
    let work;
    service.stagingMaintenance.scheduled({ cron: service.dsPricingCron, scheduledTime }, env, {
      waitUntil(pending) { work = pending; },
    });
    assert.ok(work instanceof Promise);
    return work;
  };

  await assert.rejects(invoke(delayed - dayMs), /PRICE_SYNC_SCHEDULE_INVALID/);
  assert.equal(priceReads, 0);
  await invoke(delayed);
  const prices = await db.prepare("SELECT source_id,checked_at_ms FROM ds_price_sync_receipts"
    + " WHERE day_start_ms=? AND state='verified' ORDER BY source_id").bind(day).all();
  assert.deepEqual(prices.results, [
    { source_id: "deepseek_cny", checked_at_ms: checkedAt },
    { source_id: "google_usd", checked_at_ms: checkedAt },
  ]);
  const fx = await db.prepare("SELECT state,checked_at_ms FROM ds_price_fx_checks WHERE day_start_ms=?").bind(day).first();
  assert.deepEqual(fx, { state: "verified", checked_at_ms: checkedAt });
});

test("isolated D1 preserves 0054, publishes independent daily sources and replays immutable price/FX pairs", async t => {
  const names = (await migrationNames(projectMigrations)).filter(name => name < "0068_");
  const project = await migrationProject(await temporaryDirectory(t), names);
  await migrateLocal(project);
  await withLocalDatabase(project, async db => {
    const quote = (meter, time, quantity = "1000000") => service.quoteCurrentSale(db, meter, quantity, time);
    const sync = (day, options, ms = 1000) => service.synchronizePriceCatalog(db, day, dailyFetcher(options), () => day + ms);
    const legacyDay = first - dayMs;
    const legacy = await service.synchronizeDeepSeekPrices(db, legacyDay, dailyFetcher(), () => legacyDay + 1000);
    assert.equal(legacy.changedScopes, 2);
    const search = service.deepSeekPublicScopes.find(scope => scope.meter.service === "standalone_search").meter;
    const legacyQuote = await quote(search, legacyDay + 1001, "1000");
    assert.equal(legacyQuote.status, "quoted");
    const migration = await readFile(new URL("../../migrations/0068_ds_price_authorities.sql", import.meta.url), "utf8");
    await db.batch(unstable_splitSqlQuery(migration).map(sql => db.prepare(sql)));
    assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
    assert.deepEqual(await service.replayLockedSale(db, reference(legacyQuote.lock), "1000"), legacyQuote);

    let fetches = 0;
    await assert.rejects(service.synchronizePriceCatalog(db, first + 1, () => { fetches++; }, () => first + 100),
      /PRICE_SYNC_SCHEDULE_INVALID/);
    assert.equal(fetches, 0);
    assert.equal((await quote(googleMeter, first)).status, "blocked");
    await Promise.all([sync(first), sync(first)]);
    const verified = await db.prepare("SELECT source_id,count(*) AS n FROM ds_price_sync_receipts WHERE day_start_ms=? AND state='verified' GROUP BY source_id ORDER BY source_id")
      .bind(first).all();
    assert.deepEqual(verified.results, [{ source_id: "deepseek_cny", n: 1 }, { source_id: "google_usd", n: 1 }]);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_price_fx_checks WHERE day_start_ms=? AND state='verified'").bind(first).first("n"), 1);
    const old = await quote(googleMeter, first + 1001);
    assert.equal(old.status, "quoted");
    assert.deepEqual(old.amount.minorUnits, { numerator: "2800", denominator: "1" });
    const modelIds = [
      { provider: "deepseek", id: "synthetic-public-model", mode: "all" },
      { provider: "deepseek", id: "synthetic-staff-model", mode: "admins" },
      { provider: "google", id: "synthetic-google-model", mode: "all" },
    ];
    await db.batch([
      ...["deepseek", "google"].map(provider => db.prepare(`INSERT INTO ds_model_connections
        (provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
        VALUES (?,?,'enabled',?,?,1,1,1,?,unixepoch())`)
        .bind(provider, provider, "a".repeat(24), "b".repeat(16), randomUUID())),
      ...modelIds.map(({ provider, id, mode }) => db.prepare(`INSERT INTO ds_models
        (id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,chat_compatibility)
        VALUES (?,?,?,?,?,0,?,?,'text_chat')`)
        .bind(randomUUID(), provider, id, id, mode, randomBytes(32).toString("base64url"), randomUUID())),
    ]);
    const publicRows = (await service.readPublicPriceCatalog(db, first + 1001)).rows;
    const unknown = publicRows.filter(row => row.model === "synthetic-public-model");
    assert.equal(unknown.length, 3);
    assert.ok(unknown.every(row => row.state === "unavailable" && !("amount" in row)));
    assert.ok(publicRows.every(row => row.model !== "synthetic-staff-model" && row.model !== "synthetic-google-model"));
    const row = publicRows.find(item => item.model === model && item.meter === "output");
    assert.equal(row.amount, "28");
    assert.equal(row.priceVersion, old.lock.price.versionId);
    assert.equal(row.fxVersion, old.lock.fx.id);
    const reasoning = await quote({ ...googleMeter, meter: "reasoning" }, first + 1001);
    assert.equal(reasoning.lock.price.billedPriceVersionId, row.priceVersion);
    assert.deepEqual(reasoning.amount.minorUnits, { numerator: "0", denominator: "1" });
    assert.equal((await quote(search, first + 1001)).lock.price.versionId, legacyQuote.lock.price.versionId);

    const unchanged = first + dayMs;
    await sync(unchanged);
    const same = await quote(googleMeter, unchanged + 1001);
    assert.equal(same.lock.price.versionId, old.lock.price.versionId);
    assert.equal(same.lock.fx.id, old.lock.fx.id);
    assert.equal(same.lock.effectiveFrom, old.lock.effectiveFrom);
    assert.ok(same.lock.verifiedAt > old.lock.verifiedAt);
    await sync(unchanged, { output: "$5", fxDoc: syntheticFxDocument("2026-11-27", "1.5", "0.2") }, 2000);
    assert.deepEqual((await quote(googleMeter, unchanged + 2001)).amount, old.amount);
    await Promise.all([sync(unchanged, { fxDoc: null }, 3200), sync(unchanged, { fxDoc: null }, 3200)]);
    await sync(unchanged, { fxDoc: {} }, 4000);
    const fxAudit = await db.prepare("SELECT state,checked_at_ms AS at,snapshot_sha256 AS digest FROM ds_price_fx_checks WHERE day_start_ms=? ORDER BY checked_at_ms")
      .bind(unchanged).all();
    assert.deepEqual(fxAudit.results, [
      { state: "verified", at: unchanged + 1000, digest: same.lock.fx.snapshotSha256 },
      { state: "source_unavailable", at: unchanged + 3200, digest: null },
      { state: "format_changed", at: unchanged + 4000, digest: createHash("sha256").update("{}").digest("hex") },
    ]);
    const afterFailure = await quote(googleMeter, unchanged + 4001);
    assert.deepEqual(afterFailure.amount, same.amount);
    assert.equal(afterFailure.lock.fx.id, same.lock.fx.id);
    assert.equal(afterFailure.lock.validUntil, same.lock.validUntil);

    const changeFx = unchanged + dayMs;
    await sync(changeFx, { fxDoc: null });
    assert.equal((await quote(googleMeter, changeFx + 1001)).reason, "FX_UNVERIFIED");
    assert.equal((await quote(search, changeFx + 1001)).status, "quoted");
    const revised = { fxDoc: syntheticFxDocument("2026-11-27", "1.5", "0.2") };
    await sync(changeFx, revised, 2000);
    const changed = await quote(googleMeter, changeFx + 2001);
    assert.deepEqual(changed.amount.minorUnits, { numerator: "3000", denominator: "1" });
    assert.notEqual(changed.lock.fx.id, old.lock.fx.id);
    assert.equal(changed.lock.price.versionId, old.lock.price.versionId);
    assert.ok(changed.lock.effectiveFrom > old.lock.effectiveFrom);

    const changePrice = changeFx + dayMs;
    await sync(changePrice, { ...revised, output: "$3" });
    const latest = await quote(googleMeter, changePrice + 1001);
    assert.deepEqual(latest.amount.minorUnits, { numerator: "4500", denominator: "1" });
    assert.notEqual(latest.lock.price.versionId, old.lock.price.versionId);
    assert.equal(latest.lock.fx.id, changed.lock.fx.id);
    for (const historical of [old, reasoning, changed, latest]) {
      assert.deepEqual(await service.replayLockedSale(db, reference(historical.lock), "1000000"), historical);
    }
    assert.equal((await service.replayLockedSale(db, { ...reference(old.lock), fxVersion: latest.lock.fx.id }, "1000000")).reason,
      "LOCKED_VERSION_MISMATCH");
    await assert.rejects(db.prepare("UPDATE ds_price_fx_checks SET source_url='test' WHERE state='verified'").run(), /FX_CHECK_IMMUTABLE/);
    await assert.rejects(db.prepare("DELETE FROM ds_price_sync_scopes").run(), /PRICE_SCOPE_IMMUTABLE/);

    const partial = changePrice + dayMs;
    await sync(partial, { output: "format changed", fxDoc: syntheticFxDocument("2026-11-30", "1.4", "0.2") });
    assert.equal((await quote(googleMeter, partial + 1001)).status, "blocked");
    assert.equal((await quote({ ...googleMeter, meter: "uncached_input" }, partial + 1001)).status, "quoted");
    assert.equal((await quote(googleMeter, partial + dayMs)).status, "blocked");
    const actor = { userId: fixture.alice, tokenDigest: randomBytes(32).toString("base64url"), role: "admin" };
    await db.batch([user(db, { status: "active" }), identity(db),
      db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(actor.userId),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,unixepoch(),unixepoch()+300)")
        .bind(actor.tokenDigest, actor.userId, fixture.issuer, fixture.aliceSubject, randomBytes(32).toString("base64url")),
    ]);
    const text = googleDoc("format changed") + "\nReviewed output: 300 USD cents per 1M tokens";
    const body = { sourceId: "google_usd", scopeKey: service.priceScopeKey(googleMeter), sourceUrl: googleUrl,
      currency: "USD", complete: true, snapshotSha256: createHash("sha256").update(text).digest("hex"),
      rates: [{ id: "manual_list", basis: "list", priceForUnits: "1000000", priceMinorUnits: { numerator: "300", denominator: "1" } }] };
    const review = () => service.manualReviewPrice(db, actor, body, async () => new Response(text,
      { headers: { "content-type": "text/markdown" } }), () => partial + 3000);
    const reviews = await Promise.all([review(), review()]);
    assert.deepEqual(reviews.map(response => response.status).sort(), [200, 409]);
    const staffQuote = await quote(googleMeter, partial + 3001);
    assert.deepEqual(staffQuote.amount.minorUnits, { numerator: "4200", denominator: "1" });
    assert.equal((await quote(googleMeter, partial + 2999)).status, "blocked");
    assert.deepEqual(await service.replayLockedSale(db, reference(staffQuote.lock), "1000000"), staffQuote);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_price_sync_receipts WHERE reviewed_by=?").bind(actor.userId).first("n"), 1);

    const retryDay = partial + dayMs;
    const freshFx = syntheticFxDocument("2026-12-01", "1.4", "0.2");
    const inputMeter = { ...googleMeter, meter: "uncached_input" };
    await sync(retryDay, { output: "deferred table", fxDoc: freshFx });
    const verifiedInput = await quote(inputMeter, retryDay + 1000);
    assert.equal(verifiedInput.status, "quoted");
    assert.equal((await quote(googleMeter, retryDay + 1000)).status, "blocked");
    await Promise.all([sync(retryDay, { input: "$9", output: "$4", fxDoc: freshFx }, 4000),
      sync(retryDay, { input: "$9", output: "$4", fxDoc: freshFx }, 4000)]);
    const addedOutput = await quote(googleMeter, retryDay + 4001);
    assert.deepEqual(addedOutput.amount.minorUnits, { numerator: "5600", denominator: "1" });
    const stillOriginal = await quote(inputMeter, retryDay + 4001);
    assert.deepEqual(stillOriginal.amount, verifiedInput.amount);
    assert.equal(stillOriginal.lock.price.versionId, verifiedInput.lock.price.versionId);
    assert.equal(stillOriginal.lock.verifiedAt, verifiedInput.lock.verifiedAt);
    assert.equal((await quote(googleMeter, retryDay + 3999)).status, "blocked");
    assert.deepEqual(await service.replayLockedSale(db, reference(addedOutput.lock), "1000000"), addedOutput);
  });
});
