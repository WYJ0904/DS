import type { EligibilityActor } from "../ds-eligibility/store";
import type { ToolChargeWallet } from "../ds-tools/charging";
import {
  claimFundedDispatch, fundedEvidenceDigest, releaseFundedUsage, reserveFundedUsage,
  retainFundedUsage, settleFundedUsage, verifyFundedHold,
} from "./store";

export interface FundedToolDispatch {
  accountId: string;
  usageEventId: string;
  reservationId: string;
}

export interface FundedToolWallet extends ToolChargeWallet {
  claimDispatch(input: FundedToolDispatch): Promise<boolean>;
  retainDispatch(input: FundedToolDispatch): Promise<boolean>;
}

interface DurableToolRow {
  state: string;
  reason: string | null;
  providerRequestId: string | null;
  reservationId: string | null;
  measuredJson: string | null;
}

function toolRow(db: D1Database, accountId: string, usageEventId: string) {
  return db.prepare("SELECT state,reason,provider_request_id AS providerRequestId,reservation_id AS reservationId,"
    + "measured_json AS measuredJson FROM ds_tool_charge_events WHERE id=? AND account_id=?")
    .bind(usageEventId, accountId).first<DurableToolRow>();
}

export function createFundedToolWallet(db: D1Database, actor: Pick<EligibilityActor, "userId" | "tokenDigest">): FundedToolWallet {
  return {
    async reserve(input) {
      if (input.accountId !== actor.userId) return { status: "authorization_required" };
      const reserved = await reserveFundedUsage(db, actor, {
        activity: "tool", usageEventId: input.usageEventId, operationKey: "tool:" + input.usageEventId,
        maximum: input.price.maximumSale, quoteDigest: await fundedEvidenceDigest(input.price),
        priceVersionIds: input.price.meters.map(meter => meter.quote.versionId),
        expiresAt: Math.min(input.authorizationExpiresAt, input.price.validUntil),
      });
      if (reserved.status === "reserved") return reserved;
      if (reserved.status === "supplier_balance_insufficient") return { status: "wallet_unavailable" };
      return { status: reserved.status === "idempotency_conflict" ? "authorization_required" : reserved.status };
    },
    verifyReservation(input) {
      if (input.accountId !== actor.userId) return Promise.resolve(false);
      return verifyFundedHold(db, actor, { ...input, activity: "tool" });
    },
    claimDispatch(input) {
      if (input.accountId !== actor.userId) return Promise.resolve(false);
      return claimFundedDispatch(db, actor, { ...input, activity: "tool" });
    },
    retainDispatch(input) {
      if (input.accountId !== actor.userId) return Promise.resolve(false);
      return retainFundedUsage(db, { ...input, activity: "tool" });
    },
    async release(input) {
      if (input.accountId !== actor.userId) throw new Error("WALLET_SCOPE_INVALID");
      const row = await toolRow(db, input.accountId, input.usageEventId);
      if (!row || row.state !== "release_pending" || row.reservationId !== input.reservationId) throw new Error("WALLET_RELEASE_UNVERIFIED");
      const noCharge = row.reason === "supplier_no_charge";
      const evidenceDigest = noCharge
        ? await fundedEvidenceDigest(["supplier_no_charge", input.usageEventId, row.providerRequestId]) : undefined;
      const released = await releaseFundedUsage(db, { ...input, activity: "tool",
        proof: noCharge ? "supplier_no_charge" : "not_dispatched", evidenceDigest });
      if (!released) throw new Error("WALLET_RELEASE_UNVERIFIED");
    },
    async settle(input) {
      const { accountId, usageEventId } = input;
      if (accountId !== actor.userId) return null;
      const row = await toolRow(db, accountId, usageEventId);
      if (!row || row.state !== "settlement_pending" || row.reservationId !== input.reservationId
        || row.measuredJson !== JSON.stringify(input.usage)) return null;
      return settleFundedUsage(db, {
        accountId, usageEventId, activity: "tool", reservationId: input.reservationId, actual: input.usage.sale,
        evidenceDigest: await fundedEvidenceDigest(["tool-metered-settlement", usageEventId, row.measuredJson]),
      });
    },
  };
}
