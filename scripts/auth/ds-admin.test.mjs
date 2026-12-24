import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { temporaryDirectory } from "../db/test-database.mjs";
import { buildWorker, cookies, now, randomToken, sha256, valueOf } from "./harness.mjs";
import { fixturePassword, startProvider } from "./native-provider.mjs";
import { applyFixtureMigrations, usageBaseline } from "../db/task27/schema.mjs";

test("admin uses authenticated roles, one-time owner binding, existing restrictions, and recoverable DS deletion", {
  timeout: 120_000,
}, async t => {
  const cleanup = [];
  t.after(async () => {
    const results = await Promise.allSettled(cleanup.reverse().map(stop => stop()));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  });
  const directory = await temporaryDirectory(t);
  const compiled = await buildWorker(directory);
  let rejectRevocations = false;
  const provider = await startProvider(cleanup, ({ op, actor }) =>
    op === "revoke" && actor?.sub === "admin-fixture-user" && rejectRevocations
      ? { status: 503, data: { error: "temporarily_unavailable" } } : null);
  const setupCode = randomToken();
  const origin = "http://127.0.0.1:9123";
  provider.register(origin);
  const identityBindings = provider.bindings(origin);
  const identityEndpoint = identityBindings.AERIS_ISSUER + "/api/internal/ds-identity/v1";
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: compiled }],
    modulesRoot: dirname(compiled),
    compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
    serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) },
    bindings: { ...identityBindings, DS_ENV: "local", DS_OWNER_BOOTSTRAP_CODE_HASH: sha256(setupCode),
      DS_OWNER_BOOTSTRAP_EXPIRES_AT: String(now() + 600) },
    outboundService: async request => {
      assert.equal(request.url, identityEndpoint);
      assert.equal(request.method, "POST");
      return fetch(identityEndpoint, { method: "POST", headers: new Headers(request.headers),
        body: await request.text(), redirect: "manual", signal: AbortSignal.timeout(8_000) });
    },
  }));
  cleanup.push(() => worker.dispose());
  const database = await worker.getD1Database("DB");
  await applyFixtureMigrations(database, usageBaseline);

  function call(path, actor, body, context, headers = {}) {
    return worker.dispatchFetch(origin + path, {
      method: body === undefined ? "GET" : "POST", redirect: "manual",
      headers: {
        "X-DS-CSRF": "1",
        ...(actor ? { Cookie: actor.cookie } : {}),
        ...(context ? { "X-DS-Admin-Context": context } : {}),
        ...(body === undefined ? {} : { Origin: origin, "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function result(status, ...args) {
    const response = await call(...args);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }

  const db = operation => operation(database);
  const login = async (username, status = 200) => {
    const response = await call("/api/auth/login", null, { username, secret: fixturePassword });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    if (status !== 200) {
      assert.deepEqual(data, { error: "ACCOUNT_UNAVAILABLE" });
      assert.deepEqual(cookies(response), []);
      return null;
    }
    const [cookie] = cookies(response);
    const { userId, accountContext } = await result(200, "/api/auth/session", { cookie });
    return { cookie, userId, accountContext };
  };

  const sessionPath = "/api/admin/session";
  const discover = (status, actor, context = actor?.accountContext) =>
    result(status, sessionPath, actor, undefined, undefined, { "X-DS-Account-Context": context ?? randomToken() });
  const owner = await login("admin-fixture-owner");
  const candidate = await login("admin-fixture-delegate");
  const user = await login("admin-fixture-user");
  const target = "/api/admin/users/" + user.userId;
  const roles = "/api/admin/roles";
  await result(401, sessionPath);
  await discover(401, null);
  assert.equal((await result(403, sessionPath, user, undefined, undefined, { Origin: "https://foreign.example" })).error, "CSRF_REJECTED");
  assert.equal((await result(403, "/api/admin/users", user)).error, "ADMIN_REQUIRED");
  assert.equal((await result(403, target, user, { action: "delete", role: "super_admin" })).error, "ADMIN_REQUIRED");
  const setup = await result(403, sessionPath, owner);
  assert.equal(setup.ownerSetup, "code");
  assert.deepEqual(await discover(403, owner), { error: "ADMIN_REQUIRED" });
  const bootstrap = "/api/admin/bootstrap";
  await result(400, bootstrap, owner, { code: setupCode, subject: "admin-fixture-user" }, setup.context);
  assert.equal((await result(403, bootstrap, owner, { code: randomToken() }, setup.context)).error, "OWNER_CODE_INVALID");
  await db(database => database.prepare("UPDATE ds_sessions SET created_at=created_at-301 WHERE token_digest=?")
    .bind(sha256(valueOf(owner.cookie))).run());
  await result(409, bootstrap, owner, { code: setupCode }, setup.context);
  let freshOwner = await login("admin-fixture-owner");
  const freshSetup = await result(403, sessionPath, freshOwner);
  const claims = await Promise.all([
    call(bootstrap, freshOwner, { code: setupCode }, freshSetup.context),
    call(bootstrap, freshOwner, { code: setupCode }, freshSetup.context),
  ]);
  assert.equal(claims.filter(response => response.ok).length, 1);
  assert.ok(claims.every(response => [200, 403, 409].includes(response.status)));
  let { context } = await result(200, sessionPath, freshOwner);
  assert.equal((await result(200, sessionPath, freshOwner)).role, "super_admin");
  const failedCallRoute = target + "/wallet/failed-call-reconciliations";
  const decision = { holdId: "isolated-hold", callId: "generation:isolated:1", operationId: randomUUID(),
    resolution: "customer_waiver", caseReference: "isolated-case" };
  assert.equal((await result(403, failedCallRoute, user, decision, context)).error, "ADMIN_REQUIRED");
  assert.equal((await result(403, failedCallRoute, freshOwner, decision, context, { Origin: "https://foreign.example" })).error,
    "CSRF_REJECTED");
  assert.equal((await result(409, failedCallRoute, freshOwner, decision, setup.context)).error, "ACCOUNT_CONTEXT_CHANGED");
  assert.deepEqual(await discover(200, freshOwner), { role: "super_admin" });
  assert.deepEqual(await discover(409, freshOwner, owner.accountContext), { error: "ACCOUNT_CONTEXT_CHANGED" });
  assert.deepEqual(await discover(409, user, freshOwner.accountContext), { error: "ACCOUNT_CONTEXT_CHANGED" });
  assert.deepEqual(await discover(403, user), { error: "ADMIN_REQUIRED" });
  const closed = await result(403, sessionPath, user);
  assert.deepEqual(closed, { error: "ADMIN_REQUIRED" });
  await result(403, bootstrap, user, { code: setupCode }, setup.context);
  await result(403, roles, freshOwner, { action: "revoke_admin", userId: freshOwner.userId }, context);
  await result(403, "/api/admin/users/" + freshOwner.userId, freshOwner, { action: "delete" }, context);

  await db(database => database.batch(Array.from({length: 24}, (_, i) => database
    .prepare("INSERT INTO users (id) VALUES(?)").bind("admin-fixture-page-" + i))));
  const first = await result(200, "/api/admin/users?page=1", freshOwner, undefined, context);
  const second = await result(200, "/api/admin/users?page=2", freshOwner, undefined, context);
  assert.equal(first.users.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.ok(second.users.every(entry => !first.users.some(item => item.id === entry.id)));
  await result(409, target, freshOwner, { action: "profile", displayName: "Wrong tab" }, setup.context);
  await result(400, target, freshOwner, { action: "profile", displayName: "DS only", aerisPassword: "ignored" }, context);
  assert.equal((await result(200, target, freshOwner, { action: "profile", displayName: "DS only" }, context)).user.displayName, "DS only");
  const search = await result(200, "/api/admin/users?q=DS%20only&page=1", freshOwner);
  assert.deepEqual(search.users.map(item => item.id), [user.userId]);

  const grantAdmin = { action: "grant_admin", userId: candidate.userId };
  await db(database => database.prepare(`UPDATE ds_sessions SET created_at=unixepoch()-301, last_activity_at=unixepoch()
    WHERE token_digest=?`).bind(sha256(valueOf(freshOwner.cookie))).run());
  await result(200, roles, freshOwner, undefined, context);
  assert.deepEqual(await result(403, roles, freshOwner, grantAdmin, context), { error: "RECENT_AUTHENTICATION_REQUIRED" });
  await result(200, "/api/auth/session", candidate);
  assert.equal(await db(database => database.prepare(`SELECT 1 FROM ds_admin_events WHERE action='grant_admin' AND user_id=?`)
    .bind(candidate.userId).first()), null);

  freshOwner = await login("admin-fixture-owner");
  ({ context } = await result(200, sessionPath, freshOwner));
  await result(200, roles, freshOwner, grantAdmin, context);
  await result(401, sessionPath, candidate);
  assert.equal(provider.activeGrantCount("admin-fixture-delegate"), 0);
  const delegated = await login("admin-fixture-delegate");
  const delegateSession = await result(200, sessionPath, delegated);
  assert.equal(delegateSession.role, "admin");
  assert.deepEqual(await discover(200, delegated), { role: "admin" });
  await result(403, roles, delegated, { action: "grant_admin", userId: user.userId }, delegateSession.context);
  await result(404, "/api/admin/users/" + owner.userId, delegated, { action: "ban" }, delegateSession.context);
  await result(403, "/api/admin/users/" + delegated.userId, freshOwner, { action: "ban" }, context);

  const change = (action, status = 200) => result(status, target, delegated, { action }, delegateSession.context);
  const wallet = target + "/wallet";
  await db(async database => {
    await database.prepare(`INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,
      transaction_digest,verification_digest,amount_micros,received_at,verified_at)
      VALUES('audit-receipt',?,'audit-order','wechat_pay',?,?,?,10000,1000,1001)`)
      .bind(user.userId, "1".repeat(64), "2".repeat(64), "3".repeat(64)).run();
    await applyFixtureMigrations(database);
  });
  await result(403, wallet, user);
  await result(403, wallet, delegated);
  await result(405, wallet, delegated, {amount: 100});
  await db(database => database.prepare("UPDATE ds_access_roles SET billing_reconcile=1 WHERE user_id=?")
    .bind(delegated.userId).run());
  const auditRows = (await result(200, wallet+"?page=1", delegated)).records;
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].amountMicros, "10000");
  assert.equal(auditRows[0].orderId, "audit-order");
  assert.equal(auditRows[0].operatorId, null, "a legacy receipt has no recorded reviewer");
  await result(403, "/api/admin/users/"+owner.userId+"/wallet", delegated);
  rejectRevocations = true;
  const disabled = (await change("disable")).user;
  assert.equal(disabled.localStatus, "suspended");
  assert.equal(disabled.restriction, "disable");
  assert.equal(disabled.revocationsPending, 1);
  await result(401, "/api/auth/session", user);
  rejectRevocations = false;
  await login("admin-fixture-user", 403);
  assert.equal((await change("retry_revocations")).user.revocationsPending, 0);
  assert.equal(provider.activeGrantCount("admin-fixture-user"), 0);
  await change("enable");
  const enabled = await login("admin-fixture-user");
  assert.equal(enabled.userId, user.userId);
  await change("ban");
  await result(401, "/api/auth/session", enabled);
  await login("admin-fixture-user", 403);
  await change("enable", 409);
  await change("delete");
  assert.equal((await change("restore")).user.restriction, "ban");
  await login("admin-fixture-user", 403);
  await change("unban");
  const unbanned = await login("admin-fixture-user");
  const deleted = (await change("delete")).user;
  assert.deepEqual((await result(200, wallet, delegated)).records, auditRows);
  assert.equal(deleted.deleted, 1);
  assert.equal(deleted.localStatus, "suspended");
  assert.equal(provider.activeGrantCount("admin-fixture-user"), 0);
  await result(401, "/api/auth/session", unbanned);
  await login("admin-fixture-user", 403);
  assert.deepEqual(await db(database => database.prepare("SELECT user_id FROM aeris_identities WHERE subject=?")
    .bind("admin-fixture-user").first()), { user_id: user.userId });
  await db(database => assert.rejects(database.prepare("UPDATE users SET status='active' WHERE id=?").bind(user.userId).run(),
    /DS_ADMIN_RESTORE_REQUIRED|DS_RESTRICTION_RELEASE_REQUIRED/));
  assert.equal((await change("restore")).user.deleted, 0);
  assert.equal((await login("admin-fixture-user")).userId, user.userId);

  const giftRoute = wallet + "/gifts";
  const grant = { operationId: randomUUID(), direction: "credit", amountMicros: "50000", reason: "Isolated gift decision" };
  await result(403, giftRoute, delegated, grant, delegateSession.context);
  await db(database => database.prepare("UPDATE ds_access_roles SET billing_adjust=1 WHERE user_id=?").bind(delegated.userId).run());
  await result(409, giftRoute, delegated, grant, context);
  await db(database => database.prepare("UPDATE ds_sessions SET created_at=unixepoch()-301 WHERE user_id=?").bind(delegated.userId).run());
  assert.equal((await result(403, giftRoute, delegated, grant, delegateSession.context)).error, "RECENT_AUTHENTICATION_REQUIRED");
  assert.equal((await result(200, wallet, delegated)).summary.giftMicros, "0");
  await db(database => database.prepare("UPDATE ds_sessions SET created_at=unixepoch() WHERE user_id=?").bind(delegated.userId).run());
  const issued = await result(200, giftRoute, delegated, grant, delegateSession.context);
  assert.equal(issued.giftMicros, "50000");
  assert.equal(issued.paidMicros, "0");
  assert.deepEqual(await result(200, giftRoute, delegated, grant, delegateSession.context), issued);
  await result(403, giftRoute, delegated, { ...grant, amountMicros: "40000" }, delegateSession.context);
  const credited = await result(200, wallet, delegated);
  assert.equal(credited.canAdjust, true);
  assert.equal(credited.summary.giftMicros, "50000");
  assert.equal(credited.summary.paidMicros, "10000");
  const takeBack = { ...grant, operationId: randomUUID(), direction: "debit", amountMicros: "60000" };
  await result(409, giftRoute, delegated, takeBack, delegateSession.context);
  await result(200, giftRoute, delegated, { ...takeBack, amountMicros: "50000" }, delegateSession.context);
  const after = await result(200, wallet, delegated);
  assert.equal(after.summary.giftMicros, "0");
  assert.equal(after.summary.paidMicros, "10000");
  await result(403, "/api/admin/users/" + owner.userId + "/wallet/gifts", delegated,
    { ...grant, operationId: randomUUID() }, delegateSession.context);

  await result(200, roles, freshOwner, { action: "revoke_admin", userId: delegated.userId }, context);
  await result(401, "/api/auth/session", delegated);
  await discover(401, delegated);
  const demoted = await login("admin-fixture-delegate");
  assert.equal(await db(database => database.prepare("SELECT billing_reconcile FROM ds_access_roles WHERE user_id=?")
    .bind(demoted.userId).first("billing_reconcile")), 0);
  await result(403, sessionPath, demoted);
  await discover(403, demoted);
  assert.deepEqual(await db(database => database.prepare(`SELECT
    (SELECT count(*) FROM ds_admin_events WHERE action='bind_owner') AS bindings,
    (SELECT count(*) FROM ds_admin_events WHERE action='delete') AS deletions,
    (SELECT count(*) FROM ds_admin_events WHERE action='restore') AS restorations,
    (SELECT count(*) FROM pragma_foreign_key_check) AS foreignKeys`).first()),
  { bindings: 1, deletions: 2, restorations: 2, foreignKeys: 0 });
});
