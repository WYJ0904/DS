import assert from "node:assert/strict";
import { cp, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { before, test } from "node:test";
import { migrateLocal, projectConfig, withLocalDatabase } from "../db/local.mjs";
import { authMigration, initialMigration, roleKeyMigration, rows } from "../db/migrations.mjs";
import { migratedState, migrationProject, temporaryDirectory } from "../db/test-database.mjs";
import { buildWorker, cookies, loginCookie, now, randomToken, request, sessionCookie, sha256, startPages, valueOf } from "./harness.mjs";
import { fixturePassword, startProvider } from "./native-provider.mjs";

const cleanup = [];
let directory;
let statePath;
let origin;
let provider;
let workerSource;

before(async (t) => {
  t.after(async () => {
    const results = await Promise.allSettled(cleanup.reverse().map(stop => stop()));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  });
  directory = await temporaryDirectory(t);
  await cp(projectConfig, join(directory, "wrangler.jsonc"));
  const [worker, migrated] = await Promise.all([buildWorker(directory), migratedState(directory)]);
  workerSource = await readFile(worker, "utf8");
  statePath = migrated;
  provider = await startProvider(cleanup);
  origin = await startPages(cleanup, directory, statePath, "local", provider.bindings);
  provider.register(origin);
});

function post(path, input, jar = [], headers = {}) {
  return request(origin, path, { method: "POST", cookie: jar, headers: {
    "Content-Type": "application/json", ...headers,
  }, body: JSON.stringify(input) });
}

const loginRequest = (name, jar = [], password = fixturePassword) =>
  post("/api/auth/login", { username: name, secret: password }, jar);
const session = (cookie) => request(origin, "/api/auth/session", { cookie: cookie ? [cookie] : [] });
const actorOperation = (actor, operation, input = {}) =>
  post("/api/auth/account", { context: actor.accountContext, operation, input }, [actor.cookie]);
const appDb = (action) => withLocalDatabase({ statePath }, action);

async function verify(response, status, payload) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(await response.json(), payload);
}

function secure(response, name) {
  const header = response.headers.getSetCookie().find(line => line.startsWith(name + "="));
  assert.ok(header);
  for (const field of ["; Path=/", "; Secure", "; HttpOnly", "; SameSite=Lax"]) assert.ok(header.includes(field));
  assert.doesNotMatch(header, /;\s*Domain=/i);
}

async function login(name, incoming = []) {
  const response = await loginRequest(name, incoming);
  await verify(response, 200, { stage: "authenticated" });
  secure(response, sessionCookie);
  const [cookie] = cookies(response);
  const details = await session(cookie);
  assert.equal(details.status, 200);
  const payload = await details.json();
  assert.equal(payload.status, "authenticated");
  return { cookie, ...payload };
}

test("native login establishes a host-only session and stable DS subject with no credentials in the response or D1", async () => {
  await verify(await session(), 200, { status: "signed_out" });
  const actor = await login("synthetic-first");
  assert.equal(actor.eligibility, "email_verification_required");
  assert.deepEqual(actor.attestation, { declared18OrOlder: false, acceptedTermsVersion: null });
  await appDb(async db => {
    assert.deepEqual(await rows(db, "SELECT user_id FROM aeris_identities WHERE subject = ?", "synthetic-first"), [{ user_id: actor.userId }]);
    const saved = await rows(db, "SELECT token_digest FROM ds_sessions WHERE user_id = ?", actor.userId);
    assert.equal(saved[0].token_digest, sha256(valueOf(actor.cookie)));
    assert.equal((await rows(db, "SELECT count(*) AS n FROM ds_login_transactions"))[0].n, 0);
  });
  await verify(await post("/api/chat", { eligible: true, role: "admin" }, [actor.cookie]),
    403, { error: "ELIGIBILITY_REQUIRED", eligibility: "email_verification_required" });
});

test("rolling DS sessions renew for foreground activity only and expire at the 12-hour idle boundary", async () => {
  const subject = "synthetic-rolling-session";
  provider.configure(subject, { rolling: true });
  const actor = await login(subject);
  const token = sha256(valueOf(actor.cookie));
  const interval = 43_200;
  const read = () => appDb(db => db.prepare(`
    SELECT created_at, last_activity_at, expires_at, grant_expires_at, grant_source_expires_at
    FROM ds_sessions WHERE token_digest = ?
  `).bind(token).first());
  const activity = (headers = {}, body) => request(origin, "/api/auth/session/activity", {
    method: "POST", cookie: [actor.cookie], headers: { "X-DS-Account-Context": actor.accountContext, ...headers }, body,
  });

  const initial = await read();
  assert.equal(actor.expiresAt, initial.created_at + interval);
  assert.equal(initial.expires_at, actor.expiresAt);
  assert.ok(initial.grant_expires_at > actor.expiresAt);
  assert.ok(initial.grant_source_expires_at > initial.grant_expires_at);
  const other = await login("synthetic-rolling-context-mismatch");
  await verify(await activity({ Origin: "https://unregistered.example" }), 403, { error: "CSRF_REJECTED" });
  await verify(await activity({ "X-DS-Account-Context": other.accountContext }), 409, { error: "ACCOUNT_CONTEXT_CHANGED" });
  await verify(await activity({}, "unexpected"), 400, { error: "INVALID_REQUEST" });

  const time = now();
  const earlier = time - 9 * 3600;
  const oldLease = time + 3 * 3600 + 1800;
  provider.ageGrant(subject, oldLease);
  await appDb(db => db.prepare("UPDATE ds_sessions SET created_at = ?, expires_at = ?, grant_expires_at = ? WHERE token_digest = ?")
    .bind(earlier, earlier + interval, oldLease, token).run());
  const before = await read();
  const operations = provider.operations.length;
  const passive = await session(actor.cookie);
  assert.equal((await passive.json()).expiresAt, earlier + interval);
  assert.deepEqual(passive.headers.getSetCookie(), []);
  assert.deepEqual(await read(), before);
  assert.deepEqual(provider.operations.slice(operations), ["introspect"]);

  const renewed = await activity();
  assert.equal(renewed.status, 200);
  const details = await renewed.json();
  const after = await read();
  assert.equal(after.created_at, earlier);
  assert.equal(after.grant_source_expires_at, initial.grant_source_expires_at);
  assert.ok(after.grant_expires_at > oldLease);
  assert.equal(after.expires_at, details.expiresAt);
  assert.equal(details.expiresAt, after.last_activity_at + interval);
  assert.equal(details.accountContext, actor.accountContext);
  assert.deepEqual(provider.operations.slice(operations), ["introspect", "renew"]);
  const renewedCookie = renewed.headers.getSetCookie()[0];
  assert.match(renewedCookie, new RegExp("^" + actor.cookie + ";"));
  const renewedAge = Number(/(?:^|; )Max-Age=(\d+)/u.exec(renewedCookie)?.[1]);
  assert.ok(renewedAge > 0 && renewedAge <= interval);
  assert.ok(Math.abs(now() + renewedAge - details.expiresAt) <= 2);
  assert.ok(renewedCookie.includes("Expires=" + new Date(details.expiresAt * 1000).toUTCString()));
  secure(renewed, sessionCookie);

  await appDb(db => db.prepare("UPDATE ds_sessions SET created_at = ?, last_activity_at = ?, expires_at = ? WHERE token_digest = ?")
    .bind(time - interval - 1, time - interval, time, token).run());
  const expired = await read();
  const terminalOps = provider.operations.length;
  await verify(await session(actor.cookie), 401, { error: "SESSION_INVALID" });
  await verify(await activity(), 401, { error: "SESSION_INVALID" });
  await verify(await post("/api/chat", {}, [actor.cookie]), 401, { error: "SESSION_INVALID" });
  assert.deepEqual(await read(), expired);
  assert.equal(provider.operations.length, terminalOps);
  const reauthenticated = await login(subject, [actor.cookie]);
  assert.notEqual(reauthenticated.cookie, actor.cookie);
  assert.equal(reauthenticated.userId, actor.userId);
});

test("the first foreground activity upgrades a still-live legacy grant without changing the DS token", async () => {
  const subject = "synthetic-legacy-upgrade";
  provider.configure(subject, { upgrade: true });
  const actor = await login(subject);
  const token = sha256(valueOf(actor.cookie));
  const read = () => appDb(db => db.prepare("SELECT grant_id, grant_source_expires_at, last_activity_at FROM ds_sessions WHERE token_digest=?")
    .bind(token).first());
  const previous = await read();
  assert.equal(previous.grant_source_expires_at, null);
  assert.equal((await (await session(actor.cookie)).json()).expiresAt, actor.expiresAt);
  assert.deepEqual(await read(), previous);

  const response = await request(origin, "/api/auth/session/activity", {
    method: "POST", cookie: [actor.cookie], headers: { "X-DS-Account-Context": actor.accountContext },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(cookies(response), [actor.cookie]);
  const details = await response.json();
  const renewed = await read();
  assert.ok(renewed.grant_source_expires_at > details.expiresAt);
  assert.equal(renewed.grant_id, previous.grant_id);
  assert.equal(details.expiresAt, renewed.last_activity_at + 43_200);
});

test("activity neither renews an expired Aeris grant nor overrides upstream or local revocation", async () => {
  for (const fault of ["expiry", "upstream-revoked", "local-revoked"]) {
    const subject = "synthetic-rolling-" + fault;
    provider.configure(subject, { rolling: true });
    const actor = await login(subject);
    const where = sha256(valueOf(actor.cookie));
    if (fault === "expiry") provider.ageGrant(subject, now() - 1);
    if (fault === "upstream-revoked") provider.revokeSubject(subject);
    if (fault === "local-revoked") {
      await appDb(db => db.prepare("UPDATE ds_sessions SET revoked_at = ? WHERE token_digest = ?").bind(now(), where).run());
    }
    await verify(await request(origin, "/api/auth/session/activity", {
      method: "POST", cookie: [actor.cookie], headers: { "X-DS-Account-Context": actor.accountContext },
    }), 401, { error: "SESSION_INVALID" });
    const state = await appDb(db => db.prepare("SELECT last_activity_at FROM ds_sessions WHERE token_digest = ?").bind(where).first());
    assert.equal(state.last_activity_at, null);
  }
});

for (const [name, claims] of [
  ["issuer", () => ({ iss: "https://unregistered.example" })],
  ["audience", () => ({ aud: "wrong-fixture" })],
  ["expiry", () => ({ iat: now() - 20, exp: now() - 1 })],
  ["issued at", () => ({ iat: now() - 120 })],
  ["subject", () => ({ sub: "not-an-identifier!" })],
]) {
  test("rejects trusted transport response with invalid " + name, async () => {
    const subject = "synthetic-invalid-" + name;
    provider.configure(subject, { claims: claims() });
    const response = await loginRequest(subject);
    await verify(response, 503, { error: "AUTH_UNAVAILABLE" });
    assert.deepEqual(cookies(response), []);
    await appDb(async db => assert.deepEqual(await rows(db, "SELECT user_id FROM aeris_identities WHERE subject = ?", subject), []));
  });
}

test("MFA uses the original browser, is single-use and never accepts caller-granted identity", async () => {
  const subject = "synthetic-mfa";
  provider.configure(subject, { mfa: true });
  const first = await loginRequest(subject);
  secure(first, loginCookie);
  const jar = cookies(first);
  const flow = await first.json();
  assert.deepEqual(Object.keys(flow).sort(), ["flow", "method", "stage"]);
  assert.equal(flow.stage, "login_verify");
  const body = { ...flow, code: "fixture-code", grant: randomToken(), issuer: "https://unexpected.invalid" };
  await verify(await post("/api/auth/continue", body), 409, { error: "flow_expired" });
  await verify(await post("/api/auth/continue", { ...body, flow: randomToken() }, jar), 409, { error: "flow_expired" });
  await verify(await post("/api/auth/continue", { ...body, code: "incorrect" }, jar), 403, { error: "invalid_credentials" });
  const results = await Promise.all([post("/api/auth/continue", body, jar), post("/api/auth/continue", body, jar)]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  assert.equal((await results.find(response => response.ok).json()).stage, "authenticated");
  await verify(await post("/api/auth/continue", body, jar), 409, { error: "flow_expired" });
});

test("expired pending workflows never reach Aeris; superseded DS login and callback are disabled", async () => {
  provider.configure("expired-flow", { mfa: true });
  const pending = await loginRequest("expired-flow");
  const payload = await pending.json();
  await appDb(db => db.prepare("UPDATE ds_login_transactions SET expires_at=? WHERE state_digest=?")
    .bind(now() - 1, sha256(payload.flow)).run());
  const count = provider.operations.length;
  await verify(await post("/api/auth/continue", { ...payload, code: "fixture-code" }, cookies(pending)), 409, { error: "flow_expired" });
  await verify(await post("/api/auth/start", {}), 404, { error: "NOT_FOUND" });
  await verify(await request(origin, "/api/auth/callback?code=fixture"), 404, { error: "NOT_FOUND" });
  assert.equal(provider.operations.length, count);
});

test("registration and password recovery leave the browser signed out", async () => {
  const registration = await post("/api/auth/register", { username: "synthetic-register", secret: fixturePassword });
  await verify(registration, 201, { stage: "signin_required" });
  assert.deepEqual(cookies(registration), []);
  const recovery = await post("/api/auth/recovery", { username: "synthetic-register", method: "email", email: "fixture@example.test" });
  const flow = await recovery.json();
  assert.equal(flow.stage, "recovery_finish");
  await verify(await post("/api/auth/continue", { ...flow, code: "fixture-code", new_secret: "fixture", confirm_secret: "fixture" },
    cookies(recovery)), 200, { stage: "signin_required" });
  await verify(await session(), 200, { status: "signed_out" });
});

test("CSRF and unauthenticated account management requests are rejected independently", async () => {
  for (const path of ["/api/auth/login", "/api/auth/register", "/api/auth/recovery", "/api/auth/continue", "/api/auth/account", "/api/chat"]) {
    await verify(await post(path, {}, [], { Origin: "https://other.example" }), 403, { error: "CSRF_REJECTED" });
    await verify(await post(path, {}, [], { "X-DS-CSRF": "" }), 403, { error: "CSRF_REJECTED" });
    await verify(await request(origin, path, { method: "OPTIONS" }), 405, { error: "METHOD_NOT_ALLOWED" });
  }
  await verify(await post("/api/auth/account", { operation: "profile" }), 401, { error: "AUTHENTICATION_REQUIRED" });
  await verify(await post("/api/chat", {}, [], { Authorization: "Bearer " + randomToken() }), 401, { error: "AUTHENTICATION_REQUIRED" });
  await verify(await loginRequest("synthetic-invalid", [], "incorrect"), 403, { error: "invalid_credentials" });
});

test("rejected initial sign-in does not retain an unusable login transaction", async () => {
  const browser = randomToken();
  const response = await loginRequest("synthetic-rejected", [loginCookie + "=" + browser], "incorrect");
  await verify(response, 403, { error: "invalid_credentials" });
  const pending = await appDb(db => db.prepare("SELECT 1 FROM ds_login_transactions WHERE browser_digest=?")
    .bind(sha256(browser)).first());
  assert.equal(pending, null);
});

test("a slow or unavailable provider fails closed; redirect responses are never followed", async (t) => {
  const reached = Promise.withResolvers();
  const hold = Promise.withResolvers();
  t.after(() => hold.resolve());
  provider.configure("unavailable-service", { status: 503 });
  provider.configure("redirect-service", { redirect: true });
  for (const name of ["unavailable-service", "redirect-service"]) {
    await verify(await loginRequest(name), 503, { error: "AUTH_UNAVAILABLE" });
  }
  provider.configure("slow-service", { before: () => { reached.resolve(); return hold.promise; } });
  const first = await login("synthetic-pre-slow");
  const stalled = loginRequest("slow-service", [first.cookie]);
  await reached.promise;
  assert.equal((await request(origin, "/api/auth/logout", { method: "POST", cookie: [first.cookie] })).status, 204);
  hold.resolve();
  await verify(await stalled, 403, { error: "ACCOUNT_UNAVAILABLE" });
  await appDb(async db => assert.deepEqual(await rows(db, "SELECT user_id FROM aeris_identities WHERE subject='slow-service'"), []));
});

test("multiple devices keep separate credentials while concurrent initial logins share the DS identity", async () => {
  const devices = await Promise.all(Array.from({ length: 5 }, () => login("synthetic-concurrent")));
  assert.equal(new Set(devices.map(device => device.cookie)).size, 5);
  assert.equal(new Set(devices.map(device => device.userId)).size, 1);
  assert.equal((await request(origin, "/api/auth/logout", { method: "POST", cookie: [devices[0].cookie] })).status, 204);
  await verify(await session(devices[0].cookie), 401, { error: "SESSION_INVALID" });
  assert.equal((await session(devices[1].cookie)).status, 200);
  await appDb(async db => {
    assert.deepEqual(await rows(db, "SELECT id FROM users WHERE NOT EXISTS (SELECT 1 FROM aeris_identities WHERE user_id=users.id)"), []);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});

test("local and upstream revocation paths each deny a previous session", async () => {
  const subject = "synthetic-revoked";
  const a = await login(subject);
  const b = await login(subject);
  const revoke = (context) => request(origin, "/api/auth/sessions/revoke-others", {
    method: "POST", cookie: [a.cookie], headers: context ? { "X-DS-Account-Context": context } : {},
  });
  const operations = provider.operations.length;
  await verify(await revoke(), 409, { error: "ACCOUNT_CONTEXT_CHANGED" });
  await verify(await revoke(b.accountContext), 409, { error: "ACCOUNT_CONTEXT_CHANGED" });
  assert.equal(provider.operations.length, operations);
  assert.equal((await session(b.cookie)).status, 200);
  assert.equal((await revoke(a.accountContext)).status, 204);
  await verify(await session(b.cookie), 401, { error: "SESSION_INVALID" });
  assert.equal((await session(a.cookie)).status, 200);
  provider.revokeSubject(subject);
  await verify(await session(a.cookie), 401, { error: "SESSION_INVALID" });
});

test("expired and duplicate cookies fail before contacting the identity provider", async () => {
  const actor = await login("synthetic-expired");
  const count = provider.operations.length;
  await verify(await request(origin, "/api/auth/session", { cookie: [actor.cookie, sessionCookie + "=" + randomToken()] }),
    401, { error: "SESSION_INVALID" });
  await appDb(db => db.prepare("UPDATE ds_sessions SET created_at=?,expires_at=? WHERE token_digest=?")
    .bind(now()-60, now()-1, sha256(valueOf(actor.cookie))).run());
  await verify(await session(actor.cookie), 401, { error: "SESSION_INVALID" });
  assert.equal(provider.operations.length, count);
});

test("same verified email never merges accounts; account switching resets the previous identity only", async () => {
  const first = await login("synthetic-owner");
  const second = await login("synthetic-other");
  await appDb(async db => {
    await db.batch([
      db.prepare("UPDATE users SET verified_email=?, email_verified_at=? WHERE id IN (?,?)")
        .bind("same@example.test", new Date().toISOString(), first.userId, second.userId),
      db.prepare("INSERT INTO ds_age_attestation (user_id,declared_18_or_older,terms_version) VALUES(?,1,'fixture-old')")
        .bind(first.userId),
    ]);
  });
  const renewed = await login("synthetic-owner", [first.cookie]);
  assert.equal(renewed.userId, first.userId);
  assert.deepEqual(renewed.attestation, { declared18OrOlder: true, acceptedTermsVersion: "fixture-old" });
  await verify(await post("/api/chat", { eligible: true, termsVersion: "fixture-new" }, [renewed.cookie]),
    403, { error: "ELIGIBILITY_REQUIRED", eligibility: "ineligible" });
  const switched = await login("synthetic-other", [renewed.cookie]);
  assert.equal(switched.userId, second.userId);
  assert.notEqual(switched.userId, renewed.userId);
  assert.deepEqual(switched.attestation, { declared18OrOlder: false, acceptedTermsVersion: null });
  await verify(await session(renewed.cookie), 401, { error: "SESSION_INVALID" });
  assert.equal((await session(second.cookie)).status, 200);
});

test("verified email without 18+ and applicable terms never opens DS business operations", async () => {
  const actor = await login("synthetic-attestation");
  await appDb(async db => {
    await db.prepare("UPDATE users SET verified_email=?,email_verified_at=? WHERE id=?")
      .bind("eligible@example.test", new Date().toISOString(), actor.userId).run();
  });
  assert.deepEqual((await (await session(actor.cookie)).json()).attestation, { declared18OrOlder: false, acceptedTermsVersion: null });
  await verify(await post("/api/chat", { eligible: true }, [actor.cookie]), 403,
    { error: "ELIGIBILITY_REQUIRED", eligibility: "ineligible" });
  await appDb(async db => {
    const result = await db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older) VALUES(?,1) RETURNING confirmed_at")
      .bind(actor.userId).first();
    assert.ok(Math.abs(result.confirmed_at - now()) <= 2);
    await assert.rejects(db.prepare("UPDATE ds_age_attestation SET terms_version='forged' WHERE user_id=?")
      .bind(actor.userId).run(), /Attestation evidence is immutable/);
  });
  await verify(await post("/api/chat", { termsVersion: "fixture-current", eligible: true }, [actor.cookie]), 403,
    { error: "ELIGIBILITY_REQUIRED", eligibility: "ineligible" });
});

test("a DS suspension cannot modify Aeris standing, sessions, mapped identity or attestation", async () => {
  const subject = "synthetic-suspended";
  const actor = await login(subject);
  await appDb(async db => {
    await db.batch([
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older) VALUES(?,1)").bind(actor.userId),
      db.prepare("UPDATE users SET status='suspended' WHERE id=?").bind(actor.userId),
    ]);
  });
  const count = provider.operations.length;
  await verify(await actorOperation(actor, "profile"), 401, { error: "SESSION_INVALID" });
  await verify(await post("/api/chat", {}, [actor.cookie]), 401, { error: "SESSION_INVALID" });
  assert.equal(provider.operations.length, count);
  assert.equal(provider.activeGrantCount(subject), 1);
  await appDb(async db => assert.equal((await rows(db, "SELECT count(*) AS n FROM ds_age_attestation WHERE user_id=?", actor.userId))[0].n, 1));
});

test("profile follows the active server-side subject and reads changes at Aeris", async () => {
  const actor = await login("synthetic-profile");
  const other = await login("synthetic-other-profile");
  provider.rename("synthetic-profile", "renamed-fixture");
  const result = await actorOperation(actor, "profile", { userId: other.userId, role: "admin", grant: randomToken() });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).username, "renamed-fixture");
  await verify(await actorOperation(actor, "admin_reset"), 400, { error: "INVALID_REQUEST" });
});

test("a mismatched Aeris status closes reads and chat, and DS logout remains available", async () => {
  provider.configure("synthetic-introspection", { introspection: { aud: "wrong" } });
  const response = await loginRequest("synthetic-introspection");
  const [cookie] = cookies(response);
  await verify(await session(cookie), 503, { error: "SESSION_CHECK_UNAVAILABLE" });
  await verify(await post("/api/chat", {}, [cookie]), 503, { error: "AUTH_UNAVAILABLE" });
  assert.equal((await request(origin, "/api/auth/logout", { method: "POST", cookie: [cookie] })).status, 204);
});

test("Preview cannot enable the local fixture and Production stays disabled", async () => {
  assert.doesNotMatch(workerSource, /ds-local-native-fixture|Synthetic-DS-Task05-Password/);
  const [preview, disabled] = await Promise.all([
    startPages(cleanup, directory, statePath, "preview", provider.bindings),
    startPages(cleanup, directory, statePath, "disabled", provider.bindings),
  ]);
  await verify(await request(preview, "/api/auth/session"), 503, { error: "AUTH_UNAVAILABLE" });
  for (const path of ["/api/auth/session", "/api/auth/login", "/api/auth/account", "/api/auth/callback", "/api/chat"]) {
    await verify(await request(disabled, path), 503, { error: "ENVIRONMENT_DISABLED" });
  }
});

test("old 0001 and 0003 schemas fail closed until all identity migrations are present", async () => {
  for (const versions of [[initialMigration], [initialMigration, roleKeyMigration, authMigration]]) {
    const legacyDirectory = join(directory, "legacy-" + versions.length);
    await mkdir(legacyDirectory);
    const legacy = await migrationProject(legacyDirectory, versions);
    await migrateLocal(legacy);
    const oldSchema = await startPages(cleanup, directory, legacy.statePath, "local", provider.bindings);
    await verify(await request(oldSchema, "/api/auth/session"), 503, { error: "AUTH_UNAVAILABLE" });
    await withLocalDatabase(legacy, async db => assert.deepEqual(await rows(db, "SELECT id FROM users"), []));
  }
});
