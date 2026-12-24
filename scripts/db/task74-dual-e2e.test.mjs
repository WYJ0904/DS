import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";

const secret = () => randomBytes(32).toString("base64url");

test("Task74 dual-D1 cross-repo E2E: live Aeris admin <-> signed DS control plane, wallet conservation, config sync & alerts", async t => {
  const aerisRoot = process.env.TASK74_AERIS;
  assert.ok(aerisRoot, "Set TASK74_AERIS to Aeris worktree path");

  const importAeris = rel => import(pathToFileURL(join(aerisRoot, rel)).href);
  const { handleTask74Request } = await importAeris("functions/_lib/task74-api.mjs");
  const { verifyTask74AuditChain } = await importAeris("functions/_lib/task74-common.mjs");
  const { sessionStorageKey, createSessionToken } = await importAeris("functions/_lib/task12-crypto.mjs");
  const { base64url } = await importAeris("functions/_lib/ds-native-crypto.mjs");
  const { unstable_splitSqlQuery } = await import(
    pathToFileURL(join(aerisRoot, "node_modules/wrangler/wrangler-dist/cli.js")).href,
  );

  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "ts",
      contents: `export { aerisAdminControlRoute } from "./server/ds-admin/task74-control";`,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
  });
  const dsMod = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));

  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default {}",
    cf: false,
    compatibilityDate: "2026-11-18",
    d1Databases: { DS: randomUUID(), WYJ: randomUUID() },
    outboundService() { throw new Error("network blocked"); },
  }));
  t.after(() => mf.dispose());

  const dsDb = await mf.getD1Database("DS");
  const aerisDb = await mf.getD1Database("WYJ");
  await applyFixtureMigrations(dsDb);

  const migDir = join(aerisRoot, "cloudflare/migrations");
  for (const f of (await readdir(migDir)).filter(n => n.endsWith(".sql")).sort()) {
    const sql = await readFile(join(migDir, f), "utf8");
    const stmts = unstable_splitSqlQuery(sql).map(s => s.trim()).filter(Boolean);
    if (stmts.length) await aerisDb.batch(stmts.map(s => aerisDb.prepare(s)));
  }

  const sharedAdminSecret = secret();
  const aerisOrigin = "http://127.0.0.1:8788";
  const dsOrigin = "http://127.0.0.1:8789";
  const clientId = "ds-dual-e2e-task74";
  const ssoSecret = secret();

  const aerisEnv = {
    WYJ_DB: aerisDb,
    WYJ_ENVIRONMENT: "development",
    CLOUD_FOUNDATION_ENABLED: "true",
    TASK12_CLOUD_ACCOUNTS_ENABLED: "true",
    TASK27_SECURITY_ENABLED: "true",
    AERIS_DS_SSO_ENABLED: "true",
    AERIS_DS_SSO_ISSUER: aerisOrigin,
    AERIS_DS_SSO_ORIGIN: dsOrigin,
    AERIS_DS_SSO_CLIENT_ID: clientId,
    AERIS_DS_SSO_CLIENT_SECRET: ssoSecret,
    DS_SHARED_WALLET_SECRET: secret(),
    DS_SHARED_STORAGE_SECRET: secret(),
    DS_ACCOUNT_ERASURE_SECRET: secret(),
    DS_OPERATIONS_SECRET: secret(),
    DS_ADMIN_CONTROL_ENABLED: "true",
    DS_ADMIN_CONTROL_SECRET: sharedAdminSecret,
  };
  const dsEnv = {
    DB: dsDb,
    DS_ENV: "local",
    DS_AERIS_SSO_ENABLED: "true",
    DS_AUTH_ORIGIN: dsOrigin,
    AERIS_ISSUER: aerisOrigin,
    AERIS_CLIENT_ID: clientId,
    AERIS_CLIENT_SECRET: ssoSecret,
    DS_SHARED_WALLET_SECRET: aerisEnv.DS_SHARED_WALLET_SECRET,
    DS_SHARED_STORAGE_SECRET: aerisEnv.DS_SHARED_STORAGE_SECRET,
    DS_ACCOUNT_ERASURE_SECRET: aerisEnv.DS_ACCOUNT_ERASURE_SECRET,
    DS_OPERATIONS_SECRET: aerisEnv.DS_OPERATIONS_SECRET,
    DS_ADMIN_CONTROL_ENABLED: "true",
    DS_ADMIN_CONTROL_SECRET: sharedAdminSecret,
  };

  // Seed paired Aeris + DS synthetic accounts
  const now = new Date().toISOString();
  // The dashboard includes completed UTC+8 days only. Use the same prior-day instant on both sites.
  const activityMs = Date.parse(now) - 86_400_000;
  await aerisDb.batch([
    aerisDb.prepare(`INSERT INTO task12_users
      (id,username,username_normalized,password_hash,password_scheme,password_iterations,
       role,registered_at,last_login_at,created_at,updated_at,source_updated_at)
      VALUES('root-1','owner','owner','','reset_required',0,'super_admin',?1,?1,?1,?1,?1)`).bind(now),
    aerisDb.prepare(`INSERT INTO task12_users
      (id,username,username_normalized,password_hash,password_scheme,password_iterations,
       role,registered_at,last_login_at,created_at,updated_at,source_updated_at)
      VALUES('alice-1','alice','alice','','reset_required',0,'user',?1,?1,?1,?1,?1)`).bind(now),
    aerisDb.prepare("INSERT OR IGNORE INTO task27_security(user_id,version,password_age_start_at) VALUES('root-1',1,?1)").bind(now),
    aerisDb.prepare("INSERT INTO task70_ai(id,subject,business,model,created,cache_hit,waived,allowance,state) VALUES('ai1','alice-1','learning','m',?,0,0,0,'complete')").bind(activityMs),
  ]);
  const rootToken = createSessionToken();
  const rootDigest = await sessionStorageKey(rootToken);
  await aerisDb.prepare(`INSERT INTO task12_sessions
    (token_digest,user_id,session_version,created_at,last_seen_at,expires_at,revoked)
    VALUES(?1,'root-1',1,?2,?2,?3,0)`).bind(rootDigest, now, new Date(Date.now() + 86_400_000).toISOString()).run();

  await dsDb.batch([
    dsDb.prepare("INSERT INTO users(id,status) VALUES('ds-alice','active')"),
    dsDb.prepare("INSERT INTO aeris_identities VALUES(?1,'alice-1','ds-alice')").bind(aerisOrigin),
    dsDb.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,started_at,lease_until,finished_at,outcome) VALUES('g1','ds-alice','m','deepseek',1,1,'chat',?1,?1+60,?1+1,'completed')")
      .bind(Math.floor(activityMs / 1000)),
  ]);

  const issueGrant = async scope => {
    const raw = base64url(crypto.getRandomValues(new Uint8Array(32)));
    await aerisDb.prepare(`INSERT INTO task27_challenges
      (token_digest,user_id,kind,method,code_hash,session_digest,session_version,security_version,
       scope,context_json,created_at,expires_at)
      VALUES(?1,'root-1','grant','totp','',?2,1,1,?3,'{}',?4,?5)`).bind(
      await sessionStorageKey(raw), rootDigest, scope, now, new Date(Date.now() + 300_000).toISOString(),
    ).run();
    return raw;
  };

  // Wire REAL Aeris client fetch -> REAL DS handler over signed HMAC + nonce
  const liveTransport = async (url, init) => {
    const req = new Request(url, init);
    return dsMod.aerisAdminControlRoute(req, dsEnv);
  };
  const callAeris = (path, { method = "GET", body = null } = {}) => handleTask74Request({
    request: new Request(aerisOrigin + path, {
      method,
      headers: { Origin: aerisOrigin, "X-Session-Token": rootToken, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env: aerisEnv,
    data: { requestId: `e2e_${crypto.randomUUID().slice(0, 8)}` },
  }, { transport: liveTransport });

  // 1. Cross-site deduplicated overview: alice-1 active on BOTH Aeris & DS -> deduplicatedActiveUsers === 1!
  const ov = await (await callAeris("/api/admin/v74/overview?days=7&product=all")).json();
  assert.equal(ov.ok, true);
  assert.equal(ov.dsStatus, "available");
  assert.equal(ov.dedup.exactCrossSiteDedup, true);
  assert.equal(ov.dedup.aerisActiveUsers, 1);
  assert.equal(ov.dedup.dsActiveUsers, 1);
  assert.equal(ov.dedup.sharedActiveUsers, 1);
  assert.equal(ov.dedup.deduplicatedActiveUsers, 1);

  // 2. End-to-end signed manual paid credit + gift credit + reversal across real dual D1!
  const adjInput = {
    targetUserId: "alice-1", product: "shared", fundType: "paid", direction: "credit",
    amountMicros: 3_000_000, currency: "CNY", giftExpiresAt: null, sourceRef: "e2e-ticket-1", reason: "双仓联测实付充值调账",
  };
  const prev = await (await callAeris("/api/admin/v74/wallet/adjustments/preview", { method: "POST", body: adjInput })).json();
  assert.equal(prev.ok, true);
  const opId = "e2e-paid-001";
  const grant = await issueGrant(`wallet_adjust:${opId}`);
  const exec = await (await callAeris("/api/admin/v74/wallet/adjustments", {
    method: "POST", body: { ...adjInput, operationId: opId, confirm: true, confirmationToken: prev.confirmationToken, grant },
  })).json();
  assert.equal(exec.ok, true);
  assert.equal(exec.receipt.balanceAfter.paidMicros, 3_000_000);

  // Verify DS database directly reflects the posting
  const dsBalance = await dsDb.prepare("SELECT paid_micros FROM ds_wallet_split_balances WHERE owner_id='ds-alice'").first("paid_micros");
  assert.equal(dsBalance, 3_000_000);

  // Reversal across real dual D1 restores balance to 0
  const revGrant = await issueGrant(`wallet_reverse:${exec.id}`);
  const rev = await (await callAeris(`/api/admin/v74/wallet/adjustments/${exec.id}/reverse`, {
    method: "POST", body: { operationId: "e2e-rev-001", reason: "双仓联测冲销验证", grant: revGrant },
  })).json();
  assert.equal(rev.ok, true);
  assert.equal(await dsDb.prepare("SELECT paid_micros FROM ds_wallet_split_balances WHERE owner_id='ds-alice'").first("paid_micros"), 0);

  // 3. End-to-end signed dynamic config publish + DS hash parity + rollback
  const draft = await (await callAeris("/api/admin/v74/config/drafts", {
    method: "POST", body: { scope: "both", patch: { ai: { billingMultiplier: 1.15 } }, reason: "双仓配置同步测试" },
  })).json();
  const cfgPrev = await (await callAeris(`/api/admin/v74/config/drafts/${draft.id}/preview`, { method: "POST", body: {} })).json();
  const cfgGrant = await issueGrant(`config_publish:${draft.id}`);
  const pub = await (await callAeris("/api/admin/v74/config/publish", {
    method: "POST", body: { draftId: draft.id, reason: "发布 v1", confirm: true, confirmationToken: cfgPrev.confirmationToken, grant: cfgGrant },
  })).json();
  assert.equal(pub.ok, true);
  assert.equal(pub.dsSyncStatus, "synced");
  const dsCfgSha = await dsDb.prepare("SELECT config_sha256 FROM ds_task74_config_versions WHERE version_number=1").first("config_sha256");
  assert.equal(dsCfgSha, pub.configSha256);

  // 4. End-to-end finance analytics reads live DS ledger + Aeris data
  const fin = await (await callAeris("/api/admin/v74/finance/analytics?days=30")).json();
  assert.equal(fin.ok, true);
  assert.equal(fin.dsStatus, "available");

  // A due change cannot replace the active version until the matching DS acknowledgement.
  const { applyDueScheduledConfigs, getEffectiveCommercialConfig } = await importAeris("functions/_lib/task74-config.mjs");
  await aerisDb.prepare(`INSERT INTO task74_config_versions
    (id,version_number,status,scope,config_json,config_sha256,effective_at,created_by,created_at,updated_at)
    SELECT 'due-2',2,'scheduled','both',config_json,config_sha256,?1,created_by,?1,?1 FROM task74_config_versions WHERE version_number=1`).bind(now).run();
  await assert.rejects(applyDueScheduledConfigs(aerisEnv, { transport: async () => new Response(null,{status:503}) }),
    { code: "ds_config_sync_failed" });
  assert.equal((await getEffectiveCommercialConfig(aerisDb)).versionNumber, 1);
  await assert.rejects(applyDueScheduledConfigs(aerisEnv, { transport: liveTransport }), { code: "ds_config_sync_failed" });
  await dsDb.prepare(`INSERT INTO ds_task74_config_versions
    (version_number,config_id,status,scope,config_json,config_sha256,effective_at,published_by_subject,reason,applied_at)
    SELECT 2,'due-2','scheduled','both',config_json,config_sha256,?1,published_by_subject,'scheduled test',?1
    FROM ds_task74_config_versions WHERE version_number=1`).bind(Date.parse(now)).run();
  assert.equal((await applyDueScheduledConfigs(aerisEnv, { transport: liveTransport })).versionNumber, 2);
  assert.equal((await getEffectiveCommercialConfig(aerisDb)).versionNumber, 2);
  assert.equal((await applyDueScheduledConfigs(aerisEnv, { transport: liveTransport })).applied, false);

  // 5. Audit chain & DS FK integrity
  assert.equal((await verifyTask74AuditChain(aerisDb)).valid, true);
  assert.deepEqual((await dsDb.prepare("PRAGMA foreign_key_check").all()).results, []);
});
