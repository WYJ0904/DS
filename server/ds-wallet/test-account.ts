import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import type { EligibilityActor } from "../ds-eligibility/store";
import { commercialAgreement } from "./eligibility";

export interface WalletTestEnvironment {
  DS_WALLET_TEST_ACCOUNT_IDS?: string;
  DS_WALLET_TEST_FUNDING_ENABLED?: string;
}

export function designatedWalletTestAccount(env: WalletTestEnvironment, userId: string) {
  return env.DS_WALLET_TEST_ACCOUNT_IDS?.split(",").some(id => id.trim() === userId) === true;
}

export const walletTestCreditExists = (owner: string) =>
  `EXISTS (SELECT 1 FROM ds_wallet_test_credits test WHERE test.owner_id=${owner})`;

export function unlimitedWalletTestAccount(env: WalletTestEnvironment, userId: string) {
  return env.DS_WALLET_TEST_FUNDING_ENABLED === "true" && designatedWalletTestAccount(env, userId);
}
export const approvedWalletTestAccount = `${activeDsActor} AND ${commercialAgreement("?3")}
  AND ${walletTestCreditExists("?3")}
  AND NOT EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role IN ('admin','super_admin'))`;

export async function hasApprovedWalletTestAccount(db: D1Database, actor: EligibilityActor, env: WalletTestEnvironment) {
  return unlimitedWalletTestAccount(env, actor.userId)
    && await db.prepare(`SELECT 1 WHERE ${approvedWalletTestAccount}`)
      .bind(actor.tokenDigest, unixTime(), actor.userId).first() !== null;
}
