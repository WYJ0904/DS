import assert from "node:assert/strict";
import { before, test } from "node:test";
import { rows } from "../db/migrations.mjs";
import { appData } from "../db/test-database.mjs";
import { conversation, memory, message } from "../db/fixtures.mjs";
import { now, randomToken } from "./harness.mjs";
import { ownershipFixture } from "./ds-ownership-fixture.mjs";
import { newPassword, targetPassword } from "./ds-ownership-provider.mjs";

let fixture;
before(async t => { fixture = await ownershipFixture(t, { reuseDatabase: true }); });

function expect(result, status, error) {
  assert.equal(result.status, status, JSON.stringify(result.data));
  if (error) assert.deepEqual(result.data, { error });
  return result.data;
}

function start(actor, target, secret = target.password) {
  return fixture.ownership(actor, "start", { username: target.username, secret });
}

function verify(actor, attemptId, code) {
  return fixture.ownership(actor, "verify", { attemptId, code });
}

function status(actor) {
  return fixture.ownership(actor).then(result => expect(result, 200));
}

function active(snapshot) {
  return snapshot.proofs.filter(proof => proof.state === "verified");
}

test("independent DS mail OTP, same mailbox, no target password, and non-enumerating responses", async () => {
  const { provider, ownership } = fixture;
  const { actor, target, address } = await fixture.pair("otp", { verified: false, targetVerified: false });
  assert.notEqual(actor.userId, target.userId);
  assert.notEqual(actor.subject, target.subject);
  assert.deepEqual((await status(actor)).proofs, []);
  expect(await ownership(null), 401, "AUTHENTICATION_REQUIRED");
  expect(await ownership(actor, "status", undefined, { Origin: "https://fixture.invalid" }), 403, "CSRF_REJECTED");
  expect(await start(actor, target), 403, "OWNERSHIP_EMAIL_REQUIRED");
  const code = await fixture.completeEmail(actor, address);
  // Advance the synthetic send event beyond the 60s destination cooldown.
  await fixture.appDb(db => db.prepare("UPDATE ds_email_send_events SET created_at=created_at-61 WHERE user_id=?")
    .bind(actor.userId).run());
  await fixture.completeEmail(target, address);
  assert.equal((await status(actor)).emailVerified, true);
  assert.equal((await status(target)).emailVerified, true);
  expect(await ownership(actor, "start", { username: target.username, code }), 400, "INVALID_REQUEST");
  expect(await ownership(actor, "start", { username: target.username, secret: target.password,
    userId: target.userId, subject: target.subject, verified: true }), 400, "INVALID_REQUEST");
  const known = expect(await start(actor, target, code), 403, "OWNERSHIP_BLOCKED");
  const missing = expect(await start(actor, { username: "no-such-source-otp" }, code), 403, "OWNERSHIP_BLOCKED");
  assert.deepEqual(known, missing);
  expect(await start(actor, actor), 403, "OWNERSHIP_BLOCKED");
  assert.deepEqual((await status(actor)).proofs, []);
  if (provider.real) {
    const emails = await fixture.appDb(db => rows(db, "SELECT verified_email FROM users WHERE id IN (?,?)", actor.userId, target.userId));
    assert.deepEqual(emails.map(row => row.verified_email), [address, address]);
  }
});

test("ownership start limits persist across repeated credential requests even as proving targets vary", async () => {
  const { actor } = await fixture.pair("rate");
  for (let i = 0; i < 8; i++) {
    expect(await start(actor, { username: "missing-source-rate-" + i }, targetPassword), 403, "OWNERSHIP_BLOCKED");
  }
  expect(await start(actor, { username: "missing-source-rate-final" }, targetPassword), 429, "OWNERSHIP_RATE_LIMITED");
  assert.deepEqual((await status(actor)).proofs, []);
});

test("proofs from overlapping start windows can all be checked", async () => {
  const { makeParticipant, appDb } = fixture;
  const email = "overlapping@example.test";
  const actor = await makeParticipant("owner-overlapping", { email });
  const targets = [];
  for (let i = 0; i < 9; i++) {
    targets.push(await makeParticipant("source-overlapping-" + i, { email, password: targetPassword }));
  }
  for (const target of targets.slice(0, 8)) expect(await start(actor, target), 200);
  assert.equal(active(await status(actor)).length, 8);
  // The attempt window can roll off before proofs that took time to complete.
  await appDb(db => db.prepare(`UPDATE ds_ownership_attempts SET created_at=?, expires_at=?
    WHERE user_id=? AND state='verified'`).bind(now() - 601, now() - 301, actor.userId).run());
  expect(await start(actor, targets[8]), 200);
  assert.equal(active(await status(actor)).length, 9);
});

test("MFA is required, wrong and specifically expired MFA fail, and parallel operations commit once", async () => {
  const { actor, target } = await fixture.pair("mfa-race", { mfa: true });
  const { provider, call, appDb } = fixture;
  const snapshot = await appDb(appData);
  const targetSession = await call("/api/auth/session", target);
  const initial = await Promise.all([start(actor, target), start(actor, target)]);
  assert.deepEqual(initial.map(result => result.status).sort(), [200, 409]);
  const pending = initial.find(result => result.status === 200).data;
  assert.equal(pending.attempt.state, "mfa");
  assert.equal(pending.attempt.method, "totp");
  assert.ok(pending.attempt.expiresAt - pending.serverTime <= 300);
  assert.deepEqual(pending.proofs, []);
  assert.ok(!JSON.stringify(pending).includes(target.username));
  expect(await verify(actor, pending.attempt.id, await provider.code(target.subject, -30)), 400, "OWNERSHIP_MFA_FAILED");
  await provider.expireMfa(target.subject);
  expect(await verify(actor, pending.attempt.id, await provider.code(target.subject)), 409, "OWNERSHIP_CHANGED");
  const retry = expect(await start(actor, target), 200);
  const freshCode = await provider.code(target.subject);
  const concurrent = await Promise.all([verify(actor, retry.attempt.id, freshCode), verify(actor, retry.attempt.id, freshCode)]);
  assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 409]);
  const proof = active(concurrent.find(result => result.status === 200).data);
  assert.equal(proof.length, 1);
  assert.equal(proof[0].label, target.username);
  const saved = await appDb(db => db.prepare("SELECT * FROM ds_ownership_proofs WHERE id=?").bind(proof[0].id).first());
  assert.equal(saved.user_id, actor.userId);
  assert.equal(saved.target_subject, target.subject);
  assert.equal(saved.actor_subject, actor.subject);
  assert.equal(saved.method, "totp");
  assert.equal(saved.purpose, "ds_account_ownership_v1");
  assert.equal(saved.consumed_at, null);
  assert.ok(saved.target_session_version >= 1 && saved.target_security_version >= 1);
  assert.ok(saved.expires_at - saved.issued_at <= 600);
  for (const secret of [actor.password, target.password, freshCode, actor.cookie[0].split("=")[1]]) {
    assert.ok(!JSON.stringify(saved).includes(secret));
  }
  assert.deepEqual(await appDb(appData), snapshot);
  assert.equal(expect(await call("/api/auth/session", actor), 200).userId, actor.userId);
  const targetAfter = await call("/api/auth/session", target);
  assert.equal(targetAfter.status, targetSession.status);
  assert.deepEqual(targetAfter.data, targetSession.data);
});

test("cancellation wins against Aeris response and proof lifecycle shows expiry and revocation", async () => {
  const { actor, target } = await fixture.pair("cancel");
  const { provider, ownership, appDb } = fixture;
  const gate = provider.pause("ownership_start");
  const response = start(actor, target);
  try {
    await gate.entered;
    const { attempt } = await status(actor);
    assert.equal(attempt.state, "checking_password");
    expect(await ownership(actor, "cancel", { attemptId: attempt.id }), 204);
  } finally {
    gate.release();
  }
  expect(await response, 403, "OWNERSHIP_BLOCKED");
  assert.equal((await status(actor)).attempt.state, "cancelled");
  assert.deepEqual((await status(actor)).proofs, []);
  const [first] = active(expect(await start(actor, target), 200));
  expect(await ownership(actor, "revoke", { proofId: first.id }), 204);
  let current = await status(actor);
  assert.equal(current.proofs.find(row => row.id === first.id).state, "revoked");
  assert.ok(!JSON.stringify(current.proofs).includes(target.username));
  const [second] = active(expect(await start(actor, target), 200));
  await appDb(db => db.prepare("UPDATE ds_ownership_proofs SET issued_at=?, expires_at=? WHERE id=?")
    .bind(now() - 601, now() - 1, second.id).run());
  current = await status(actor);
  assert.equal(current.proofs.find(row => row.id === second.id).state, "expired");
  assert.deepEqual(active(current), []);
});

test("a stale tab, another cookie for the same principal, a different account and switching cannot inherit", async () => {
  const { actor, target, address } = await fixture.pair("switch");
  const { ownership, signIn, appDb } = fixture;
  const outsider = await fixture.makeParticipant("owner-switch-outsider", { email: address });
  const [proof] = active(expect(await start(actor, target), 200));
  const otherDevice = await signIn(actor.username, actor.password);
  assert.equal(otherDevice.userId, actor.userId);
  assert.notEqual(otherDevice.context, actor.context);
  assert.deepEqual((await status(otherDevice)).proofs, []);
  assert.deepEqual((await status(outsider)).proofs, []);
  expect(await ownership(outsider, "revoke", { proofId: proof.id }), 204);
  expect(await ownership(outsider, "verify", { attemptId: expect(await ownership(actor), 200).attempt.id, code: "123456" }),
    409, "OWNERSHIP_CHANGED");
  assert.equal(active(await status(actor)).length, 1);
  const switched = await signIn(target.username, target.password, actor);
  assert.equal(switched.userId, target.userId);
  assert.deepEqual((await status(switched)).proofs, []);
  expect(await ownership(switched, "start", { username: actor.username, secret: actor.password },
    { "X-DS-Ownership-Context": actor.context }), 409, "OWNERSHIP_CONTEXT_CHANGED");
  expect(await ownership(actor), 401, "SESSION_INVALID");
  assert.ok((await appDb(db => db.prepare("SELECT revoked_at FROM ds_ownership_proofs WHERE id=?").bind(proof.id).first())).revoked_at);
});

test("a banned Aeris identity and a suspended DS source are excluded without showing account details", async () => {
  const { actor, target, address } = await fixture.pair("banned");
  const { appDb, provider } = fixture;
  const suspended = await fixture.makeParticipant("source-suspended", { email: address, password: targetPassword });
  await appDb(db => db.prepare("UPDATE users SET status='suspended' WHERE id=?").bind(suspended.userId).run());
  expect(await start(actor, suspended), 403, "OWNERSHIP_BLOCKED");
  await provider.ban(target.subject);
  expect(await start(actor, target), 403, "OWNERSHIP_BLOCKED");
  assert.deepEqual((await status(actor)).proofs, []);
  await appDb(db => db.prepare("UPDATE users SET status='suspended' WHERE id=?").bind(actor.userId).run());
  expect(await fixture.ownership(actor), 401, "SESSION_INVALID");
});

test("verified DS contact change cancels an in-flight proof and password recovery requires review", async () => {
  const { actor, target } = await fixture.pair("contact-race");
  const { provider } = fixture;
  const gate = provider.pause("ownership_start");
  const pending = start(actor, target);
  try {
    await gate.entered;
    await fixture.completeEmail(actor, "new-contact-race@example.test");
  } finally {
    gate.release();
  }
  expect(await pending, 403, "OWNERSHIP_BLOCKED");
  assert.deepEqual((await status(actor)).proofs, []);
  const recovered = await fixture.pair("recovery-race");
  const recoveryGate = provider.pause("ownership_start");
  const beforeRecovery = start(recovered.actor, recovered.target);
  try {
    await recoveryGate.entered;
    await provider.recover(recovered.target.subject);
  } finally {
    recoveryGate.release();
  }
  expect(await beforeRecovery, 403, "OWNERSHIP_BLOCKED");
  expect(await start(recovered.actor, recovered.target, newPassword), 403, "OWNERSHIP_BLOCKED");
  assert.deepEqual((await status(recovered.actor)).proofs, []);
});

test("an unavailable provider fails closed while local revocation remains available", async () => {
  const { actor, target, address } = await fixture.pair("outage");
  const { ownership, provider } = fixture;
  const second = await fixture.makeParticipant("source-outage-unused", { email: address, password: targetPassword });
  const [proof] = active(expect(await start(actor, target), 200));
  provider.setUnavailable(true);
  try {
    expect(await ownership(actor), 503, "OWNERSHIP_UNAVAILABLE");
    expect(await start(actor, second), 503, "OWNERSHIP_UNAVAILABLE");
    expect(await ownership(actor, "revoke", { proofId: proof.id }), 204);
  } finally {
    provider.setUnavailable(false);
  }
  assert.deepEqual((await status(actor)).proofs.map(row => row.state), ["revoked"]);
});

test("Aeris password change invalidates an old proof permanently and permits independent reauthentication", async () => {
  const { actor, target } = await fixture.pair("password");
  const { provider } = fixture;
  const [proof] = active(expect(await start(actor, target), 200));
  await provider.changePassword(target.subject, target.username, target.password);
  const checked = await status(actor);
  assert.equal(checked.proofs.find(row => row.id === proof.id).state, "revoked");
  expect(await start(actor, target), 403, "OWNERSHIP_BLOCKED");
  const [replacement] = active(expect(await start(actor, target, newPassword), 200));
  assert.notEqual(replacement.id, proof.id);
  assert.equal(replacement.label, target.username);
});

test("an Aeris-only matching contact is allowed after authentication and never creates a DS user", async () => {
  const { makeParticipant, appDb } = fixture;
  const address = "unmapped@example.test";
  const actor = await makeParticipant("owner-unmapped", { email: address });
  const target = await makeParticipant("source-unmapped", { login: false, aerisEmail: address, password: targetPassword });
  const before = await appDb(appData);
  expect(await start(actor, target, "Wrong-synthetic-pass-07!"), 403, "OWNERSHIP_BLOCKED");
  assert.deepEqual((await status(actor)).proofs, []);
  const [proof] = active(expect(await start(actor, target), 200));
  assert.equal(proof.label, target.username);
  assert.deepEqual(await appDb(appData), before);
  const mapped = await fixture.signIn(target.username, target.password);
  await fixture.completeEmail(mapped, "source-different-verified@example.test");
  assert.equal((await status(actor)).proofs.find(row => row.id === proof.id).state, "revoked");
  expect(await start(actor, target), 403, "OWNERSHIP_BLOCKED");
});

test("same-mailbox registration and proof leave chat, memory, age, terms, identities and finance isolated", async () => {
  const { actor, target } = await fixture.pair("business");
  const { appDb, call, provider } = fixture;
  const conversationId = "source-private-chat";
  const content = "synthetic source-only data marker";
  await appDb(db => db.batch([
    conversation(db, { id: conversationId, userId: target.userId, title: content }),
    message(db, { id: "source-private-message", conversationId, content }),
    memory(db, { id: "source-private-memory", userId: target.userId, content }),
    db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,'source-terms')")
      .bind(target.userId),
  ]));
  const duplicate = await call("/api/auth/register", null, { username: target.username.toUpperCase(),
    secret: targetPassword, confirm_secret: targetPassword, terms_accepted: true, policy_versions: provider.policies });
  if (provider.real) assert.equal(duplicate.status, 409);
  const dsBefore = await appDb(async db => ({ app: await appData(db), age: await rows(db, "SELECT * FROM ds_age_attestation") }));
  let financial;
  if (provider.real) {
    financial = await provider.financeFixture(actor, target, content);
    await financial.verify();
  }
  const chat = () => call("/api/chat", actor, { conversationId, userId: target.userId, prompt: "fixture" });
  expect(await chat(), 403);
  assert.ok(!JSON.stringify(expect(await chat(), 403)).includes(content));
  expect(await call("/api/ds-ownership/merge", actor, { proofId: randomToken() }), 404);
  assert.equal(active(expect(await start(actor, target), 200)).length, 1);
  expect(await chat(), 403);
  expect(await call("/api/ds-ownership/merge", actor, { proofId: active(await status(actor))[0].id }), 404);
  const dsAfter = await appDb(async db => ({ app: await appData(db), age: await rows(db, "SELECT * FROM ds_age_attestation") }));
  assert.deepEqual(dsAfter, dsBefore);
  assert.equal(expect(await call("/api/auth/session", actor), 200).attestation.declared18OrOlder, false);
  if (financial) await financial.verify();
});
