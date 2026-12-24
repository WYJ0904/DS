import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { projectMigrations } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";
import { buildWorker, cookies, randomToken, sessionCookie, sha256, valueOf } from "./harness.mjs";

const execute = promisify(execFile);
const origin = "https://ds.thewyj.uk";
const issuer = "https://thewyj.uk";
const clientId = "ds-production-v1";
const providerPath = "/api/internal/ds-identity/v1";
const termsVersion = "ds-terms-2026-11-v1";
const password = "Synthetic-Aeris-Workerd-DS-Password-05!";
const eligibilityPath = "/api/account/eligibility";

async function migrate(db, path, names, ledger = false) {
  if (ledger) await db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  for (const name of names) {
    const sql = await readFile(join(path, name), "utf8");
    await db.exec(sql.replace(/^[ \t]*--[^\r\n]*$/gm, "").replace(/\r?\n/g, " "));
    if (ledger) await db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name).run();
  }
  assert.equal(await db.prepare("PRAGMA foreign_key_check").first(), null);
}

const first = (db, sql, ...args) => db.prepare(sql).bind(...args).first();

async function pagesIngress(directory) {
  // Miniflare's loopback transport supplies its own Host. Model Pages passing
  // the requested Host to the unchanged application entry point.
  const path = join(directory, "test-ingress.js");
  await writeFile(path, `
    import application from "./index.js";
    export default {
      fetch(request, env, ctx) {
        const headers = new Headers(request.headers);
        headers.set("Host", headers.get("X-Formal-Test-Host") ?? new URL(request.url).host);
        headers.delete("X-Formal-Test-Host");
        return application.fetch(new Request(request, { headers }), env, ctx);
      },
    };
  `);
  return [path, join(directory, "index.js")].map(path => ({ type: "ESModule", path }));
}

async function responseData(response, status) {
  const data = response.status === 204 ? null : await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  return data;
}

test("compiled formal DS accounts use the real signed Aeris Provider and isolated D1 authority", { timeout: 120_000 }, async t => {
  const providerRoot = process.env.DS_TASK07_AERIS_WORKTREE;
  assert.ok(providerRoot && isAbsolute(providerRoot), "Supply the pinned Aeris worktree with its locked dependencies");
  const folder = await mkdtemp(join(tmpdir(), "ds-formal-account-test-"));
  const disposals = [];
  t.after(async () => {
    const results = await Promise.allSettled(disposals.map(dispose => dispose()));
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    const failed = results.filter(result => result.status === "rejected");
    if (failed.length) throw new AggregateError(failed.map(result => result.reason), "Formal fixture cleanup failed");
  });

  const resolveAeris = createRequire(join(providerRoot, "package.json"));
  const aerisWrangler = join(dirname(resolveAeris.resolve("wrangler/package.json")), "bin", "wrangler.js");
  const aerisOutput = join(folder, "aeris");
  await mkdir(aerisOutput);
  const [dsScript, aerisConfig] = await Promise.all([
    buildWorker(folder),
    readFile(join(providerRoot, "wrangler.jsonc"), "utf8").then(JSON.parse),
    execute(process.execPath, [aerisWrangler, "pages", "functions", "build", "functions", "--outdir", aerisOutput], { cwd: providerRoot }),
  ]);
  const dsOutput = dirname(dsScript);
  const [dsIngress, aerisIngress] = await Promise.all([pagesIngress(dsOutput), pagesIngress(aerisOutput)]);
  const secret = "dsprod_v1_" + randomToken();
  const noNetwork = () => new Response(null, { status: 502 });
  const noAssets = () => new Response(null, { status: 404 });
  const aeris = new Miniflare(convertV4MiniflareOptions({
    modules: aerisIngress,
    modulesRoot: aerisOutput,
    compatibilityDate: aerisConfig.compatibility_date,
    d1Databases: ["WYJ_DB"],
    r2Buckets: ["WYJ_STORAGE"],
    outboundService: noNetwork,
    serviceBindings: { ASSETS: noAssets },
    bindings: {
      ...aerisConfig.env.preview.vars,
      WYJ_ENVIRONMENT: "production",
      WORKERS_AI_ENABLED: "false",
      EMAIL_SENDING_ENABLED: "false",
      TASK12_CLOUD_ACCOUNTS_ENABLED: "true",
      TASK27_SECURITY_ENABLED: "true",
      WYJ_TASK12_PASSWORD_PEPPER: randomToken(),
      WYJ_TASK27_CHALLENGE_SECRET: randomToken(),
      WYJ_TASK27_TOTP_KEY: randomToken(),
      AERIS_DS_SSO_ENABLED: "true",
      AERIS_DS_SSO_ORIGIN: origin,
      AERIS_DS_SSO_ISSUER: issuer,
      AERIS_DS_SSO_CLIENT_ID: clientId,
      AERIS_DS_SSO_CLIENT_SECRET: secret,
      AERIS_DS_NATIVE_SEAL_KEY: randomToken(),
    },
  }));
  disposals.push(() => aeris.dispose());

  const deliveries = [];
  const providerCalls = [];
  const outboundRoutes = [];
  const previewOrigin = "https://preview-05.example.invalid";
  const dsBindings = {
    DS_ENV: "production",
    DS_AUTH_ORIGIN: origin,
    DS_AUTH_ALT_ORIGIN: previewOrigin,
    DS_AERIS_SSO_ENABLED: "true",
    DS_EMAIL_VERIFICATION_ENABLED: "true",
    DS_EMAIL_HMAC_KEY: randomToken(),
    DS_ELIGIBILITY_ENABLED: "true",
    DS_TERMS_VERSION: termsVersion,
    AERIS_ISSUER: issuer,
    AERIS_CLIENT_ID: clientId,
    AERIS_CLIENT_SECRET: secret,
  };
  function dsWorker(overrides = {}) {
    const ds = new Miniflare(convertV4MiniflareOptions({
      modules: dsIngress,
      modulesRoot: dsOutput,
      compatibilityDate: "2026-11-18",
      d1Databases: ["DB"],
      bindings: { ...dsBindings, ...overrides },
      outboundService: async request => {
        outboundRoutes.push([request.method, new URL(request.url).origin, new URL(request.url).pathname]);
        if (request.url !== issuer + providerPath || request.method !== "POST") return noNetwork();
        const body = await request.text();
        const response = await aeris.dispatchFetch(request.url, {
          method: "POST",
          headers: Object.fromEntries(request.headers),
          body,
        });
        providerCalls.push({ operation: JSON.parse(body).op, status: response.status });
        return response;
      },
      serviceBindings: {
        ASSETS: noAssets,
        DS_EMAIL_DELIVERY: async request => {
          if (request.url !== "https://ds-email.internal/verification/production" || request.method !== "POST") {
            return new Response(null, { status: 404 });
          }
          deliveries.push(await request.json());
          return new Response(null, { status: 204 });
        },
      },
    }));
    disposals.push(() => ds.dispose());
    return ds;
  }
  const ds = dsWorker();
  const aerisMigrations = join(providerRoot, "cloudflare/migrations");
  const [aerisDb, dsDb, aerisNames, dsNames] = await Promise.all([
    aeris.getD1Database("WYJ_DB"), ds.getD1Database("DB"), readdir(aerisMigrations), migrationNames(projectMigrations),
  ]);
  await Promise.all([
    migrate(aerisDb, aerisMigrations, aerisNames.filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()),
    migrate(dsDb, projectMigrations, dsNames, true),
  ]);

  function call(path, actor, input, options = {}) {
    const method = options.method ?? (input === undefined ? "GET" : "POST");
    const requestOrigin = options.origin ?? origin;
    const headers = {
      "X-DS-CSRF": "1",
      "CF-Connecting-IP": options.ip ?? "192.0.2.10",
      ...(method === "POST" ? { Origin: requestOrigin } : {}),
      ...(actor?.cookie ? { Cookie: actor.cookie } : {}),
      ...(input === undefined ? {} : { "Content-Type": "application/json" }),
      ...options.headers,
    };
    return (options.worker ?? ds).dispatchFetch(requestOrigin + path, {
      method, headers, body: input === undefined ? undefined : JSON.stringify(input), redirect: "manual",
    });
  }
  const data = (status, ...args) => call(...args).then(response => responseData(response, status));

  const policyResponse = await call("/api/auth/policies");
  assert.equal(policyResponse.status, 200, JSON.stringify({ outboundRoutes, providerCalls }));
  const policies = await responseData(policyResponse, 200);
  assert.ok(policies.versions.terms);
  assert.ok(policies.documents.length >= 3);

  async function register(username, ip) {
    const result = await call("/api/auth/register", null, {
      username, secret: password, confirm_secret: password, terms_accepted: true, policy_versions: policies.versions,
    }, { ip });
    assert.deepEqual(await responseData(result, 201), { stage: "signin_required" });
    assert.deepEqual(cookies(result), []);
  }

  async function login(username, ip, prior) {
    const result = await call("/api/auth/login", prior, { username, secret: password }, { ip });
    assert.deepEqual(await responseData(result, 200), { stage: "authenticated" });
    const [cookie] = cookies(result);
    assert.ok(cookie.startsWith(sessionCookie + "="));
    const { userId, status, ownershipAvailable, accountContext } = await data(200, "/api/auth/session", { cookie });
    assert.equal(status, "authenticated");
    assert.equal(ownershipAvailable, false);
    const identity = await first(dsDb, "SELECT issuer, subject FROM aeris_identities WHERE user_id=?", userId);
    assert.equal(identity.issuer, issuer);
    const upstream = await first(aerisDb, "SELECT username FROM task12_users WHERE id=?", identity.subject);
    assert.equal(upstream.username, username);
    const session = await first(dsDb, "SELECT grant_id FROM ds_sessions WHERE token_digest=?", sha256(valueOf(cookie)));
    assert.match(accountContext, /^[A-Za-z0-9_-]{43}$/);
    return { cookie, userId, accountContext, subject: identity.subject, grant: session.grant_id };
  }
  async function verifyDsEmail(actor, email) {
    const { context } = await data(200, "/api/ds-email/status", actor);
    const headers = { "X-DS-Email-Context": context };
    const challenge = await data(200, "/api/ds-email/request", actor, { email, challengeId: null }, { headers });
    assert.equal(deliveries.at(-1).email, email);
    await data(200, "/api/ds-email/confirm", actor, { challengeId: challenge.challenge.id, code: deliveries.at(-1).code }, { headers });
  }

  assert.deepEqual(await data(428, "/api/auth/register", null, {
    username: "formal-owner", secret: password, confirm_secret: password, terms_accepted: false, policy_versions: policies.versions,
  }), { error: "policy_consent_required" });
  await register("formal-owner", "192.0.2.10");
  await register("formal-peer", "192.0.2.11");
  const owner = await login("formal-owner", "192.0.2.10");
  const peer = await login("formal-peer", "192.0.2.11");
  const renewalMigration = aerisNames.some(name => name.endsWith("_ds_grant_renewal.sql"));
  if (process.env.DS_REQUIRE_AERIS_RENEWAL === "1") {
    assert.ok(renewalMigration, "The Aeris checkout must contain the DS grant renewal migration");
  }
  if (renewalMigration) {
    const { sessionStorageKey } = await import(pathToFileURL(join(providerRoot, "functions/_lib/task12-crypto.mjs")));
    const issuedAt = Math.floor(Date.now() / 1000) - 9 * 3600;
    const lease = issuedAt + 13 * 3600;
    const sourceCap = issuedAt + 7 * 86400;
    const tokenDigest = sha256(valueOf(owner.cookie));
    const read = () => first(dsDb, "SELECT expires_at, grant_expires_at, last_activity_at, grant_source_expires_at FROM ds_sessions WHERE token_digest=?", tokenDigest);
    assert.ok((await read()).grant_source_expires_at, "New DS sign-in must negotiate the renewable Aeris grant");
    await aerisDb.batch([
      aerisDb.prepare("UPDATE aeris_ds_sso_grants SET issued_at=?,expires_at=?,renewal_ceiling=? WHERE grant_id=?")
        .bind(issuedAt, lease, sourceCap, owner.grant),
      aerisDb.prepare("UPDATE aeris_ds_native_envelopes SET expires_at=? WHERE kind='source' AND id=?")
        .bind(lease, await sessionStorageKey(owner.grant)),
    ]);
    await dsDb.prepare("UPDATE ds_sessions SET created_at=?,expires_at=?,grant_expires_at=?,grant_source_expires_at=? WHERE token_digest=?")
      .bind(issuedAt, issuedAt + 43_200, lease, sourceCap, tokenDigest).run();

    const previous = await read();
    const poll = await data(200, "/api/auth/session", owner);
    assert.equal(poll.expiresAt, issuedAt + 43_200);
    assert.deepEqual(await read(), previous);
    assert.equal(providerCalls.at(-1).operation, "introspect");
    const response = await call("/api/auth/session/activity", owner, undefined, {
      method: "POST", headers: { "X-DS-Account-Context": owner.accountContext },
    });
    const active = await responseData(response, 200);
    const recorded = await read();
    assert.equal(providerCalls.at(-1).operation, "renew");
    assert.ok(recorded.grant_expires_at > lease);
    assert.equal(recorded.expires_at, active.expiresAt);
    assert.equal(recorded.grant_source_expires_at, sourceCap);
    assert.equal(active.expiresAt, recorded.last_activity_at + 43_200);
    assert.deepEqual(cookies(response), [owner.cookie]);
  }
  const initial = await data(200, eligibilityPath, owner);
  assert.equal(initial.terms.version, termsVersion);
  assert.equal(initial.ownershipAvailable, false);
  assert.deepEqual(initial.reasons, ["EMAIL_UNVERIFIED", "AGE_DECLARATION_REQUIRED", "TERMS_REQUIRED"]);
  await data(403, "/api/chat", owner, {});
  const attestation = { declared18OrOlder: true, acceptedTermsVersion: termsVersion };
  await data(400, eligibilityPath, owner, { context: initial.context, ...attestation, acceptedTermsVersion: "ds-preview-2026-11-v1" });
  const address = "formal-duplicate+isolated@example.test";
  await verifyDsEmail(owner, address);
  const approved = await data(200, eligibilityPath, owner, { context: initial.context, ...attestation });
  assert.equal(approved.status, "READY");
  assert.equal(approved.acceptedTermsVersion, termsVersion);
  const chatOptions = { headers: { "X-DS-Account-Context": owner.accountContext } };
  await data(400, "/api/chat", owner, {}, chatOptions);
  assert.deepEqual(await data(200, "/api/chat/models", owner, undefined, chatOptions), {
    models: [], usage: { mode: "unavailable" },
  });

  // The mail service has a per-address resend interval. Move only the isolated audit timestamp.
  await dsDb.prepare("UPDATE ds_email_send_events SET created_at=0").run();
  await verifyDsEmail(peer, address);
  const peerStatus = await data(200, eligibilityPath, peer);
  const [ownerClaim, peerClaim] = await Promise.all([
    data(200, eligibilityPath, owner, { context: initial.context }),
    data(200, eligibilityPath, peer, { context: peerStatus.context, ...attestation }),
  ]);
  for (const claim of [ownerClaim, peerClaim]) {
    assert.equal(claim.status, "BLOCKED");
    assert.ok(claim.reasons.includes("DUPLICATE_EMAIL"));
  }
  assert.deepEqual(await first(dsDb, "SELECT owner_user_id FROM ds_eligibility_emails WHERE normalized_email=?", address),
    { owner_user_id: owner.userId });
  assert.equal(deliveries.length, 2);
  assert.deepEqual(await data(503, "/api/ds-ownership/status", owner), { error: "OWNERSHIP_UNAVAILABLE" });
  assert.deepEqual(await data(503, "/api/ds-merge-preview/status", owner), { error: "MERGE_PREVIEW_UNAVAILABLE" });
  assert.deepEqual(await data(404, "/api/ds-account-merge/status", owner), { error: "NOT_FOUND" });

  const switched = await login("formal-peer", "192.0.2.11", owner);
  assert.equal(switched.userId, peer.userId);
  await data(401, "/api/auth/session", owner);
  await data(409, eligibilityPath, switched, { context: initial.context, ...attestation });
  const accountPath = "/api/auth/account";
  const beforeStaleForm = providerCalls.length;
  for (const context of [owner.accountContext, peer.accountContext, undefined]) {
    assert.deepEqual(await data(409, accountPath, switched, {
      context, operation: "stepup", input: { password, scope: "profile_change" },
    }), { error: "ACCOUNT_CONTEXT_CHANGED" });
  }
  assert.equal(providerCalls.length, beforeStaleForm, "Stale settings forms must not start an Aeris reauthentication");
  assert.equal((await data(200, accountPath, switched, {
    context: switched.accountContext, operation: "profile", input: {},
  })).username, "formal-peer");
  assert.ok(providerCalls.some(call => call.operation === "revoke" && call.status === 200));
  await data(204, "/api/auth/logout", switched, undefined, { method: "POST" });
  await data(401, "/api/auth/session", switched);

  // Use isolated state to model a native security version change and observe the real introspection.
  await aerisDb.prepare("UPDATE task12_users SET session_version=session_version+1 WHERE id=?").bind(peer.subject).run();
  await data(401, "/api/auth/session", peer);

  let fresh = await login("formal-owner", "192.0.2.10");
  const { status } = await first(dsDb, "SELECT status FROM users WHERE id=?", fresh.userId);
  const restriction = (operation, action) => dsDb.prepare(`
    INSERT INTO ds_account_restrictions (operation_id,user_id,action,previous_status,operator_ref,case_ref)
    VALUES (?,?,?,?,?,?)
  `).bind(operation, fresh.userId, action, status, "isolated-operator", "formal-account-contract").run();
  await restriction("formal-fixture-ban", "ban");
  await data(401, "/api/auth/session", fresh);
  await data(403, "/api/auth/login", null, { username: "formal-owner", secret: password });
  assert.deepEqual(await first(aerisDb, "SELECT banned FROM task12_users WHERE id=?", fresh.subject), { banned: 0 });
  await restriction("formal-fixture-lift", "unban");
  await data(401, "/api/auth/session", fresh);
  fresh = await login("formal-owner", "192.0.2.10");
  assert.equal(fresh.userId, owner.userId);
  await restriction("formal-fixture-disable", "disable");
  await data(401, "/api/auth/session", fresh);
  await data(403, "/api/auth/login", null, { username: "formal-owner", secret: password });
  assert.deepEqual(await first(aerisDb, "SELECT banned FROM task12_users WHERE id=?", fresh.subject), { banned: 0 });
  await restriction("formal-fixture-enable", "enable");
  await data(401, "/api/auth/session", fresh);
  assert.equal((await login("formal-owner", "192.0.2.10")).userId, owner.userId);

  const securityIp = "192.0.2.12";
  async function accountOperation(actor, operation, input = {}, status = 200) {
    return await data(status, accountPath, actor, { context: actor.accountContext, operation, input }, { ip: securityIp });
  }
  await register("formal-security", securityIp);
  const settingsActor = await login("formal-security", securityIp);
  // Aeris security updates use second precision. Seed a distinct initial revision in the isolated fixture.
  const initialRevision = "2000-01-01T00:00:00Z";
  await aerisDb.prepare("UPDATE task12_users SET updated_at=?1,source_updated_at=?1 WHERE id=?2")
    .bind(initialRevision, settingsActor.subject).run();
  const beforeMfa = await accountOperation(settingsActor, "security");
  assert.equal(beforeMfa.mfa_method, "none");
  assert.equal(beforeMfa.enrollment_enabled, true);
  const accountProfile = await accountOperation(settingsActor, "profile");
  assert.equal(accountProfile.revision, initialRevision);
  assert.equal(accountProfile.username_editable, true);
  assert.deepEqual(await accountOperation(settingsActor, "profile_save",
    { username: "formal-verified", expected_revision: accountProfile.revision }, 400), { error: "flow_expired" });
  assert.deepEqual(await accountOperation(settingsActor, "stepup",
    { password: "invalid-password", scope: "profile_change" }, 403), { error: "invalid_credentials" });
  const mfaProof = await accountOperation(settingsActor, "stepup", { password, scope: "mfa_change" });
  assert.equal(mfaProof.verification, "ready");
  const enrollment = await accountOperation(settingsActor, "mfa_start", { method: "totp", ref: mfaProof.ref });
  assert.equal(enrollment.verification, "challenge");
  const { totpAt } = await import(pathToFileURL(join(providerRoot, "functions", "_lib", "task27-crypto.mjs")));
  const totpWindow = 30_000;
  const remaining = totpWindow - Date.now() % totpWindow;
  // Avoid minting a previous-window code immediately before that window is rejected.
  if (remaining < 3_000) await delay(remaining + 25);
  const timeStep = () => Math.floor(Date.now() / totpWindow);
  const confirmation = await accountOperation(settingsActor, "mfa_confirm",
    { code: await totpAt(enrollment.secret, timeStep() - 1), ref: enrollment.ref });
  assert.equal(confirmation.session_invalidated, true);
  assert.ok(confirmation.recovery_codes.length > 0);
  await data(401, "/api/auth/session", settingsActor);

  const signIn = await call("/api/auth/login", null, { username: "formal-security", secret: password }, { ip: securityIp });
  const challenge = await responseData(signIn, 200);
  assert.equal(challenge.stage, "login_verify");
  assert.equal(challenge.method, "totp");
  const signInStep = timeStep();
  const verified = await call("/api/auth/continue", { cookie: cookies(signIn)[0] },
    { stage: challenge.stage, flow: challenge.flow, code: await totpAt(enrollment.secret, signInStep) }, { ip: securityIp });
  assert.deepEqual(await responseData(verified, 200), { stage: "authenticated" });
  const verifiedCookie = cookies(verified).find(cookie => cookie.startsWith(sessionCookie + "="));
  const verifiedSession = await data(200, "/api/auth/session", { cookie: verifiedCookie });
  const verifiedActor = { cookie: verifiedCookie, accountContext: verifiedSession.accountContext };
  assert.equal(verifiedSession.userId, settingsActor.userId);
  assert.equal((await accountOperation(verifiedActor, "security")).mfa_method, "totp");
  const currentProfile = await accountOperation(verifiedActor, "profile");
  assert.notEqual(currentProfile.revision, accountProfile.revision);
  const proof = await accountOperation(verifiedActor, "stepup", { password, scope: "profile_change" });
  assert.equal(proof.verification, "challenge");
  assert.equal(proof.method, "totp");
  const checkedProof = await accountOperation(verifiedActor, "stepup_verify", {
    code: await totpAt(enrollment.secret, Math.max(signInStep + 1, timeStep())), ref: proof.ref,
  });
  assert.equal(checkedProof.verification, "ready");
  // The provider's write revision is a UTC timestamp at second precision.
  const nextRevisionTick = Date.parse(currentProfile.revision) + 1000;
  if (Date.now() < nextRevisionTick) await delay(nextRevisionTick - Date.now() + 25);
  const renamed = await accountOperation(verifiedActor, "profile_save",
    { username: "formal-verified", expected_revision: currentProfile.revision, ref: checkedProof.ref });
  assert.equal(renamed.username, "formal-verified");
  assert.notEqual(renamed.revision, currentProfile.revision);
  assert.deepEqual(await accountOperation(verifiedActor, "profile"), renamed);
  assert.deepEqual(await first(aerisDb, "SELECT username FROM task12_users WHERE id=?", settingsActor.subject),
    { username: "formal-verified" });
  assert.equal((await accountOperation(verifiedActor, "security")).mfa_method, "totp");

  const callCount = providerCalls.length;
  await data(404, "/api/auth/policies", null, undefined, { origin: previewOrigin });
  await data(404, "/api/auth/policies", null, undefined, { headers: { "X-Formal-Test-Host": "incorrect.example.test" } });
  await data(404, "/api/auth/policies", null, undefined, { headers: { Origin: previewOrigin } });
  await data(404, "/api/auth/callback?code=invalid");
  await data(400, "/api/auth/login", null, {
    username: "formal-owner", secret: password, redirect_uri: previewOrigin + "/account",
  });
  const invalidRegistrations = [
    { DS_AERIS_SSO_ENABLED: "false" },
    { AERIS_ISSUER: "https://preview-06.example.invalid" },
    { AERIS_CLIENT_ID: "ds-preview-v1" },
    { AERIS_CLIENT_SECRET: randomToken() },
  ];
  const withDb = async bindings => {
    const worker = dsWorker(bindings);
    await migrate(await worker.getD1Database("DB"), projectMigrations, dsNames, true);
    return worker;
  };
  const invalidWorkers = await Promise.all(invalidRegistrations.map(withDb));
  await Promise.all(invalidWorkers.map(worker => data(503, "/api/auth/policies", null, undefined, { worker })));
  assert.equal(providerCalls.length, callCount, "Invalid DS configuration must be rejected before the backchannel");
  const wrongKey = await withDb({ AERIS_CLIENT_SECRET: "dsprod_v1_" + randomToken() });
  await data(503, "/api/auth/policies", null, undefined, { worker: wrongKey });
  assert.deepEqual(providerCalls.at(-1), { operation: "policies", status: 401 }, "Aeris rejects the wrong signing key");
  assert.ok(providerCalls.some(call => call.operation === "login" && call.status === 200));
  assert.ok(providerCalls.some(call => call.operation === "introspect" && call.status === 200));

  const [mailClosed, eligibilityClosed, wrongTerms] = await Promise.all([
    withDb({ DS_EMAIL_VERIFICATION_ENABLED: "false" }),
    withDb({ DS_ELIGIBILITY_ENABLED: "false" }),
    withDb({ DS_TERMS_VERSION: "ds-preview-2026-11-v1" }),
  ]);
  await data(200, "/api/auth/policies", null, undefined, { worker: mailClosed });
  await data(404, "/api/ds-email/status", null, undefined, { worker: mailClosed });
  await data(401, eligibilityPath, null, undefined, { worker: mailClosed });
  for (const worker of [eligibilityClosed, wrongTerms]) {
    await data(200, "/api/auth/policies", null, undefined, { worker });
    await data(401, "/api/ds-email/status", null, undefined, { worker });
    await data(404, eligibilityPath, null, undefined, { worker });
  }
});
