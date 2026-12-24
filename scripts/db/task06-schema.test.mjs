import assert from "node:assert/strict";
import { before, test } from "node:test";
import { databaseCopy, migratedState, temporaryDirectory } from "./test-database.mjs";
import { rows } from "./migrations.mjs";

let baseline;
const token = (letter) => letter.repeat(43);
const at = 1_800_000_000;

before(async (t) => {
  baseline = await migratedState(await temporaryDirectory(t));
});

test("Task 06 email tables are STRICT and do not contain a plaintext OTP field", (t) =>
  databaseCopy(t, baseline, async (db) => {
    const tableList = await rows(db, "PRAGMA table_list");
    for (const name of ["ds_email_challenges", "ds_email_send_events"]) {
      const table = tableList.find((row) => row.name === name);
      assert.equal(table?.strict, 1, name);
    }
    const columns = await rows(db, "PRAGMA table_info('ds_email_challenges')");
    assert.ok(columns.some((c) => c.name === "code_mac"));
    assert.ok(!columns.some((c) => /^(code|otp|password|secret)$/i.test(c.name)));
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  }),
);

test("one unconsumed DS email challenge per user, with FK, expiry and length checks", (t) =>
  databaseCopy(t, baseline, async (db) => {
    await db.prepare("INSERT INTO users(id) VALUES (?)").bind("task06-test-user").run();
    const insert = (id, purpose = "verify", expiresAt = at + 600, user = "task06-test-user") =>
      db.prepare(`INSERT INTO ds_email_challenges
        (challenge_id, user_id, target_email, target_digest, purpose, code_mac, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, user, "qa@example.test", token("D"), purpose, token("M"), at, expiresAt).run();

    await insert(token("A"));
    await assert.rejects(() => insert(token("B")), /UNIQUE constraint failed/i);
    await assert.rejects(() => insert(token("C"), "wrong"), /CHECK constraint failed/i);
    await assert.rejects(() => insert(token("C"), "verify", at + 901), /CHECK constraint failed/i);
    await assert.rejects(() => insert(token("C"), "verify", at + 300, "nonexistent"), /FOREIGN KEY constraint failed/i);

    await db.prepare("UPDATE ds_email_challenges SET cancelled_at = ? WHERE challenge_id = ?")
      .bind(at + 20, token("A")).run();
    await insert(token("B"), "replace");
    const active = await rows(db, `SELECT challenge_id, purpose FROM ds_email_challenges
      WHERE user_id=? AND consumed_at IS NULL AND cancelled_at IS NULL`, "task06-test-user");
    assert.deepEqual(active, [{ challenge_id: token("B"), purpose: "replace" }]);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  }),
);

test("DS email send audit contains no plaintext recipients and enforces valid states", (t) =>
  databaseCopy(t, baseline, async (db) => {
    await db.prepare("INSERT INTO users(id) VALUES (?)").bind("task06-send-user").run();
    const insert = (event, state, owner = "task06-send-user") =>
      db.prepare(`INSERT INTO ds_email_send_events
        (event_id, user_id, destination_digest, created_at, state)
        VALUES (?, ?, ?, ?, ?)`).bind(event, owner, token("T"), at, state).run();
    await insert(token("A"), "pending");
    await insert(token("B"), "sent");
    await insert(token("C"), "failed");
    await assert.rejects(() => insert(token("D"), "delivered"), /CHECK constraint failed/i);
    await assert.rejects(() => insert(token("D"), "pending", "nonexistent"), /FOREIGN KEY constraint failed/i);
    const columns = await rows(db, "PRAGMA table_info('ds_email_send_events')");
    assert.ok(!columns.some((column) => column.name === "target_email"));
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  }),
);


test("the consumption trigger commits only a sent proof for the current DS email version", (t) =>
  databaseCopy(t, baseline, async (db) => {
    const user = "task06-consume-user";
    const address = "approved@example.test";
    const id = token("P");
    await db.prepare("INSERT INTO users(id) VALUES (?)").bind(user).run();
    await db.prepare(`INSERT INTO ds_email_challenges
      (challenge_id, user_id, target_email, target_digest, purpose, code_mac, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'verify', ?, ?, ?)`)
      .bind(id, user, address, token("D"), token("M"), at, at + 600).run();
    await db.prepare(`INSERT INTO ds_email_send_events
      (event_id, user_id, destination_digest, created_at, state, challenge_id)
      VALUES (?, ?, ?, ?, 'pending', ?)`).bind(id, user, token("D"), at, id).run();
    const consume = () => db.prepare("UPDATE ds_email_challenges SET consumed_at=? WHERE challenge_id=?").bind(at + 5, id).run();
    const state = () => db.prepare("SELECT consumed_at FROM ds_email_challenges WHERE challenge_id=?").bind(id).first();
    const owner = () => db.prepare("SELECT verified_email, email_verified_at, status FROM users WHERE id=?").bind(user).first();

    await assert.rejects(consume, /invalid DS email challenge/);
    assert.equal((await state()).consumed_at, null);
    await db.prepare("UPDATE ds_email_send_events SET state='sent' WHERE event_id=?").bind(id).run();
    await db.prepare("UPDATE users SET verified_email='newer@example.test', email_verified_at='newer-version' WHERE id=?").bind(user).run();
    await assert.rejects(consume, /DS email verification version changed/);
    assert.equal((await state()).consumed_at, null);
    assert.equal((await owner()).verified_email, "newer@example.test");

    await db.prepare("UPDATE users SET verified_email=NULL, email_verified_at=NULL WHERE id=?").bind(user).run();
    await consume();
    assert.equal((await state()).consumed_at, at + 5);
    const verified = await owner();
    assert.equal(verified.verified_email, address);
    assert.match(verified.email_verified_at, /^\d{4}-\d\d-\d\dT/);
    assert.equal(verified.status, "pending");
    await assert.rejects(db.prepare("UPDATE ds_email_challenges SET consumed_at=NULL WHERE challenge_id=?").bind(id).run(), /invalid DS email challenge/);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  }),
);
