import assert from "node:assert/strict";
import { test } from "node:test";
import { executionStatementVersion, financePurpose } from "../../server/contracts/ds-account-merge.ts";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { randomToken, request, sha256, valueOf } from "./harness.mjs";
import { ownershipFixture } from "./ds-ownership-fixture.mjs";

const path = "/api/account/eligibility";
const previewPath = "/api/ds-merge-preview/";
const mergePath = "/api/ds-account-merge/";
const attestation = { declared18OrOlder: true, acceptedTermsVersion: eligibilityTerms.version };

function ok(result) {
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.headers.get("cache-control"), "no-store");
  return result.data;
}

async function decision(fixture, account) {
  return ok(await fixture.call(path, account));
}

async function claim(fixture, account, payload = attestation) {
  const { context } = await decision(fixture, account);
  return ok(await fixture.call(path, account, { context, ...payload }));
}

async function prepareMerge(fixture, sandbox, keeper, source) {
  for (const account of [keeper, source]) {
    await fixture.appDb(db => db.prepare("INSERT INTO ds_account_merge_test_accounts VALUES(?,?)")
      .bind(account.userId, sandbox).run());
    await fixture.provider.query("INSERT INTO aeris_ds_merge_test_accounts VALUES(?,?)", account.subject, sandbox).run();
  }
  const proof = ok(await fixture.ownership(keeper, "start", { username: source.username, secret: source.password }));
  assert.ok(proof.proofs.some(row => row.state === "verified"));
  const task08 = ok(await fixture.call(previewPath + "status", keeper));
  const candidate = account => task08.candidates.find(row => row.username === account.username).key;
  const preview = async (op, input) => ok(await fixture.call(previewPath + op, keeper, input, {
    "X-DS-Merge-Context": task08.context,
  })).plan;
  const created = await preview("create", {
    sourceAccountKeys: [candidate(source)], keepAccountKey: candidate(keeper), configAccountKey: candidate(keeper),
  });
  const plan = { id: created.id, snapshotVersion: created.snapshotVersion };
  await preview("acknowledge", { ...plan, statementVersion: created.statementVersion, accepted: true });
  await preview("confirm", { ...plan, confirmed: true });
  const merge = async (account, op, input) => {
    const { context } = ok(await fixture.call(mergePath + "status", account));
    return fixture.call(mergePath + op, account, input, { "X-DS-Account-Merge-Context": context });
  };
  const job = ok(await merge(keeper, "prepare", {
    planId: plan.id, snapshotVersion: plan.snapshotVersion, clientKey: randomToken(),
  })).job;
  for (const account of [keeper, source]) ok(await merge(account, "finance-consent", {
    id: job.id, version: job.version, purpose: financePurpose, accepted: true,
  }));
  return {
    job,
    execute: () => merge(keeper, "execute", {
      id: job.id, version: job.version, authorizationId: job.challenge.id, statementVersion: executionStatementVersion, confirmed: true,
    }),
    rollback: () => merge(keeper, "rollback", { id: job.id, confirmed: true }),
  };
}

test("Task 10 account eligibility, security, merge reconciliation and DS role protection", { timeout: 180_000 }, async t => {
  const sandbox = randomToken();
  const fixture = await ownershipFixture(t, { mergeSandbox: sandbox, eligibilityEnabled: true });
  const getGrant = account => fixture.appDb(db => db.prepare("SELECT grant_id FROM ds_sessions WHERE token_digest=?")
    .bind(sha256(valueOf(account.cookie[0]))).first("grant_id"));
  const emailOwner = address => fixture.appDb(db => db.prepare(
    "SELECT email_key,owner_user_id,transfer_merge_id FROM ds_eligibility_emails WHERE normalized_email=?",
  ).bind(address).first());

  await t.test("explicit age and current terms, DS verification, unique key and revoked sessions", async () => {
    const account = await fixture.makeParticipant("eligibility-primary", { aerisEmail: "native-security@example.test" });
    const initial = await decision(fixture, account);
    assert.deepEqual(initial.reasons, ["EMAIL_UNVERIFIED", "AGE_DECLARATION_REQUIRED", "TERMS_REQUIRED"]);
    assert.equal((await fixture.call(path, account, { context: initial.context, ...attestation, declared18OrOlder: false })).status, 400);
    assert.equal((await fixture.call(path, account, { context: initial.context, ...attestation, acceptedTermsVersion: "old" })).status, 400);
    assert.deepEqual((await claim(fixture, account)).reasons, ["EMAIL_UNVERIFIED"]);
    const address = "eligibility-primary@example.test";
    await fixture.completeEmail(account, address);
    assert.deepEqual((await decision(fixture, account)).reasons, ["CLAIM_REQUIRED"]);
    assert.equal(await emailOwner(address), null, "GET must not issue qualification");
    const parallel = await Promise.all([claim(fixture, account, {}), claim(fixture, account, {})]);
    assert.ok(parallel.every(result => result.status === "READY"));
    const issued = await emailOwner(address);
    assert.equal(issued.owner_user_id, account.userId);
    assert.equal(issued.email_key.length, 43);
    const session = ok(await fixture.call("/api/auth/session", account));
    const context = { "X-DS-Account-Context": session.accountContext };
    assert.deepEqual(ok(await fixture.call("/api/chat/models", account, undefined, context)), {
      models: [], usage: { mode: "isolated" },
    });
    assert.equal((await fixture.call("/api/chat", account, {}, context)).status, 400);

    const switched = await fixture.makeParticipant("eligibility-second", { email: "eligibility-second@example.test" });
    const next = await fixture.signIn(switched.username, switched.password, account);
    assert.equal((await fixture.call(path, next, { context: initial.context, ...attestation })).status, 409);
    assert.equal((await fixture.call(path, account)).status, 401);
    assert.deepEqual((await decision(fixture, next)).reasons, ["AGE_DECLARATION_REQUIRED", "TERMS_REQUIRED"]);
    const fresh = await fixture.signIn(account.username, account.password);
    assert.equal((await decision(fixture, fresh)).status, "READY");
    const loggedOut = await request(fixture.origin, "/api/auth/logout", { method: "POST", cookie: fresh.cookie });
    assert.equal(loggedOut.status, 204);
    assert.equal((await fixture.call("/api/chat", fresh, {})).status, 401);
    const beforePasswordChange = await fixture.signIn(account.username, account.password);
    await fixture.provider.changePassword(account.subject, account.username, account.password);
    assert.equal((await fixture.call(path, beforePasswordChange)).status, 401);
    assert.equal((await fixture.call("/api/chat", beforePasswordChange, {})).status, 401);
    assert.deepEqual(await emailOwner(address), issued);
    await fixture.provider.setMfa(switched.subject);
    assert.equal((await fixture.call(path, next)).status, 401);
  });

  await t.test("DS and Aeris suspensions take effect separately and email replacement checks duplicates", async () => {
    const first = await fixture.makeParticipant("eligibility-suspended", { email: "eligibility-suspended@example.test" });
    const second = await fixture.makeParticipant("eligibility-aeris-banned", { email: "eligibility-aeris-banned@example.test" });
    assert.equal((await claim(fixture, first)).status, "READY");
    assert.equal((await claim(fixture, second)).status, "READY");
    await fixture.appDb(db => db.prepare("UPDATE users SET status='suspended' WHERE id=?").bind(first.userId).run());
    assert.equal((await fixture.call("/api/chat", first, {})).status, 401);
    assert.equal(await fixture.provider.query("SELECT banned FROM task12_users WHERE id=?", first.subject).first("banned"), 0);
    await fixture.provider.ban(second.subject);
    assert.equal((await fixture.call("/api/chat", second, {})).status, 401);

    const a = await fixture.makeParticipant("eligibility-email-owner", { email: "old-eligibility@example.test" });
    const b = await fixture.makeParticipant("eligibility-email-rival");
    const reserved = await Promise.all([claim(fixture, a), claim(fixture, b)]);
    assert.equal(reserved.filter(result => result.status === "READY").length, 1);
    await fixture.completeEmail(b, "old-eligibility@example.test");
    const blocked = await Promise.all([claim(fixture, a, {}), claim(fixture, b, {})]);
    assert.ok(blocked.every(result => result.status === "BLOCKED" && result.reasons.includes("DUPLICATE_EMAIL")));
    assert.equal((await emailOwner("old-eligibility@example.test")).owner_user_id, a.userId);
    const sameKey = await fixture.appDb(db => db.prepare(
      "SELECT count(*) AS n FROM ds_eligibility_emails WHERE normalized_email=?",
    ).bind("old-eligibility@example.test").first("n"));
    assert.equal(sameKey, 1);
    const databaseRace = await fixture.appDb(db => Promise.allSettled([a, b].map(account => db.prepare(
      "INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)",
    ).bind("eligibility-concurrency@example.test", randomToken(), account.userId, account.userId).run())));
    assert.equal(databaseRace.filter(result => result.status === "fulfilled").length, 1);
    assert.match(databaseRace.find(result => result.status === "rejected").reason.message, /UNIQUE constraint failed/);
    await fixture.completeEmail(a, "new-eligibility@example.test");
    assert.equal((await claim(fixture, a, {})).status, "READY");
    assert.equal((await decision(fixture, b)).status, "BLOCKED", "Old monthly email identity remains reserved");
    assert.notEqual((await emailOwner("new-eligibility@example.test")).email_key, (await emailOwner("old-eligibility@example.test")).email_key);
  });

  await t.test("one committed Merge ID transfers one email qualification, revokes source authority and compensates", async () => {
    const address = "eligibility-merge@example.test";
    const source = await fixture.makeParticipant("eligibility-merge-source", { email: address, aerisEmail: "source-native@example.test" });
    assert.equal((await claim(fixture, source)).status, "READY");
    const original = await emailOwner(address);
    const keeper = await fixture.makeParticipant("eligibility-merge-keeper", { email: address, aerisEmail: "keeper-native@example.test" });
    assert.ok((await claim(fixture, keeper)).reasons.includes("DUPLICATE_EMAIL"));
    await fixture.appDb(db => db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(source.userId).run());
    const oldGrant = await getGrant(source);
    const merge = await prepareMerge(fixture, sandbox, keeper, source);
    assert.ok((await decision(fixture, keeper)).reasons.includes("MERGE_REVALIDATION_REQUIRED"));
    const done = ok(await merge.execute()).job;
    assert.equal(done.state, "COMMITTED", JSON.stringify(done));
    assert.equal((await fixture.call(path, source)).status, 401);
    assert.equal(await fixture.appDb(db => db.prepare("SELECT role FROM ds_access_roles WHERE user_id=?")
      .bind(source.userId).first("role")), "user", "The source loses admin authority before the keeper claims");
    assert.ok(await fixture.appDb(db => db.prepare("SELECT revoked_at FROM ds_eligibility_grant_revocations WHERE grant_id=?")
      .bind(oldGrant).first("revoked_at")));
    const approved = await claim(fixture, keeper, {});
    assert.equal(approved.status, "READY", JSON.stringify(approved));
    assert.equal(approved.merge.id, done.id);
    assert.deepEqual(await emailOwner(address), { email_key: original.email_key, owner_user_id: keeper.userId, transfer_merge_id: done.id });
    assert.equal((await fixture.call(path, source)).status, 401);
    assert.equal(await fixture.appDb(db => db.prepare("SELECT count(*) AS n FROM ds_access_role_events WHERE merge_id=?")
      .bind(done.id).first("n")), 1);
    const login = await fixture.signIn(source.username, source.password);
    assert.ok((await claim(fixture, login, {})).reasons.includes("MERGED_SOURCE"));
    const keeperSession = await fixture.call("/api/auth/session", keeper);
    assert.equal(keeperSession.status, 200);
    const chatHeaders = { "X-DS-Account-Context": keeperSession.data.accountContext };
    assert.equal((await fixture.call("/api/chat", keeper, {}, chatHeaders)).status, 400);
    assert.equal((await claim(fixture, keeper, {})).status, "READY");
    assert.equal(await fixture.appDb(db => db.prepare("SELECT count(*) AS n FROM ds_eligibility_merge_sync WHERE merge_id=?")
      .bind(done.id).first("n")), 1);

    await fixture.provider.setMfa(source.subject);
    assert.ok((await decision(fixture, keeper)).reasons.includes("MERGE_REVALIDATION_REQUIRED"));
    assert.equal((await fixture.call("/api/chat", keeper, {})).status, 403);
    // Simulate a still-pending acknowledgement when recovery begins, then
    // drop one revoke response while rollback handles the same durable queue.
    await fixture.appDb(db => db.prepare("UPDATE ds_eligibility_grant_revocations SET revoked_at=NULL WHERE grant_id=?")
      .bind(oldGrant).run());
    fixture.provider.loseResponse("revoke");
    assert.equal(ok(await merge.rollback()).job.state, "COMPENSATED");
    assert.deepEqual(await emailOwner(address), original);
    const compensated = await decision(fixture, keeper);
    assert.equal(compensated.merge.status, "COMPENSATED");
    assert.equal(compensated.status, "BLOCKED");
    assert.ok(compensated.reasons.includes("SECURITY_REVALIDATION_REQUIRED"));
    assert.ok(!(await claim(fixture, keeper, {})).reasons.includes("SECURITY_REVALIDATION_REQUIRED"));
    assert.ok(await fixture.appDb(db => db.prepare("SELECT revoked_at FROM ds_eligibility_grant_revocations WHERE grant_id=?")
      .bind(oldGrant).first("revoked_at")));
    assert.equal(await fixture.appDb(db => db.prepare("SELECT role FROM ds_access_roles WHERE user_id=?")
      .bind(source.userId).first("role")), "user");
  });

  await t.test("an expired unexecuted plan with no locks does not suspend independent eligibility", async () => {
    const address = "eligibility-expired-plan@example.test";
    const keeper = await fixture.makeParticipant("eligibility-expired-keeper", {
      email: address, aerisEmail: "keeper-expired-native@example.test",
    });
    assert.equal((await claim(fixture, keeper)).status, "READY");
    const source = await fixture.makeParticipant("eligibility-expired-source", {
      email: address, aerisEmail: "source-expired-native@example.test",
    });
    const { job } = await prepareMerge(fixture, sandbox, keeper, source);
    await fixture.completeEmail(source, "eligibility-expired-new@example.test");
    assert.ok((await decision(fixture, keeper)).reasons.includes("MERGE_REVALIDATION_REQUIRED"));
    await fixture.appDb(db => db.prepare(`UPDATE ds_account_merge_authorizations
      SET created_at=unixepoch()-10,expires_at=unixepoch()-1 WHERE id=?`).bind(job.challenge.id).run());
    const independent = await decision(fixture, keeper);
    assert.equal(independent.status, "READY", JSON.stringify(independent));
    assert.equal(independent.merge, null);
  });

  await t.test("the only DS super-administrator cannot be merged or demoted by ordinary authority", async () => {
    const address = "eligibility-privileged@example.test";
    const keeper = await fixture.makeParticipant("eligibility-super-keeper", { email: address, aerisEmail: "keeper-super-native@example.test" });
    const source = await fixture.makeParticipant("eligibility-super-source", { email: address, aerisEmail: "source-super-native@example.test" });
    await fixture.appDb(db => db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'super_admin')").bind(source.userId).run());
    const merge = await prepareMerge(fixture, sandbox, keeper, source);
    assert.ok((await decision(fixture, keeper)).reasons.includes("PRIVILEGED_REVIEW_REQUIRED"));
    const result = await merge.execute();
    assert.equal(result.status, 403, JSON.stringify(result.data));
    assert.equal(result.data.error, "PRIVILEGED_REVIEW_REQUIRED");
    await fixture.appDb(db => assert.rejects(db.prepare("UPDATE ds_access_roles SET role='user' WHERE user_id=?")
      .bind(source.userId).run(), /PRIVILEGED_REVIEW_REQUIRED/));
    assert.equal(await emailOwner(address), null);
    assert.deepEqual(await fixture.appDb(async db => (await db.prepare("PRAGMA foreign_key_check").all()).results), []);
  });
});
