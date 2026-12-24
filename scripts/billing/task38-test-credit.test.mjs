import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "../db/task27/schema.mjs";

const { outputFiles } = await build({
  stdin: { contents: `
    export { grantWalletTestCredit } from "./server/ds-wallet/test-credit";
    export { reserveFundedUsage } from "./server/ds-wallet/store";
    export { listChatModels } from "./server/ds-models/store";
    export { reserveProductionVoiceRequest, settleProductionVoiceRequest } from "./server/ds-voice/production-store";
    export { readWalletSpendingPolicy } from "./server/ds-wallet/spending";
    export { readBusinessCommerce } from "./server/ds-business/commerce";
  `, resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts" },
  bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], write: false,
});
const { grantWalletTestCredit, readWalletSpendingPolicy, readBusinessCommerce, reserveFundedUsage, listChatModels,
  reserveProductionVoiceRequest, settleProductionVoiceRequest } =
  await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));

test("approved highest test tier posts once, stays outside cash revenue and preserves agreement and budget gates", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() }, script: "export default {fetch(){return new Response(null,{status:404})}}",
    outboundService() { throw new Error("Isolated wallet tests must not make external requests"); },
  }));
  t.after(() => app.dispose());
  const db = await app.getD1Database("DB");
  await applyFixtureMigrations(db);
  const issuer = "https://identity.example.invalid";
  async function account(userId, ageSeconds = 0) {
    const tokenDigest = randomBytes(32).toString("base64url");
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
      db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
        VALUES(?,?,?,?,?,unixepoch()-?,unixepoch()+600)`)
        .bind(tokenDigest, userId, issuer, userId, randomBytes(32).toString("base64url"), ageSeconds),
    ]);
    return { userId, tokenDigest };
  }
  const owner = await account("synthetic-task38-owner");
  const finance = await account("synthetic-task38-finance");
  const stale = await account("synthetic-task38-stale", 360);
  for (const actor of [finance, stale]) await db.prepare(
    "INSERT INTO ds_access_roles(user_id,role,billing_adjust) VALUES(?,'admin',1)").bind(actor.userId).run();
  const operationId = randomUUID();
  const grant = (actor, id = operationId) => grantWalletTestCredit(new Request("https://ds.example.invalid", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operationId: id }),
  }), db, actor, owner.userId);
  assert.equal((await grant(owner)).status, 403);
  assert.equal((await grant(stale)).status, 403);
  const [approved, replay] = await Promise.all([grant(finance), grant(finance)]);
  assert.equal(approved.status, 200);
  assert.equal(replay.status, 200);
  assert.deepEqual(await approved.json(), { operationId, paidMicros: "888000000", giftMicros: "112000000" });
  assert.equal((await grant(finance, randomUUID())).status, 409);
  const balance = await db.prepare("SELECT paid_micros,gift_micros FROM ds_wallet_split_balances WHERE owner_id=?").bind(owner.userId).first();
  assert.deepEqual(balance, { paid_micros: 888000000, gift_micros: 112000000 });
  assert.equal(await db.prepare("SELECT count(*) AS receipts FROM ds_wallet_funding_receipts").first("receipts"), 0);
  const digest = label => createHash("sha256").update(label).digest("hex");
  await assert.rejects(db.prepare(`INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,
    receiving_account_digest,transaction_digest,verification_digest,amount_micros,received_at,verified_at)
    VALUES('unexpected-cash',?,'unexpected-order','alipay',?,?,?,10000,unixepoch(),unixepoch())`)
    .bind(owner.userId, digest("receiving"), digest("transfer"), digest("verification")).run(), /DS_WALLET_TEST_ACCOUNT/u);
  const report = await readBusinessCommerce(db, { start: Date.now() - 10000, end: Date.now() + 10000, from: "2026-12-10", to: "2026-12-10" });
  assert.equal(report.ledger.movement.cashReceivedMicros, "0");
  assert.equal(report.ledger.closingPaidLiabilityMicros, "0");

  const env = { DS_TERMS_VERSION: "ds-terms-2026-12-v2" };
  assert.equal(await readWalletSpendingPolicy(db, owner, env), null);
  await db.prepare(`INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version)
    VALUES(?,1,?)`).bind(owner.userId, env.DS_TERMS_VERSION).run();
  const direct = await readWalletSpendingPolicy(db, owner, env);
  assert.equal(direct.enabled, true);
  assert.equal(direct.automatic, true);
  assert.equal(direct.budgetMicros, "0");
  assert.equal((await readWalletSpendingPolicy(db, owner)).enabled, false);
  const unlimited = { ...env, DS_WALLET_TEST_ACCOUNT_IDS: owner.userId, DS_WALLET_TEST_FUNDING_ENABLED: "true" };
  const noGrant = await account("synthetic-task38-no-grant");
  await db.batch([
    db.prepare("UPDATE ds_wallet_spending_consent SET budget_micros=123,unlimited_budget=0 WHERE user_id=?").bind(owner.userId),
    db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
      .bind(noGrant.userId, env.DS_TERMS_VERSION),
  ]);
  assert.equal((await readWalletSpendingPolicy(db, owner, env)).budgetMicros, "123");
  assert.equal((await readWalletSpendingPolicy(db, noGrant, { ...unlimited, DS_WALLET_TEST_ACCOUNT_IDS: noGrant.userId })).unlimitedTestFunds, undefined);
  const scoped = await readWalletSpendingPolicy(db, owner, unlimited);
  assert.equal(scoped.budgetMicros, "0");
  assert.equal(scoped.unlimitedTestFunds, true);
  await db.batch([
    db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,
      operation_id,discovered_at) VALUES('google','Synthetic Gemini','enabled',?,?,1,1,1,?,unixepoch())`)
      .bind(randomBytes(32).toString("base64url"), randomBytes(12).toString("base64url"), randomUUID()),
    db.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,chat_compatibility)
      VALUES(?,'google','gemini-3.1-flash-lite','Synthetic model','admins',0,?,?,'text_chat')`)
      .bind(randomUUID(), randomBytes(32).toString("base64url"), randomUUID()),
  ]);
  assert.deepEqual(await listChatModels(db, owner, false, env), []);
  assert.deepEqual(await listChatModels(db, noGrant, false, { ...unlimited, DS_WALLET_TEST_ACCOUNT_IDS: noGrant.userId }), []);
  assert.deepEqual((await listChatModels(db, owner, false, unlimited)).map(model => model.externalId), ["gemini-3.1-flash-lite"]);

  const at = Date.now();
  const expiresAt = at + 60000;
  const maximum = { currency: { code: "CNY", minorUnitExponent: 2 }, minorUnits: { numerator: "90000", denominator: "1" } };
  const operationKey = "task38-test-dispatch";
  const hold = {
    activity: "supplier_call", usageEventId: operationKey, operationKey, quoteDigest: digest(operationKey), maximum, expiresAt,
    supplierCall: {
      requestId: "task38-paid", sourceId: "task38-source", provider: "deepseek", model: "deepseek-flash", activity: "role_draft",
      authorizationId: "task38-direct",
      sale: { accountId: owner.userId, quotedAt: at, validUntil: expiresAt, estimated: null, maximum, lines: [{
        reference: { meter: { provider: "deepseek", model: "deepseek-flash", service: "chat_completions", meter: "output", unit: "token" },
          quotedAt: at, priceVersion: "synthetic-test-credit-price", fxVersion: null, billedPriceVersion: null },
        units: "90000", amount: maximum,
      }] },
      consent: { revision: scoped.revision, automatic: false, giftEligible: false, termsVersion: env.DS_TERMS_VERSION },
    },
  };
  const [first, duplicate] = await Promise.all([
    reserveFundedUsage(db, owner, { ...hold, replenishTestFunds: true }),
    reserveFundedUsage(db, owner, { ...hold, replenishTestFunds: true }),
  ]);
  assert.equal(first.status, "reserved");
  assert.deepEqual(duplicate, first);
  assert.deepEqual(await db.prepare(`SELECT count(*) AS count,sum(amount_micros) AS micros FROM ds_wallet_postings
    WHERE user_id=? AND id LIKE 'test-reserve:%'`).bind(owner.userId).first(), { count: 1, micros: 12000000 });
  assert.deepEqual(await db.prepare(`SELECT paid_available_micros,gift_available_micros FROM ds_wallet_split_balances
    WHERE owner_id=?`).bind(owner.userId).first(), { paid_available_micros: 0, gift_available_micros: 112000000 });
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_access_roles WHERE user_id=?").bind(owner.userId).first("n"), 0);
  const email = "task38-voice@example.test";
  await db.batch([
    db.prepare("UPDATE users SET verified_email=?,email_verified_at=datetime('now') WHERE id=?").bind(email, owner.userId),
    db.prepare("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)")
      .bind(email, randomBytes(32).toString("base64url"), owner.userId, owner.userId),
    db.prepare(`UPDATE ds_voice_production_control SET enabled=1,actor_daily_requests=1,site_daily_requests=2,
      actor_daily_usd_micros=100,site_daily_usd_micros=100,actor_daily_cny_micros=100,site_daily_cny_micros=100,
      min_actor_interval_seconds=1 WHERE id=1`),
  ]);
  const voiceActor = { ...owner, termsVersion: env.DS_TERMS_VERSION };
  const voice = (testFunding = false) => reserveProductionVoiceRequest(db, voiceActor,
    { requestId: randomUUID(), version: "2026-11-23-v2", operation: "asr", usdMicros: 1, cnyMicros: 1 }, true, testFunding);
  await settleProductionVoiceRequest(db, await voice(), "failed");
  await new Promise(resolve => setTimeout(resolve, 1100));
  await assert.rejects(voice(), { code: "VOICE_BUDGET_LIMIT" });
  await settleProductionVoiceRequest(db, await voice(true), "failed");
  await new Promise(resolve => setTimeout(resolve, 1100));
  await assert.rejects(voice(true), { code: "VOICE_BUDGET_LIMIT" });
  await db.prepare("UPDATE ds_age_attestation SET revoked_at=unixepoch() WHERE user_id=?").bind(owner.userId).run();
  assert.equal(await readWalletSpendingPolicy(db, owner, env), null);
});
