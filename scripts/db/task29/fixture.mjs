import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { unstable_splitSqlQuery } from "wrangler";

const sha256 = text => createHash("sha256").update(text).digest("hex");

export async function applyRechargeFixture(db) {
  const sql = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
}

export async function addTestReceipt(db, { provider, transactionReference, matchedOrderId, minorUnits,
  paymentMemo = null, receivedAt = Date.now(), receivingAccountDigest = sha256("DS TEST receiver " + provider),
  verificationDigest = sha256("DS TEST credit " + provider + " " + transactionReference) }) {
  await db.prepare(`INSERT INTO ds_recharge_test_receiving_records
    (provider,transaction_reference,matched_order_id,minor_units,received_at,payment_memo,receiving_account_digest,verification_digest)
    VALUES (?,?,?,?,?,?,?,?)`).bind(provider, transactionReference, matchedOrderId, minorUnits, receivedAt,
    paymentMemo, receivingAccountDigest, verificationDigest).run();
}
