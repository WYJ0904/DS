import { activeDsActor, taskActorSql, type TaskAuthority } from "../auth/store";
import { unixTime } from "../auth/tokens";
import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import { GenerationError } from "../ds-chat/providers";
import { requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { commercialAgreement, walletOwnerEligible } from "./eligibility";
import { unlimitedWalletTestAccount, walletTestCreditExists, type WalletTestEnvironment } from "./test-account";
import type { RuntimeSwitchEnvironment } from "../ds-security/switches";

export interface WalletSpendingEnvironment extends RuntimeSwitchEnvironment, WalletTestEnvironment {
  DS_TERMS_VERSION?: string;
  DS_WALLET_CHARGING_ENABLED?: string;
  DS_WALLET_AUTOMATIC_CHARGING_ENABLED?: string;
}

interface WalletActor extends TaskAuthority {
  userId: string;
  tokenDigest: string;
}

export interface WalletSpendingPolicy {
  revision: number;
  budgetMicros: string;
  committedMicros: string;
  enabled: boolean;
  automatic: boolean;
  termsVersion?: typeof commercialEligibilityTerms.version;
  unlimitedTestFunds?: true;
}

const emptyPolicy: WalletSpendingPolicy = {
  revision: 0, budgetMicros: "0", committedMicros: "0", enabled: false, automatic: false,
};

export const directWalletCharging = (env: Pick<WalletSpendingEnvironment, "DS_TERMS_VERSION">) =>
  env.DS_TERMS_VERSION === commercialEligibilityTerms.version;

export async function readWalletSpendingPolicy(db: D1Database, actor: WalletActor,
  env: WalletTestEnvironment & Pick<WalletSpendingEnvironment, "DS_TERMS_VERSION"> = {}): Promise<WalletSpendingPolicy | null> {
  const direct = directWalletCharging(env);
  const test = direct && unlimitedWalletTestAccount(env, actor.userId);
  const args = [actor.tokenDigest, unixTime(), actor.userId] as const;
  const qualified = `${direct ? taskActorSql(actor) : activeDsActor} AND ${walletOwnerEligible("?3")}${direct ? ` AND ${commercialAgreement("?3")}` : ""}`;
  if (direct) {
    await db.prepare(`INSERT INTO ds_wallet_spending_consent
      (user_id,revision,budget_micros,enabled,automatic,changed_at,unlimited_budget)
      SELECT ?3,1,1000000000000000,0,0,unixepoch()*1000,1 WHERE ${qualified}
        AND NOT EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role IN ('admin','super_admin'))
      ON CONFLICT(user_id) ${test ? `DO UPDATE SET unlimited_budget=1,revision=revision+1,changed_at=excluded.changed_at
        WHERE ds_wallet_spending_consent.unlimited_budget=0 AND ${walletTestCreditExists("?3")}` : "DO NOTHING"}`).bind(...args).run();
  }
  const row = await db.prepare(`SELECT p.revision,CASE p.unlimited_budget WHEN 1 THEN '0' ELSE cast(p.budget_micros AS TEXT) END AS budgetMicros,
    cast(coalesce(u.micros,0) AS TEXT) AS committedMicros,p.enabled,p.automatic,
    ${test ? walletTestCreditExists("?3") : "0"} AS testFunds
    FROM users owner LEFT JOIN ds_wallet_spending_consent p ON p.user_id=owner.id
    LEFT JOIN ds_wallet_spending_used u ON u.user_id=owner.id
    WHERE owner.id=?3 AND ${qualified}`)
    .bind(...args).first<{
      revision: number | null; budgetMicros: string; committedMicros: string; enabled: 0 | 1; automatic: 0 | 1; testFunds: 0 | 1;
    }>();
  if (!row) return null;
  return row.revision === null ? emptyPolicy : {
    revision: row.revision, budgetMicros: row.budgetMicros, committedMicros: row.committedMicros,
    enabled: direct || row.enabled === 1, automatic: direct || row.automatic === 1,
    ...(direct ? { termsVersion: commercialEligibilityTerms.version } : {}),
    ...(row.testFunds === 1 ? { unlimitedTestFunds: true as const } : {}),
  };
}

export async function readWalletSpendingFunds(db: D1Database, actor: WalletActor, giftEligible: boolean) {
  const funds = await db.prepare(`SELECT CAST(paid_available_micros
      + CASE ?4 WHEN 1 THEN max(0,gift_available_micros) ELSE 0 END AS TEXT) AS micros
    FROM ds_wallet_split_balances WHERE owner_id=?3 AND ${activeDsActor} AND ${walletOwnerEligible("?3")}`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, Number(giftEligible)).first<string>("micros");
  return BigInt(funds ?? "0");
}

export async function walletSpendingRoute(request: Request, env: HistoryEnvironment & WalletSpendingEnvironment) {
  if (env.DS_WALLET_CHARGING_ENABLED !== "true") return apiJson({ error: "NOT_FOUND" }, 404);
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");
  try {
    if (new URL(request.url).search) return apiJson({ error: "INVALID_REQUEST" }, 400);
    const { db, actor } = await requireHistoryActor(request, env);
    const direct = directWalletCharging(env);
    if (request.method === "POST") {
      const body = await readJsonObject(request, 256).catch(() => null);
      const { budgetMicros, revision } = body ?? {};
      const enabled = direct ? false : body?.enabled;
      const automatic = direct ? false : body?.automatic;
      if (!body || Object.keys(body).length !== (direct ? 2 : 4) || typeof revision !== "number" || !Number.isSafeInteger(revision)
        || revision < 0 || typeof enabled !== "boolean" || typeof automatic !== "boolean"
        || (automatic && (!enabled || env.DS_WALLET_AUTOMATIC_CHARGING_ENABLED !== "true"))
        || typeof budgetMicros !== "string" || !/^(0|[1-9][0-9]{0,15})$/u.test(budgetMicros)
        || BigInt(budgetMicros) > 1_000_000_000_000_000n) return apiJson({ error: "INVALID_REQUEST" }, 400);

      const changed = await db.prepare(`INSERT INTO ds_wallet_spending_consent
        (user_id,revision,budget_micros,enabled,automatic,changed_at,unlimited_budget)
        SELECT ?3,1,?4,?5,?6,?8,?9 WHERE ${activeDsActor} AND ${walletOwnerEligible("?3")}
          AND (?7=0 OR EXISTS(SELECT 1 FROM ds_wallet_spending_consent WHERE user_id=?3))
          ${direct ? `AND ${commercialAgreement("?3")}` : ""}
          AND NOT EXISTS(SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role IN ('admin','super_admin'))
        ON CONFLICT(user_id) DO UPDATE SET revision=revision+1,budget_micros=excluded.budget_micros,
          ${direct ? "" : "enabled=excluded.enabled,automatic=excluded.automatic,"}changed_at=excluded.changed_at,
          unlimited_budget=excluded.unlimited_budget
        WHERE revision=?7 RETURNING revision`).bind(actor.tokenDigest, unixTime(), actor.userId,
        Number(budgetMicros === "0" ? "1000000000000000" : budgetMicros), Number(enabled), Number(automatic), revision, Date.now(), Number(budgetMicros === "0")).first();
      if (!changed) return apiJson({ error: "WALLET_SPENDING_STATE_CHANGED" }, 409);
    } else if (!await bodyIsEmpty(request)) {
      return apiJson({ error: "INVALID_REQUEST" }, 400);
    }
    const policy = await readWalletSpendingPolicy(db, actor, env);
    return policy ? apiJson({ ...policy, ...(direct ? { directCharging: true } : {}),
      automaticAvailable: env.DS_WALLET_AUTOMATIC_CHARGING_ENABLED === "true" })
      : apiJson({ error: "WALLET_ACCESS_UNAVAILABLE" }, 403);
  } catch (error) {
    if (error instanceof GenerationError) return apiJson({ error: error.code }, error.status);
    return apiJson({ error: "WALLET_SPENDING_UNAVAILABLE" }, 503);
  }
}
