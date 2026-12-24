import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { randomToken } from "../auth/harness.mjs";
import { withLocalDatabase } from "./local.mjs";
import { migratedFixtureState, temporaryDirectory } from "./test-database.mjs";

const bundled = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: `
    export { authorizeChatAccess, chatUsagePolicy, freeMonth } from "./server/ds-chat/quota";
    export { finishGeneration, recordDispatch, reserveGeneration } from "./server/ds-chat/usage";
    export { dsUsagePolicy } from "./server/contracts/ds-eligibility";
  ` },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { authorizeChatAccess, chatUsagePolicy, freeMonth, finishGeneration, recordDispatch, reserveGeneration, dsUsagePolicy } =
  await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64"));
const model = {
  id: randomUUID(), provider: "deepseek", externalId: "deepseek-flash",
  revision: 1, credentialRevision: 1, discoveryGeneration: 1, thinkingCapability: { protocol: "deepseek-chat-completions" },
};
const configuration = { selection: { choice: "off", version: "fixture" }, parameters: { reasoning_effort: "none" }, outputTokenCap: 100 };
const evidence = { upstreamId: "fixture", inputTokens: 11, outputTokens: 4, cachedInputTokens: null, thinkingTokens: null, upstreamStatus: null };
const env = { DS_ENV: "preview", DS_CHAT_FREE_ENABLED: "true", DS_CHAT_FREE_MODEL_ID: model.id, DS_CHAT_FREE_TIME_ZONE: "Asia/Hong_Kong" };

const trialEnv = { DS_ENV: "production", DS_CHAT_LEGACY_TRIAL_ENABLED: "true" };

test("production trial keeps preexisting text choices and requires its own explicit flag", () => {
  const policy = chatUsagePolicy(trialEnv, false);
  assert.deepEqual(policy, { mode: "legacy" });
  assert.deepEqual(chatUsagePolicy({ ...trialEnv, DS_CHAT_LEGACY_TRIAL_ENABLED: "false" }, false), { mode: "unavailable" });
  assert.deepEqual(chatUsagePolicy({ ...trialEnv, DS_ENV: "disabled" }, false), { mode: "unavailable" });
  for (const DS_ENV of ["local", "preview"]) {
    assert.deepEqual(chatUsagePolicy({ ...trialEnv, DS_ENV }, false), { mode: "isolated" });
  }
  assert.deepEqual(chatUsagePolicy(trialEnv, true), { mode: "staff" });
  assert.deepEqual(chatUsagePolicy({ ...env, ...trialEnv }, false), chatUsagePolicy(env, false));
  assert.deepEqual(chatUsagePolicy({ ...trialEnv, DS_CHAT_FREE_ENABLED: "true" }, false), { mode: "unavailable" });
  for (const selected of [model, { ...model, provider: "google", externalId: "gemini-3.1-flash-lite" }]) {
    assert.deepEqual(authorizeChatAccess(policy, trialEnv, {}, selected, configuration, false), { mode: "legacy" });
  }
  assert.throws(() => authorizeChatAccess(policy, trialEnv, {}, model, { ...configuration, webMode: "read" }, false),
    { code: "PAID_CHAT_UNAVAILABLE" });
  assert.throws(() => authorizeChatAccess(policy, trialEnv, {}, model, configuration, true), { code: "PAID_CHAT_UNAVAILABLE" });
});

async function quotaActor(db, userId, staffRole) {
  const now = Math.floor(Date.now() / 1000);
  const issuer = "https://quota-fixture.example.test";
  const tokenDigest = randomToken();
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
    db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
    db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(tokenDigest, userId, issuer, userId, randomToken(), now - 1, now + 3600),
    ...(staffRole ? [db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(userId, staffRole)] : []),
  ]);
  return { userId, tokenDigest };
}

test("Workerd keeps the production trial rolling account and site caps atomic", { timeout: 90_000 }, async t => {
  const statePath = await migratedFixtureState(await temporaryDirectory(t));
  await withLocalDatabase({ statePath }, async db => {
    const first = await quotaActor(db, "trial-first");
    const second = await quotaActor(db, "trial-second");
    const third = await quotaActor(db, "trial-third");
    const staff = await quotaActor(db, "trial-admin", "admin");
    const now = Math.floor(Date.now() / 1000);
    const old = now - 86_500;
    const recent = now - 300;
    const access = authorizeChatAccess(chatUsagePolicy(trialEnv, false), trialEnv, {}, model, configuration, false);
    const make = () => ({ id: randomUUID(), model, purpose: "chat", configuration, access });
    const seed = (actor, quantity, at, purpose, outcome, accessClass) =>
      Array.from({ length: quantity }, () => db.prepare(`INSERT INTO ds_generation_events
        (id,user_id,model_id,provider,model_revision,credential_revision,purpose,started_at,lease_until,finished_at,outcome,access_class)
        VALUES(?,?,?,'deepseek',1,1,?,?,?,?,?,?)`).bind(randomUUID(), actor.userId, model.id, purpose, at, at + 90, at + 1, outcome, accessClass));
    await db.batch([
      ...seed(first, 2, old, "chat", "completed", "legacy"),
      ...seed(first, 19, recent, "chat", "failed", "legacy"),
      ...seed(staff, 29, recent, "model_test", "completed", "staff"),
    ]);
    const twentieth = make();
    await reserveGeneration(db, first, twentieth);
    await recordDispatch(db, first, twentieth.id);
    await finishGeneration(db, twentieth.id, "canceled", null, evidence, "stop");
    await assert.rejects(() => reserveGeneration(db, first, twentieth), { code: "DUPLICATE_REQUEST" });
    const capped = failure => failure.code === "GENERATION_LIMIT" && failure.status === 429 && failure.retryAfter > 0;
    await assert.rejects(() => reserveGeneration(db, first, make()), capped);
    const attempts = await Promise.allSettled([reserveGeneration(db, second, make()), reserveGeneration(db, third, make())]);
    assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
    assert.ok(capped(attempts.find(result => result.status === "rejected").reason));
    assert.equal(await db.prepare("SELECT count(*) AS count FROM ds_generation_events WHERE started_at>?").bind(now - 86400)
      .first("count"), 50);
    assert.equal(await db.prepare("SELECT count(*) AS count FROM ds_generation_events WHERE free_month IS NOT NULL OR free_token_hold IS NOT NULL")
      .first("count"), 0);
    await assert.rejects(() => reserveGeneration(db, staff, make()), { code: "CHAT_ACCESS_CHANGED" });
    await db.prepare("UPDATE ds_generation_events SET started_at=?,lease_until=?").bind(old, old + 90).run();
    const afterWindow = make();
    await reserveGeneration(db, first, afterWindow);
    assert.equal(await db.prepare("SELECT access_class AS access FROM ds_generation_events WHERE id=?").bind(afterWindow.id)
      .first("access"), "legacy");
  });
});

test("free chat requires the enabled lowest mode and uses the configured civil-month boundary", () => {
  assert.equal(freeMonth(new Date("2026-10-31T15:59:59Z"), "Asia/Hong_Kong"), "2026-10");
  assert.equal(freeMonth(new Date("2026-10-31T16:00:00Z"), "Asia/Hong_Kong"), "2026-11");
  assert.equal(freeMonth(new Date("2026-10-31T16:00:00Z"), "UTC"), "2026-10");
  assert.deepEqual(chatUsagePolicy({ DS_ENV: "production" }, false), { mode: "unavailable" });
  assert.deepEqual(chatUsagePolicy({ ...env, DS_CHAT_FREE_TIME_ZONE: "bogus" }, false), { mode: "unavailable" });
  assert.deepEqual(chatUsagePolicy(env, true), { mode: "staff" });
  const policy = chatUsagePolicy(env, false);
  assert.deepEqual(policy, { mode: "free", freeModelId: model.id, thinking: "off" });
  assert.throws(() => authorizeChatAccess(policy, env, {}, model, { ...configuration, webMode: "search" }, false),
    { code: "PAID_CHAT_UNAVAILABLE" });
  assert.throws(() => authorizeChatAccess(policy, env, {}, model, configuration, true), { code: "PAID_CHAT_UNAVAILABLE" });
  assert.throws(() => authorizeChatAccess(policy, env, {}, { ...model, id: randomUUID() }, configuration, false),
    { code: "PAID_CHAT_UNAVAILABLE" });
  assert.throws(() => authorizeChatAccess(policy, env, {}, model, { ...configuration, selection: { choice: "low" } }, false),
    { code: "PAID_CHAT_UNAVAILABLE" });
});

test("Workerd admission enforces five completed free requests across linked identities and separate technical controls", {
  timeout: 90_000,
}, async t => {
  const statePath = await migratedFixtureState(await temporaryDirectory(t));
  await withLocalDatabase({ statePath }, async db => {
    const now = Math.floor(Date.now() / 1000);
    const admin = await quotaActor(db, "quota-admin", "admin");
    const owner = await quotaActor(db, "quota-owner", "super_admin");
    const ordinary = await quotaActor(db, "quota-unpaid");
    const linked = await quotaActor(db, "quota-source");
    const linkedEmail = randomToken();
    const key = account => "ds-user-v1:" + account.userId;
    const free = (account, emailKey, sourceUserKeys = [], relatedEmailKeys = []) =>
      authorizeChatAccess(chatUsagePolicy(env, false), env,
        { policy: dsUsagePolicy, userKey: key(account), emailKey, sourceUserKeys, relatedEmailKeys, merges: [] },
        model, configuration, false);
    const ordinaryAccess = free(ordinary, randomToken(), [key(linked)], [linkedEmail]);
    const linkedAccess = free(linked, linkedEmail, [key(ordinary)], []);
    const make = (access, purpose = "chat") => ({ id: randomUUID(), model, purpose, configuration, access });
    async function settle(id, outcome = "completed") {
      await finishGeneration(db, id, outcome, outcome === "completed" ? null : "PROVIDER_UNAVAILABLE", evidence, "stop");
      // Simulate the next minute without changing the billing period or outcome.
      await db.prepare("UPDATE ds_generation_events SET started_at=? WHERE id=?").bind(now - 180, id).run();
    }
    const staff = { mode: "staff" };
    const seeded = (account, count, start, purpose) => Array.from({ length: count }, () => db.prepare(`INSERT INTO ds_generation_events
      (id,user_id,model_id,provider,model_revision,credential_revision,purpose,started_at,lease_until,finished_at,outcome)
      VALUES(?,?,?,'deepseek',1,1,?,?,?,?, 'completed')`).bind(randomUUID(), account.userId, model.id, purpose,
      start, start + 90, start + 1));
    await db.batch([
      ...seeded(admin, 26, now - 500, "chat"),
      ...seeded(owner, 28, now - 500, "chat"),
      ...seeded(admin, 5, now - 2, "model_test"),
    ]);
    const adminChat = make(staff);
    await reserveGeneration(db, admin, adminChat);
    await settle(adminChat.id);
    const ownerChat = make(staff);
    await reserveGeneration(db, owner, ownerChat);
    await settle(ownerChat.id);
    await assert.rejects(() => reserveGeneration(db, admin, make(staff, "model_test")),
      error => error.code === "GENERATION_RATE_LIMIT" && error.retryAfter > 0);
    await assert.rejects(() => reserveGeneration(db, ordinary, make(staff)), { code: "CHAT_ACCESS_CHANGED" });
    const failed = make(ordinaryAccess);
    await reserveGeneration(db, ordinary, failed);
    await recordDispatch(db, ordinary, failed.id);
    await assert.rejects(() => reserveGeneration(db, ordinary, failed), { code: "DUPLICATE_REQUEST" });
    await assert.rejects(() => reserveGeneration(db, ordinary, make(ordinaryAccess)),
      error => error.code === "GENERATION_IN_PROGRESS" && error.retryAfter > 0);
    await settle(failed.id, "failed");

    const canceled = make(ordinaryAccess);
    await reserveGeneration(db, ordinary, canceled);
    await settle(canceled.id, "canceled");
    for (let i = 0; i < 4; i++) {
      const input = make(linkedAccess);
      await reserveGeneration(db, linked, input);
      await settle(input.id);
    }
    const final = await Promise.allSettled([
      reserveGeneration(db, ordinary, make(ordinaryAccess)),
      reserveGeneration(db, linked, make(linkedAccess)),
    ]);
    assert.equal(final.filter(item => item.status === "fulfilled").length, 1);
    assert.equal(final.find(item => item.status === "rejected").reason.code, "FREE_MONTHLY_LIMIT");
    const reserved = await db.prepare("SELECT id FROM ds_generation_events WHERE access_class='free' AND outcome='started'").first();
    await settle(reserved.id);
    await assert.rejects(() => reserveGeneration(db, ordinary, make(ordinaryAccess)), { code: "FREE_MONTHLY_LIMIT" });
    const counts = (await db.prepare(`SELECT access_class AS class,outcome,count(*) AS quantity FROM ds_generation_events
      GROUP BY access_class,outcome ORDER BY class,outcome`).all()).results;
    assert.deepEqual(counts, [
      { class: "free", outcome: "canceled", quantity: 1 }, { class: "free", outcome: "completed", quantity: 5 },
      { class: "free", outcome: "failed", quantity: 1 }, { class: "legacy", outcome: "completed", quantity: 59 },
      { class: "staff", outcome: "completed", quantity: 2 },
    ]);
    await db.prepare("UPDATE ds_generation_events SET free_month='2000-01' WHERE access_class='free'").run();
    await reserveGeneration(db, ordinary, make(ordinaryAccess));
    assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
  });
});
