import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { aerisAdminControlRoute } from "./server/ds-admin/task74-control";
      export { sharedWalletRoute } from "./server/ds-wallet/shared";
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

function signAdmin(env, purpose, payload) {
  const time = String(Math.floor(Date.now() / 1000));
  const nonce = makeNonce();
  const body = JSON.stringify({ ...payload, issuer: env.AERIS_ISSUER, subject: payload.subject || "admin-control" });
  const data = [purpose, env.AERIS_ISSUER, env.DS_AUTH_ORIGIN, env.AERIS_CLIENT_ID, time, nonce, body].join("\n");
  const proof = createHmac("sha256", env.DS_ADMIN_CONTROL_SECRET).update(data).digest("base64url");
  return new Request(env.DS_AUTH_ORIGIN + "/api/internal/aeris-admin/v1", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-DS-Client": env.AERIS_CLIENT_ID,
      "X-DS-Time": time,
      "X-DS-Nonce": nonce,
      "X-DS-Purpose": purpose,
      "X-DS-Proof": proof,
    },
    body,
  });
}

function signWallet(env, payload) {
  const time = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ ...payload, issuer: env.AERIS_ISSUER });
  const data = ["ds-shared-wallet-v1", env.AERIS_ISSUER, env.DS_AUTH_ORIGIN, env.AERIS_CLIENT_ID, time, body].join("\n");
  const proof = createHmac("sha256", env.DS_SHARED_WALLET_SECRET).update(data).digest("base64url");
  return new Request(env.DS_AUTH_ORIGIN + "/api/internal/aeris-wallet/v1", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-DS-Client": env.AERIS_CLIENT_ID,
      "X-DS-Time": time,
      "X-DS-Proof": proof,
    },
    body,
  });
}

test("V7.0 DS backend completion: shared wallet auto-init, concurrency, tombstones, adjustments, config guardrails & supplier cost summary", async t => {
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
    DS_ADMIN_CONTROL_ENABLED: "true",
    DS_SHARED_WALLET_ENABLED: "true",
    DS_WALLET_CHARGING_ENABLED: "true",
    DS_AUTH_ORIGIN: "http://127.0.0.1:8787",
    AERIS_ISSUER: "http://127.0.0.1:8788",
    AERIS_CLIENT_ID: "ds-local-test",
    AERIS_CLIENT_SECRET: makeSecret(),
    DS_ADMIN_CONTROL_SECRET: makeSecret(),
    DS_SHARED_WALLET_SECRET: makeSecret(),
    DS_SHARED_STORAGE_SECRET: makeSecret(),
    DS_ACCOUNT_ERASURE_SECRET: makeSecret(),
    DS_OPERATIONS_SECRET: makeSecret(),
  };

  // Seed one pre-existing DS active user and one erased tombstone subject.
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES('ds-existing','active'),('ds-suspended','suspended')"),
    db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?1,'existing-subj','ds-existing'),(?1,'suspended-subj','ds-suspended')")
      .bind(env.AERIS_ISSUER),
    db.prepare("INSERT INTO ds_account_erasures(id,issuer,subject,occurred_at) VALUES('er-1',?1,'erased-subj',datetime('now'))")
      .bind(env.AERIS_ISSUER),
  ]);

  // 1. Concurrent wallet initialization for Aeris-only user (never visited DS) creates 1 user, 1 mapping, 0 postings.
  const initResults = await Promise.all(Array.from({ length: 5 }, () =>
    mod.sharedWalletRoute(signWallet(env, { action: "initialize", subject: "aeris-only-1", source: "wallet_access" }), env)
      .then(r => r.json())));
  for (const res of initResults) {
    assert.equal(res.ok, true);
    assert.equal(res.walletInitialized, true);
    assert.equal(res.walletEligible, true);
    assert.equal(res.sharedSubjectStatus, "initialized");
    assert.equal(res.userStatus, "pending"); // DS onboarding NOT bypassed!
  }
  const uniqueOwners = new Set(initResults.map(r => r.ownerId));
  assert.equal(uniqueOwners.size, 1);
  assert.equal(initResults.filter(r => r.created).length, 1);
  const postingCount = await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings").first("n");
  assert.equal(postingCount, 0);

  // 2. autoInit:true on statement works for another brand-new Aeris-only user.
  const autoStmt = await mod.sharedWalletRoute(
    signWallet(env, { action: "statement", subject: "aeris-only-2", filter: "all", cursor: "", giftAfter: 0, autoInit: true }),
    env,
  ).then(r => r.json());
  assert.equal(autoStmt.ok, true);
  assert.equal(autoStmt.walletInitialized, true);
  assert.equal(autoStmt.paidMicros, 0);
  assert.equal(autoStmt.giftMicros, 0);

  // 3. Existing DS active user reuses exact user_id and keeps status='active'.
  const existingInit = await mod.sharedWalletRoute(
    signWallet(env, { action: "initialize", subject: "existing-subj", source: "admin_init" }),
    env,
  ).then(r => r.json());
  assert.equal(existingInit.ok, true);
  assert.equal(existingInit.created, false);
  assert.equal(existingInit.ownerId, "ds-existing");
  assert.equal(existingInit.sharedSubjectStatus, "active");
  assert.equal(existingInit.userStatus, "active");

  // 4. Erased tombstone & suspended account explicitly rejected.
  const erasedRes = await mod.sharedWalletRoute(
    signWallet(env, { action: "initialize", subject: "erased-subj", source: "wallet_access" }),
    env,
  ).then(r => r.json());
  assert.equal(erasedRes.ok, false);
  assert.equal(erasedRes.reason, "ACCOUNT_ERASED");
  assert.equal(erasedRes.sharedSubjectStatus, "erased");

  const suspRes = await mod.sharedWalletRoute(
    signWallet(env, { action: "initialize", subject: "suspended-subj", source: "wallet_access" }),
    env,
  ).then(r => r.json());
  assert.equal(suspRes.ok, false);
  assert.equal(suspRes.reason, "TARGET_SUSPENDED");

  // 5. Admin manual adjustment preview + ISO expiry string + default expiry fixed at preview + idempotency + lookup + single reversal!
  const isoExpiry = new Date(Date.now() + 45 * 86_400_000).toISOString().slice(0, 10);
  const previewCustom = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-wallet-adjust-v1", {
      action: "preview", targetSubject: "aeris-only-1", fundType: "gift", direction: "credit",
      amountMicros: 5_000_000, giftExpiresAt: isoExpiry, actorSubject: "admin-1",
    }),
    env,
  ).then(r => r.json());
  assert.equal(previewCustom.ok, true);
  assert.ok(Number.isSafeInteger(previewCustom.giftExpiresAt));

  // Execute custom ISO expiry
  const execCustom = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-wallet-adjust-v1", {
      action: "execute", operationId: "op-custom-iso-1", targetSubject: "aeris-only-1",
      product: "aeris", fundType: "gift", direction: "credit", amountMicros: 5_000_000,
      currency: "CNY", giftExpiresAt: isoExpiry, sourceRef: "ticket-1", reason: "Custom ISO expiry gift",
      actorSubject: "admin-1", actorUsername: "admin1", actorRole: "admin",
    }),
    env,
  ).then(r => r.json());
  assert.equal(execCustom.ok, true);
  assert.equal(execCustom.giftExpiresAt, previewCustom.giftExpiresAt);

  // Replay exact -> duplicate:true, zero drift
  const replayCustom = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-wallet-adjust-v1", {
      action: "execute", operationId: "op-custom-iso-1", targetSubject: "aeris-only-1",
      product: "aeris", fundType: "gift", direction: "credit", amountMicros: 5_000_000,
      currency: "CNY", giftExpiresAt: isoExpiry, sourceRef: "ticket-1", reason: "Custom ISO expiry gift",
      actorSubject: "admin-1", actorUsername: "admin1", actorRole: "admin",
    }),
    env,
  ).then(r => r.json());
  assert.equal(replayCustom.ok, true);
  assert.equal(replayCustom.duplicate, true);

  // Replay with changed product -> 409 CONFLICT
  const conflictRes = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-wallet-adjust-v1", {
      action: "execute", operationId: "op-custom-iso-1", targetSubject: "aeris-only-1",
      product: "ds", fundType: "gift", direction: "credit", amountMicros: 5_000_000,
      currency: "CNY", giftExpiresAt: isoExpiry, sourceRef: "ticket-1", reason: "Custom ISO expiry gift",
      actorSubject: "admin-1", actorUsername: "admin1", actorRole: "admin",
    }),
    env,
  );
  assert.equal(conflictRes.status, 409);

  // Lookup original operation
  const lookupRes = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-wallet-adjust-v1", {
      action: "lookup", operationId: "op-custom-iso-1", actorSubject: "admin-1",
    }),
    env,
  ).then(r => r.json());
  assert.equal(lookupRes.ok, true);
  assert.equal(lookupRes.found, true);
  assert.equal(lookupRes.postingId, execCustom.postingId);

  // Default 90-day expiry retry without giftExpiresAt must succeed as duplicate:true!
  const execDefault1 = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-wallet-adjust-v1", {
      action: "execute", operationId: "op-default-gift-1", targetSubject: "aeris-only-1",
      product: "shared", fundType: "gift", direction: "credit", amountMicros: 2_000_000,
      currency: "CNY", reason: "Default 90d gift credit",
      actorSubject: "admin-1", actorUsername: "admin1", actorRole: "admin",
    }),
    env,
  ).then(r => r.json());
  assert.equal(execDefault1.ok, true);
  const execDefault2 = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-wallet-adjust-v1", {
      action: "execute", operationId: "op-default-gift-1", targetSubject: "aeris-only-1",
      product: "shared", fundType: "gift", direction: "credit", amountMicros: 2_000_000,
      currency: "CNY", reason: "Default 90d gift credit",
      actorSubject: "admin-1", actorUsername: "admin1", actorRole: "admin",
    }),
    env,
  ).then(r => r.json());
  assert.equal(execDefault2.ok, true);
  assert.equal(execDefault2.duplicate, true);
  assert.equal(execDefault2.giftExpiresAt, execDefault1.giftExpiresAt);

  // Reversal + duplicate reversal protection
  const rev1 = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-wallet-adjust-v1", {
      action: "reverse", operationId: "rev-custom-1", sourcePostingId: execCustom.postingId,
      reason: "Reversing test gift credit", actorSubject: "admin-1", actorUsername: "admin1", actorRole: "admin",
    }),
    env,
  ).then(r => r.json());
  assert.equal(rev1.ok, true);
  assert.equal(rev1.direction, "reversal");
  const rev2 = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-wallet-adjust-v1", {
      action: "reverse", operationId: "rev-custom-2", sourcePostingId: execCustom.postingId,
      reason: "Duplicate reversal attempt", actorSubject: "admin-1", actorUsername: "admin1", actorRole: "admin",
    }),
    env,
  );
  assert.equal(rev2.status, 409);
  assert.equal((await rev2.json()).error, "ALREADY_REVERSED");

  // 6. Config immutable guardrails (including non-local preview env once DS_ADMIN_CONTROL_ENABLED=true)
  const previewEnv = {
    ...env,
    DS_ENV: "preview",
    DS_AUTH_ORIGIN: "https://preview-17.example.invalid",
    AERIS_ISSUER: "https://preview-18.example.invalid",
  };
  const badCfg = await mod.aerisAdminControlRoute(
    signAdmin(previewEnv, "aeris-admin-config-v1", {
      action: "validate", actorSubject: "admin-1",
      config: { membership: { lifetimePublicSaleEnabled: true } },
    }),
    previewEnv,
  );
  assert.equal(badCfg.status, 400);
  const badE2ee = await mod.aerisAdminControlRoute(
    signAdmin(previewEnv, "aeris-admin-config-v1", {
      action: "validate", actorSubject: "admin-1",
      config: { privacy: { allowE2eeDecryptionByAdmin: true } },
    }),
    previewEnv,
  );
  assert.equal(badE2ee.status, 400);

  // 7. Finance summary includes REAL DS supplier costs (CNY + USD + unpriced)
  const nowMs = Date.now();
  await db.batch([
    db.prepare(`INSERT INTO ds_supplier_calls
      (id,account_id,request_id,source_id,provider,model,activity,funding,started_at,finished_at,status,evidence_state,cost_amount,currency)
      VALUES
      ('sc-cny','ds-existing','r1','s1','deepseek','deepseek-chat','chat','wallet',?1,?1,'completed','measured','1.250000','CNY'),
      ('sc-usd','ds-existing','r2','s2','openai','gpt-5','vision','wallet',?1,?1,'completed','measured','0.500000','USD'),
      ('sc-unp','ds-existing','r3','s3','google','gemini-2.5','embedding','free',?1,?1,'completed','reconciliation_required',NULL,NULL)`)
      .bind(nowMs - 1000),
  ]);
  const finRes = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-read-v1", {
      action: "finance_summary", startMs: nowMs - 86_400_000, stopMs: nowMs + 60_000, actorSubject: "admin-1",
    }),
    env,
  ).then(r => r.json());
  assert.equal(finRes.ok, true);
  assert.equal(finRes.supplier.totalCalls, 3);
  assert.equal(finRes.supplier.actualCnyMicros, 1_250_000);
  assert.equal(finRes.supplier.actualUsdMicros, 500_000);
  assert.equal(finRes.supplier.unpricedCalls, 1);
  assert.equal(finRes.supplier.byProvider.deepseek.actualCnyMicros, 1_250_000);
  assert.equal(finRes.supplier.byProvider.openai.actualUsdMicros, 500_000);
  assert.equal(finRes.supplier.byModality.vision.actualUsdMicros, 500_000);
  assert.equal(finRes.supplier.byModality.embedding.unpricedCalls, 1);

  // 8. Dual-site audit list works
  const auditRes = await mod.aerisAdminControlRoute(
    signAdmin(env, "aeris-admin-read-v1", { action: "audit_list", page: 1, limit: 20, actorSubject: "admin-1" }),
    env,
  ).then(r => r.json());
  assert.equal(auditRes.ok, true);
  assert.ok(auditRes.entries.length >= 3);
});
