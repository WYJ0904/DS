import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { seedDatabase } from "./fixtures.mjs";
import { migrateLocal, projectMigrations, withLocalDatabase } from "./local.mjs";
import { migrationNames, rows } from "./migrations.mjs";
import { databaseCopy, migratedState, migrationProject, snapshot, temporaryDirectory } from "./test-database.mjs";

const bundled = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents:
    'export * from "./server/ds-voice/production-store"; export { formalEligibilityTerms } from "./server/contracts/ds-eligibility";' },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { claimProductionVoiceDispatch: claim, formalEligibilityTerms, readProductionVoiceGate: gate, readProductionVoiceConsent: readConsent,
  reserveProductionVoiceRequest: reserve, setProductionVoiceConsent: consent, settleProductionVoiceRequest: settle } =
  await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64"));

const version = "2026-11-23-v2";
const issuer = "https://synthetic-aeris.example.test";
const daySeconds = 86_400;
const uniqueToken = () => randomBytes(32).toString("base64url");
const admission = (changes = {}) => ({ requestId: randomUUID(), version, operation: "tts", usdMicros: 100, cnyMicros: 200, ...changes });
const databaseTime = db => db.prepare("SELECT unixepoch() AS seconds").first("seconds");

async function newSession(db, userId) {
  const tokenDigest = uniqueToken();
  const now = await databaseTime(db);
  await db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
    .bind(tokenDigest, userId, issuer, userId, uniqueToken(), now - 1, now + 86_400).run();
  return { userId, tokenDigest };
}

async function makeActor(db, userId, role = "admin", qualifies = true, status = "active") {
  const email = userId + "@example.test";
  const now = await databaseTime(db);
  await db.batch([
    db.prepare("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,?,?,?)")
      .bind(userId, status, email, new Date(now * 1000).toISOString()),
    db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
    db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(userId, role),
    ...(qualifies ? [
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version,confirmed_at) VALUES(?,1,?,?)")
        .bind(userId, formalEligibilityTerms.version, now),
      db.prepare("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)")
        .bind(email, uniqueToken(), userId, userId),
    ] : []),
  ]);
  return newSession(db, userId);
}

async function openControl(db, settings = {}) {
  const {
    actorCount = 8, siteCount = 12, actorUsd = 1000, siteUsd = 1600,
    actorCny = 2000, siteCny = 4000, minInterval = 1, concurrency = 2,
  } = settings;
  await db.prepare(
    "UPDATE ds_voice_production_control SET enabled=1,actor_daily_requests=?,site_daily_requests=?," +
    "actor_daily_usd_micros=?,site_daily_usd_micros=?,actor_daily_cny_micros=?,site_daily_cny_micros=?," +
    "min_actor_interval_seconds=?,max_concurrent_requests=? WHERE id=1",
  ).bind(actorCount,siteCount,actorUsd,siteUsd,actorCny,siteCny,minInterval,concurrency).run();
}

async function waitForActorInterval(db, requestId) {
  const until = await db.prepare("SELECT r.reserved_at+c.min_actor_interval_seconds AS until_seconds " +
    "FROM ds_voice_production_requests r CROSS JOIN ds_voice_production_control c WHERE r.request_id=? AND c.id=1")
    .bind(requestId).first("until_seconds");
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await databaseTime(db) >= until) return;
    await delay(100);
  }
  assert.fail("D1 request interval did not expire");
}

test("0029 upgrades a populated D1 with a closed voice switch and exact legacy schema and data", { timeout: 90000 }, async t => {
  const names = await migrationNames(projectMigrations);
  const migration = "0029_ds_voice_production.sql";
  const boundary = names.indexOf(migration);
  assert.ok(boundary >= 0);
  const previous = await migrationProject(await temporaryDirectory(t), names.slice(0, boundary));
  await migrateLocal(previous);
  const before = await withLocalDatabase(previous, async db => {
    await seedDatabase(db);
    return snapshot(db);
  });
  await cp(join(projectMigrations, migration), join(previous.migrations, migration));
  const upgrade = await migrateLocal(previous);
  assert.deepEqual(upgrade.after.slice(0, -1), upgrade.before);
  await withLocalDatabase(previous, async db => {
    const after = await snapshot(db);
    assert.deepEqual(after.schema.filter(object => !object.name.startsWith("ds_voice_production_") &&
      !object.name.startsWith("sqlite_autoindex_ds_voice_production_")), before.schema);
    assert.deepEqual(after.data, before.data);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    assert.deepEqual(await rows(db, "SELECT enabled,actor_daily_requests,site_daily_requests,actor_daily_usd_micros,site_daily_usd_micros," +
      "actor_daily_cny_micros,site_daily_cny_micros FROM ds_voice_production_control"), [{
      enabled: 0, actor_daily_requests: 0, site_daily_requests: 0, actor_daily_usd_micros: 0, site_daily_usd_micros: 0,
      actor_daily_cny_micros: 0, site_daily_cny_micros: 0,
    }]);
    await assert.rejects(() => db.prepare("UPDATE ds_voice_production_control SET enabled=1 WHERE id=1").run(), /CHECK constraint failed/);
  });
  assert.match((await migrateLocal(previous)).stdout, /No migrations to apply/);
});

test("production voice reservations are authorized once and retain both costs after failure", { timeout: 90000 }, async t => {
  const baseline = await migratedState(await temporaryDirectory(t));

  await t.test("active staff, verified DS qualification and exact versioned consent persist and revalidate atomically", async subtest => {
    await databaseCopy(subtest, baseline, async db => {
      const staff = await makeActor(db, "voice-staff", "admin", true, "pending");
      const other = await makeActor(db, "voice-owner", "super_admin");
      const ordinary = await makeActor(db, "voice-ordinary", "user");
      const incomplete = await makeActor(db, "voice-unverified", "admin", false);
      assert.deepEqual(await gate(db, staff, version), { enabled: false, consented: false });
      await assert.rejects(() => consent(db, staff, version, true), { code: "VOICE_DISABLED" });
      await openControl(db, { minInterval: 2 });
      for (const actor of [ordinary,incomplete,{ ...staff, tokenDigest: other.tokenDigest }]) {
        assert.deepEqual(await gate(db, actor, version), { enabled: false, consented: false });
        await assert.rejects(() => consent(db, actor, version, true), { code: "VOICE_DISABLED" });
      }
      await assert.rejects(() => reserve(db, staff, admission()), { code: "VOICE_CONSENT_REQUIRED" });
      assert.deepEqual(await consent(db, staff, version, true), { version, accepted: true });
      assert.deepEqual(await consent(db, staff, version, true), { version, accepted: true });
      assert.equal((await rows(db, "SELECT revision FROM ds_voice_production_consents WHERE user_id=?", staff.userId)).length, 1);
      assert.deepEqual(await gate(db, await newSession(db, staff.userId), version), { enabled: true, consented: true });
      assert.deepEqual(await gate(db, other, version), { enabled: true, consented: false });
      await assert.rejects(() => reserve(db, staff, admission({ version: "2026-11-23-v3" })), { code: "VOICE_CONSENT_REQUIRED" });
      await assert.rejects(() => reserve(db, staff, admission({ cnyMicros: 0 })), { code: "VOICE_INVALID_REQUEST" });
      await assert.rejects(() => reserve(db, staff, admission({ usdMicros: 2.5 })), { code: "VOICE_INVALID_REQUEST" });

      const input = admission();
      const results = await Promise.allSettled([reserve(db, staff, input), reserve(db, staff, input)]);
      const reserved = results.find(result => result.status === "fulfilled")?.value;
      assert.ok(reserved);
      assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
      assert.equal(results.find(result => result.status === "rejected")?.reason.code, "VOICE_DUPLICATE_REQUEST");
      const beforeRevocation = await databaseTime(db);
      await consent(db, staff, version, false);
      assert.deepEqual(await gate(db, staff, version), { enabled: true, consented: false });
      await consent(db, staff, version, true);
      const evidence = await rows(db, "SELECT revision,revoked_at FROM ds_voice_production_consents ORDER BY revision");
      assert.equal(evidence[0].revision, 1);
      assert.ok(evidence[0].revoked_at >= beforeRevocation && evidence[0].revoked_at <= await databaseTime(db));
      assert.deepEqual(evidence[1], { revision: 2, revoked_at: null });
      await assert.rejects(() => claim(db, staff, reserved), { code: "VOICE_CONSENT_REQUIRED" });
      await settle(db, reserved, "failed");
      await assert.rejects(() => reserve(db, staff, admission()), { code: "VOICE_RATE_LIMIT" });
      await waitForActorInterval(db, reserved.requestId);

      const disabledAfterReserve = await reserve(db, staff, admission());
      await db.prepare("UPDATE ds_voice_production_control SET enabled=0 WHERE id=1").run();
      await assert.rejects(() => claim(db, staff, disabledAfterReserve), { code: "VOICE_DISABLED" });
      await openControl(db);
      await assert.rejects(() => claim(db, staff, disabledAfterReserve), { code: "VOICE_DISABLED" });
      await settle(db, disabledAfterReserve, "failed");
      await waitForActorInterval(db, disabledAfterReserve.requestId);

      const unqualifiedAfterReserve = await reserve(db, staff, admission());
      await db.prepare("UPDATE ds_age_attestation SET revoked_at=unixepoch() WHERE user_id=?").bind(staff.userId).run();
      await assert.rejects(() => claim(db, staff, unqualifiedAfterReserve), { code: "VOICE_DISABLED" });
      await settle(db, unqualifiedAfterReserve, "unknown");
      await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?").bind(staff.userId).run();
      await db.prepare("UPDATE ds_voice_production_control SET enabled=0 WHERE id=1").run();
      assert.deepEqual(await readConsent(db, staff, version), { version, accepted: true });
      assert.deepEqual(await consent(db, staff, version, false), { version, accepted: false });
      assert.deepEqual(await readConsent(db, staff, version), { version, accepted: false });
      assert.deepEqual(await gate(db, staff, version), { enabled: false, consented: false });

      await openControl(db);
      await consent(db, other, version, true);
      const revoked = await reserve(db, other, admission());
      await db.prepare("UPDATE ds_sessions SET revoked_at=unixepoch() WHERE token_digest=?").bind(other.tokenDigest).run();
      await assert.rejects(() => readConsent(db, other, version), { code: "SESSION_INVALID" });
      await assert.rejects(() => claim(db, other, revoked), { code: "VOICE_DISABLED" });
      await assert.rejects(() => reserve(db, other, admission()), { code: "VOICE_DISABLED" });
    });
  });

  await t.test("concurrent actors cannot overspend either currency; failure and unknown reserves remain charged", async subtest => {
    await databaseCopy(subtest, baseline, async db => {
      const one = await makeActor(db, "voice-budget-one");
      const two = await makeActor(db, "voice-budget-two");
      const three = await makeActor(db, "voice-budget-three");
      await openControl(db, { actorUsd: 500, siteUsd: 600, actorCny: 500, siteCny: 600 });
      for (const actor of [one,two,three]) await consent(db, actor, version, true);
      await assert.rejects(() => reserve(db, one, admission({ usdMicros: 501, cnyMicros: 1 })), { code: "VOICE_BUDGET_LIMIT" });
      await assert.rejects(() => reserve(db, one, admission({ usdMicros: 1, cnyMicros: 501 })), { code: "VOICE_BUDGET_LIMIT" });

      const pair = await Promise.allSettled([one,two].map(actor => reserve(db, actor, admission({ usdMicros: 350, cnyMicros: 100 }))));
      const winnerIndex = pair.findIndex(result => result.status === "fulfilled");
      assert.ok(winnerIndex >= 0);
      assert.equal(pair.filter(result => result.status === "fulfilled").length, 1);
      assert.equal(pair.find(result => result.status === "rejected")?.reason.code, "VOICE_BUDGET_LIMIT");
      const winner = [one,two][winnerIndex];
      const first = pair[winnerIndex].value;
      const claims = await Promise.allSettled([claim(db, winner, first), claim(db, winner, first)]);
      assert.equal(claims.filter(result => result.status === "fulfilled").length, 1);
      assert.equal(claims.find(result => result.status === "rejected")?.reason.code, "VOICE_DUPLICATE_REQUEST");
      await settle(db, first, "failed");
      await settle(db, first, "succeeded");
      await assert.rejects(() => reserve(db, three, admission({ usdMicros: 251, cnyMicros: 1 })), { code: "VOICE_BUDGET_LIMIT" });
      await assert.rejects(() => reserve(db, three, admission({ usdMicros: 1, cnyMicros: 501 })), { code: "VOICE_BUDGET_LIMIT" });
      const second = await reserve(db, three, admission({ usdMicros: 240, cnyMicros: 500 }));
      await claim(db, three, second);
      await settle(db, second, "unknown");
      await assert.rejects(() => reserve(db, three, admission({ requestId: second.requestId })), { code: "VOICE_DUPLICATE_REQUEST" });
      await assert.rejects(() => reserve(db, [one,two][1 - winnerIndex], admission({ usdMicros: 1, cnyMicros: 1 })), { code: "VOICE_BUDGET_LIMIT" });
      assert.deepEqual(await rows(db, "SELECT status,usd_micros,cny_micros FROM ds_voice_production_requests ORDER BY usd_micros DESC"), [
        { status: "failed", usd_micros: 350, cny_micros: 100 },
        { status: "unknown", usd_micros: 240, cny_micros: 500 },
      ]);
      await assert.rejects(() => db.prepare("UPDATE ds_voice_production_requests SET usd_micros=1").run(), /Invalid production voice request transition/);
      await assert.rejects(() => db.prepare("DELETE FROM ds_voice_production_requests").run(), /must be retained/);
    });
  });

  await t.test("D1 UTC rollover and session/lease expiry hold even when the Worker clock is stale", async subtest => {
    await databaseCopy(subtest, baseline, async db => {
      const one = await makeActor(db, "voice-day-one");
      const two = await makeActor(db, "voice-day-two");
      const three = await makeActor(db, "voice-day-three");
      const expired = await makeActor(db, "voice-expired-session");
      await openControl(db, { actorCount: 1, siteCount: 2, concurrency: 1 });
      for (const actor of [one,two,three,expired]) await consent(db, actor, version, true);

      const today = Math.floor(await databaseTime(db) / daySeconds);
      const prior = today * daySeconds - 120;
      const old = {
        requestId: randomUUID(), leaseId: randomUUID(), version,
        actorKey: createHash("sha256").update("ds-voice-production-actor-v1:" + one.userId).digest("base64url"),
      };
      await db.prepare(`INSERT INTO ds_voice_production_requests(request_id,actor_key,operation,policy_version,
        consent_revision,control_revision,usd_micros,cny_micros,reserved_at,day,lease_id,lease_expires_at,status)
        SELECT ?,?,'tts',?,1,revision,100,200,?,?,?,?,'reserved' FROM ds_voice_production_control WHERE id=1`)
        .bind(old.requestId,old.actorKey,version,prior,today - 1,old.leaseId,prior + 12).run();
      await db.prepare("UPDATE ds_sessions SET created_at=unixepoch()-100,expires_at=unixepoch()-1 WHERE token_digest=?")
        .bind(expired.tokenDigest).run();
      // Only the Worker clock is skewed. SQLite's unixepoch() still uses the actual D1 clock.
      subtest.mock.method(Date, "now", () => (prior + 1) * 1000);
      assert.deepEqual(await gate(db, expired, version), { enabled: false, consented: false });
      await assert.rejects(() => reserve(db, expired, admission()), { code: "VOICE_DISABLED" });
      await assert.rejects(() => claim(db, one, old), { code: "VOICE_DUPLICATE_REQUEST" });
      const first = await reserve(db, one, admission());
      await claim(db, one, first);
      await assert.rejects(() => reserve(db, two, admission()), { code: "VOICE_RATE_LIMIT" });
      await settle(db, first, "failed");
      const second = await reserve(db, two, admission());
      await assert.rejects(() => reserve(db, one, admission()), { code: "VOICE_BUDGET_LIMIT" });
      await assert.rejects(() => reserve(db, three, admission()), { code: "VOICE_BUDGET_LIMIT" });
      await claim(db, two, second);
      await settle(db, second, "succeeded");

      await assert.rejects(() => reserve(db, one, admission({ requestId: old.requestId })), { code: "VOICE_DUPLICATE_REQUEST" });
      assert.deepEqual(await rows(db, "SELECT day,status,usd_micros,cny_micros FROM ds_voice_production_requests ORDER BY day,status"), [
        { day: today - 1, status: "unknown", usd_micros: 100, cny_micros: 200 },
        { day: today, status: "failed", usd_micros: 100, cny_micros: 200 },
        { day: today, status: "succeeded", usd_micros: 100, cny_micros: 200 },
      ]);
    });
  });
});
