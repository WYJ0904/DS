import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";

// Existing funded-usage tests exercise the same order/independent-receipt path as the wallet.
// All statements are synthetic and the caller owns an isolated test database.
export async function syntheticWalletFunding(db, { createWalletOrder, reviewWalletOrder }) {
  const reviewer = { userId: randomUUID(), tokenDigest: randomBytes(32).toString("base64url") };
  const issuer = "https://wallet-finance.example.test";
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(reviewer.userId),
    db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)")
      .bind(issuer, reviewer.userId, reviewer.userId),
    db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
      + " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+600)").bind(reviewer.tokenDigest, reviewer.userId, issuer,
      reviewer.userId, randomBytes(32).toString("base64url")),
    db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)").bind(reviewer.userId),
  ]);
  return async (owner, transactionReference, minorUnits, provider) => {
    const amount = { currency: "CNY", minorUnits };
    const order = await createWalletOrder(db, owner, { provider, amount, idempotencyKey: randomUUID() });
    assert.ok(order, "Synthetic funding needs an admitted owner and a valid CNY order");
    return reviewWalletOrder(db, reviewer, { orderId: order.id, status: "confirmed", transactionReference }, async () => ({
      source: "receiving_account_statement", direction: "credit", state: "settled", provider, matchedOrderId: order.id,
      receivedAmount: amount, receivedAt: new Date().toISOString(), transactionReference, receivingAccountDigest: "e".repeat(64),
      verificationDigest: createHash("sha256").update(provider + ":" + transactionReference).digest("hex"),
    }));
  };
}
