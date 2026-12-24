import assert from "node:assert/strict";
import { test } from "node:test";
import { now, randomToken } from "./harness.mjs";
import { ownershipFixture } from "./ds-ownership-fixture.mjs";
import { newPassword, targetPassword } from "./ds-ownership-provider.mjs";

const endpoint = "/api/ds-ownership-review/";
const code = "512671";

// The Aeris suite exercises the authoritative reviewer credentials and approval.
// This fixture checks that DS never accepts applicant/browser claims as approvals.
test("review requires target credentials and MFA, keeps applicant scope private, and only fresh reauthentication yields a proof", async (t) => {
  const attempts = new Map();
  const cases = new Map();
  let target;
  let state = "UNDER_REVIEW";
  let cancelled = false;
  let receipt;
  const fail = (status, error) => ({ status, data: { error } });
  const ok = data => ({ status: 200, data });
  const list = ({ id, requestedAt, expiresAt, approvalExpiresAt }) => ({ id, requestedAt, expiresAt, approvalExpiresAt, state });

  const fixture = await ownershipFixture(t, {
    reuseDatabase: true,
    reviewIntercept({ op, input, binding, actor, issuer, clientId }) {
      if (op === "ownership_status" && receipt) {
        return ok({ active: input.refs.filter(ref => ref === receipt.id && actor.grant_id === receipt.grant) });
      }
      if (!/ownership_(review|reauth)_/.test(op)) return undefined;
      const scoped = entry => entry.grant === actor.grant_id && entry.user === input.actor_user_id && entry.scope === input.session_digest;
      if (op === "ownership_review_status") {
        return ok({ reviews: [...cases.values()].filter(scoped).map(list) });
      }
      const existing = cases.get(input.review_id);
      if (op === "ownership_review_cancel") {
        if (existing && scoped(existing)) cancelled = true;
        return ok({ revoked: cancelled });
      }
      const reauth = op.startsWith("ownership_reauth_");
      if (reauth && (!existing || !scoped(existing) || state !== "APPROVED_FOR_REAUTH" || cancelled)) {
        return fail(409, "ownership_challenge_closed");
      }
      if (op.endsWith("_start")) {
        if (input.username !== target.username || input.secret !== target.password) return fail(403, "ownership_denied");
        attempts.set(binding, actor.grant_id);
        return ok({ stage: "mfa_required", method: "totp", expires_at: now() + 300 });
      }
      if (attempts.get(binding) !== actor.grant_id) return fail(409, "ownership_challenge_closed");
      if (input.code !== code) return fail(400, "ownership_mfa_failed");
      attempts.delete(binding);
      if (reauth) {
        state = "CLOSED";
        receipt = { id: randomToken(), grant: actor.grant_id };
        return ok({ stage: "verified", proof: {
          iss: issuer, aud: clientId, actor_sub: actor.sub, actor_grant: actor.grant_id, purpose: "ds_account_ownership_v1",
          binding, sub: target.subject, proof_id: receipt.id, label: target.username, contact_matches: false,
          method: "totp", session_version: 2, security_version: 2, iat: now(), exp: now() + 600,
        } });
      }
      const item = {
        id: randomToken(), requestedAt: now(), expiresAt: now() + 900, approvalExpiresAt: null,
        grant: actor.grant_id, user: input.actor_user_id, scope: input.session_digest,
      };
      cases.set(item.id, item);
      return ok({ stage: "review_created", review: list(item), target_subject: target.subject, contact_matches: false });
    },
  });

  const { actor, target: source, address } = await fixture.pair("review-privacy");
  target = source;
  const other = await fixture.makeParticipant("another-review-user", { email: address });
  async function invoke(account, op, input, expected, suppliedContext) {
    const result = await fixture.call(endpoint + op, account, input, input && {
      "X-DS-Review-Context": suppliedContext ?? account.reviewContext ?? "",
    });
    assert.equal(result.status, expected, JSON.stringify(result.data));
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.deepEqual(result.cookie, []);
    return result.data;
  }
  actor.reviewContext = (await invoke(actor, "status", undefined, 200)).context;
  other.reviewContext = (await invoke(other, "status", undefined, 200)).context;
  const data = { username: target.username, secret: targetPassword };
  await invoke(actor, "start", { username: target.username, email: address }, 400);
  await invoke(actor, "start", { ...data, secret: "wrong" }, 403);
  const first = await invoke(actor, "start", data, 200);
  assert.equal(first.attempt.state, "mfa");
  assert.deepEqual(first.reviews, []);
  assert.equal((await fixture.ownership(actor)).data.attempt, null);
  await invoke(other, "verify", { attemptId: first.attempt.id, code }, 409);
  await invoke(actor, "verify", { attemptId: first.attempt.id, code: "000000" }, 400);
  const created = await invoke(actor, "verify", { attemptId: first.attempt.id, code }, 200);
  assert.equal(created.reviews.length, 1);
  const id = created.reviews[0].id;
  assert.equal(created.reviews[0].state, "UNDER_REVIEW");
  assert.ok(!JSON.stringify(created).includes(target.subject));
  assert.deepEqual((await invoke(other, "status", undefined, 200)).reviews, []);
  await invoke(other, "reauth", { ...data, reviewId: id }, 409);
  await invoke(other, "cancel", { reviewId: id }, 204);
  assert.equal(cancelled, false);
  await invoke(actor, "reauth", { ...data, reviewId: id }, 409);

  state = "APPROVED_FOR_REAUTH";
  cases.get(id).approvalExpiresAt = now() + 300;
  assert.equal((await invoke(actor, "status", undefined, 200)).reviews[0].state, state);
  assert.deepEqual((await fixture.ownership(actor)).data.proofs, []);
  const retry = await invoke(actor, "reauth", { ...data, reviewId: id }, 200);
  assert.equal(retry.attempt.state, "mfa");
  assert.deepEqual((await fixture.ownership(actor)).data.proofs, []);
  const finished = await invoke(actor, "verify", { attemptId: retry.attempt.id, code }, 200);
  assert.equal(finished.reviews[0].state, "CLOSED");
  assert.equal((await fixture.ownership(actor)).data.proofs[0].state, "verified");
  await invoke(actor, "verify", { attemptId: retry.attempt.id, code }, 409);
  const saved = await fixture.appDb(db => db.prepare("SELECT user_id, target_subject, method FROM ds_ownership_proofs").first());
  assert.deepEqual(saved, { user_id: actor.userId, target_subject: target.subject, method: "totp" });
  const switched = await fixture.signIn(other.username, other.password, actor);
  assert.deepEqual((await invoke(switched, "status", undefined, 200)).reviews, []);
  await invoke(actor, "status", undefined, 401);
  const audit = await fixture.appDb(db => db.prepare("SELECT revoked_at FROM ds_ownership_review_cases WHERE id = ?").bind(id).first());
  assert.ok(audit.revoked_at);
});

test("compiled DS and Aeris review, real reviewer TOTP, and fresh target TOTP yield one live proof", {
  skip: !process.env.DS_TASK07_AERIS_WORKTREE,
}, async (t) => {
  const fixture = await ownershipFixture(t, { reuseDatabase: true });
  const { provider } = fixture;
  const { actor, target } = await fixture.pair("real-recovery-review", { mfa: true });
  const reviewer = await fixture.makeParticipant("reviewer-real-recovery", { login: false });
  const staffLogin = await provider.call("/api/login", { username: reviewer.username, secret: reviewer.password });
  assert.equal(staffLogin.status, 200);
  await provider.setMfa(reviewer.subject);
  await provider.recover(target.subject);

  async function review(op, data, expected) {
    const response = await fixture.call(endpoint + op, actor, data, data ? { "X-DS-Review-Context": actor.reviewContext } : {});
    assert.equal(response.status, expected, JSON.stringify(response.data));
    return response.data;
  }

  const credentials = { username: target.username, secret: newPassword };
  const ordinary = await fixture.ownership(actor, "start", credentials);
  assert.equal(ordinary.status, 403);
  actor.reviewContext = (await review("status", undefined, 200)).context;
  const pending = await review("start", credentials, 200);
  assert.equal(pending.attempt.state, "mfa");
  assert.equal(pending.reviews.length, 0);
  const requested = await review("verify", { attemptId: pending.attempt.id, code: await provider.code(target.subject, -1) }, 200);
  assert.equal(requested.reviews.length, 1);
  assert.equal(requested.reviews[0].state, "UNDER_REVIEW");
  assert.ok(!JSON.stringify(requested).includes(target.subject));
  const reviewId = requested.reviews[0].id;
  const staff = body => provider.call("/api/admin/ds-ownership-review/v1", body, staffLogin.data.session, { "X-Aeris-Review": "1" });
  assert.equal((await staff({ op: "challenge", password: reviewer.password })).status, 403);

  await provider.query(`INSERT INTO aeris_ds_ownership_reviewers(id,reviewer_id,case_scope,granted_at)
    VALUES(?,?,?,unixepoch())`, crypto.randomUUID(), reviewer.subject, reviewId).run();
  const challenge = await staff({ op: "challenge", password: reviewer.password });
  assert.equal(challenge.status, 200, JSON.stringify(challenge.data));
  const authenticated = await staff({ op: "authenticate", challenge: challenge.data.challenge, code: await provider.code(reviewer.subject) });
  assert.equal(authenticated.status, 200, JSON.stringify(authenticated.data));
  const approved = await staff({ op: "decide", reviewer_token: authenticated.data.reviewer_token,
    review_id: reviewId, decision: "approve", reason_code: "independent_evidence_verified", evidence_ref: "SUP-0123456789ABCDEF" });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.review.state, "APPROVED_FOR_REAUTH");
  assert.equal((await review("status", undefined, 200)).reviews[0].state, "APPROVED_FOR_REAUTH");
  assert.deepEqual((await fixture.ownership(actor)).data.proofs, []);

  const reauth = await review("reauth", { ...credentials, reviewId }, 200);
  assert.equal(reauth.attempt.state, "mfa");
  assert.deepEqual((await fixture.ownership(actor)).data.proofs, []);
  const completed = await review("verify", { attemptId: reauth.attempt.id, code: await provider.code(target.subject) }, 200);
  assert.equal(completed.reviews[0].state, "CLOSED");
  const proofs = (await fixture.ownership(actor)).data.proofs;
  assert.equal(proofs.length, 1);
  assert.equal(proofs[0].state, "verified");
  assert.equal(proofs[0].label, target.username);
  await review("verify", { attemptId: reauth.attempt.id, code: await provider.code(target.subject) }, 409);
  const session = await fixture.call("/api/auth/session", actor);
  assert.equal(session.data.userId, actor.userId);
  assert.equal((await provider.query("SELECT count(*) AS n FROM aeris_ds_ownership_recovery_holds WHERE user_id=?", target.subject).first()).n, 1);
});
