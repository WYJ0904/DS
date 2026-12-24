import assert from "node:assert/strict";
import { cp, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { before, test } from "node:test";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";
import { rows } from "../db/migrations.mjs";
import { buildWorker, cookies, now, randomToken, request, startPages } from "./harness.mjs";
import { startProvider, fixturePassword } from "./native-provider.mjs";

const cleanup = [];
const sent = [];
const emailKey = randomToken();
let origin, statePath, provider, mailURL;
let acceptDelivery = true;

const appDb = (action) => withLocalDatabase({ statePath }, action);

before(async (t) => {
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
  });
  const folder = await temporaryDirectory(t);
  await cp(projectConfig, join(folder, "wrangler.jsonc"));
  const [worker, migrated] = await Promise.all([buildWorker(folder), migratedState(folder)]);
  statePath = migrated;

  // Only the test bundle receives this synthetic binding.
  await rename(worker, join(worker, "..", "application.js"));
  await writeFile(worker, `
    import application from "./application.js";
    export default {
      fetch(request, env, ctx) {
        const delivery = env.FIXTURE_MAIL_URL && {
          fetch: (url, init) => url === "https://ds-email.internal/verification"
            ? fetch(env.FIXTURE_MAIL_URL, init)
            : new Response(null, { status: 404 }),
        };
        return application.fetch(request, { ...env, DS_EMAIL_DELIVERY: delivery }, ctx);
      },
    };
  `);
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (acceptDelivery) sent.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(acceptDelivery ? 204 : 503).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  cleanup.push(() => new Promise((resolve) => {
    receiver.close(resolve);
    receiver.closeAllConnections();
  }));
  mailURL = "http://127.0.0.1:" + receiver.address().port;
  provider = await startProvider(cleanup);
  origin = await startPages(cleanup, folder, statePath, "local", (url) => ({
    ...provider.bindings(url), DS_EMAIL_HMAC_KEY: emailKey, FIXTURE_MAIL_URL: mailURL,
  }));
  provider.register(origin);
});

function post(path, body, cookie = [], headers = {}) {
  return request(origin, path, {
    method: "POST", cookie, body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers },
  });
}

async function email(actor, operation = "status", body, headers = {}) {
  const path = "/api/ds-email/" + operation;
  const cookie = actor?.cookie ?? [];
  const res = body
    ? await post(path, body, cookie, { "X-DS-Email-Context": actor?.context ?? "", ...headers })
    : await request(origin, path, { cookie, headers: { "X-DS-CSRF": "1", ...headers } });
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("access-control-allow-origin"), null);
  return { status: res.status, data: await res.json(), retry: res.headers.get("retry-after") };
}

async function login(username) {
  const response = await post("/api/auth/login", { username, secret: fixturePassword });
  assert.equal(response.status, 200);
  const actor = { cookie: cookies(response).slice(0, 1) };
  const status = await email(actor);
  assert.equal(status.status, 200);
  return { ...actor, ...status.data };
}

function assertError(response, status, error) {
  assert.equal(response.status, status);
  assert.equal(response.data.error, error);
}

function issue(actor, address, replaces = null) {
  return email(actor, "request", { email: address, challengeId: replaces });
}

function confirm(actor, challenge, code) {
  return email(actor, "confirm", { challengeId: challenge.id, code });
}

async function challenge(actor, address, replaces = null) {
  const result = await issue(actor, address, replaces);
  assert.equal(result.status, 200, result.data.error);
  assert.equal(result.data.challenge.state, "pending");
  assert.equal(result.data.challenge.attemptsLeft, 5);
  assert.ok(result.data.challenge.expiresAt - result.data.serverTime <= 600);
  assert.equal(Object.hasOwn(result.data.challenge, "code"), false);
  assert.equal(Object.hasOwn(result.data.challenge, "code_mac"), false);
  const last = sent.at(-1);
  assert.match(last.code, /^[0-9]{6}$/);
  assert.equal(last.email, result.data.challenge.email);
  return { ...result.data.challenge, code: last.code };
}

async function moveSendHistory(userId, seconds) {
  await appDb(db => db.prepare("UPDATE ds_email_send_events SET created_at = created_at - ? WHERE user_id = ?").bind(seconds, userId).run());
}

test("all DS email routes require a DS session, a live Aeris grant and CSRF", async () => {
  const id = randomToken();
  const cases = [["status"], ["request", { email: "qa@example.test", challengeId: null }], ["confirm", { code: "000000", challengeId: id }], ["cancel", { challengeId: id }]];
  for (const [op, body] of cases) assertError(await email(null, op, body), 401, "AUTHENTICATION_REQUIRED");

  const actor = await login("email-auth");
  assertError(await email(actor, "status", undefined, { Origin: "https://external.example" }), 403, "CSRF_REJECTED");
  assertError(await email(actor, "status", undefined, { "X-DS-CSRF": "" }), 403, "CSRF_REJECTED");
  assertError(await email(actor, "request", { email: "qa@example.test", challengeId: null }, { Origin: "https://external.example" }), 403, "CSRF_REJECTED");
  assertError(await email(actor, "cancel", { challengeId: id }, { "X-DS-CSRF": "" }), 403, "CSRF_REJECTED");
  provider.revokeSubject("email-auth");
  for (const [op, body] of cases) assertError(await email(actor, op, body), 401, "SESSION_INVALID");
});

test("rejects malformed addresses, extra fields, stale cookies and URL parameters", async () => {
  const actor = await login("email-input");
  const before = sent.length;
  for (const invalid of ["nodomain", "a@@example.test", "a..b@example.test", "a@-bad.test", "a@example.test\r\n", "a@127.0.0.1", "a".repeat(65) + "@example.test"]) {
    assertError(await issue(actor, invalid), 400, "DS_EMAIL_INVALID_ADDRESS");
  }
  const payload = { email: "qa@example.test", challengeId: null };
  assertError(await email(actor, "request", { ...payload, userId: "other-user" }), 400, "INVALID_REQUEST");
  assertError(await email(actor, "request", payload, { "X-DS-Email-Context": randomToken() }), 409, "DS_EMAIL_CONTEXT_CHANGED");
  const queried = await request(origin, "/api/ds-email/status?userId=someone", { cookie: actor.cookie, headers: { "X-DS-CSRF": "1" } });
  assert.equal(queried.status, 400);
  assert.equal(sent.length, before);
});

test("verification consumes the MAC proof once and changes only DS email eligibility", async () => {
  const actor = await login("email-confirm");
  const proof = await challenge(actor, "  First.User@Example.TEST ");
  assert.equal(proof.email, "first.user@example.test");
  const wrong = proof.code === "000000" ? "000001" : "000000";
  assertError(await confirm(actor, proof, wrong), 400, "DS_EMAIL_WRONG_CODE");
  assert.equal((await email(actor)).data.challenge.attemptsLeft, 4);
  const status = await confirm(actor, proof, proof.code);
  assert.equal(status.status, 200);
  assert.equal(status.data.verified.email, proof.email);
  assert.equal(status.data.challenge, null);
  assertError(await confirm(actor, proof, proof.code), 409, "DS_EMAIL_CHALLENGE_CHANGED");

  const saved = await appDb(db => db.prepare(`
    SELECT u.status, u.verified_email, u.email_verified_at, c.consumed_at, c.code_mac, c.failed_attempts,
      e.destination_digest, e.state
    FROM ds_email_challenges c JOIN users u ON u.id = c.user_id
    JOIN ds_email_send_events e ON e.challenge_id = c.challenge_id WHERE c.challenge_id = ?
  `).bind(proof.id).first());
  assert.equal(saved.status, "pending");
  assert.equal(saved.verified_email, proof.email);
  assert.equal(saved.email_verified_at, status.data.verified.verifiedAt);
  assert.equal(saved.state, "sent");
  assert.ok(saved.consumed_at);
  assert.equal(saved.failed_attempts, 1);
  assert.match(saved.code_mac, /^[A-Za-z0-9_-]{43}$/);
  assert.match(saved.destination_digest, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(saved.code_mac, proof.code);
  assert.notEqual(saved.code_mac, saved.destination_digest);

  for (const [declared, terms] of [[null, null], [0, "current-fixture"], [1, "previous-fixture"], [1, "current-fixture"]]) {
    if (declared !== null) await appDb(async db => {
      await db.prepare("UPDATE ds_age_attestation SET revoked_at = unixepoch() WHERE user_id = ? AND revoked_at IS NULL").bind(actor.userId).run();
      await db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES (?,?,?)").bind(actor.userId, declared, terms).run();
    });
    const chat = await post("/api/chat", { eligible: true }, actor.cookie);
    assert.equal(chat.status, 403);
    assert.deepEqual(await chat.json(), { error: "ELIGIBILITY_REQUIRED", eligibility: "ineligible" });
  }
});

test("expiry and concurrent failed attempts are enforced in D1", async () => {
  const actor = await login("email-exhaustion");
  const proof = await challenge(actor, "exhaustion@example.test");
  const wrong = proof.code === "000000" ? "000001" : "000000";
  const failures = await Promise.all(Array.from({ length: 7 }, () => confirm(actor, proof, wrong)));
  assert.deepEqual(failures.map(({ status }) => status).sort(), [400, 400, 400, 400, 400, 429, 429]);
  assertError(await confirm(actor, proof, proof.code), 429, "DS_EMAIL_ATTEMPTS_EXHAUSTED");
  assert.equal((await email(actor)).data.challenge.state, "exhausted");

  const next = await login("email-expiry");
  const expired = await challenge(next, "expired@example.test");
  await appDb(db => db.prepare("UPDATE ds_email_challenges SET created_at = ?, expires_at = ? WHERE challenge_id = ?")
    .bind(now() - 601, now() - 1, expired.id).run());
  assertError(await confirm(next, expired, expired.code), 410, "DS_EMAIL_CODE_EXPIRED");
  assert.equal((await email(next)).data.challenge.state, "expired");
});

test("accounts and devices do not share cookie context or challenge ownership", async () => {
  const first = await login("email-two-devices");
  const second = await login("email-two-devices");
  const other = await login("email-other-account");
  assert.equal(second.userId, first.userId);
  assert.notEqual(second.context, first.context);
  assert.notEqual(other.userId, first.userId);
  const active = await challenge(first, "shared-devices@example.test");
  assert.equal((await email(second)).data.challenge.id, active.id);
  assert.equal((await email(other)).data.challenge, null);
  assertError(await confirm(other, active, active.code), 409, "DS_EMAIL_CHALLENGE_CHANGED");
  assertError(await email(other, "cancel", { challengeId: active.id }), 409, "DS_EMAIL_CHALLENGE_CHANGED");
  assertError(await issue({ ...other, context: first.context }, "stale-form@example.test"), 409, "DS_EMAIL_CONTEXT_CHANGED");
  const results = await Promise.all([confirm(first, active, active.code), confirm(second, active, active.code)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal((await email(second)).data.verified.email, active.email);
  assert.equal((await email(other)).data.verified, null);
  const logout = await request(origin, "/api/auth/logout", { method: "POST", cookie: first.cookie });
  assert.equal(logout.status, 204);
  assertError(await email(first), 401, "SESSION_INVALID");
  assert.equal((await email(second)).status, 200);
});

test("change, resend and cancel reject older challenges and preserve committed email", async () => {
  const actor = await login("email-change");
  const first = await challenge(actor, "old@example.test");
  assert.equal((await confirm(actor, first, first.code)).status, 200);
  assertError(await issue(actor, first.email), 409, "DS_EMAIL_ALREADY_VERIFIED");
  await moveSendHistory(actor.userId, 62);

  const stale = await challenge(actor, "stale@example.test");
  assert.equal((await email(actor)).data.verified.email, first.email);
  assertError(await issue(actor, stale.email, stale.id), 429, "DS_EMAIL_RATE_LIMITED");
  await moveSendHistory(actor.userId, 62);
  const fresh = await challenge(actor, "new@example.test", stale.id);
  assertError(await confirm(actor, stale, stale.code), 409, "DS_EMAIL_CHALLENGE_CHANGED");
  assertError(await email(actor, "cancel", { challengeId: stale.id }), 409, "DS_EMAIL_CHALLENGE_CHANGED");
  assert.equal((await confirm(actor, fresh, fresh.code)).data.verified.email, fresh.email);

  await moveSendHistory(actor.userId, 901);
  const cancel = await challenge(actor, "cancel@example.test");
  const cancelled = await email(actor, "cancel", { challengeId: cancel.id });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.challenge, null);
  assert.equal(cancelled.data.verified.email, fresh.email);
  assertError(await confirm(actor, cancel, cancel.code), 409, "DS_EMAIL_CHALLENGE_CHANGED");
});

test("send reservations serialize cooldowns and limit each account and destination", async () => {
  const actor = await login("email-account-limit");
  const first = await Promise.all([issue(actor, "a1@example.test"), issue(actor, "a2@example.test")]);
  assert.deepEqual(first.map(result => result.status).sort(), [200, 409]);
  let current = first.find(result => result.status === 200).data.challenge;
  for (const address of ["a3@example.test", "a4@example.test"]) {
    await moveSendHistory(actor.userId, 61);
    current = await challenge(actor, address, current.id);
  }
  await moveSendHistory(actor.userId, 61);
  const limited = await issue(actor, "a5@example.test", current.id);
  assertError(limited, 429, "DS_EMAIL_RATE_LIMITED");
  assert.ok(Number(limited.retry) > 60);

  const address = "destination@example.test";
  for (let index = 0; index < 3; index++) {
    const sender = await login("email-destination-limit-" + index);
    await challenge(sender, address);
    await moveSendHistory(sender.userId, 62);
  }
  const other = await login("email-destination-other");
  assertError(await issue(other, address.toUpperCase()), 429, "DS_EMAIL_RATE_LIMITED");
  assert.ok((await issue(other, "other@example.test")).status === 200);
});

test("send rate limits remain in effect for the rolling daily window", async () => {
  const actor = await login("email-daily-limit");
  const sender = await login("email-daily-other");
  const emailAddress = "daily-window@example.test";
  const proof = await challenge(actor, emailAddress);
  await moveSendHistory(actor.userId, 1800);
  await appDb(db => db.batch(Array.from({ length: 7 }, (_, index) => db.prepare(`
    INSERT INTO ds_email_send_events (event_id, user_id, destination_digest, created_at, state)
    SELECT ?1, user_id, destination_digest, ?2, 'failed' FROM ds_email_send_events WHERE challenge_id = ?3
  `).bind(randomToken(), now() - (index + 2) * 1800, proof.id))));
  const accountLimit = await issue(actor, "daily-second@example.test", proof.id);
  assertError(accountLimit, 429, "DS_EMAIL_RATE_LIMITED");
  assert.ok(Number(accountLimit.retry) > 15 * 60);
  const recipientLimit = await issue(sender, emailAddress);
  assertError(recipientLimit, 429, "DS_EMAIL_RATE_LIMITED");
  assert.ok(Number(recipientLimit.retry) > 15 * 60);
});

test("missing delivery acceptance marks the audit failed and never enables the code", async () => {
  const actor = await login("email-delivery-failed");
  acceptDelivery = false;
  try {
    assertError(await issue(actor, "failed@example.test"), 503, "DS_EMAIL_DELIVERY_UNAVAILABLE");
  } finally {
    acceptDelivery = true;
  }
  const status = await email(actor);
  assert.equal(status.data.challenge, null);
  assert.equal(status.data.verified, null);
  const [row] = await appDb(db => rows(db, `SELECT e.state, c.cancelled_at, c.challenge_id FROM ds_email_send_events e
    JOIN ds_email_challenges c ON c.challenge_id=e.challenge_id WHERE e.user_id=?`, actor.userId));
  assert.equal(row.state, "failed");
  assert.ok(row.cancelled_at);
  assertError(await confirm(actor, { id: row.challenge_id }, "000000"), 409, "DS_EMAIL_CHALLENGE_CHANGED");
});

test("Aeris verified email does not verify DS or bypass admission", async () => {
  provider.configure("email-aeris-only", { security: { email: "aeris@example.test", email_verified_at: "2026-11-20T00:00:00Z" } });
  const actor = await login("email-aeris-only");
  const session = await request(origin, "/api/auth/session", { cookie: actor.cookie });
  assert.equal(session.status, 200);
  const { accountContext } = await session.json();
  const security = await post("/api/auth/account", { context: accountContext, operation: "security", input: {} }, actor.cookie);
  assert.equal(security.status, 200);
  const body = await security.json();
  assert.ok(body.email_verified_at);
  assert.equal((await email(actor)).data.verified, null);
  const chat = await post("/api/chat", {}, actor.cookie);
  assert.deepEqual(await chat.json(), { error: "ELIGIBILITY_REQUIRED", eligibility: "email_verification_required" });
  await appDb(db => db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").bind(actor.userId).run());
  assertError(await issue(actor, "suspension@example.test"), 401, "SESSION_INVALID");
});
