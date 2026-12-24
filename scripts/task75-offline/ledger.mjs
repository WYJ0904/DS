// Local, read-only recovery attestation. The report stays inside the encrypted
// package or an independently protected freeze receipt. Never log individual rows.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const checks = readFileSync(new URL("../../docs/task68/reconcile.sql", import.meta.url), "utf8")
  .split(";")
  .filter((part) => part.trim())
  .slice(0, 5);
function verify(ok, code) {
  if (!ok) throw new Error(code);
}
const rows = (db, sql, ...args) => db.prepare(sql).all(...args);
const has = (db, table) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type=? AND name=?").get("table", table));
function absent(db, sql, code) {
  verify(!db.prepare(sql).get(), code);
}

export function attestLedger(db, { issuer, subjects, expired = [], erasures = [] }) {
  verify(issuer && subjects instanceof Set, "IDENTITY_POLICY");
  absent(db, "PRAGMA foreign_key_check", "DS_FOREIGN_KEY");
  absent(
    db,
    "SELECT 1 FROM ds_account_merges WHERE state NOT IN ('COMMITTED','COMPENSATED','CANCELLED')",
    "MERGE_PENDING",
  );
  absent(db, "SELECT 1 FROM ds_active_wallet_erasure_fences", "ERASURE_PENDING");
  if (has(db, "ds_lifecycle_pins"))
    absent(db, "SELECT 1 FROM ds_lifecycle_pins WHERE sealed_at IS NULL", "LIFECYCLE_PIN");
  absent(
    db,
    "SELECT 1 FROM ds_wallet_funding_receipts GROUP BY provider,transaction_digest HAVING count(*)>1",
    "DUPLICATE_PAYMENT",
  );
  absent(
    db,
    "SELECT 1 FROM ds_wallet_funding_receipts r LEFT JOIN ds_wallet_postings p ON p.funding_receipt_id=r.id WHERE p.id IS NULL OR p.amount_micros<>r.amount_micros OR p.user_id<>r.user_id",
    "PAYMENT_LINK",
  );
  absent(
    db,
    "SELECT 1 FROM ds_wallet_postings p LEFT JOIN ds_wallet_owners o USING(user_id) WHERE o.owner_id IS NULL",
    "UNMAPPED_POSTING",
  );
  const identities = rows(
    db,
    "SELECT i.issuer,i.subject,i.user_id,o.owner_id FROM aeris_identities i LEFT JOIN ds_wallet_owners o USING(user_id) ORDER BY i.issuer,i.subject",
  );
  const erased = new Set(erasures);
  for (const row of rows(db, "SELECT issuer,subject,completed_at FROM ds_account_erasures")) {
    verify(row.issuer === issuer && row.completed_at != null, "UNFINISHED_ERASURE");
    erased.add(row.subject);
  }
  for (const item of identities) {
    verify(
      item.issuer === issuer && subjects.has(item.subject) && item.owner_id && !erased.has(item.subject),
      "UNMAPPED_IDENTITY",
    );
  }
  const shared = has(db, "ds_wallet_gift_lots");
  if (shared) {
    verify(checks.length === 5, "RECONCILE_CONTRACT");
    for (const sql of checks) verify(Object.values(db.prepare(sql).get())[0] === 0, "RECONCILE");
  }
  for (const { lot, expiresAt } of expired) {
    verify(shared, "MISSING_EXPIRY_HISTORY");
    const item = db.prepare("SELECT expires_at FROM ds_wallet_lot_funds WHERE id=?").get(lot);
    // Existing reservations stay locked. Never extend an expired lot during replay.
    verify(
      item && Number.isSafeInteger(expiresAt) && item.expires_at === expiresAt && expiresAt <= Date.now(),
      "GIFT_RESURRECTION",
    );
  }
  const owners = rows(
    db,
    "SELECT owner_id,paid_micros,gift_micros,reserved_micros,available_micros,frozen_micros,paid_available_micros,gift_available_micros,gift_reserved_micros FROM ds_wallet_split_balances ORDER BY owner_id",
  );
  const holds = rows(
    db,
    "SELECT h.id,h.user_id,o.owner_id,h.maximum_micros,h.quote_digest,h.dispatched_at FROM ds_wallet_holds h LEFT JOIN ds_wallet_owners o USING(user_id) WHERE h.state='unknown' ORDER BY h.id",
  );
  const frozen = new Map();
  for (const hold of holds) {
    verify(
      hold.owner_id && Number.isSafeInteger(hold.maximum_micros) && hold.maximum_micros >= 0,
      "UNMAPPED_HOLD",
    );
    frozen.set(hold.owner_id, (frozen.get(hold.owner_id) ?? 0n) + BigInt(hold.maximum_micros));
  }
  for (const owner of owners) {
    const { owner_id, ...amounts } = owner;
    verify(
      Object.values(amounts).every((x) => Number.isSafeInteger(x) && x >= 0),
      "NEGATIVE_OR_UNSAFE_AMOUNT",
    );
    const [paid, gift, reserved, available, locked, freePaid, freeGift, giftHeld] = [
      owner.paid_micros,
      owner.gift_micros,
      owner.reserved_micros,
      owner.available_micros,
      owner.frozen_micros,
      owner.paid_available_micros,
      owner.gift_available_micros,
      owner.gift_reserved_micros,
    ].map(BigInt);
    verify(
      paid + gift === reserved + available &&
        available === freePaid + freeGift &&
        gift === freeGift + giftHeld &&
        giftHeld <= reserved &&
        locked <= reserved &&
        locked === (frozen.get(owner_id) ?? 0n),
      "OWNER_IMBALANCE",
    );
    frozen.delete(owner_id);
  }
  verify(frozen.size === 0, "MISSING_OWNER");
  return { identities, owners, holds };
}

export function ledgerDigest(report) {
  return createHash("sha256").update(JSON.stringify(report)).digest("hex");
}

export function evictionReceipts(db) {
  if (!has(db, "ds_storage_evictions")) return [];
  const result = [];
  for (const row of rows(db, "SELECT * FROM ds_storage_evictions ORDER BY operation_id")) {
    const keys = JSON.parse(row.object_keys),
      versions = JSON.parse(row.object_versions);
    verify(
      row.completed_at != null &&
        keys.length === versions.length &&
        !db.prepare("SELECT 1 FROM ds_storage_operations WHERE operation_id=?").get(row.operation_id),
      "DS_EVICTION_INCOMPLETE",
    );
    verify(
      db
        .prepare("SELECT 1 FROM aeris_identities WHERE user_id=? AND subject=?")
        .get(row.user_id, row.subject),
      "DS_EVICTION_OWNER",
    );
    result.push({
      generation: row.generation,
      subject: row.subject,
      domain: row.domain,
      item_id: row.operation_id,
      bytes: row.bytes,
      objects: keys.map((key, index) => ({ key, version: versions[index] })),
    });
  }
  return result;
}
