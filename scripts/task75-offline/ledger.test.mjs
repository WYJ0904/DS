import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { populate } from "./synthetic.mjs";
import { attestLedger, evictionReceipts, ledgerDigest } from "./ledger.mjs";

const directory = new URL("../../migrations/", import.meta.url);
const migrate = (db, from, to) => {
  for (const name of readdirSync(directory)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    const index = Number(name.slice(0, 4));
    if (index >= from && index <= to) db.exec(readFileSync(new URL(name, directory), "utf8"));
  }
};
const issuer = "http://127.0.0.1:8381";
const subjects = new Set(["fixture-subject", "second-subject"]);

test("migrated journal, unknown holds and both identities survive the cutover", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=OFF");
  migrate(db, 1, 92);
  db.exec("PRAGMA foreign_keys=ON");
  populate(db, 92);
  const before = attestLedger(db, { issuer, subjects });
  assert.equal(before.holds.length, 3);
  assert.equal(
    before.holds.reduce((sum, row) => sum + row.maximum_micros, 0),
    330380,
  );
  assert.equal(before.identities.length, 2);
  assert.equal(before.owners.length, 3);
  for (const index of [93, 94, 95]) {
    db.exec("BEGIN IMMEDIATE");
    migrate(db, index, index);
    db.exec("COMMIT");
    assert.equal(ledgerDigest(attestLedger(db, { issuer, subjects })), ledgerDigest(before));
    assert.deepEqual(evictionReceipts(db), []);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  }
  assert.throws(
    () => attestLedger(db, { issuer, subjects, erasures: ["second-subject"] }),
    /UNMAPPED_IDENTITY/,
  );
  assert.throws(() => attestLedger(db, { issuer: "wrong", subjects }), /UNMAPPED_IDENTITY/);
});

test("explicit expiry evidence cannot resurrect expired or missing lots", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=OFF");
  migrate(db, 1, 95);
  db.exec("PRAGMA foreign_keys=ON");
  const now = Date.now();
  populate(db, 95, now);
  const expired = [{ lot: "grant:expired", expiresAt: now - 86400000 }];
  const report = attestLedger(db, { issuer, subjects, expired });
  const second = report.owners.find((owner) => owner.owner_id === "second");
  assert.equal(second.gift_available_micros, 0);
  assert.equal(second.paid_micros, 650000);
  assert.throws(
    () => attestLedger(db, { issuer, subjects, expired: [{ lot: "deleted", expiresAt: now }] }),
    /GIFT_RESURRECTION/,
  );
  assert.throws(
    () => attestLedger(db, { issuer, subjects, expired: [{ lot: "grant:expired", expiresAt: now }] }),
    /GIFT_RESURRECTION/,
  );
});
