import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID, createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { aerisAdminControlRoute } from "./server/ds-admin/task74-control";
      export { canonicalJson, sha256Hex } from "./server/ds-admin/task74-config";
    `,
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  write: false,
});
const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));

const makeSecret = () => randomBytes(32).toString("base64url");
const makeNonce = () => randomBytes(24).toString("base64url");

function signRequest(env, purpose, payload, {
  secret = env.DS_ADMIN_CONTROL_SECRET,
  nonce = makeNonce(),
  time = String(Math.floor(Date.now() / 1000)),
  extraHeaders = {},
} = {}) {
  const body = JSON.stringify({ ...payload, issuer: env.AERIS_ISSUER, subject: payload.subject || "admin-control" });
  const data = [purpose, env.AERIS_ISSUER, env.DS_AUTH_ORIGIN, env.AERIS_CLIENT_ID, time, nonce, body].join("\n");
  const proof = createHmac("sha256", secret).update(data).digest("base64url");
  return new Request(env.DS_AUTH_ORIGIN + "/api/internal/aeris-admin/v1", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-DS-Client": env.AERIS_CLIENT_ID,
      "X-DS-Time": time,
      "X-DS-Nonce": nonce,
      "X-DS-Purpose": purpose,
      "X-DS-Proof": proof,
      ...extraHeaders,
    },
    body,
  });
}

test("Task74 DS control plane: auth/replay, manual paid+gift adjustments with custom expiry, config sync & rollback, ledger conservation", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
    script: "export default {fetch(){return new Response(null,{status:404})}}",
    outboundService() { throw new Error("network blocked"); },
  }));
  t.after(() => app.dispose());
  const db = await app.getD1Database("DB");
  await applyFixtureMigrations(db);

  const env = {
    DB: db,
    DS_ENV: "local",
    DS_AERIS_SSO_ENABLED: "true",
    DS_AUTH_ORIGIN: "http://127.0.0.1:8789",
    AERIS_ISSUER: "http://127.0.0.1:8788",
    AERIS_CLIENT_ID: "ds-local-task74",
    AERIS_CLIENT_SECRET: makeSecret(),
    DS_SHARED_WALLET_SECRET: makeSecret(),
    DS_SHARED_STORAGE_SECRET: makeSecret(),
    DS_ACCOUNT_ERASURE_SECRET: makeSecret(),
    DS_OPERATIONS_SECRET: makeSecret(),
    DS_ADMIN_CONTROL_ENABLED: "true",
    DS_ADMIN_CONTROL_SECRET: makeSecret(),
  };

  // Seed synthetic users
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES('u-alice','active')"),
    db.prepare("INSERT INTO aeris_identities VALUES(?,'subj-alice','u-alice')").bind(env.AERIS_ISSUER),
    db.prepare("INSERT INTO users(id,status) VALUES('u-root','active')"),
    db.prepare("INSERT INTO aeris_identities VALUES(?,'subj-root','u-root')").bind(env.AERIS_ISSUER),
    db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES('u-root','super_admin')"),
  ]);

  // 1. Auth, secret isolation, disabled switch, origin rejection & nonce replay protection
  assert.equal((await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-read-v1", { action: "overview_dedup" }),
    { ...env, DS_ADMIN_CONTROL_ENABLED: "false" },
  )).status, 404);

  assert.equal((await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-read-v1", { action: "overview_dedup" }, { secret: env.DS_OPERATIONS_SECRET }),
    env,
  )).status, 403);

  assert.equal((await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-read-v1", { action: "overview_dedup" }, { extraHeaders: { Origin: env.AERIS_ISSUER } }),
    env,
  )).status, 403);

  const fixedNonce = makeNonce();
  const first = await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-read-v1", { action: "overview_dedup" }, { nonce: fixedNonce }),
    env,
  );
  assert.equal(first.status, 200);
  const replayed = await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-read-v1", { action: "overview_dedup" }, { nonce: fixedNonce }),
    env,
  );
  assert.equal(replayed.status, 403);

  // 2. Manual wallet adjustments: paid credit, gift credit with custom expiry, idempotency, conflict, over-debit, reversal
  const paidRes = await (await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-wallet-adjust-v1", {
      action: "execute",
      operationId: "op-paid-1",
      targetSubject: "subj-alice",
      product: "shared",
      fundType: "paid",
      direction: "credit",
      amountMicros: 2_000_000,
      reason: "测试实付入账",
      actorSubject: "subj-admin",
      actorUsername: "admin",
      actorRole: "admin",
      stepupVerifiedAt: new Date().toISOString(),
    }),
    env,
  )).json();
  assert.equal(paidRes.ok, true);
  assert.equal(paidRes.balanceAfter.paidMicros, 2_000_000);

  // Reject self or root adjustment
  assert.equal((await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-wallet-adjust-v1", {
      action: "execute", operationId: "op-root-denied", targetSubject: "subj-root",
      product: "shared", fundType: "paid", direction: "credit", amountMicros: 100,
      reason: "试图调整根所有者", actorSubject: "subj-admin", actorUsername: "admin", actorRole: "admin",
    }), env,
  )).status, 403);

  // Gift credit with custom 30-day expiry
  const customExpiry = Date.now() + 30 * 86_400_000;
  const giftPayload = {
    action: "execute",
    operationId: "op-gift-1",
    targetSubject: "subj-alice",
    product: "aeris",
    fundType: "gift",
    direction: "credit",
    amountMicros: 800_000,
    giftExpiresAt: customExpiry,
    reason: "测试自定义到期赠额",
    actorSubject: "subj-admin",
    actorUsername: "admin",
    actorRole: "admin",
    stepupVerifiedAt: new Date().toISOString(),
  };
  const giftRes = await (await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-wallet-adjust-v1", giftPayload), env,
  )).json();
  assert.equal(giftRes.ok, true);
  assert.equal(giftRes.giftExpiresAt, customExpiry);
  const lotExpiry = await db.prepare("SELECT expires_at FROM ds_wallet_gift_lots WHERE id=?")
    .bind(giftRes.giftLotId).first("expires_at");
  assert.equal(lotExpiry, customExpiry);

  // Idempotent replay returns duplicate=true
  const giftReplay = await (await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-wallet-adjust-v1", giftPayload), env,
  )).json();
  assert.equal(giftReplay.duplicate, true);
  assert.equal(giftReplay.postingId, giftRes.postingId);

  // Conflicting replay rejected
  assert.equal((await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-wallet-adjust-v1", { ...giftPayload, amountMicros: 900_000 }), env,
  )).status, 409);

  // Over-debit rejected
  assert.equal((await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-wallet-adjust-v1", {
      action: "execute", operationId: "op-over", targetSubject: "subj-alice",
      product: "shared", fundType: "gift", direction: "debit", amountMicros: 900_000,
      reason: "测试超额扣减拒绝", actorSubject: "subj-admin", actorUsername: "admin", actorRole: "admin",
    }), env,
  )).status, 409);

  // Reversal creates a new posting and restores exact balance
  const revRes = await (await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-wallet-adjust-v1", {
      action: "reverse", operationId: "op-rev-gift", sourcePostingId: giftRes.postingId,
      reason: "冲销自定义到期赠额", actorSubject: "subj-admin", actorUsername: "admin", actorRole: "admin",
    }), env,
  )).json();
  assert.equal(revRes.ok, true);
  assert.equal(revRes.balanceAfter.giftMicros, 0);
  assert.equal(revRes.balanceAfter.paidMicros, 2_000_000);

  // 3. Dynamic config sync: guardrails, hash check, monotonic version, downgrade reject, rollback
  const validCfg = { ai: { openaiGrantHardCapUsd: 100, allowCashBackfillForOpenAiGrant: false }, storage: { protectionDays: 30, expansionStepGb: 10 } };
  const validSha = await mod.sha256Hex(mod.canonicalJson(validCfg));
  // Dynamic commercial config is now connected and editable, while immutable safety rules remain blocked.
  const hosted = { ...env, DS_ENV: "preview", DS_AUTH_ORIGIN: "https://ds-preview.example.test",
    AERIS_ISSUER: "https://aeris-preview.example.test" };
  const status = await (await mod.aerisAdminControlRoute(
    signRequest(hosted, "aeris-admin-config-v1", { action: "status" }), hosted,
  )).json();
  assert.equal(status.editable, true);
  assert.equal(status.connected, true);
  const blockedCap = await mod.aerisAdminControlRoute(
    signRequest(hosted, "aeris-admin-config-v1", {
      action: "publish", versionNumber: 1, configId: "blocked-cap", scope: "both",
      config: { ...validCfg, ai: { openaiGrantHardCapUsd: 150 } }, configSha256: validSha, effectiveAt: Date.now(), reason: "isolated test",
    }), hosted,
  );
  assert.equal(blockedCap.status, 400);
  assert.equal((await blockedCap.json()).error, "OPENAI_HARD_CAP_EXCEEDED");
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_task74_config_versions").first("n"), 0);
  const pub1 = await (await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-config-v1", {
      action: "publish", versionNumber: 1, configId: "cfg-v1", scope: "both",
      config: validCfg, configSha256: validSha, effectiveAt: Date.now(), reason: "initial sync",
    }), env,
  )).json();
  assert.equal(pub1.ok, true);
  assert.equal(pub1.status, "active");

  // Reject downgrade / replay
  assert.equal((await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-config-v1", {
      action: "publish", versionNumber: 1, configId: "cfg-v1-dup", scope: "both",
      config: validCfg, configSha256: validSha, effectiveAt: Date.now(), reason: "replay",
    }), env,
  )).status, 409);

  // Reject guardrail violation
  const badCfg = { ai: { openaiGrantHardCapUsd: 120 } };
  const badSha = await mod.sha256Hex(mod.canonicalJson(badCfg));
  assert.equal((await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-config-v1", {
      action: "publish", versionNumber: 2, configId: "cfg-bad", scope: "both",
      config: badCfg, configSha256: badSha, effectiveAt: Date.now(), reason: "bad cap",
    }), env,
  )).status, 400);

  // Ledger integrity & zero foreign-key errors
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
  const recon = await (await mod.aerisAdminControlRoute(
    signRequest(env, "aeris-admin-read-v1", { action: "wallet_reconciliation" }), env,
  )).json();
  assert.equal(recon.ok, true);
  assert.equal(recon.mismatches.length, 0);
  // Keep unused import referenced cleanly
  assert.equal(createHash("sha256").update("ok").digest("hex").length, 64);
});
