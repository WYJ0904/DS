import assert from "node:assert/strict";
import { test } from "node:test";
import { randomToken, request } from "./harness.mjs";
import { ownershipFixture } from "./ds-ownership-fixture.mjs";

const prefix = "/api/ds-merge-preview/";
const actorHeader = "X-DS-Merge-Context";

test("Task 08 compiled Pages, proof-bound account snapshots and D1 state transitions", async t => {
  const fixture = await ownershipFixture(t);
  async function plan(actor, action = "status", input, headers = {}) {
    const result = await fixture.call(prefix + action, actor, input, {
      ...(input ? { [actorHeader]: actor?.mergeContext ?? "" } : {}), ...headers,
    });
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(result.headers.get("access-control-allow-origin"), null);
    assert.equal(result.cookie.length, 0, "Merge preview must not write a new identity session");
    return result;
  }
  async function status(actor) {
    const result = await plan(actor);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    actor.mergeContext = result.data.context;
    assert.equal(result.data.userId, actor.userId);
    return result.data;
  }
  const keyOf = (state, target) => state.candidates.find(account => account.username === target.username)?.key;
  const select = key => ({ sourceAccountKeys: [key], keepAccountKey: key, configAccountKey: "current" });
  const acknowledge = value => ({ id: value.id, snapshotVersion: value.snapshotVersion, statementVersion: value.statementVersion, accepted: true });
  const confirm = value => ({ id: value.id, snapshotVersion: value.snapshotVersion, confirmed: true });

  async function prove(actor, source) {
    const result = await fixture.ownership(actor, "start", { username: source.username, secret: source.password });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data.proofs.find(proof => proof.state === "verified" && proof.label === source.username)?.id;
  }

  async function prepare(label) {
    const { actor, target } = await fixture.pair("merge-" + label);
    const proof = await prove(actor, target);
    assert.ok(proof);
    const state = await status(actor);
    const created = await plan(actor, "create", select(keyOf(state, target)));
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const draft = created.data.plan;
    const ack = await plan(actor, "acknowledge", acknowledge(draft));
    assert.equal(ack.status, 200, JSON.stringify(ack.data));
    assert.equal(ack.data.plan.state, "ACKNOWLEDGED");
    return { actor, target, proof, draft };
  }

  await t.test("unproved same-email identities never enter the preview and unauthorized requests disclose nothing", async () => {
    const { actor, target } = await fixture.pair("merge-visibility");
    const guest = await plan(undefined);
    assert.equal(guest.status, 401);
    const crossSite = await plan(actor, "status", undefined, { Origin: "https://outside.example.test" });
    assert.equal(crossSite.status, 403);
    const state = await status(actor);
    assert.deepEqual(state.candidates.map(row => row.username), [actor.username]);
    assert.ok(!JSON.stringify(state).includes(target.username));
    const forged = await plan(actor, "create", select(randomToken()));
    assert.equal(forged.status, 409);
    assert.ok(!JSON.stringify(forged.data).includes(target.username));
  });

  await t.test("proof-selected destination/configuration, statements, concurrent confirmation and revocation leave accounts isolated", async () => {
    const { actor, target, address } = await fixture.pair("merge-choice");
    const other = await fixture.makeParticipant("second-merge-choice", { email: address });
    const privateMarker = "private-finance-fixture-hidden-task08";
    const finance = fixture.provider.real ? await fixture.provider.financeFixture(actor, target, privateMarker) : null;
    const readBusiness = () => fixture.appDb(async db => {
      const result = await db.batch([
        db.prepare("SELECT id, status, verified_email FROM users ORDER BY id"),
        db.prepare("SELECT issuer,subject,user_id FROM aeris_identities ORDER BY subject"),
        db.prepare("SELECT count(*) AS value FROM conversations"),
        db.prepare("SELECT count(*) AS value FROM memory_entries"),
      ]);
      return result.map(item => item.results);
    });
    const before = await readBusiness();
    const targetProof = await prove(actor, target);
    assert.ok(targetProof && await prove(actor, other));
    const state = await status(actor);
    assert.equal(state.candidates.length, 3);
    const targetKey = keyOf(state, target);
    const otherKey = keyOf(state, other);
    assert.notEqual(targetKey, targetProof);
    const candidate = state.candidates.find(account => account.key === targetKey);
    for (const name of ["freeQuestions", "freeTokens", "paidCredits", "giftedCredits", "refundableAmount", "dsMembership", "configuration"]) {
      const value = candidate.fields.find(field => field.key === name);
      assert.equal(value?.state, "NOT_AVAILABLE", name);
      assert.equal(value?.value, null);
      assert.ok(value?.authority, name);
    }
    assert.equal(candidate.fields.find(field => field.key === "aerisMembership")?.state, "VERIFIED");
    assert.equal(candidate.fields.find(field => field.key === "finance")?.state, "NEEDS_REVIEW");
    const publicPayload = JSON.stringify(state);
    assert.ok(!publicPayload.includes(privateMarker) && !publicPayload.includes(targetProof));
    assert.ok(!publicPayload.includes(address), "The projection includes independently verified status without addresses");

    const choice = { sourceAccountKeys: [targetKey, otherKey], keepAccountKey: targetKey, configAccountKey: otherKey };
    const creates = await Promise.all([plan(actor, "create", choice), plan(actor, "create", choice)]);
    assert.deepEqual(creates.map(result => result.status), [200, 200]);
    const draft = creates[0].data.plan;
    assert.equal(creates[1].data.plan.id, draft.id);
    assert.equal(draft.state, "DRAFT");
    assert.equal(draft.keepAccountKey, targetKey);
    assert.equal(draft.configAccountKey, otherKey);
    assert.match(draft.statement, /仅记录预览/);
    assert.equal((await plan(actor, "confirm", confirm(draft))).status, 409);
    assert.equal((await plan(actor, "acknowledge", { ...acknowledge(draft), statementVersion: "stale" })).status, 400);
    assert.equal((await plan(actor, "acknowledge", acknowledge(draft))).data.plan.state, "ACKNOWLEDGED");

    const results = await Promise.all([plan(actor, "confirm", confirm(draft)), plan(actor, "confirm", confirm(draft))]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.ok(results.every(result => result.data.plan.state === "CONFIRMED" && result.data.plan.id === draft.id));
    assert.equal((await fixture.call("/api/auth/session", actor)).data.userId, actor.userId);
    assert.deepEqual(await readBusiness(), before);
    if (finance) await finance.verify();
    assert.equal((await fixture.call("/api/account/merge", actor, {})).status, 404);

    fixture.provider.setUnavailable(true);
    try {
      const result = await plan(actor, "revoke", { id: draft.id });
      assert.equal(result.status, 200, JSON.stringify(result.data));
      assert.equal(result.data.plan.state, "REVOKED");
    } finally {
      fixture.provider.setUnavailable(false);
    }

    const audit = await fixture.appDb(db => db.prepare("SELECT state FROM ds_merge_preview_events WHERE plan_id=? ORDER BY id").bind(draft.id).all());
    assert.deepEqual(audit.results.map(row => row.state), ["DRAFT", "ACKNOWLEDGED", "CONFIRMED", "REVOKED"]);
    assert.deepEqual(await readBusiness(), before);
  });

  await t.test("expired or revoked proof blocks final confirmation and renewed evidence supersedes the stale plan", async () => {
    const { actor, target, proof, draft } = await prepare("stale");
    const revoked = await fixture.ownership(actor, "revoke", { proofId: proof });
    assert.equal(revoked.status, 204);
    const invalidated = await fixture.appDb(db => db.prepare("SELECT state FROM ds_merge_preview_plans WHERE id=?").bind(draft.id).first());
    assert.equal(invalidated.state, "NEEDS_REAUTHENTICATION");
    const state = await status(actor);
    assert.equal(state.plan.state, "NEEDS_REAUTHENTICATION");
    assert.ok(state.reauthenticationRequired);
    assert.ok(!JSON.stringify(state).includes(target.username));
    assert.equal((await plan(actor, "confirm", confirm(draft))).status, 409);
    assert.ok(await prove(actor, target));
    const renewed = await status(actor);
    const replacement = await plan(actor, "create", select(keyOf(renewed, target)));
    assert.equal(replacement.status, 200, JSON.stringify(replacement.data));
    assert.notEqual(replacement.data.plan.id, draft.id);
    const cancellation = await plan(actor, "cancel", { id: replacement.data.plan.id });
    assert.equal(cancellation.data.plan.state, "CANCELLED");
    assert.equal((await plan(actor, "confirm", confirm(replacement.data.plan))).status, 409);

    const expired = await prepare("expired");
    await fixture.appDb(db => db.prepare("UPDATE ds_ownership_proofs SET issued_at=unixepoch()-30,expires_at=unixepoch()-1 WHERE id=?")
      .bind(expired.proof).run());
    assert.equal((await plan(expired.actor, "confirm", confirm(expired.draft))).status, 409);
    assert.equal((await status(expired.actor)).plan.state, "NEEDS_REAUTHENTICATION");
  });

  await t.test("an acknowledged preview stays cancellable after its source proof is revoked", async () => {
    const { actor, proof, draft } = await prepare("stale-cancel");
    assert.equal((await fixture.ownership(actor, "revoke", { proofId: proof })).status, 204);
    assert.equal((await status(actor)).plan.state, "NEEDS_REAUTHENTICATION");
    const cancellations = await Promise.all([
      plan(actor, "cancel", { id: draft.id }),
      plan(actor, "cancel", { id: draft.id }),
    ]);
    assert.ok(cancellations.every(result => result.status === 200 && result.data.plan.state === "CANCELLED"));
    const audit = await fixture.appDb(db => db.prepare("SELECT state FROM ds_merge_preview_events WHERE plan_id=? ORDER BY id").bind(draft.id).all());
    assert.deepEqual(audit.results.map(row => row.state), ["DRAFT", "ACKNOWLEDGED", "NEEDS_REAUTHENTICATION", "CANCELLED"]);
    assert.equal((await plan(actor, "confirm", confirm(draft))).status, 409);

    const past = randomToken();
    await fixture.appDb(db => db.batch([
      db.prepare(`INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,source_keys,
        proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,created_at,changed_at,expires_at)
        SELECT ?,user_id,session_digest,actor_grant,issuer,actor_subject,source_keys,proof_refs,keep_key,config_key,
          snapshot_version,statement_version,privilege_block,unixepoch()-20,unixepoch()-20,unixepoch()-1
        FROM ds_merge_preview_plans WHERE id=?`).bind(past, draft.id),
      db.prepare("UPDATE ds_merge_preview_plans SET state='NEEDS_REAUTHENTICATION' WHERE id=?").bind(past),
    ]));
    const expired = (await status(actor)).plan;
    assert.equal(expired.id, past);
    assert.equal(expired.state, "EXPIRED");
    assert.equal((await plan(actor, "cancel", { id: past })).status, 409);
  });

  await t.test("super-admin risk and role changes block submission, including when the role is on the current account", async () => {
    const stale = await prepare("role-change");
    await fixture.provider.setRole(stale.target.subject, "admin");
    assert.equal((await plan(stale.actor, "confirm", confirm(stale.draft))).status, 409);
    const { actor, target } = await fixture.pair("merge-privileged");
    await fixture.provider.setRole(actor.subject, "super_admin");
    assert.ok(await prove(actor, target));
    const state = await status(actor);
    assert.equal(state.candidates.find(row => row.current)?.role, "super_admin");
    const create = await plan(actor, "create", select(keyOf(state, target)));
    assert.equal(create.status, 200, JSON.stringify(create.data));
    const draft = create.data.plan;
    assert.ok(draft.confirmationBlocked && draft.risks.includes("PRIVILEGED_ACCOUNT_REVIEW"));
    assert.equal((await plan(actor, "acknowledge", acknowledge(draft))).status, 200);
    assert.equal((await plan(actor, "confirm", confirm(draft))).status, 403);
  });

  await t.test("plan creation budget is local to the DS actor and final confirmation is bounded by proof expiry", async () => {
    const { actor, target } = await fixture.pair("merge-rate");
    assert.ok(await prove(actor, target));
    const state = await status(actor);
    const source = state.candidates.find(account => account.username === target.username);
    const choice = { ...select(source.key), keepAccountKey: "current" };
    for (let index = 0; index < 8; index++) {
      const built = await plan(actor, "create", choice);
      assert.equal(built.status, 200, JSON.stringify(built.data));
      assert.equal(built.data.plan.keepAccountKey, "current");
      assert.ok(built.data.plan.expiresAt <= source.proofExpiresAt);
      assert.equal((await plan(actor, "cancel", { id: built.data.plan.id })).status, 200);
    }
    const rejected = await plan(actor, "create", choice);
    assert.equal(rejected.status, 429);
    assert.equal(rejected.data.error, "MERGE_PREVIEW_RATE_LIMITED");
  });

  await t.test("switch, logout and scope mismatch isolate a historical preview", async () => {
    const { actor, draft } = await prepare("switch");
    const other = await fixture.makeParticipant("new-merge-actor", { login: false });
    assert.equal((await plan(actor, "confirm", confirm(draft), { [actorHeader]: randomToken() })).status, 409);
    const switched = await fixture.signIn(other.username, other.password, actor);
    const now = await status(switched);
    assert.equal(now.plan, null);
    assert.equal((await plan(actor)).status, 401);
    const old = await fixture.appDb(db => db.prepare("SELECT state FROM ds_merge_preview_plans WHERE id=?").bind(draft.id).first());
    assert.equal(old.state, "NEEDS_REAUTHENTICATION");
    assert.equal((await plan(switched, "confirm", confirm(draft))).status, 409);
    assert.equal((await request(fixture.origin, "/api/auth/logout", { method: "POST", cookie: switched.cookie })).status, 204);
    assert.equal((await plan(switched)).status, 401);
  });
});
