import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { migrationNames } from "./migrations.mjs";
import { syntheticWalletFunding } from "./task27/funding-fixture.mjs";
import { projectMigrations } from "./local.mjs";
import { syntheticDeepSeekUsdPricing } from "../billing/ds-price-catalog-fixtures.mjs";
import { join } from "node:path";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  stdin: { resolveDir: root, loader: "ts", contents: 'export * from "./server/ds-wallet/orders"; export { postWalletCorrection } from "./server/ds-wallet/ledger"; export * from "./server/ds-tools/charging"; export * from "./server/ds-tools/receipts"; export * from "./server/ds-tools/production-admission"; export { snapshot } from "./server/ds-eligibility/store"; export { beijingPricingDay, publishPriceObservation } from "./server/ds-pricing/store"; export { prepareCallSale } from "./server/ds-pricing/usage-sale"; export { dsUsagePolicy, formalEligibilityTerms } from "./server/contracts/ds-eligibility";' },
  bundle: true, format: "esm", platform: "neutral", write: false,
});
const { createWalletOrder, reviewWalletOrder, createProductionAdminToolCharging, createProductionSponsoredToolCharging, readProductionAdminToolPolicy, snapshot, beijingPricingDay, publishPriceObservation, dsUsagePolicy, formalEligibilityTerms, deepSeekAsrUsage, deepSeekToolMeter, deepSeekVisionMeter, readToolChargeReceipt, readUsageReceipts, reconcileMeteredTool, runMeteredTool, toolChargeState, toolChargingReady, withWalletPaidTools, prepareCallSale, postWalletCorrection } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64")
);
const baseNow = 1_796_000_000_000;
const usd = { code: "USD", minorUnitExponent: 2 };
const amount = (numerator, denominator = "1") => ({ currency: usd, minorUnits: { numerator, denominator } });
const receipt = {
  retrievedAt: baseNow - 30, sourceUrl: "https://api-docs.deepseek.com/quick_start/pricing/", snapshotSha256: "e".repeat(64),
};
const list = (id, numerator, denominator = "1") => ({
  id, basis: "list", priceForUnits: "1", priceMinorUnits: { numerator, denominator }, receipt,
});
const priced = (meter, id = "mock-price", rates = [list("small", "1", "7"), list("highest", "2", "7")]) => ({
  id, meter, currency: usd, review: "verified_complete", reviewedAt: baseNow - 20, effectiveFrom: baseNow - 20,
  effectiveUntil: baseNow + 300_000, terms: { kind: "priced", rates },
});
const search = deepSeekToolMeter("search");
const webCaps = [{ meter: search, maxUnits: "1" }];
const queryFingerprint = "a".repeat(64);
const scope = (key, overrides = {}) => ({ accountId: "first", key, operation: "search", inputDigest: queryFingerprint, ...overrides });
const deny = reason => ({ status: "blocked", reason });
const uncertain = reason => ({ status: "reconciliation_required", reason });
const duplicate = { status: "duplicate", reason: "TOOL_ALREADY_DISPATCHED" };
const measured = (meter, units, supplierRequestId = "supplier-call", value = "private-result") => ({
  status: "measured", value, usage: [{ meter, units }], supplierCost: { status: "unconfirmed", supplierRequestId },
});
const completed = (result, value) => {
  assert.equal(result.status, "complete");
  assert.equal(result.value, value);
  assert.match(result.receipt.usageEventId, /^[a-f0-9-]{36}$/u);
  return result.receipt;
};
const never = () => { throw Error("A provider call was not authorized"); };

function fixture(versions = [priced(search)]) {
  const state = { now: baseNow, authorizations: 0, reserves: [], releases: [], verifies: [], settlements: [] };
  const runtime = {
    mode: "isolated_mock",
    now: () => state.now,
    async authorize(attribution) {
      state.authorizations++;
      return { accountId: attribution.accountId, id: "approved-user", expiresAt: state.now + 60_000, currency: usd, versions };
    },
    wallet: {
      async reserve(input) {
        state.reserves.push(input);
        return { status: "reserved", reservation: { id: "hold-" + input.usageEventId, expiresAt: state.now + 60_000 } };
      },
      async verifyReservation(input) {
        state.verifies.push(input);
        return true;
      },
      async release(input) {
        state.releases.push(input);
      },
      async settle(input) {
        state.settlements.push(input);
        return { id: "settled-" + input.usageEventId };
      },
    },
  };
  return { runtime, state };
}

test("unified tool admission and reconciliation against migrated D1", async t => {
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18", d1Databases: { DB: "ds-tool-charge-test" },
    script: 'export default { fetch() { return new Response("test"); } };',
    outboundService() { throw Error("No external requests from tool charging tests"); },
  }));
  t.after(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  for (const migration of await migrationNames(projectMigrations)) {
    const previousSchema = migration === "0052_ds_tool_media_metering.sql";
    let previous;
    if (previousSchema) {
      await db.batch([
        db.prepare("INSERT INTO users(id,status) VALUES('earlier-tool-account','active')"),
        db.prepare("INSERT INTO ds_tool_charge_events(id,account_id,operation_key,operation,request_digest,state,reason,authorization_id,"
          + "quote_json,reservation_id,reservation_expires_at,provider_request_id,measured_json,settlement_id,created_at,deadline_at,updated_at)"
          + " VALUES('prior-receipt','earlier-tool-account','prior-operation','ocr',?,'settled',NULL,'prior-auth','{}','prior-hold',1,"
          + "'prior-supplier','{}','prior-debit',1,2,3)").bind("0".repeat(64)),
      ]);
      previous = await db.prepare("SELECT * FROM ds_tool_charge_events WHERE id='prior-receipt'").first();
    }
    const source = await readFile(join(projectMigrations, migration), "utf8");
    await db.batch(unstable_splitSqlQuery(source).map(statement => db.prepare(statement)));
    if (previousSchema) {
      const { activity, ...preserved } = await db.prepare("SELECT * FROM ds_tool_charge_events WHERE id='prior-receipt'").first();
      assert.equal(activity, null);
      assert.deepEqual(preserved, previous);
    }
  }
  await db.batch(["first", "second", "suspended"].map((id) => db.prepare("INSERT INTO users(id,status) VALUES(?,?)")
    .bind(id, id === "suspended" ? "suspended" : "active")));
  const receiptOf = (key, accountId = "first") => db.prepare("SELECT * FROM ds_tool_charge_events WHERE account_id=? AND operation_key=?")
    .bind(accountId, key).first();

  await t.test("closed runtime, authorization mismatch, inactive account, invalid caps, and unverifiable rates stop before a hold", async () => {
    const { runtime, state } = fixture();
    assert.equal(toolChargingReady(null), false);
    assert.equal(toolChargingReady({ mode: "production" }), false);
    assert.equal(toolChargingReady(runtime), true);
    assert.deepEqual(await runMeteredTool(db, scope("disabled"), null, webCaps, never), deny("BILLING_NOT_READY"));
    assert.deepEqual(await runMeteredTool(db, scope("wrong-meter"), runtime, [{ meter: deepSeekToolMeter("read"), maxUnits: "1" }], never),
      deny("TOOL_SCOPE_INVALID"));
    assert.deepEqual(await runMeteredTool(db, scope("wrong-cap"), runtime, [{ meter: search, maxUnits: "2" }], never), deny("TOOL_SCOPE_INVALID"));
    assert.deepEqual(await runMeteredTool(db, scope("wrong-owner", { accountId: "suspended" }), runtime, webCaps, never),
      deny("authorization_required"));
    for (const versions of [[], [priced(search), priced(search, "overlap")], [{ ...priced(search), effectiveUntil: baseNow }]]) {
      const unavailable = fixture(versions);
      assert.deepEqual(await runMeteredTool(db, scope("unavailable-price"), unavailable.runtime, webCaps, never), deny("PRICE_UNVERIFIED"));
      assert.equal(unavailable.state.reserves.length, 0);
    }
    const authorize = runtime.authorize;
    runtime.authorize = async attribution => ({ ...await authorize(attribution), accountId: "second" });
    assert.deepEqual(await runMeteredTool(db, scope("wrong-owner"), runtime, webCaps, never), deny("authorization_required"));
    assert.equal(state.reserves.length, 0);
    assert.equal(await receiptOf("disabled"), null);
  });

  await t.test("sale uses the locked highest list rate and actual usage, separate from supplier cost and account", async () => {
    const options = fixture([priced(search, "locked-version", [
      list("low", "1", "7"), list("high", "2", "7"), { ...list("promotion", "1"), basis: "promotion" },
    ])]);
    const { runtime, state } = options;
    const attribution = scope("search-one");
    const outcome = measured(search, "1");
    outcome.supplierCost = { status: "confirmed", supplierRequestId: "supplier-call", receiptId: "supplier-receipt", actualCost: amount("1", "7") };
    let dispatchedEvent;
    const result = completed(await runMeteredTool(db, attribution, runtime, webCaps, async ({ usageEventId }) => {
      dispatchedEvent = usageEventId;
      return outcome;
    }), "private-result");
    assert.equal(result.usageEventId, dispatchedEvent);
    assert.deepEqual(result, { usageEventId: dispatchedEvent, supplierRequestId: "supplier-call", state: "settled",
      usage: [{ meter: search, units: "1" }] });
    assert.deepEqual(await readToolChargeReceipt(db, attribution, webCaps), result);
    assert.equal(await readToolChargeReceipt(db, { ...attribution, accountId: "second" }, webCaps), null);
    assert.equal(await readToolChargeReceipt(db, { ...attribution, inputDigest: "f".repeat(64) }, webCaps), null);
    const row = await receiptOf(attribution.key);
    assert.equal(row.state, "settled");
    assert.equal(row.operation, "search");
    assert.equal(row.provider_request_id, "supplier-call");
    assert.equal(await toolChargeState(db, "first", attribution.key), "settled");
    assert.equal(await toolChargeState(db, "second", attribution.key), "no_charge");
    assert.match(row.request_digest, /^[a-f0-9]{64}$/u);
    assert.equal(JSON.stringify(row).includes("private-result"), false);
    assert.equal(JSON.stringify(row).includes(queryFingerprint), false);
    assert.deepEqual(state.reserves[0].price.maximumSale, amount("4", "7"));
    assert.equal(state.reserves[0].idempotencyKey, row.id + ":reserve");
    assert.equal(state.reserves[0].accountId, "first");
    assert.equal(state.settlements[0].idempotencyKey, row.id + ":settle");
    assert.deepEqual(state.settlements[0].usage.meters[0], { meter: search, priceVersionId: "locked-version", units: "1", sale: amount("4", "7") });
    assert.deepEqual(state.settlements[0].usage.supplierCost.actualCost, amount("1", "7"));
    assert.equal(state.settlements[0].usage.supplierCost.receiptId, "supplier-receipt");
    assert.equal(state.releases.length, 0);
    assert.deepEqual(await runMeteredTool(db, attribution, runtime, webCaps, never), duplicate);
    assert.deepEqual(await runMeteredTool(db, { ...attribution, inputDigest: "b".repeat(64) }, runtime, webCaps, never),
      deny("TOOL_OPERATION_CONFLICT"));
    assert.deepEqual(await runMeteredTool(db, { ...attribution, operation: "read" }, runtime, [{ meter: deepSeekToolMeter("read"), maxUnits: "1" }], never),
      deny("TOOL_OPERATION_CONFLICT"));
    assert.equal(state.reserves.length, 1);
    assert.equal(state.settlements.length, 1);
    completed(await runMeteredTool(db, { ...attribution, accountId: "second" }, runtime, webCaps,
      async () => measured(search, "1", "second-account-call", "another-result")), "another-result");
    assert.equal(state.settlements[1].accountId, "second");
    assert.notEqual((await receiptOf(attribution.key, "second")).id, row.id);
  });

  await t.test("concurrent attempts dispatch once, and an interrupted settlement retries only the debit", async () => {
    const { runtime, state } = fixture();
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    let finish;
    const supplier = new Promise(resolve => { finish = resolve; });
    let dispatches = 0;
    const attribution = scope("concurrent");
    const settle = runtime.wallet.settle;
    runtime.wallet.settle = async input => {
      if (!state.settlements.length) {
        state.settlements.push(input);
        return null;
      }
      return settle(input);
    };
    const job = runMeteredTool(db, attribution, runtime, webCaps, async () => {
      dispatches++;
      started();
      return supplier;
    });
    // Race the awaited entry against an early completion so a regression cannot hang this test.
    assert.equal(await Promise.race([entered.then(() => "dispatched"), job]), "dispatched");
    assert.deepEqual(await runMeteredTool(db, attribution, runtime, webCaps, never), duplicate);
    finish(measured(search, "1"));
    assert.deepEqual(await job, uncertain("TOOL_SETTLEMENT_PENDING"));
    assert.equal((await receiptOf(attribution.key)).state, "settlement_pending");
    assert.equal(await toolChargeState(db, "first", attribution.key), "unconfirmed");
    assert.equal(await readToolChargeReceipt(db, attribution, webCaps), null);
    state.now += 300_001;
    assert.deepEqual(await runMeteredTool(db, attribution, runtime, webCaps, never), duplicate);
    assert.equal((await receiptOf(attribution.key)).state, "settled");
    assert.deepEqual((await readToolChargeReceipt(db, attribution, webCaps)).usage, [{ meter: search, units: "1" }]);
    assert.equal(dispatches, 1);
    assert.equal(state.reserves.length, 1);
    assert.equal(state.settlements.length, 2);
    assert.equal(state.settlements[0].idempotencyKey, state.settlements[1].idempotencyKey);
    assert.deepEqual(state.settlements[0].usage, state.settlements[1].usage);
  });

  await t.test("wallet denials, expired or revoked authorization, and confirmed zero usage do not dispatch or debit incorrectly", async () => {
    for (const reason of ["authorization_required", "balance_insufficient", "budget_insufficient", "wallet_unavailable"]) {
      const { runtime, state } = fixture();
      runtime.wallet.reserve = async input => {
        state.reserves.push(input);
        return { status: reason };
      };
      assert.deepEqual(await runMeteredTool(db, scope("wallet-denied-" + reason), runtime, webCaps, never), deny(reason));
      assert.equal(state.reserves.length, 1);
      assert.equal(state.verifies.length, 0);
      assert.equal(state.releases.length, 0);
      assert.equal(state.settlements.length, 0);
    }
    const { runtime, state } = fixture();
    const original = runtime.authorize;
    runtime.authorize = attribution => state.verifies.length ? Promise.resolve(null) : original(attribution);
    assert.deepEqual(await runMeteredTool(db, scope("revoked"), runtime, webCaps, never), deny("authorization_required"));
    assert.equal((await receiptOf("revoked")).state, "released");
    assert.equal(state.releases.length, 1);
    assert.equal(state.settlements.length, 0);
    const expired = fixture();
    expired.runtime.wallet.verifyReservation = async () => { expired.state.now += 60_000; return true; };
    assert.deepEqual(await runMeteredTool(db, scope("expired-hold"), expired.runtime, webCaps, never), deny("authorization_required"));
    assert.equal((await receiptOf("expired-hold")).state, "released");
    const repriced = fixture();
    const firstAuthorization = repriced.runtime.authorize;
    repriced.runtime.authorize = async attribution => {
      const consent = await firstAuthorization(attribution);
      if (!repriced.state.verifies.length) return consent;
      return { ...consent, versions: [priced(search, "new-rate")] };
    };
    assert.deepEqual(await runMeteredTool(db, scope("price-changed-after-reserve"), repriced.runtime, webCaps, never), deny("PRICE_UNVERIFIED"));
    assert.equal((await receiptOf("price-changed-after-reserve")).state, "released");
    assert.equal(repriced.state.settlements.length, 0);
    const free = fixture();
    const noCharge = await runMeteredTool(db, scope("zero-measured"), free.runtime, webCaps,
      async () => ({ status: "no_charge", value: null, supplierRequestId: "confirmed-no-charge" }));
    const released = completed(noCharge, null);
    assert.equal(released.state, "no_charge");
    assert.deepEqual(released.usage, []);
    assert.equal(free.state.releases.length, 1);
    assert.equal(free.state.settlements.length, 0);
    assert.equal((await receiptOf("zero-measured")).state, "released");
  });

  await t.test("ambiguous dispatch or invalid usage holds budget for authoritative failure reconciliation", async () => {
    const { runtime, state } = fixture();
    const attribution = scope("too-many-units");
    assert.deepEqual(await runMeteredTool(db, attribution, runtime, webCaps, async () => measured(search, "2", "supplier-overcap")),
      uncertain("TOOL_USAGE_UNCONFIRMED"));
    assert.equal((await receiptOf(attribution.key)).state, "reconciliation_required");
    assert.equal(state.releases.length, 0);
    assert.equal(state.settlements.length, 0);
    assert.deepEqual(await runMeteredTool(db, attribution, runtime, webCaps, never), uncertain("TOOL_USAGE_UNCONFIRMED"));
    assert.deepEqual(await reconcileMeteredTool(db, attribution, runtime, webCaps, async () => measured(search, "1", "different-call")),
      uncertain("TOOL_USAGE_UNCONFIRMED"));
    assert.equal(state.settlements.length, 0);
    completed(await reconcileMeteredTool(db, attribution, runtime, webCaps, async (event, supplierId) => {
      assert.equal(supplierId, "supplier-overcap");
      assert.equal(event.accountId, "first");
      return measured(search, "1", supplierId);
    }), "private-result");
    assert.equal((await receiptOf(attribution.key)).state, "settled");
    assert.equal(state.settlements.length, 1);
    assert.deepEqual(await runMeteredTool(db, scope("timeout"), runtime, webCaps, async () => { throw Error("synthetic timeout"); }),
      uncertain("TOOL_USAGE_UNCONFIRMED"));
    assert.equal((await receiptOf("timeout")).state, "reconciliation_required");
    assert.equal(state.releases.length, 0);
  });

  await t.test("a lost reserve response and a lost release response are reconciled without retrying supplier dispatch", async () => {
    const { runtime, state } = fixture();
    runtime.wallet.reserve = async () => { throw Error("reservation may have happened"); };
    const original = runtime.wallet.release;
    runtime.wallet.release = async input => {
      if (!state.releases.length) {
        state.releases.push(input);
        throw Error("release may have happened");
      }
      return original(input);
    };
    const attribution = scope("lost-hold");
    assert.deepEqual(await runMeteredTool(db, attribution, runtime, webCaps, never), uncertain("TOOL_SETTLEMENT_PENDING"));
    const row = await receiptOf(attribution.key);
    assert.equal(row.state, "release_pending");
    assert.deepEqual(await reconcileMeteredTool(db, attribution, runtime, webCaps), duplicate);
    assert.equal((await receiptOf(attribution.key)).state, "released");
    assert.equal(state.releases[0].idempotencyKey, state.releases[1].idempotencyKey);
    assert.equal(state.releases[0].reserveIdempotencyKey, row.id + ":reserve");
    assert.equal(state.releases[0].reservationId, null);
  });

  await t.test("multi-meter parsing settles actual tokens and OCR settles only actual pages", async () => {
    const cached = deepSeekVisionMeter("cached_input");
    const uncached = deepSeekVisionMeter("uncached_input");
    const output = deepSeekVisionMeter("output");
    const ocr = deepSeekToolMeter("ocr");
    const caps = [cached, uncached, output].map(meter => ({ meter, maxUnits: "100" }));
    const { runtime, state } = fixture([
      priced(cached, "cached", [list("list", "1", "7")]), priced(uncached, "uncached", [list("list", "3", "7")]),
      priced(output, "output", [list("list", "9", "7")]), priced(ocr, "pages", [list("list", "1", "100")]),
    ]);
    const tokens = scope("sheet-text", { operation: "parse" });
    const usage = [{ meter: output, units: "2" }, { meter: uncached, units: "1" }, { meter: cached, units: "0" }];
    const result = await runMeteredTool(db, tokens, runtime, caps, async () => ({
      ...measured(output, "2", "flash-token-call"), usage,
    }));
    completed(result, "private-result");
    assert.deepEqual(state.settlements[0].usage.sale, amount("6"));
    assert.deepEqual(state.reserves[0].price.maximumSale, amount("2600", "7"));
    assert.deepEqual(await runMeteredTool(db, tokens, runtime, caps.slice().reverse(), never), duplicate);
    await runMeteredTool(db, scope("page-parse", { operation: "ocr" }), runtime, [{ meter: ocr, maxUnits: "1000" }],
      async () => measured(ocr, "2", "ocr-page-call"));
    assert.deepEqual(state.settlements[1].usage.sale, amount("1", "25"));
  });

  await t.test("video frames and audio are separate, only vendor token counts and rounded provider seconds settle", async () => {
    const audioMeter = deepSeekToolMeter("video_asr");
    assert.deepEqual(audioMeter, { provider: "deepseek", model: null, service: "standalone_asr", meter: "audio_duration", unit: "second" });
    for (const [duration, billed] of [[1, "1"], [1000, "1"], [1001, "2"], [3200, "4"], [120000, "120"]]) {
      assert.deepEqual(deepSeekAsrUsage(duration), { meter: audioMeter, units: billed });
    }
    for (const invalid of [null, "3200", 0, -1, 1.5, 120001, Infinity]) assert.equal(deepSeekAsrUsage(invalid), null);
    const audio = scope("video-audio-track", { operation: "video_asr" });
    const frames = scope("video-frame-sequence", { operation: "video_frames" });
    const audioCaps = [{ meter: audioMeter, maxUnits: "7" }];
    const visionCaps = ["uncached_input", "cached_input", "output"].map(name => ({ meter: deepSeekVisionMeter(name), maxUnits: "100" }));
    const { runtime, state } = fixture([
      priced(audioMeter, "duration-verified", [list("test-list", "1", "100")]),
      ...visionCaps.map(({ meter }, i) => priced(meter, "video-token-" + i, [list("test-list", "1", "7")])),
    ]);
    assert.deepEqual(await runMeteredTool(db, audio, runtime, [{ meter: audioMeter, maxUnits: "121" }], never), deny("TOOL_SCOPE_INVALID"));
    assert.deepEqual(await runMeteredTool(db, frames, runtime, audioCaps, never), deny("TOOL_SCOPE_INVALID"));
    const transcript = completed(await runMeteredTool(db, audio, runtime, audioCaps, async () => ({
      ...measured(audioMeter, "4", "test-audio-request", "transcript"), usage: [deepSeekAsrUsage(3200)],
    })), "transcript");
    assert.equal(transcript.state, "settled");
    assert.equal((await receiptOf(audio.key)).activity, "video_asr");
    assert.deepEqual(state.settlements[0].usage.sale, amount("2", "25"));
    const frameUsage = [{ meter: deepSeekVisionMeter("uncached_input"), units: "12" },
      { meter: deepSeekVisionMeter("cached_input"), units: "2" }, { meter: deepSeekVisionMeter("output"), units: "7" }];
    const described = completed(await runMeteredTool(db, frames, runtime, visionCaps, async () => ({
      status: "measured", value: "frame-description", usage: frameUsage,
      supplierCost: { status: "unconfirmed", supplierRequestId: "test-frames-request" },
    })), "frame-description");
    assert.equal((await receiptOf(frames.key)).activity, "video_frames");
    assert.deepEqual(state.settlements[1].usage.sale, amount("6"));
    assert.notEqual(transcript.usageEventId, described.usageEventId);
    assert.deepEqual(await runMeteredTool(db, audio, runtime, audioCaps, never), duplicate);
    assert.deepEqual(await runMeteredTool(db, frames, runtime, visionCaps, never), duplicate);
    assert.equal(state.settlements.length, 2);
  });
  await t.test("owner billing receipts show actual tools and final usage without internal terms, source content or real debit claims", async () => {
    const actor = async userId => {
      const tokenDigest = randomBytes(32).toString("base64url");
      const issuer = "https://identity.example.test";
      await db.batch([
        db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
        db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
          + " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)").bind(tokenDigest, userId, issuer, userId, randomBytes(32).toString("base64url")),
      ]);
      return { userId, tokenDigest };
    };
    const [first, second] = await Promise.all([actor("first"), actor("second")]);
    const generation = (id, account, purpose, seconds) => db.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,"
      + "credential_revision,purpose,started_at,lease_until,finished_at,outcome,external_model_id,input_tokens,output_tokens,"
      + "cached_input_tokens,thinking_tokens,upstream_id) VALUES(?,?,'model-fixture','deepseek',1,1,?,?,?+30,?+5,'completed',"
      + "'deepseek-flash',48,15,9,3,'provider-upstream-private-id')").bind(id, account, purpose, seconds, seconds, seconds);
    const at = Math.floor(baseNow / 1000) - 10;
    await db.batch([
      ...Array.from({ length: 26 }, (_, n) => generation("owner-chat-" + n, "first", "chat", at + n)),
      generation("private-model-test", "first", "model_test", at),
      generation("never-cross-other-user", "second", "chat", at),
    ]);
    const page = await readUsageReceipts(db, first);
    assert.equal(page.records.length, 25);
    assert.ok(page.nextCursor);
    const tail = await readUsageReceipts(db, first, page.nextCursor);
    const records = [...page.records, ...tail.records];
    assert.equal(new Set(records.map(item => item.id)).size, records.length);
    const chat = records.find(item => item.id === "owner-chat-0");
    assert.deepEqual(chat?.meters.map(({ meter, units }) => [meter, units]),
      [["input", "48"], ["cached_input", "9"], ["output", "15"], ["reasoning", "3"]]);
    assert.deepEqual(chat?.billing, { state: "payment_disabled", chargedAmount: null });
    const searchEntry = records.find(item => item.activity === "search" && item.billing.state === "synthetic_settlement");
    assert.deepEqual(searchEntry?.meters, [{ meter: "successful_requests", unit: "request", units: "1" }]);
    assert.equal(searchEntry?.billing.chargedAmount, null);
    assert.deepEqual(records.find(item => item.activity === "video_asr")?.meters,
      [{ meter: "audio_duration", unit: "second", units: "4" }]);
    assert.equal(records.find(item => item.activity === "video_frames")?.meters.length, 3);
    assert.equal(records.some(item => item.activity === "video_captions"), false);
    const publicBody = JSON.stringify(records);
    assert.doesNotMatch(publicBody, /private-model-test|never-cross-other-user|supplier-call|private-result|tool-price|supplierCost|officialRate|priceVersionId|request_digest|provider-upstream/u);
    assert.equal((await readUsageReceipts(db, second)).records.some(item => item.id.startsWith("owner-chat-")), false);
    assert.deepEqual(await readUsageReceipts(db, { userId: "first", tokenDigest: second.tokenDigest }), { records: [], nextCursor: null });
    await assert.rejects(() => readUsageReceipts(db, first, "invalid-cursor"), { code: "INVALID_CURSOR" });
  });
});

test("real admin supplier charging uses one atomic site cap without a customer debit", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18", d1Databases: { DB: "ds-admin-supplier-cap" },
    script: 'export default { fetch() { return new Response("test"); } };',
    outboundService() { throw Error("Admin supplier acceptance must not contact the network"); },
  }));
  t.after(() => app.dispose());
  const db = await app.getD1Database("DB");
  for (const migration of await migrationNames(projectMigrations)) {
    const source = await readFile(join(projectMigrations, migration), "utf8");
    await db.batch(unstable_splitSqlQuery(source).map(statement => db.prepare(statement)));
  }
  const actor = async (userId, role) => {
    const issuer = "https://identity.example.test";
    const tokenDigest = randomBytes(32).toString("base64url");
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
        + " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)").bind(tokenDigest, userId, issuer, userId, randomBytes(32).toString("base64url")),
      ...(role === "admin" ? [db.prepare("INSERT INTO ds_access_roles(user_id,role)VALUES(?,'admin')").bind(userId)] : []),
    ]);
    return { userId, tokenDigest, role };
  };
  const [owner, peer, ordinary] = await Promise.all([actor("admin-owner", "admin"), actor("admin-peer", "admin"), actor("regular", "user")]);
  const origin = "https://ds.thewyj.uk";
  const apiKey = "test-synthetic-admin-deepseek-credential";
  const at = Date.now() - 10_000;
  const version = (meter = search) => ({
    id: "synthetic-admin-tool-reviewed", meter, currency: usd, review: "verified_complete", reviewedAt: at,
    effectiveFrom: at, effectiveUntil: at + 300_000, terms: { kind: "priced", rates: [{
      ...list("reviewed-test-rate", "1"), receipt: { ...receipt, retrievedAt: at },
    }] },
  });
  const env = (opts = {}) => ({
    DS_ENV: "production", DS_AUTH_ORIGIN: origin, DS_ADMIN_REAL_TOOLS_ENABLED: "true", DB: db,
    DS_ADMIN_REAL_TOOLS_POLICY: JSON.stringify({ currency: "USD", singleMicros: 10_000, dailyMicros: 20_000,
      reviewedPrices: [version()], ...opts }),
  });
  const inputs = (overrides = {}) => ({
    env: env(), requestOrigin: origin, apiKey, actor: owner, requested: true, consented: true, fetcher: balance(),
    ...overrides,
  });
  const attributed = (key, account = owner) => scope(key, { accountId: account.userId });
  let balanceCalls = 0;
  let dispatches = 0;
  function balance(total = "1.00", patch = {}) {
    return async (url, init) => {
      balanceCalls++;
      assert.equal(url, "https://api.deepseek.com/user/balance");
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "manual");
      assert.equal(init.cache, "no-store");
      assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + apiKey);
      return Response.json({ is_available: true, balance_infos: [{ currency: "USD", total_balance: total,
        granted_balance: "0.00", topped_up_balance: total }], ...patch });
    };
  }
  async function vendor() {
    dispatches++;
    return measured(search, "1", "mock-vendor-evidence", "synthetic-production-tool-result");
  }
  const noReceipt = () => ({ status: "unknown", supplierRequestId: "synthetic-uncertain" });

  await t.test("formal origin, explicit demand, consent, role and independently reviewed price precede a balance check", async () => {
    const before = balanceCalls;
    assert.equal(readProductionAdminToolPolicy({ ...env(), DS_ADMIN_REAL_TOOLS_ENABLED: undefined }), null);
    assert.equal(readProductionAdminToolPolicy(env({ singleMicros: 100, dailyMicros: 99 })), null);
    assert.equal(readProductionAdminToolPolicy({ ...env(), DS_ENV: "preview" }), null);
    for (const options of [{ requested: false }, { consented: false }, { requestOrigin: "https://example.invalid" }, { actor: ordinary }]) {
      assert.equal(createProductionAdminToolCharging(inputs(options)), null);
    }
    const wrongRole = createProductionAdminToolCharging(inputs({ actor: { ...ordinary, role: "admin" } }));
    assert.deepEqual(await runMeteredTool(db, attributed("nonadmin", ordinary), wrongRole, webCaps, vendor), deny("authorization_required"));
    const wrongOwner = createProductionAdminToolCharging(inputs());
    assert.deepEqual(await runMeteredTool(db, attributed("wrong-owner", peer), wrongOwner, webCaps, vendor), deny("authorization_required"));
    for (const reviewedPrices of [[], [{ ...version(), effectiveUntil: at + 1 }], [{ ...version(), review: "unverified" }],
      [{ ...version(), terms: { kind: "priced", rates: [null] } }]]) {
      const runtime = createProductionAdminToolCharging(inputs({ env: env({ reviewedPrices }) }));
      assert.deepEqual(await runMeteredTool(db, attributed("no-reviewed-rate"), runtime, webCaps, vendor),
        deny(reviewedPrices.length ? "PRICE_UNVERIFIED" : "BILLING_NOT_READY"));
    }
    const tooLittle = createProductionAdminToolCharging(inputs({ env: env({ singleMicros: 9_999 }) }));
    assert.deepEqual(await runMeteredTool(db, attributed("single-cap"), tooLittle, webCaps, vendor), deny("budget_insufficient"));
    assert.equal(balanceCalls, before);
    assert.equal(dispatches, 0);
  });

  await t.test("insufficient, malformed, wrong-currency, stale or refused balance never dispatches", async () => {
    const conditions = [
      ["low", balance("0.009999"), "balance_insufficient"],
      ["zero", balance("0.00"), "balance_insufficient"],
      ["disabled", balance("1.00", { is_available: false }), "balance_insufficient"],
      ["malformed", balance("1,000"), "wallet_unavailable"],
      ["http", async () => Response.json({ error: "not available" }, { status: 503 }), "wallet_unavailable"],
      ["duplicate-currency", balance("1.00", { balance_infos: [{currency:"USD"},{currency:"USD"}] }), "wallet_unavailable"],
      ["wrongcurrency", balance("1.00", { balance_infos: [{currency:"CNY",total_balance:"1.00",granted_balance:"0.00",topped_up_balance:"1.00"}] }),
        "wallet_unavailable"],
      ["wrongtotal", balance("1.00", { balance_infos: [{currency:"USD",total_balance:"1.00",granted_balance:"0.01",topped_up_balance:"1.00"}] }),
        "wallet_unavailable"],
    ];
    for (const [name, fetcher, failure] of conditions) {
      const runtime = createProductionAdminToolCharging(inputs({ fetcher }));
      assert.deepEqual(await runMeteredTool(db, attributed("balance-" + name), runtime, webCaps, vendor), deny(failure));
    }
    let clock = Date.now();
    const stale = createProductionAdminToolCharging(inputs({ now: () => clock, fetcher: async (...args) => {
      const read = await balance()(...args);
      clock += 15_001;
      return read;
    } }));
    assert.deepEqual(await runMeteredTool(db, attributed("stale-balance"), stale, webCaps, vendor), deny("wallet_unavailable"));
    assert.equal(dispatches, 0);
  });

  await t.test("known no-charge releases the hold; ambiguous supplier dispatch retains liability across UTC days", async () => {
    const release = createProductionAdminToolCharging(inputs({ fetcher: balance("1.00", { balance_infos: [
      { currency: "USD", total_balance: "1.00", granted_balance: "0.00", topped_up_balance: "1.00" },
      { currency: "CNY", total_balance: "7.00", granted_balance: "0.00", topped_up_balance: "7.00" },
    ] }) }));
    assert.equal(release.verifiesCredential(apiKey), true);
    assert.equal(release.verifiesCredential(apiKey + "-other"), false);
    const result = await runMeteredTool(db, attributed("zero-charge"), release, webCaps,
      async () => ({ status: "no_charge", value: null }));
    assert.equal(completed(result, null).state, "no_charge");
    const uncertainCall = await runMeteredTool(db, attributed("unknown-charge"), release, webCaps, async () => noReceipt());
    assert.deepEqual(uncertainCall, uncertain("TOOL_USAGE_UNCONFIRMED"));
    await db.prepare("UPDATE ds_tool_charge_events SET created_at=1,updated_at=1 WHERE operation_key='unknown-charge'").run();
    const lowDaily = createProductionAdminToolCharging(inputs({ env: env({ dailyMicros: 10_000 }) }));
    assert.deepEqual(await runMeteredTool(db, attributed("new-day-same-liability"), lowDaily, webCaps, vendor), deny("budget_insufficient"));
    const fake = fixture([priced(search)]).runtime;
    assert.deepEqual(await runMeteredTool(db, attributed("unknown-charge"), fake, webCaps, vendor), deny("TOOL_OPERATION_CONFLICT"));
    assert.equal(dispatches, 0);
  });

  await t.test("concurrent accounts cannot spend above the shared hold cap, and measured results are labeled as real supplier usage", async () => {
    // The prior-day unresolved hold still consumes 10,000 of this day's 20,000 micros.
    const runtime1 = createProductionAdminToolCharging(inputs());
    const runtime2 = createProductionAdminToolCharging(inputs({ actor: peer }));
    const [first, second, third] = await Promise.all([
      runMeteredTool(db, attributed("concurrent-owner-a"), runtime1, webCaps, vendor),
      runMeteredTool(db, attributed("concurrent-peer", peer), runtime2, webCaps, vendor),
      runMeteredTool(db, attributed("concurrent-owner-b"), runtime1, webCaps, vendor),
    ]);
    assert.equal(dispatches, 1);
    assert.equal([first, second, third].filter(item => item.status === "complete").length, 1);
    assert.equal([first, second, third].filter(item => item.status === "blocked" && item.reason === "budget_insufficient").length, 2);
    const rows = (await db.prepare("SELECT id,account_id,quote_json,measured_json,settlement_id FROM ds_tool_charge_events WHERE state='settled'").all()).results;
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.settlement_id, "admin-usage:" + row.id);
    const durable = JSON.parse(row.quote_json);
    assert.equal(durable.fundingMode, "admin_supplier");
    assert.deepEqual({ currency: durable.supplierBudget.currency, reservedMicros: durable.supplierBudget.reservedMicros },
      { currency: "USD", reservedMicros: 10_000 });
    assert.deepEqual(JSON.parse(row.measured_json).supplierCost, { status: "unconfirmed", supplierRequestId: "mock-vendor-evidence" });
    const page = await readUsageReceipts(db, row.account_id === owner.userId ? owner : peer);
    const publicReceipt = page.records.find(item => item.id === row.id);
    assert.deepEqual(publicReceipt.billing, { state: "production_usage_recorded", chargedAmount: null });
    assert.deepEqual(publicReceipt.meters, [{ meter: "successful_requests", unit: "request", units: "1" }]);
    assert.doesNotMatch(JSON.stringify(publicReceipt), /supplierBudget|reservedMicros|balanceVerifiedAt|mock-vendor-evidence|officialRateId|synthetic-production-tool-result/u);
    assert.equal([...page.records].filter(item => item.billing.state === "synthetic_settlement").length, 0);
  });

  await t.test("role revoked during balance check never dispatches", async () => {
    const runtime = createProductionAdminToolCharging(inputs({ fetcher: async (...args) => {
      const response = await balance()(...args);
      await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=? AND role='admin'").bind(owner.userId).run();
      return response;
    } }));
    assert.deepEqual(await runMeteredTool(db, attributed("removed-during-balance"), runtime, webCaps, vendor), deny("authorization_required"));
    assert.equal(dispatches, 1);
  });
});

test("all qualified accounts share one safe platform sponsorship budget without wallet liability", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-18", d1Databases: { DB: "ds-platform-supplier-cap" },
    script: 'export default { fetch() { return new Response("test"); } };',
    outboundService() { throw Error("Platform sponsorship acceptance must not contact the network"); },
  }));
  t.after(() => app.dispose());
  const db = await app.getD1Database("DB");
  for (const migration of await migrationNames(projectMigrations)) {
    const sql = await readFile(join(projectMigrations, migration), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  async function actor(userId, isAdmin = false) {
    const issuer = "https://identity.example.test";
    const tokenDigest = randomBytes(32).toString("base64url");
    const emailKey = randomBytes(32).toString("base64url");
    const email = userId + "@example.test";
    await db.batch([
      db.prepare("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,?,?,datetime('now'))").bind(userId, isAdmin ? "active" : "pending", email),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
        + " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)").bind(tokenDigest, userId, issuer, userId, randomBytes(32).toString("base64url")),
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version)VALUES(?,1,?)")
        .bind(userId, formalEligibilityTerms.version),
      db.prepare("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id)VALUES(?,?,?,?)")
        .bind(email, emailKey, userId, userId),
      ...(isAdmin ? [db.prepare("INSERT INTO ds_access_roles(user_id,role)VALUES(?,'admin')").bind(userId)] : []),
    ]);
    const identity = { userId, tokenDigest };
    return { ...identity, emailKey, eligibilitySnapshot: (await snapshot(db, identity)).raw,
      usage: { policy: dsUsagePolicy, userKey: "ds-user-v1:" + userId, emailKey, sourceUserKeys: [], relatedEmailKeys: [], merges: [] } };
  }

  const [normal, peer, admin] = await Promise.all([actor("eligible-normal"), actor("eligible-peer"), actor("legacy-admin", true)]);
  const origin = "https://ds.thewyj.uk";
  const apiKey = "fixture-only-platform-deepseek-key";
  const at = Date.now() - 2_000;
  const reviewed = {
    ...priced(search), id: "mock-shared-search-version", reviewedAt: at, effectiveFrom: at, effectiveUntil: at + 300_000,
    terms: { kind: "priced", rates: [{ ...list("mock-supplier-list", "1"), receipt: { ...receipt, retrievedAt: at } }] },
  };
  const rawPolicy = JSON.stringify({ currency: "USD", singleMicros: 10_000, dailyMicros: 30_000, reviewedPrices: [reviewed] });
  const env = { DS_ENV: "production", DS_AUTH_ORIGIN: origin, DS_ADMIN_REAL_TOOLS_ENABLED: "true",
    DS_PLATFORM_SPONSORED_TOOLS_ENABLED: "true", DB: db };
  let balanceReads = 0, pricingReads = 0, dispatches = 0;
  const officialBalance = (currencies) => async (url, init) => {
    balanceReads++;
    assert.equal(url, "https://api.deepseek.com/user/balance");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + apiKey);
    return Response.json({ is_available: true, balance_infos: currencies.map(([currency, total]) => ({
      currency, total_balance: total, granted_balance: "0.00", topped_up_balance: total,
    })) });
  };
  const balance = officialBalance([["USD", "1.00"]]);
  const pricing = async (url, init) => {
    assert.equal(url, "https://api-docs.deepseek.com/quick_start/pricing.md");
    assert.equal(new Headers(init.headers).has("Authorization"), false);
    pricingReads++;
    return new Response(syntheticDeepSeekUsdPricing({ search: "$10" }), { headers: { "Content-Type": "text/markdown" } });
  };
  const sponsored = (who, modifications = {}) => createProductionSponsoredToolCharging({
    env, requestOrigin: origin, actor: who, apiKey, requested: true, consented: true, fetcher: balance,
    pricingFetcher: pricing, usage: who.usage, eligibilitySnapshot: who.eligibilitySnapshot, ...modifications,
  });
  const related = (key, who = normal) => scope(key, { accountId: who.userId });
  const knownTool = async () => {
    dispatches++;
    return measured(search, "1", "synthetic-platform-provider-id", "fixture sponsor answer");
  };

  await t.test("without a wallet, ordinary qualified users are eligible and stale or unapproved evidence is fail-closed", async () => {
    assert.equal(createProductionAdminToolCharging({ env, requestOrigin: origin, actor: { ...admin, role: "admin" }, apiKey,
      requested: true, consented: true, fetcher: balance }), null, "Sponsorship supersedes legacy admin entry");
    assert.equal(sponsored(normal, { consented: false }), null);
    assert.ok(sponsored(normal, { env: { ...env, DS_ADMIN_REAL_TOOLS_POLICY: undefined } }));
    assert.equal(sponsored(normal, { eligibilitySnapshot: peer.eligibilitySnapshot }), null);
    assert.deepEqual(await runMeteredTool(db, related("mismatched-identity", peer), sponsored(normal), webCaps, knownTool),
      deny("authorization_required"));
    assert.deepEqual(await runMeteredTool(db, related("duplicate-currency-rows"), sponsored(normal, {
      fetcher: officialBalance([["USD", "1.00"], ["USD", "1.00"]]),
    }), webCaps, knownTool), deny("DEEPSEEK_BALANCE_INVALID"));
    const cnyOnly = officialBalance([["USD", "0.00"], ["CNY", "2000001.00"]]);
    assert.deepEqual(await runMeteredTool(db, related("no-authoritative-current-cny"), sponsored(normal, {
      fetcher: cnyOnly, pricingFetcher: async () => new Response(null, { status: 404 }),
    }), webCaps, knownTool), deny("PRICE_UNVERIFIED"));
    const checkedAt = Date.now();
    const { receipt: _fixtureReceipt, ...officialRate } = list("single-cny-fixture", "1");
    const published = await publishPriceObservation(db, { dayStart: beijingPricingDay(checkedAt), checkedAt,
      snapshotSha256: "7".repeat(64), state: "verified", tariffs: [{ meter: search, rates: [officialRate] }] });
    assert.equal(published.recorded, true);
    const currentCny = sponsored(normal, { fetcher: cnyOnly });
    const eligibleCny = await currentCny.prepareSupplier({ accountId: normal.userId });
    assert.equal(eligibleCny.status, "ready");
    assert.equal(eligibleCny.lanes[0].observed.currency, "CNY");
    assert.equal(eligibleCny.lanes[0].observed.balanceMicros, "2000001000000");
    assert.equal(eligibleCny.lanes[0].authorization.versions.length, 1);
    const cnyNoCharge = await runMeteredTool(db, related("authoritative-current-cny"), currentCny, webCaps,
      async () => ({ status: "no_charge", value: null }));
    assert.equal(completed(cnyNoCharge, null).state, "no_charge");
    assert.equal(pricingReads, 0, "CNY current D1 catalog takes precedence");
    const stale = sponsored(normal, { fetcher: async (...args) => {
      const result = await balance(...args);
      await db.prepare("UPDATE ds_age_attestation SET revoked_at=unixepoch() WHERE user_id=? AND revoked_at IS NULL").bind(normal.userId).run();
      return result;
    } });
    assert.deepEqual(await runMeteredTool(db, related("revoked-after-balance"), stale, webCaps, knownTool), deny("authorization_required"));
    assert.equal(balanceReads, 5);
    assert.equal(dispatches, 0);
    await db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version)VALUES(?,1,?)")
      .bind(normal.userId, formalEligibilityTerms.version).run();
  });

  await t.test("one live balance includes settlement races, pending final model holds and competing ordinary accounts without a daily cap", async () => {
    const adminRuntime = createProductionAdminToolCharging({ env: { ...env, DS_PLATFORM_SPONSORED_TOOLS_ENABLED: "false", DS_ADMIN_REAL_TOOLS_POLICY: rawPolicy },
      requestOrigin: origin, actor: { ...admin, role: "admin" }, apiKey, requested: true, consented: true, fetcher: balance });
    completed(await runMeteredTool(db, related("paid-admin-earlier-today", admin), adminRuntime, webCaps, knownTool), "fixture sponsor answer");
    const current = Date.now();
    const finalId = "new-deepseek-final-request";
    await db.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,"
      + " started_at,lease_until,thinking_config_json) VALUES(?,?,'fixture-model','deepseek',1,1,'chat',unixepoch(),unixepoch()+600,"
      + " json_object('platformSponsoredTools',1))").bind(finalId, normal.userId).run();
    await db.prepare("INSERT INTO ds_sponsored_generation_holds(request_id,account_id,currency,reserved_micros,quote_json,"
      + " state,created_at,expires_at,updated_at) VALUES(?,?,'USD',10000,'{}','reserved',?,?,?)")
      .bind(finalId, normal.userId, current, current + 60_000, current).run();
    const resumed = { ...normal, eligibilitySnapshot: (await snapshot(db, normal)).raw };
    // The current balance already incorporates older settled usage even when
    // it occurred today. This row would block any retained daily cap.
    const old = current - 60_000;
    await db.prepare("INSERT INTO ds_tool_charge_events(id,account_id,operation_key,operation,request_digest,state,authorization_id,"
      + " quote_json,reservation_id,reservation_expires_at,measured_json,settlement_id,created_at,deadline_at,updated_at)"
      + " VALUES('old-administration',?,'old-reflected-bill','search',?,'settled','fixture-auth',?,'old-hold',?,'{}','old-walletless-usage',?,?,?)")
      .bind(admin.userId, "8".repeat(64), JSON.stringify({ fundingMode: "admin_supplier", supplierBudget: {currency:"USD",
        reservedMicros: 1_000_000_000 } }), old + 1_000, old, old + 1_000, old).run();
    const limited = officialBalance([["CNY", "0.01"], ["USD", "0.03"]]);
    const pennyShort = officialBalance([["CNY", "0.009999"], ["USD", "2.00"]]);
    assert.deepEqual(await runMeteredTool(db, related("cannot-combine-currencies"), sponsored(resumed, { fetcher: pennyShort }),
      webCaps, knownTool), deny("DEEPSEEK_BALANCE_INSUFFICIENT"));
    const rejected402 = sponsored(resumed, { fetcher: async () => new Response(null, { status: 402 }) });
    assert.deepEqual(await runMeteredTool(db, related("official-402"), rejected402, webCaps, knownTool),
      deny("DEEPSEEK_BALANCE_INSUFFICIENT"));
    const [one, two] = await Promise.all([
      runMeteredTool(db, related("normal-atomic-one"), sponsored(resumed, { fetcher: limited }), webCaps, knownTool),
      runMeteredTool(db, related("peer-atomic-two", peer), sponsored(peer, { fetcher: limited }), webCaps, knownTool),
    ]);
    assert.equal(dispatches, 2);
    assert.ok(pricingReads >= 2, "USD quotes came from the fixed current official document fixture");
    assert.equal([one, two].filter(item => item.status === "complete").length, 1);
    assert.equal([one, two].filter(item => item.status === "blocked" && item.reason === "DEEPSEEK_BALANCE_INSUFFICIENT").length, 1);
    const payee = one.status === "complete" ? normal : peer;
    const receiptId = [one, two].find(item => item.status === "complete").receipt.usageEventId;
    const event = await db.prepare("SELECT settlement_id AS id,quote_json AS audit FROM ds_tool_charge_events WHERE id=?").bind(receiptId).first();
    assert.equal(event.id, "sponsored-usage:" + receiptId);
    assert.deepEqual(JSON.parse(event.audit).supplierBudget.lanes.map(({currency,reservedMicros}) => [currency,reservedMicros]),
      [["CNY", 10_000], ["USD", 10_000]]);
    assert.doesNotMatch(event.audit, /balanceMicros/u);
    const entry = (await readUsageReceipts(db, payee)).records.find(item => item.id === receiptId);
    assert.deepEqual(entry.billing, { state: "platform_sponsored", chargedAmount: null });
    assert.deepEqual(entry.meters,[{ meter: "successful_requests", unit: "request", units: "1" }]);
    assert.doesNotMatch(JSON.stringify(entry), /reservedMicros|supplierBudget|synthetic-platform-provider-id/u);
    const finalReceipt = (await readUsageReceipts(db, normal)).records.find(item => item.id === finalId);
    assert.deepEqual(finalReceipt.billing, { state: "platform_sponsored", chargedAmount: null });
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings").first("n"), 0);

    // Even a future independently verified deposit must not charge a sponsor operation.
    const funding = await syntheticWalletFunding(db, { createWalletOrder, reviewWalletOrder });
    assert.ok(await funding(normal, normal.userId, 5, "alipay"));
    if (payee.userId !== normal.userId) assert.ok(await funding(payee, payee.userId, 5, "alipay"));
    for (const [target, who, activity] of [[receiptId, payee, "tool"], [finalId, normal, "chat"]]) {
      const hold = db.prepare("INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,quote_json,"
        + " maximum_micros,created_at,expires_at) VALUES(?,?,?,?,?,?,'{}',1000,1,2)")
        .bind("later:" + target, who.userId, activity, target, activity + ":" + target, "a".repeat(64));
      await assert.rejects(() => hold.run(), /DS_SPONSORED_NO_WALLET/u);
    }
    await assert.rejects(() => db.prepare("UPDATE ds_tool_charge_events SET quote_json=json_set(quote_json,"
      + " '$.fundingMode','account_funded') WHERE id=?").bind(receiptId).run(), /DS_TOOL_FUNDING_IMMUTABLE/u);
    await assert.rejects(() => db.prepare("UPDATE ds_generation_events SET thinking_config_json='{}' WHERE id=?").bind(finalId).run(),
      /DS_SPONSORED_FUNDING_IMMUTABLE/u);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings WHERE kind='usage'").first("n"), 0);
  });
  await t.test("a role-authorized tool uses platform funding and loses admission after demotion", async () => {
    const staff = await actor("unlimited-tool-staff", true);
    const runtime = sponsored(staff, { staff: true, unbilled: { scope: null },
      fetcher: officialBalance([["CNY", "1.00"], ["USD", "1.00"]]) });
    assert.equal(runtime.staff, true);
    assert.equal(runtime.unbilled, undefined);
    const scope = related("staff-platform-tool", staff);
    let sent = 0;
    const invoke = async ({ paidFetch }) => {
      await paidFetch(async () => {
        sent++;
        return new Response("synthetic", { headers: { "x-request-id": "staff-platform-supplier" } });
      })("https://api.deepseek.com/v1/tools/search", { method: "POST" });
      return { ...measured(search, "1", "staff-platform-supplier", "staff result"), rawUsage: { result_count: 1 } };
    };
    const tool = completed(await runMeteredTool(db, scope, runtime, webCaps, invoke), "staff result");
    assert.equal(await db.prepare("SELECT funding FROM ds_supplier_calls WHERE source_id=?").bind(tool.usageEventId).first("funding"),
      "platform_sponsored");
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings WHERE user_id=?").bind(staff.userId).first("n"), 0);
    await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?").bind(staff.userId).run();
    assert.deepEqual(await runMeteredTool(db, related("staff-demoted-tool", staff), runtime, webCaps, invoke), deny("authorization_required"));
    assert.equal(sent, 1);
  });

  await t.test("explicit wallet tool calls share supplier stock, settle once and retain ambiguous 2xx usage", async () => {
    const payer = await actor("paid-tool-wallet");
    const consumer = { ...env, DS_WALLET_CHARGING_ENABLED: "true" };
    const policy = { revision: 1, enabled: true, automatic: false, budgetMicros: "40000", committedMicros: "0" };
    await db.prepare("INSERT INTO ds_wallet_spending_consent(user_id,revision,budget_micros,enabled,automatic,changed_at)"
      + " VALUES(?,1,40000,1,0,?)").bind(payer.userId, Date.now()).run();
    const lockedSearch = await prepareCallSale(db, payer.userId, [{ meter: search, units: "1" }]);
    assert.ok(lockedSearch?.maximum);
    const runtime = (total = "1.00", options = {}) => withWalletPaidTools(
      sponsored(payer, { fetcher: officialBalance([["CNY", total], ["USD", "1.00"]]) }), {
        env: consumer, policy, giftEligible: true, lockedSales: { search: lockedSearch }, ...options,
      });
    let sent = 0;
    const fire = (supplierRequestId, empty = false) => async ({ paidFetch }) => {
      const transport = paidFetch(async () => {
        sent++;
        return new Response("synthetic", { headers: { "x-request-id": supplierRequestId } });
      });
      await transport("https://api.deepseek.com/v1/tools/search", { method: "POST" });
      return empty ? { status: "no_charge", value: null, supplierRequestId }
        : { ...measured(search, "1", supplierRequestId, "synthetic wallet result"), rawUsage: { result_count: 1 } };
    };
    const settledWallet = () => db.prepare("SELECT count(*) AS n FROM ds_wallet_call_settlements s JOIN ds_supplier_calls c"
      + " ON c.id=s.call_id WHERE c.account_id=?").bind(payer.userId).first("n");

    assert.equal(withWalletPaidTools(sponsored(payer), { env, policy, giftEligible: false }), null);
    assert.deepEqual(await runMeteredTool(db, related("wallet-empty", payer), runtime(), webCaps, fire("wallet-not-sent")),
      deny("balance_insufficient"));
    assert.equal(sent, 0);
    assert.equal(withWalletPaidTools(sponsored(payer), { env: consumer, policy, giftEligible: false }), null);
    assert.deepEqual(await runMeteredTool(db, related("wallet-missing-operation-lock", payer),
      runtime("1.00", { lockedSales: {} }), webCaps, fire("missing-lock-not-sent")), deny("PRICE_UNVERIFIED"));
    const fund = await syntheticWalletFunding(db, { createWalletOrder, reviewWalletOrder });
    assert.ok(await fund(payer, "paid-tool-cash-fixture", 9, "alipay"));
    await db.prepare("UPDATE ds_access_roles SET billing_adjust=1 WHERE user_id=?").bind(admin.userId).run();
    assert.equal((await postWalletCorrection(db, admin, { ownerId: payer.userId, kind: "gift", direction: "credit",
      amountMicros: "5000", operationKey: "paid-tool:gift", businessRef: "paid-tool:gift",
      evidenceDigest: "4".repeat(64), reason: "Synthetic low-tier tool credit" })).status, "posted");
    assert.deepEqual(await runMeteredTool(db, related("supplier-empty", payer), runtime("0.009999"), webCaps, fire("stock-not-sent")),
      deny("DEEPSEEK_BALANCE_INSUFFICIENT"));
    assert.deepEqual(await runMeteredTool(db, related("business-revoked", payer), runtime("1.00", { checkEligibility: async () => false }),
      webCaps, fire("revoked-not-sent")), deny("authorization_required"));
    assert.equal(sent, 0);

    const scope = related("wallet-tool-settle", payer);
    const run = () => runMeteredTool(db, scope, runtime(), webCaps, fire("supplier-wallet-tool-1"));
    const results = await Promise.all([run(), run()]);
    const accepted = results.find(result => result.status === "complete");
    assert.ok(accepted, JSON.stringify(results));
    const tool = completed(accepted, "synthetic wallet result");
    assert.equal(sent, 1);
    assert.equal((await run()).status, "duplicate");
    assert.equal(await settledWallet(), 1);
    const evidence = await db.prepare("SELECT c.id,c.reservation_id AS walletHold,t.reservation_id AS stockHold,"
      + " t.settlement_id AS posting,t.state AS toolState,h.state AS walletState,s.charged_micros,p.gift_micros"
      + " FROM ds_tool_charge_events t JOIN ds_supplier_calls c ON c.source_id=t.id"
      + " JOIN ds_wallet_holds h ON h.id=c.reservation_id JOIN ds_wallet_call_settlements s ON s.call_id=c.id"
      + " JOIN ds_wallet_postings p ON p.id=s.posting_id WHERE t.id=?").bind(tool.usageEventId).first();
    assert.equal(evidence.id, "tool_" + tool.usageEventId);
    assert.equal(evidence.stockHold, "supplier-hold:" + tool.usageEventId);
    assert.equal(evidence.posting, "usage:" + evidence.walletHold);
    assert.deepEqual([evidence.toolState, evidence.walletState, evidence.charged_micros, evidence.gift_micros],
      ["settled", "settled", 20_000, 5_000]);
    const businessReceipt = (await readUsageReceipts(db, payer)).records.find(item => item.id === tool.usageEventId);
    assert.equal(businessReceipt.billing.state, "wallet_settled");
    assert.deepEqual(businessReceipt.billing.chargedAmount.minorUnits, { numerator: "20000", denominator: "10000" });

    const uncertain = await runMeteredTool(db, related("wallet-tool-empty-2xx", payer), runtime(), webCaps,
      fire("supplier-wallet-tool-empty-2xx", true));
    assert.deepEqual(uncertain, { status: "reconciliation_required", reason: "TOOL_USAGE_UNCONFIRMED" });
    assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_holds WHERE user_id=? AND state='unknown'")
      .bind(payer.userId).first("n"), 1);
    assert.deepEqual(await runMeteredTool(db, related("wallet-tool-budget", payer), runtime(), webCaps, fire("budget-never-sent")),
      deny("budget_insufficient"));
    assert.equal(await settledWallet(), 1);
    assert.equal(sent, 2);
  });
});
