import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeLedgerAvailability, remainingMergedAllowance, walletMergeIdentity } from "../../server/contracts/ds-merge-ledgers.ts";

const policy = "v1.1";
const period = "2026-11";
const event = (usageId, fields = {}) => ({
  usageId, policyVersion: policy, sourceUserId: "source", recordId: "receipt-" + usageId, revision: "1",
  period, modelTier: "LOWEST", thinkingTier: "LOWEST", billing: "FREE", billableTokens: "200000", ...fields,
});

test("monthly free allowance is shared across sources and counted once per authoritative usage", () => {
  const usage = [event("one"), event("one", { sourceUserId: "target", recordId: "replicated" }), event("two"),
    event("prior-period", { period: "2026-10" }),
    event("paid", { modelTier: "ADVANCED", billing: "PAID", billableTokens: "9007199254741323" })];
  assert.deepEqual(remainingMergedAllowance(period, policy, usage),
    { status: "RECONCILED", questionsRemaining: 3, tokensRemaining: "600000" });
  assert.deepEqual(remainingMergedAllowance(period, policy, [...usage, event("three"), event("four"), event("five"), event("six")]),
    { status: "RECONCILED", questionsRemaining: 0, tokensRemaining: "0" });
});

test("advanced free usage, conflicting duplicates and stale policies need review", () => {
  for (const usage of [
    [event("advanced", { modelTier: "ADVANCED" })], [event("advanced", { thinkingTier: "ADVANCED" })],
    [event("dup"), event("dup", { billing: "PAID" })], [event("old", { policyVersion: "v1.0" })],
  ]) assert.deepEqual(remainingMergedAllowance(period, policy, usage), { status: "NEEDS_REVIEW" });
  assert.equal(mergeLedgerAvailability.wallet, "DEFERRED");
  assert.equal(mergeLedgerAvailability.allowance, "NOT_AVAILABLE");
  assert.equal(mergeLedgerAvailability.membership, "DEFERRED");
});

test("settled cash, gifts, requested refunds and channel refunds have disjoint identities", () => {
  const provenance = { sourceUserId: "source", recordId: "purchase", revision: "1" };
  const payment = { provider: "wechat_pay", receivingAccount: "scope", transactionId: "ref-01",
    currency: "CNY", exponent: 2, minorUnits: "9007199254741001" };
  const paid = { ...provenance, kind: "PURCHASE_SETTLED", paidPoints: "1000", payment };
  const gift = { ...provenance, kind: "GIFT_GRANTED", giftedPoints: "1000", grantId: payment.transactionId };
  const debit = { ...provenance, kind: "USAGE_SETTLED", usageId: payment.transactionId,
    paidPoints: "100", giftedPoints: "10", billingVersion: "v1" };
  const requested = { ...provenance, kind: "REFUND_REQUESTED", originalPurchaseId: paid.recordId,
    requestId: payment.transactionId, requestedMinor: "10" };
  const refunded = { ...requested, kind: "REFUND_SETTLED", originalChannelReceipt: payment };
  assert.equal(new Set([paid, gift, debit, requested, refunded].map(walletMergeIdentity)).size, 5);
  assert.equal(walletMergeIdentity({ ...paid, sourceUserId: "keep" }), walletMergeIdentity(paid));
  assert.notEqual(walletMergeIdentity({ ...paid, payment: { ...payment, receivingAccount: "other" } }), walletMergeIdentity(paid));
});
