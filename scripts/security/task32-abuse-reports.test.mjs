import assert from "node:assert/strict";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "../db/task27/schema.mjs";
import { temporaryDirectory } from "../db/test-database.mjs";
import { buildWorker, now, randomToken, sessionCookie, sha256 } from "../auth/harness.mjs";

const origin = "http://127.0.0.1:8788";
const issuer = "http://127.0.0.1:8789";
const clientId = "ds-local-report-fixture";
const reportPath = "/api/abuse-reports";
const staffPath = "/api/admin/abuse-reports";

test("isolated Pages preserves account operations and audited reports during a runtime pause", { timeout: 90_000 }, async t => {
  const directory = await temporaryDirectory(t);
  const worker = await buildWorker(directory);
  const grants = new Map();
  let identityCalls = 0;
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: worker }], modulesRoot: dirname(worker),
    compatibilityDate: "2026-11-18",
    d1Databases: ["DB"],
    serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) },
    bindings: { DS_ENV: "local", DS_AERIS_SSO_ENABLED: "true", DS_AUTH_ORIGIN: origin,
      DS_RUNTIME_PAUSED: "all", DS_CHAT_HISTORY_ENABLED: "true",
      AERIS_CLIENT_ID: clientId, AERIS_CLIENT_SECRET: randomToken(), AERIS_ISSUER: issuer },
    async outboundService(request) {
      identityCalls++;
      assert.equal(request.url, issuer + "/api/internal/ds-identity/v1");
      const { op, grant } = await request.json();
      assert.equal(op, "introspect");
      return Response.json(grants.get(grant) ?? { active: false });
    },
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  await applyFixtureMigrations(db);
  async function seed(userId, role) {
    const token = randomToken();
    const tokenDigest = sha256(token);
    const grant = randomToken();
    const issuedAt = now();
    const expiresAt = issuedAt + 3600;
    grants.set(grant, { active: true, iss: issuer, aud: clientId, sub: userId, grant_id: grant, iat: issuedAt, exp: expiresAt });
    await db.batch([
      db.prepare("INSERT INTO users(id) VALUES(?)").bind(userId),
      db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, userId, userId),
      db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?)`).bind(tokenDigest, userId, issuer, userId, grant, issuedAt, expiresAt),
      ...(role ? [db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(userId, role)] : []),
    ]);
    return { userId, cookie: sessionCookie + "=" + token,
      account: sha256("ds-aeris-account-v1:" + tokenDigest), admin: sha256("ds-admin-context-v1:" + tokenDigest) };
  }
  const reporter = await seed("fixture-reporting-account");
  const other = await seed("fixture-other-account");
  const staff = await seed("fixture-report-reviewer", "admin");
  const secondStaff = await seed("fixture-report-reviewer-other", "admin");

  function call(path, actor, input, overrides = {}) {
    const headers = { "X-DS-CSRF": "1",
      ...(input ? { Origin: origin, "Content-Type": "application/json" } : {}),
      ...(actor ? { Cookie: actor.cookie, "X-DS-Account-Context": actor.account, "X-DS-Admin-Context": actor.admin } : {}),
      ...overrides };
    return runtime.dispatchFetch(origin + path, { method: input ? "POST" : "GET", headers,
      body: input ? JSON.stringify(input) : undefined });
  }
  async function check(status, ...args) {
    const response = await call(...args);
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return data;
  }

  const fileCheckCalls = identityCalls;
  assert.deepEqual(await check(403, "/api/chat/files", reporter, {}), { error: "FILE_DISABLED" });
  assert.equal(identityCalls, fileCheckCalls);
  const history = await check(200, "/api/history", reporter);
  assert.deepEqual(history.items, []);
  const wallet = await check(200, "/api/account/wallet", reporter);
  assert.equal(wallet.currency, "CNY");
  assert.equal(wallet.summary.balanceMicros, "0");

  const initial = { requestId: randomUUID(), description: "Synthetic report with two lines.\nDetails supplied by the account." };
  await check(401, reportPath, undefined, initial);
  await check(403, reportPath, reporter, initial, { Origin: "https://other.invalid" });
  await check(409, reportPath, reporter, initial, { "X-DS-Account-Context": other.account });
  await check(400, reportPath, reporter, { ...initial, reporter: other.userId });
  const first = await check(201, reportPath, reporter, initial);
  assert.deepEqual(await check(200, reportPath, reporter, initial), first);
  await check(409, reportPath, reporter, { ...initial, description: "Changed during a retry." });
  assert.notEqual((await check(201, reportPath, other, initial)).id, first.id);
  const concurrent = await Promise.all(Array.from({ length: 11 }, (_, i) =>
    call(reportPath, reporter, { requestId: randomUUID(), description: "Synthetic report " + i })));
  assert.equal(concurrent.filter(response => response.status === 201).length, 9);
  assert.equal(concurrent.filter(response => response.status === 429).length, 2);
  await Promise.all(concurrent.map(response => response.body.cancel()));
  assert.deepEqual(await check(200, reportPath, reporter, initial), first);

  await check(403, staffPath, reporter);
  await check(403, staffPath, reporter, first);
  await check(409, staffPath, staff, undefined, { "X-DS-Admin-Context": reporter.admin });
  const open = await check(200, staffPath, staff);
  assert.equal(open.reports.length, 11);
  const recorded = open.reports.find(report => report.id === first.id);
  assert.ok(Number.isSafeInteger(recorded?.createdAt));
  assert.deepEqual(recorded, {
    id: first.id, reporterId: reporter.userId, description: initial.description,
    createdAt: recorded.createdAt, resolvedAt: null, resolvedBy: null,
  });
  await check(404, staffPath, staff, { id: randomUUID() });
  assert.deepEqual(await check(200, staffPath, staff, first), { resolved: true });
  assert.deepEqual(await check(200, staffPath, secondStaff, first), { resolved: true });
  const resolved = await check(200, staffPath + "?state=resolved", staff);
  assert.equal(resolved.reports.length, 1);
  assert.equal(resolved.reports[0].resolvedBy, staff.userId);
  assert.ok(resolved.reports[0].resolvedAt >= resolved.reports[0].createdAt);
  assert.equal((await check(200, staffPath, staff)).reports.length, 10);
  await db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?").bind(staff.userId).run();
  await check(403, staffPath, staff);
  await check(403, staffPath, staff, first);
});
