import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "../db/task27/schema.mjs";
import { randomToken, sha256 } from "./harness.mjs";

const origin = "http://127.0.0.1:19031";
const issuer = "http://127.0.0.1:19032";
const client = "ds-privacy-isolated";
const secret = randomToken();
const erasurePath = "/api/internal/aeris-account-erasure/v1";
const walletStatusPath = "/api/internal/aeris-account-erasure/wallet-status/v1";
const walletPreparePath = "/api/internal/aeris-account-erasure/wallet-prepare/v1";
const consent = "2026-11-23-v2";
const epoch = () => Math.floor(Date.now() / 1000);

async function environment(t) {
  const { outputFiles } = await build({ stdin: { loader: "ts", resolveDir: process.cwd(), contents: [
    'import { onRequest } from "./functions/api/[[path]].ts";',
    "export default { fetch(request,env,ctx) { return onRequest({request,env,waitUntil:ctx.waitUntil.bind(ctx)}); } };",
  ].join("\n") }, platform: "neutral", mainFields: ["module", "main"], format: "esm", bundle: true, write: false });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: outputFiles[0].text, compatibilityDate: "2026-11-18",
    d1Databases: ["DB"], r2Buckets: ["DS_CHAT_FILE_STAGING", "DS_HISTORY_IMPORT_BUCKET", "DS_HISTORY_IMPORT_ORIGINAL_BUCKET"],
    bindings: { DS_ENV: "local", DS_AERIS_SSO_ENABLED: "true", DS_AUTH_ORIGIN: origin, AERIS_ISSUER: issuer,
      AERIS_CLIENT_ID: client, AERIS_CLIENT_SECRET: randomToken(), DS_ACCOUNT_ERASURE_SECRET: secret },
    outboundService: () => new Response(null, { status: 503 }),
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyFixtureMigrations(db);
  return { mf, db };
}

const eventFor = clock => ({ id: randomBytes(16).toString("hex"), issuer, subject: "aeris-primary", deletedAt: clock });
function deliver(mf, event, { time = String(epoch()), wire = JSON.stringify(event), proof, path = erasurePath, purpose = "ds-account-erasure-v1" } = {}) {
  const signature = proof ?? createHmac("sha256", secret).update([purpose, issuer, origin, client, time, wire].join("\n"))
    .digest("base64url");
  return mf.dispatchFetch(origin + path, { method: "POST", body: wire, headers: {
    "Content-Type": "application/json", "X-DS-Client": client, "X-DS-Time": time, "X-DS-Proof": signature,
  } });
}

async function seed(db, subject) {
  const id = randomUUID();
  const convo = randomUUID();
  const token = randomToken();
  const digest = sha256(token);
  const setting = JSON.stringify({ name: "Synthetic role" });
  const role = randomUUID();
  const file = randomUUID();
  const mail = subject + "@example.test";
  const pos = epoch();
  const message = randomUUID();
  const job = randomUUID();
  const sql = (statement, ...values) => db.prepare(statement).bind(...values);
  await db.batch([
    sql("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,'active',?,?)", id, mail, new Date().toISOString()),
    sql("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)", issuer, subject, id),
    sql("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)",
      digest, id, issuer, subject, randomToken(), pos, pos + 3600),
    sql("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)",
      mail, randomToken(), id, id),
    sql("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,'synthetic')", id),
    sql("INSERT INTO ds_voice_production_consents VALUES(?,?,?,NULL,1)", id, consent, pos),
    sql("INSERT INTO conversations(id,user_id,role_key,title) VALUES(?,?,'general',?)", convo, id, subject + "-private"),
    sql("INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)", convo, convo),
    sql("UPDATE conversations SET active_branch_id=? WHERE id=?", convo, convo),
    sql("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user',?)", message, convo, subject + "-body"),
    sql("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)", convo, convo, message),
    sql("INSERT INTO ds_roles(id,user_id,settings_json,settings_digest,search_text,request_id,request_digest) VALUES(?,?,?,?,?,?,?)", role, id, setting, randomToken(), subject, randomUUID(), randomToken()),
    sql("INSERT INTO ds_library_files VALUES(?,?,?,4,'ready',?,?,?)", file, id, subject + "-file", pos, pos, pos + 100),
    sql("INSERT INTO ds_library_chunks(file_id,part,hash,object_key,stored) VALUES(?,0,?,?,1)", file, randomToken(), "private/" + file),
    sql("INSERT INTO ds_history_import_jobs(id,user_id,name,size,storage,format,phase,expires_at,retain_until) VALUES(?,?,?,10,'r2','zip','uploading',?,?)",
      job, id, subject + ".zip", pos + 3600, pos + 7200),
    sql("INSERT INTO ds_history_import_chunks(job_id,part,hash,object_key) VALUES(?,0,?,?)", job, sha256(job), "import/" + job),
  ]);
  return { id, convo, file, job, role, token, digest };
}

test("signed erasure closes access before retry, purges the actual file and import stores, leaves another owner and the ledger untouched", async t => {
  const { mf, db } = await environment(t);
  const a = await seed(db, "aeris-primary");
  const b = await seed(db, "aeris-unrelated");
  const files = await mf.getR2Bucket("DS_CHAT_FILE_STAGING");
  const imports = await mf.getR2Bucket("DS_HISTORY_IMPORT_BUCKET");
  for (const account of [a, b]) {
    await files.put("private/" + account.file, "file");
    await imports.put("import/" + account.job, "archive");
  }
  const before = await db.prepare("SELECT id,status,verified_email FROM users ORDER BY id").all();
  const event = eventFor(new Date().toISOString());
  assert.equal((await deliver(mf, event, { time: String(epoch() - 301) })).status, 401);
  assert.equal((await deliver(mf, event, { proof: randomToken() })).status, 401);
  assert.equal((await deliver(mf, { ...event, issuer: "https://invalid.example.test" })).status, 401);
  assert.deepEqual((await db.prepare("SELECT id,status,verified_email FROM users ORDER BY id").all()).results, before.results);

  const preview = randomToken();
  await db.prepare(`INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,
    source_keys,proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,created_at,changed_at,expires_at)
    SELECT ?1,s.user_id,s.token_digest,s.grant_id,s.issuer,s.subject,'["fixture"]','["fixture"]','current','current',?2,
    'ds_merge_preview_v1',0,unixepoch(),unixepoch(),unixepoch()+300 FROM ds_sessions s WHERE s.user_id=?3 LIMIT 1`)
    .bind(preview, randomToken(), a.id).run();
  const run = randomUUID();
  await db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,
    purpose,started_at,lease_until) VALUES(?,?,'fixture','deepseek',1,1,'chat',?,?)`).bind(run, a.id, epoch() - 120, epoch() + 60).run();
  const providerFile = randomUUID();
  await db.prepare(`INSERT INTO chat_history_files(id,conversation_id,user_id,model_id,credential_revision,content_hash,
    name,kind,format,bytes,purpose,state,provider_id,created_at,dispatched_at,expires_at,expiry_unverified)
    VALUES(?,?,?,'fixture',1,?,'supplier-fixture.pdf','document','pdf',4,'user_data','delete_pending',
      'provider-fixture-id',unixepoch()-120,unixepoch()-120,unixepoch()+3600,1)`)
    .bind(providerFile, a.convo, a.id, randomToken()).run();
  const finance = "retained-" + event.id;
  await db.prepare(`INSERT INTO ds_wallet_orders(id,user_id,provider,amount_micros,operation_key,created_at)
    VALUES(?,?,'alipay',1000000,?,?)`).bind(finance, a.id, finance, Date.now()).run();
  assert.equal((await deliver(mf, event)).status, 503);
  assert.equal(await db.prepare("SELECT status FROM users WHERE id=?").bind(a.id).first("status"), "suspended");
  assert.equal(await db.prepare("SELECT 1 FROM ds_sessions WHERE user_id=?").bind(a.id).first(), null);
  assert.equal(await db.prepare("SELECT state FROM ds_merge_preview_plans WHERE id=?").bind(preview).first("state"), "NEEDS_REAUTHENTICATION");
  assert.ok(await db.prepare("SELECT stop_requested_at FROM ds_generation_events WHERE id=?").bind(run).first("stop_requested_at"));
  assert.equal((await deliver(mf, { ...event, subject: "aeris-unrelated" })).status, 409);
  await assert.rejects(db.prepare("UPDATE users SET status='active' WHERE id=?").bind(a.id).run(), /DS_ACCOUNT_ERASED/u);

  await db.prepare("UPDATE ds_generation_events SET lease_until=unixepoch()-1 WHERE id=?").bind(run).run();
  assert.equal((await deliver(mf, event)).status, 503);
  assert.equal(await files.head("private/" + a.file), null);
  assert.equal(await imports.head("import/" + a.job), null);
  assert.equal(await db.prepare("SELECT title FROM conversations WHERE id=?").bind(a.convo).first("title"), "已注销");
  assert.equal(await db.prepare("SELECT 1 FROM chat_messages WHERE conversation_id=?").bind(a.convo).first(), null);
  assert.equal(await db.prepare("SELECT provider_id FROM chat_history_files WHERE id=?").bind(providerFile).first("provider_id"), "provider-fixture-id");
  await db.prepare("UPDATE chat_history_files SET state='deleted',provider_id=NULL WHERE id=?").bind(providerFile).run();
  const result = await deliver(mf, event);
  assert.equal(result.status, 200, await result.clone().text());
  assert.deepEqual(await result.json(), { status: "complete" });
  assert.equal((await deliver(mf, event)).status, 200);
  assert.equal(await db.prepare("SELECT 1 FROM conversations WHERE id=?").bind(a.convo).first(), null);
  assert.equal(await db.prepare("SELECT 1 FROM ds_role_versions WHERE role_id=?").bind(a.role).first(), null);
  assert.equal(await files.head("private/" + a.file), null);
  assert.equal(await imports.head("import/" + a.job), null);
  assert.ok(await files.head("private/" + b.file));
  assert.ok(await imports.head("import/" + b.job));
  assert.ok(await db.prepare("SELECT 1 FROM ds_wallet_orders WHERE id=?").bind(finance).first());
  assert.ok(await db.prepare("SELECT 1 FROM ds_sessions WHERE user_id=?").bind(b.id).first());
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);

  const absent = { ...eventFor(new Date().toISOString()), subject: "aeris-no-ds-account" };
  assert.equal((await deliver(mf, absent)).status, 200);
  await assert.rejects(db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)")
    .bind(issuer, absent.subject, b.id).run(), /DS_ACCOUNT_ERASED/u);
});

test("wallet status is backchannel-only and permanent erasure releases only unstarted money reservations", async t => {
  const { mf, db } = await environment(t);
  const owner = await seed(db, "aeris-primary");
  const peer = await seed(db, "aeris-unrelated");
  const wallet = { path: walletStatusPath, purpose: "ds-account-erasure-wallet-v1" };
  const lookup = (subject, options = wallet) => deliver(mf, { issuer, subject }, options);
  assert.equal((await lookup("aeris-primary", { ...wallet, purpose: "ds-account-erasure-v1" })).status, 401);
  const zero = await (await lookup("aeris-primary")).json();
  const unlinked = await (await lookup("aeris-nonmember")).json();
  assert.equal(zero.requiresAcknowledgement, false);
  assert.equal(unlinked.requiresAcknowledgement, false);
  assert.match(zero.walletRevision, /^[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(zero.walletRevision, unlinked.walletRevision);

  const now = Date.now();
  const evidenceDigest = value => createHash("sha256").update(value).digest("hex");
  const hold = (id, userId) => db.prepare(`INSERT INTO ds_wallet_holds
    (id,user_id,activity,usage_event_id,operation_key,quote_digest,quote_json,maximum_micros,created_at,expires_at)
    VALUES(?,?,'chat',?,?,?,'{}',10000,?,?)`).bind(id,userId,id,id,evidenceDigest(id),now,now + 120000);
  await db.batch([owner, peer].flatMap(account => [
    db.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
      evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros)
      VALUES(?,?,'adjustment','wallet_adjustments','prepaid_liability',50000,?,?,?,?,?,'synthetic historical adjustment',0)`)
      .bind("adjustment:"+account.id,account.id,evidenceDigest(account.id),now,account.id,account.id,peer.id),
    db.prepare("INSERT INTO ds_wallet_spending_consent(user_id,revision,budget_micros,enabled,automatic,changed_at) VALUES(?,3,50000,1,1,?)").bind(account.id,now),
  ]));
  await db.batch([
    hold("owner-held", owner.id), hold("owner-dispatched", owner.id), hold("peer-held", peer.id),
    db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=? WHERE id='owner-dispatched'").bind(now),
  ]);
  const report = randomUUID();
  await db.prepare("INSERT INTO ds_abuse_reports(id,reporter_user_id,request_id,description) VALUES(?,?,?,'synthetic issue')")
    .bind(report,owner.id,randomUUID()).run();
  const funded = await (await lookup("aeris-primary")).json();
  assert.equal(funded.requiresAcknowledgement, true);
  assert.notEqual(funded.walletRevision, zero.walletRevision);
  const event = eventFor(new Date().toISOString());
  assert.equal((await deliver(mf,event)).status,200);
  assert.equal((await deliver(mf,event)).status,200);
  assert.deepEqual((await db.prepare("SELECT enabled,automatic,revision FROM ds_wallet_spending_consent WHERE user_id=?")
    .bind(owner.id).first()), { enabled: 0, automatic: 0, revision: 4 });
  assert.equal(await db.prepare("SELECT revision FROM ds_wallet_spending_consent WHERE user_id=?").bind(peer.id).first("revision"),3);
  assert.deepEqual((await db.prepare("SELECT id,state,release_proof FROM ds_wallet_holds ORDER BY id").all()).results, [
    { id: "owner-dispatched", state: "dispatched", release_proof: null },
    { id: "owner-held", state: "released", release_proof: "not_dispatched" },
    { id: "peer-held", state: "held", release_proof: null },
  ]);
  assert.equal(await db.prepare("SELECT balance_micros FROM ds_wallet_balances WHERE owner_id=?").bind(owner.id).first("balance_micros"),50000);
  assert.deepEqual(await db.prepare("SELECT reporter_user_id,description FROM ds_abuse_reports WHERE id=?").bind(report).first(),
    { reporter_user_id: null, description: "synthetic issue" });
});

test("signed wallet preparation rejects changed balances and fences only the active erasure window", async t => {
  const { mf, db } = await environment(t);
  const subject = "aeris-primary";
  const owner = await seed(db, subject);
  const peer = await seed(db, "aeris-unrelated");
  await db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile,billing_adjust) VALUES(?,'admin',1,1)").bind(peer.id).run();
  const { outputFiles } = await build({ stdin: { loader: "ts", resolveDir: process.cwd(), contents: [
    'export * from "./server/ds-wallet/orders"; export * from "./server/ds-wallet/store";',
    'export * from "./server/ds-wallet/ledger";',
  ].join("\n") }, platform: "neutral", bundle: true, format: "esm", write: false });
  const service = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const payer = { userId: owner.id, tokenDigest: owner.digest };
  const reviewer = { userId: peer.id, tokenDigest: peer.digest };
  const lookup = async (name = subject) => {
    const response = await deliver(mf, { issuer, subject: name }, { path: walletStatusPath, purpose: "ds-account-erasure-wallet-v1" });
    assert.equal(response.status, 200);
    return response.json();
  };
  const request = (walletRevision, acknowledged, name = subject, intentId = randomBytes(16).toString("hex")) =>
    ({ issuer, subject: name, intentId, walletRevision, acknowledged });
  async function prepare(input, status, error) {
    const response = await deliver(mf, input, { path: walletPreparePath, purpose: "ds-account-erasure-wallet-prepare-v1" });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    if (error) assert.deepEqual(result, { error });
    return result;
  }
  const proof = value => createHash("sha256").update(value).digest("hex");
  const zero = await lookup();
  assert.deepEqual(Object.keys(zero).sort(), ["requiresAcknowledgement", "walletRevision"]);
  assert.equal(zero.requiresAcknowledgement, false);

  const amount = { currency: "CNY", minorUnits: 88800 };
  const order = await service.createWalletOrder(db, payer, { provider: "alipay", amount, idempotencyKey: "erasure-recharge" },
    "fixed_888_recharge_bonus", "ordinary_only");
  assert.ok(order);
  const transactionReference = "synthetic-completed-recharge";
  const confirm = () => service.reviewWalletOrder(db, reviewer, { orderId: order.id, status: "confirmed", transactionReference },
    async provider => ({ source: "receiving_account_statement", direction: "credit", state: "settled", provider,
      transactionReference, matchedOrderId: order.id, receivingAccountDigest: proof("receiving-account"),
      verificationDigest: proof("receiving-evidence"), receivedAmount: amount, receivedAt: new Date().toISOString() }));

  const first = request(zero.walletRevision, false);
  const ticket = await prepare(first, 200);
  assert.deepEqual(Object.keys(ticket).sort(), ["expiresAt", "intentId"]);
  assert.equal(ticket.intentId, first.intentId);
  assert.ok(ticket.expiresAt > epoch() && ticket.expiresAt <= epoch() + 30);
  assert.deepEqual(await prepare(first, 200), ticket);
  await prepare(request(zero.walletRevision, false), 409, "WALLET_PREPARATION_CONFLICT");
  await prepare(request(zero.walletRevision, false, "aeris-unrelated"), 409, "WALLET_CHANGED");
  await assert.rejects(confirm, /DS_WALLET_ERASURE_PREPARED/u);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_funding_receipts WHERE order_id=?").bind(order.id).first("n"), 0);
  assert.equal(await service.createWalletOrder(db, payer, { provider: "alipay", amount, idempotencyKey: "blocked-order" },
    undefined, "ordinary_only"), null);
  await db.prepare("UPDATE ds_wallet_erasure_preparations SET expires_at=unixepoch()-1 WHERE id=?").bind(first.intentId).run();
  await prepare(first, 409, "WALLET_PREPARATION_EXPIRED");

  assert.equal((await confirm()).status, "confirmed");
  const paid = await lookup();
  assert.equal(paid.requiresAcknowledgement, true);
  await prepare(request(zero.walletRevision, false), 409, "WALLET_CHANGED");
  await prepare(request(paid.walletRevision, false), 409, "WALLET_ACK_REQUIRED");
  const gift = name => service.postWalletCorrection(db, reviewer, { ownerId: owner.id, operationKey: name, businessRef: name,
    evidenceDigest: proof(name), reason: "isolated gift", kind: "gift", direction: "credit", amountMicros: "10000" });
  assert.equal((await gift("gift-before")).status, "posted");
  await prepare(request(paid.walletRevision, true), 409, "WALLET_CHANGED");

  const now = Date.now();
  const cash = { currency: { code: "CNY", minorUnitExponent: 2 }, minorUnits: { numerator: "1", denominator: "1" } };
  function hold(id) {
    return db.prepare(`INSERT INTO ds_wallet_holds
      (id,user_id,activity,usage_event_id,operation_key,quote_digest,quote_json,maximum_micros,created_at,expires_at)
      VALUES(?,?,'chat',?,?,?,?,10000,?,?)`)
      .bind(id, owner.id, id, id, proof(id), JSON.stringify({ maximum: cash }), now, now + 120000);
  }
  await db.batch([hold("erasure-held"), hold("erasure-in-flight"), db.prepare(
    "UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=? WHERE id='erasure-in-flight'").bind(now)]);
  const fresh = await lookup();
  const finalRequest = request(fresh.walletRevision, true);
  await prepare(finalRequest, 200);
  await assert.rejects(gift("gift-during"), /DS_WALLET_ERASURE_PREPARED/u);
  await assert.rejects(hold("erasure-new-hold").run(), /DS_WALLET_ERASURE_PREPARED/u);
  await assert.rejects(db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=? WHERE id='erasure-held'")
    .bind(now).run(), /DS_WALLET_ERASURE_PREPARED/u);
  const settle = { accountId: owner.id, activity: "chat", usageEventId: "erasure-in-flight", reservationId: "erasure-in-flight",
    actual: cash, evidenceDigest: proof("real terminal receipt") };
  assert.equal(await service.settleFundedUsage(db, settle), null);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_erasure_closeouts").first("n"), 1);
  const event = eventFor(new Date().toISOString());
  assert.equal((await deliver(mf, event)).status, 200);
  assert.equal((await deliver(mf, event)).status, 200);
  assert.ok(await db.prepare("SELECT sealed_at FROM ds_wallet_erasure_preparations WHERE id=?").bind(finalRequest.intentId).first("sealed_at"));
  assert.deepEqual(await service.settleFundedUsage(db, settle), { id: "usage:erasure-in-flight", chargedMicros: "10000" });
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_erasure_closeouts").first("n"), 0);
  assert.equal(await db.prepare("SELECT state FROM ds_wallet_holds WHERE id='erasure-held'").first("state"), "released");
  const balance = await db.prepare("SELECT paid_micros,gift_micros FROM ds_wallet_split_balances WHERE owner_id=?").bind(owner.id).first();
  assert.deepEqual(balance, { paid_micros: 887990000, gift_micros: 112010000 });

  const absent = "aeris-no-link-at-prepare";
  const unlinked = await lookup(absent);
  await prepare(request(unlinked.walletRevision, false, absent), 200);
  await assert.rejects(db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)")
    .bind(issuer, absent, peer.id).run(), /DS_WALLET_ERASURE_PREPARED/u);
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results, []);
});
