import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { ownershipFixture } from "./ds-ownership-fixture.mjs";
import { randomToken } from "./harness.mjs";
import { executionStatementVersion, financePurpose, walletMergePurpose } from "../../server/contracts/ds-account-merge.ts";
import { applyFixtureMigrations, usageBaseline } from "../db/task27/schema.mjs";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const previewPath = "/api/ds-merge-preview/";
const mergePath = "/api/ds-account-merge/";
const stamp = "2025-08-09T12:00:00.000Z";
const exactAmount = "9007199254741001";
const archivedWeb = {
  complete: true, calls: [{ id: "read1", tool: "read", action: "read_link", state: "completed", error: null }],
  sources: [{ url: "https://example.test/merge-history", title: "Synthetic source", range: { start: 0, end: 2 }, publishedAt: null }],
  usage: { search: 0, fetch: 1, imageSearch: 0 }, anomalies: [],
};
const archivedFile = {
  id: "source-file", name: "历史附件.pdf", kind: "document", format: "pdf", bytes: 246,
  status: "deleted", expiresAt: null, billingStatus: "parse_usage_unconfirmed",
};
const privateProviderId = "file-api-archive-private-fixture";
const privateContentHash = "H".repeat(43);
const roleIds = {
  actor: "6d25fc17-e355-4f41-b35e-27b381674cd7",
  kept: "4fcfdabb-1d31-4c13-add3-77697134aea5",
  source: "aeab57d2-9cde-47f9-a24e-c2dd9b33a243",
};
const roleSettings = (name, version) => JSON.stringify({
  name: "同名角色", description: "", personality: name + " settings v" + version,
  background: "", languageStyle: "", behavior: "", greeting: "",
});

function success(result) {
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.headers.get("cache-control"), "no-store");
  return result.data;
}

async function testParticipant(fixture, sandbox, label, options = {}) {
  const account = await fixture.makeParticipant("t09-" + label, {
    email: "merge-task09@example.test", aerisEmail: label + "-security@example.test", ...options,
  });
  await fixture.appDb(db => db.prepare("INSERT INTO ds_account_merge_test_accounts VALUES(?,?)").bind(account.userId, sandbox).run());
  await fixture.provider.query("INSERT INTO aeris_ds_merge_test_accounts VALUES(?,?)", account.subject, sandbox).run();
  return account;
}

export const transactionInputs = [
  ["kept", "t09-tx-kept", "expense", exactAmount, "USD", 2, 1730000000000, "shared", "", "expense"],
  ["source", "t09-tx-duplicate", "expense", exactAmount, "USD", 2, 1730000000000, "shared", "", "expense"],
  ["actor", "t09-tx-refund", "refund", "999", "USD", 2, 1730000100000, "partial-refund", "shared", "refund"],
  ["actor", "t09-tx-jpy", "expense", "4003", "JPY", 0, 1730000400000, "", "", ""],
  ["actor", "t09-tx-weak", "expense", "435", "CNY", 2, 1730000500000, "", "", ""],
  ["source", "t09-tx-other", "expense", "435", "CNY", 2, 1730000500000, "", "", ""],
  ["source", "t09-tx-transfer", "income", "5009", "CNY", 2, 1730000700000, "transfer", "", "transfer"],
];

async function seed(fixture, accounts) {
  const sql = fixture.provider.query;
  for (const [name, account] of Object.entries(accounts)) {
    await fixture.appDb(async db => {
      const conversation = "t09-conv-" + name;
      await db.batch([
        db.prepare("INSERT INTO ds_roles(id,user_id,settings_json,settings_digest,search_text,request_id,request_digest)" +
          " VALUES(?,?,?,?,?,?,?)").bind(roleIds[name], account.userId, roleSettings(name, 1), "H".repeat(43), "同名角色",
          randomUUID(), "R".repeat(43)),
        db.prepare("INSERT INTO ds_default_roles(user_id,role_ref) VALUES(?,?)").bind(account.userId, roleIds[name]),
        db.prepare("INSERT INTO conversations(id,user_id,role_key,title,role_ref) VALUES(?,?,'general',?,?)")
          .bind(conversation, account.userId, "Task09 " + name, roleIds[name]),
        ...["first", "second"].map(suffix => db.prepare(
          "INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user','same message must be preserved')",
        ).bind("t09-" + name + "-" + suffix, conversation)),
        ...[["profile", null, null], ["role", "general", null], ["conversation", null, conversation]].map(([scope, role, linked]) =>
          db.prepare("INSERT INTO memory_entries(id,user_id,scope,role_key,conversation_id,content) VALUES(?,?,?,?,?,?)")
            .bind("t09-" + name + "-" + scope, account.userId, scope, role, linked, name + " " + scope)),
      ]);
    });
  }
  await fixture.appDb(db => db.batch([
    db.prepare(`INSERT INTO chat_history_branches(id,conversation_id,parent_branch_id,fork_message_id)
      VALUES('source-root','t09-conv-source',NULL,NULL),
        ('source-fork','t09-conv-source','source-root','t09-source-second')`),
    db.prepare(`INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position)
      SELECT b.id,b.conversation_id,m.id,iif(m.id='t09-source-first',1,2)
      FROM chat_history_branches b JOIN chat_messages m ON m.conversation_id=b.conversation_id`),
    db.prepare(`INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,retry_of,request_hash,
      model_json,persona,thinking_json,state,answer,thinking,created_at,updated_at,role_ref,role_version)
      VALUES ('source-first-attempt','t09-conv-source','source-root','t09-source-second',NULL,'idempotency-original',
        '{"id":"model-1","name":"Original model"}','general','{"choice":"off","version":"v1"}','done','原始答复','',?,?,?,1)`)
      .bind(stamp, stamp, roleIds.source),
    db.prepare("UPDATE ds_roles SET revision=2,version=2,settings_json=?,settings_digest=?,updated_at=? WHERE id=?")
      .bind(roleSettings("source", 2), "I".repeat(43), stamp, roleIds.source),
    db.prepare(`INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,retry_of,request_hash,
      model_json,persona,thinking_json,state,answer,thinking,created_at,updated_at,role_ref,role_version)
      VALUES ('source-retry-attempt','t09-conv-source','source-fork','t09-source-second','source-first-attempt','idempotency-retry',
        '{"id":"model-2","name":"Retry model"}','writing','{"choice":"low","version":"v2"}','length','重试答复','供应商公开内容',?,?,?,2)`)
      .bind(stamp, stamp, roleIds.source),
    db.prepare(`INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position)
      VALUES ('source-root','t09-source-second','source-first-attempt',1),
        ('source-fork','t09-source-second','source-first-attempt',1),
        ('source-fork','t09-source-second','source-retry-attempt',2)`),
    db.prepare("INSERT INTO chat_history_web_evidence VALUES('source-retry-attempt','read',1,?)")
      .bind(JSON.stringify(archivedWeb)),
    db.prepare(`INSERT INTO chat_history_web_replay VALUES('source-retry-attempt','t09-conv-source',?,'synthetic-model',
      'deepseek-flash',1,zeroblob(48),zeroblob(12),unixepoch()+86400)`).bind(accounts.source.userId),
    db.prepare("UPDATE chat_history_attempts SET state='pending' WHERE id='source-retry-attempt'"),
    db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,
      started_at,lease_until,external_model_id)
      VALUES('source-retry-attempt',?,'synthetic-model','deepseek',1,1,'chat',unixepoch(),unixepoch()+120,'deepseek-flash')`)
      .bind(accounts.source.userId),
    db.prepare(`INSERT INTO chat_history_files(id,conversation_id,user_id,model_id,credential_revision,content_hash,
      name,kind,format,bytes,purpose,state,billing_status,provider_id,created_at,dispatched_at,expires_at)
      VALUES(?,'t09-conv-source',?,'synthetic-model',1,?,?,?,?,?,'text_recognition','ready','parse_usage_unconfirmed',
        ?,unixepoch(),unixepoch(),unixepoch()+3600)`)
      .bind(archivedFile.id, accounts.source.userId, privateContentHash, archivedFile.name, archivedFile.kind,
        archivedFile.format, archivedFile.bytes, privateProviderId),
    db.prepare("INSERT INTO chat_history_attempt_files VALUES('source-retry-attempt','source-file',1)"),
    db.prepare("UPDATE chat_history_files SET state='deleted' WHERE id='source-file'"),
    db.prepare("UPDATE chat_history_attempts SET state='length' WHERE id='source-retry-attempt'"),
    db.prepare(`UPDATE conversations SET active_branch_id='source-fork',revision=4,pinned=1
      WHERE id='t09-conv-source'`),
  ]));
  for (const [name,id,direction,amount,currency,exponent,occurred,reference,parent,kind] of transactionInputs) {
    const owner = accounts[name].subject;
    await sql(`INSERT INTO task16_finance_transactions(id,user_id,direction,amount_minor,currency,amount_exponent,
      occurred_at_ms,source_kind,created_at,updated_at) VALUES(?,?,?,CAST(? AS INTEGER),?,?,?,'manual',?,?)`,
    id,owner,direction,amount,currency,exponent,occurred,stamp,stamp).run();
    if (reference) {
      await sql(`INSERT INTO aeris_ds_merge_finance_facts VALUES(?,1,?,'qa-payment','qa-provider-scope',?,?,?,
        CAST(? AS INTEGER),?,?,?)`,id,owner,reference,parent,kind,amount,currency,exponent,"a".repeat(64)).run();
      const raw = id + "-raw";
      await sql(`INSERT INTO task16_finance_raw_events(id,user_id,device_id,source_type,source_event_id,source_provider,
        provider_reference,direction,currency,occurred_at_ms,captured_at_ms,text_fingerprint_sha256,classification,created_at)
        VALUES(?,?,'task09-device','notification',?,'qa-payment',?,?,?,?,? ,?,'accepted',?)`,
      raw,owner,raw,reference,direction,currency,occurred,occurred,"b".repeat(64),stamp).run();
      await sql(`INSERT INTO task16_finance_transaction_events(transaction_id,raw_event_id,linked_by,created_at,updated_at)
        VALUES(?,?,'automatic',?,?)`,id,raw,stamp,stamp).run();
    }
  }
  const future = "2032-09-01T00:00:00.000Z";
  for (const [name,id,plan,expires,life,source] of [
    ["kept","t09-m-member","tools_monthly",future,0,"payment"],
    ["actor","t09-life","dual_language_lifetime","",1,"payment"],
    ["source","t09-gift","tools_monthly","2030-09-01T00:00:00.000Z",0,"gift"],
    ["source","t09-expired","all_access_monthly","2025-09-01T00:00:00.000Z",0,"admin"],
  ]) {
    await sql(`INSERT INTO task13_user_memberships(id,user_id,plan_code,starts_at,expires_at,is_lifetime,source,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`,id,accounts[name].subject,plan,stamp,expires,life,source,stamp,stamp).run();
  }
}

async function originalState(fixture) {
  const ds = await fixture.appDb(async db => (await db.batch([
    "SELECT * FROM aeris_identities ORDER BY subject",
    "SELECT * FROM conversations ORDER BY id",
    "SELECT * FROM chat_messages ORDER BY id",
    "SELECT * FROM chat_history_branches ORDER BY id",
    "SELECT * FROM chat_history_branch_messages ORDER BY branch_id,position",
    "SELECT * FROM chat_history_attempts ORDER BY id",
    "SELECT * FROM chat_history_branch_attempts ORDER BY branch_id,message_id,position",
    "SELECT * FROM chat_history_web_evidence ORDER BY attempt_id",
    "SELECT * FROM chat_history_files ORDER BY id",
    "SELECT * FROM chat_history_attempt_files ORDER BY attempt_id,position",
    "SELECT * FROM memory_entries ORDER BY id",
    "SELECT * FROM ds_roles ORDER BY id",
    "SELECT * FROM ds_role_versions ORDER BY role_id,version",
    "SELECT * FROM ds_default_roles ORDER BY user_id",
    "SELECT * FROM ds_role_invalidations ORDER BY id",
    "PRAGMA foreign_key_check",
  ].map(sql => db.prepare(sql)))).map(result => result.results));
  const aero = await Promise.all([
    "SELECT id,user_id,status,CAST(amount_minor AS TEXT) AS amount,currency,amount_exponent,revision FROM task16_finance_transactions ORDER BY id",
    "SELECT * FROM task16_finance_raw_events ORDER BY id",
    "SELECT * FROM task16_finance_transaction_events ORDER BY transaction_id",
    "SELECT * FROM task13_user_memberships ORDER BY id",
    "PRAGMA foreign_key_check",
  ].map(sql => fixture.provider.query(sql).all().then(result => result.results)));
  return { ds, aero };
}

const profileFixtures = [
  ["kept", "Task18 preference: prefers blue", "preference", 0],
  ["actor", "Task18 preference: prefers blue", "preference", 0],
  ["source", "Task18 preference: prefers white", "preference", 0],
  ["source", "Task18 private health example", "health", 1],
];

async function seedTask18Profiles(fixture, accounts) {
  await fixture.appDb(db => db.batch(profileFixtures.map(([name, content, category, sensitive]) =>
    db.prepare(`INSERT INTO ds_profile_memories(id,user_id,content,content_fingerprint,category,source_type,
      source_conversation_id,source_message_id,confidence,user_confirmed,authorized,sensitive,visibility,revision)
      VALUES(?,?,?,?,?,'explicit',?,?,'user_stated',1,1,?,'shared',1)`)
      .bind(randomUUID(),accounts[name].userId,content,createHash("sha256").update(content).digest("hex"),category,
        "t09-conv-" + name,"t09-" + name + "-first",sensitive))));
}

async function readTask18Profiles(fixture) {
  return fixture.appDb(async db => (await db.prepare(`SELECT id,user_id,content,content_fingerprint,
    source_conversation_id,source_message_id,authorized,visibility,revision FROM ds_profile_memories ORDER BY id`).all()).results);
}

async function initialize(fixture, actor, source, keep = source, config = actor, sources = [source]) {
  for (const target of sources) {
    const response = success(await fixture.ownership(actor, "start", { username: target.username, secret: target.password }));
    assert.ok(response.proofs.some(row => row.label === target.username && row.state === "verified"));
  }
  const status = success(await fixture.call(previewPath + "status", actor));
  const lookup = who => status.candidates.find(row => row.username === who.username)?.key;
  const request = async (op, payload) => fixture.call(previewPath + op, actor, payload, { "X-DS-Merge-Context": status.context });
  const created = success(await request("create", {
    sourceAccountKeys: sources.map(lookup), keepAccountKey: lookup(keep), configAccountKey: lookup(config),
  })).plan;
  const version = { id: created.id, snapshotVersion: created.snapshotVersion };
  const ack = success(await request("acknowledge", { ...version, statementVersion: created.statementVersion, accepted: true }));
  assert.equal(ack.plan.state, "ACKNOWLEDGED");
  return { created, confirm: () => request("confirm", { ...version, confirmed: true }) };
}

function mergeApi(fixture) {
  return async (actor, op = "status", body) => {
    const result = await fixture.call(mergePath + op, actor, body,
      body ? { "X-DS-Account-Merge-Context": actor?.executionContext ?? "" } : {});
    if (op === "status" && result.status === 200) actor.executionContext = result.data.context;
    return result;
  };
}

const choice = plan => ({ planId: plan.id, snapshotVersion: plan.snapshotVersion });
const confirm = job => ({ id: job.id, authorizationId: job.challenge.id, version: job.version, statementVersion: executionStatementVersion, confirmed: true });
const consent = job => ({ id: job.id, purpose: financePurpose, version: job.version, accepted: true, walletPurpose: walletMergePurpose });

test("pre-wallet consent history holds a funded legacy merge for reconciliation before migration", async t => {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules:true, compatibilityDate:"2026-11-18", d1Databases:{DB:randomUUID()},
    script:"export default { fetch() { return new Response(null,{status:404}); } }",
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  await applyFixtureMigrations(db, usageBaseline);
  const mergeId = randomToken(), preview = randomToken(), sandbox = randomToken();
  for (const id of ["keeper","source"]) {
    await db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(id).run();
    await db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES('fixture',?,?)").bind(id,id).run();
  }
  await db.batch([
    db.prepare("INSERT INTO ds_account_merge_sandbox VALUES(?)").bind(sandbox),
    db.prepare(`INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,source_keys,
      proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,state,created_at,changed_at,expires_at)
      VALUES(?,'keeper',?,?,'fixture','keeper','["source"]','["proof"]','current','current',?,'ds_merge_preview_v1',0,'DRAFT',1,1,300)`)
      .bind(preview,randomToken(),randomToken(),randomToken()),
    db.prepare(`INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,transaction_digest,
      verification_digest,amount_micros,received_at,verified_at) VALUES('receipt','source','order','alipay',?,?,?,40000,1,2)`)
      .bind("a".repeat(64),"b".repeat(64),"c".repeat(64)),
    db.prepare(`INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,quote_json,
      maximum_micros,created_at,expires_at) VALUES('hold','source','chat','event','operation',?,'{}',10000,1,2)`)
      .bind("d".repeat(64)),
    db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=1 WHERE id='hold'"),
    db.prepare("UPDATE ds_wallet_holds SET state='unknown' WHERE id='hold'"),
    db.prepare(`INSERT INTO ds_account_merges(id,preview_id,version,sandbox_id,client_key,actor_user_id,issuer,
      actor_subject,keep_user_id,config_user_id,state,aeris_receipt,archive_summary)
      VALUES(?,?,?,?,?,'keeper','fixture','keeper','keeper','keeper','COMMITTED','{}','{}')`)
      .bind(mergeId,preview,randomToken(),sandbox,randomToken()),
    db.prepare(`INSERT INTO ds_account_merge_members(merge_id,issuer,subject,user_id,label,verified_email,
      email_verified_at,session_version,security_version) VALUES(?,'fixture','source','source','source','fixture@example.test','1',1,1)`)
      .bind(mergeId),
    db.prepare("INSERT INTO ds_account_merge_locks(user_id,merge_id) VALUES('source',?)").bind(mergeId),
  ]);
  const preflight = await readFile(new URL("../db/task27/legacy-merge-preflight.sql", import.meta.url),"utf8");
  const preflightRow = {merge_id:mergeId,source_user_id:"source",keep_user_id:"keeper"};
  assert.deepEqual((await db.prepare(preflight).all()).results,
    [{...preflightRow,balance_micros:"40000",reserved_micros:"10000",settled_usage_micros:"0"}]);
  await assert.rejects(applyFixtureMigrations(db), /DS_WALLET_LEGACY_MERGE_RECONCILIATION_REQUIRED/u);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('ds_wallet_owners','ds_wallet_legacy_merge_gate')").first("n"),0);
  assert.deepEqual(await db.prepare("SELECT user_id,amount_micros FROM ds_wallet_postings").first(),{user_id:"source",amount_micros:40000});
  assert.equal(await db.prepare("SELECT state FROM ds_wallet_holds WHERE id='hold'").first("state"),"unknown");
  // A fully consumed balance still has a refundable original payment.
  await db.batch([
    db.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
      hold_id,evidence_digest,created_at) VALUES('usage:hold','source','usage','prepaid_liability','usage_revenue',10000,'hold',?,3)`)
      .bind("e".repeat(64)),
    db.prepare(`INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,quote_json,
      maximum_micros,created_at,expires_at) VALUES('second','source','chat','second','second',?,'{}',30000,4,8)`)
      .bind("f".repeat(64)),
    db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=5 WHERE id='second'"),
    db.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
      hold_id,evidence_digest,created_at) VALUES('usage:second','source','usage','prepaid_liability','usage_revenue',30000,'second',?,6)`)
      .bind("1".repeat(64)),
  ]);
  assert.deepEqual((await db.prepare(preflight).all()).results,
    [{...preflightRow,balance_micros:"0",reserved_micros:"0",settled_usage_micros:"40000"}]);
  await assert.rejects(applyFixtureMigrations(db), /DS_WALLET_LEGACY_MERGE_RECONCILIATION_REQUIRED/u);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_wallet_postings WHERE user_id='source'").first("n"),3);
  assert.equal(await db.prepare("SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1").first("name"),"0070_ds_consumer_quotes.sql");
  assert.equal(await db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('ds_wallet_orders','ds_wallet_owners','ds_wallet_legacy_merge_gate')").first("n"),0);
});

test("Task 09 real compiled DS and Aeris with separate D1 databases", { timeout: process.env.DS_TASK07_PLAYWRIGHT ? 210000 : 120000 }, async t => {
  const sandbox = randomToken();
  const browserModule = process.env.DS_TASK07_PLAYWRIGHT;
  const browserPath = process.env.DS_TASK07_CHROMIUM;
  const browserEnabled = Boolean(browserModule && browserPath);
  const fixture = await ownershipFixture(t, { mergeSandbox: sandbox, browser: browserEnabled, reuseDatabase: true, throughMigration: usageBaseline });
  const merge = mergeApi(fixture);
  const browser = browserEnabled ? await (await import(pathToFileURL(browserModule).href)).chromium.launch({
    executablePath: browserPath, headless: true,
  }) : null;
  if (browser) t.after(() => browser.close());
  async function pageFor(account, width) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: width===390, hasTouch: width===390 });
    const page = await context.newPage();
    await page.goto(fixture.origin+"/account");
    const login = page.locator("form.account-form:has(input[name=secret])").first();
    await login.locator("input[name=username]").fill(account.username);
    await login.locator("input[name=secret]").fill(account.password);
    await login.locator("button[type=submit]").click();
    await page.getByRole("link",{name:"合户执行与状态"}).click();
    return {page,close:()=>context.close()};
  }
  const actor = await testParticipant(fixture, sandbox, "actor");
  const kept = await testParticipant(fixture, sandbox, "kept");
  const source = await testParticipant(fixture, sandbox, "source");
  const outsider = await testParticipant(fixture, sandbox, "unrelated");
  const reviewer = await testParticipant(fixture, sandbox, "reviewer", { mfaLogin: true });
  const superAdmin = await testParticipant(fixture, sandbox, "super");
  await fixture.provider.setRole(reviewer.subject, "admin");
  await fixture.provider.setRole(superAdmin.subject, "super_admin");
  const accounts = { actor, kept, source };
  await seed(fixture, accounts);
  await fixture.appDb(async db => {
    // An independently reconciled synthetic receipt predates the wallet upgrade.
    await db.prepare(`INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,receiving_account_digest,
      transaction_digest,verification_digest,amount_micros,received_at,verified_at)
      VALUES('legacy-merge-receipt',?,'legacy-merge-order','alipay',?,?,?,40000,1000,1001)`)
      .bind(source.userId, "a".repeat(64), "b".repeat(64), "c".repeat(64)).run();
    await applyFixtureMigrations(db);
  });
  const walletBalance = account => fixture.appDb(db => db.prepare(
    "SELECT balance_micros,reserved_micros,available_micros FROM ds_wallet_balances WHERE owner_id=?",
  ).bind(account.userId).first());
  const before = await originalState(fixture);
  await seedTask18Profiles(fixture, accounts);
  const profiles = await readTask18Profiles(fixture);
  const profilesAfterMerge = profiles.map(row => row.user_id === kept.userId ? row
    : { ...row, authorized: 0, visibility: "private", revision: row.revision + 1 });
  for (const owner of [actor, kept, source, outsider, reviewer]) success(await merge(owner));
  assert.equal((await merge(undefined)).status, 401);

  let job;
  let staged;
  let rival;
  await t.test("confirmed preview, exact distinct ownership, final consent and isolated session are required", async () => {
    const state = success(await fixture.call(previewPath + "status", actor));
    assert.deepEqual(state.candidates.map(row => row.username), [actor.username]);
    const task08 = await initialize(fixture, actor, kept, kept, source, [kept, source]);
    const payload = {...choice(task08.created), clientKey: randomToken()};
    assert.equal((await merge(actor,"prepare",payload)).status, 409);
    const plan = success(await task08.confirm()).plan;
    const [a,b] = await Promise.all([merge(actor,"prepare",payload),merge(actor,"prepare",payload)]);
    job = success(a).job;
    assert.equal(success(b).job.id, job.id);
    assert.equal(job.challenge.id, success(b).job.challenge.id);
    assert.equal(job.state, "PREPARED");
    assert.equal(job.target, kept.username);
    assert.equal(job.config, source.username);
    assert.equal(plan.state, "CONFIRMED");
    assert.equal((await merge(actor,"execute",{...confirm(job),authorizationId:randomToken()})).status,409);
    assert.equal((await merge(actor,"execute",{...confirm(job),confirmed:false})).status,400);
    assert.equal((await merge(outsider,"finance-scope",{id:job.id})).status,403);
    assert.equal((await merge(source,"finance-consent",{...consent(job),version:randomToken()})).status,403);
    assert.equal((await merge(actor,"execute",confirm(job))).data.error,"MERGE_FINANCE_CONSENT_REQUIRED");
    assert.equal((await merge(kept,"history",{id:job.id,page:0})).data.items.length,0);
    for (const owner of [actor, kept, source]) success(await merge(owner,"finance-consent",consent(job)));
    const sourceConsent = success(await merge(source,"finance-scope",{id:job.id})).walletConsent;
    assert.equal(sourceConsent.active,true);
    assert.ok(sourceConsent.expiresAt > Math.floor(Date.now()/1000));
    if (browser) {
      for (const width of [390,1280]) {
        const {page,close} = await pageFor(actor,width);
        try {
          const section = page.locator("details").filter({has:page.getByText("财务授权与审核",{exact:true})});
          await section.locator("summary").click();
          await section.getByLabel("合户编号").fill(job.id);
          await section.getByRole("button",{name:"查看我的财务授权"}).click();
          await section.getByText(/DS 钱包授权有效至/u).waitFor();
          const wallet = section.getByRole("checkbox",{name:/保留账户在合户后查看我的 DS 钱包流水/u});
          const reconciliation = section.getByRole("checkbox",{name:/同意 Aeris 读取我的原交易/u});
          assert.equal(await wallet.isChecked(),true);
          assert.equal(await reconciliation.isChecked(),false);
          assert.equal(await section.getByText(/有效至/u).count(),1,"Shared deadlines appear once");
          assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
          const evidence = process.env.DS_TASK27_BROWSER_EVIDENCE_DIR;
          if (evidence) {
            await mkdir(evidence,{recursive:true});
            await section.locator("summary").evaluate(node=>node.scrollIntoView({block:"start"}));
            const device = width===390?"mobile":"desktop";
            for (const theme of ["light","dark"]) {
              await page.emulateMedia({colorScheme:theme});
              await page.locator(`.workspace[data-theme="${theme}"]`).waitFor();
              await page.screenshot({path:join(evidence,`wallet-merge-${device}${theme==="dark"?"-dark":""}.jpg`),
                type:"jpeg",quality:85,animations:"disabled"});
            }
          }
          if (width===390) {
            await section.getByRole("button",{name:"撤回财务授权",exact:true}).click();
            await section.getByText("已撤回本次财务授权。").waitFor();
            assert.equal(await wallet.isChecked(),false);
            await reconciliation.check();
            await wallet.check();
            await section.getByRole("button",{name:"确认授权",exact:true}).click();
            await section.getByText(/DS 钱包授权有效至/u).waitFor();
            const renewed = page.waitForResponse(response=>response.url().endsWith("/finance-consent") && response.ok());
            await section.getByRole("button",{name:"更新授权",exact:true}).click();
            assert.ok((await (await renewed).json()).walletConsent.active);
          }
        } finally { await close(); }
      }
    }
    const aerisOnly = { ...consent(job) };
    delete aerisOnly.walletPurpose;
    success(await merge(source,"finance-consent",aerisOnly));
    assert.deepEqual(success(await merge(source,"finance-scope",{id:job.id})).walletConsent,{active:false,expiresAt:null});
    const auditCount = () => fixture.appDb(db => db.prepare("SELECT count(*) AS n FROM ds_wallet_merge_consent_events WHERE merge_id=? AND member_user_id=?")
      .bind(job.id,source.userId).first("n"));
    const beforeReplay = await auditCount();
    success(await merge(source,"finance-consent",aerisOnly));
    assert.equal(await auditCount(),beforeReplay);
    const withdrawal = await fixture.appDb(db => db.prepare(`SELECT merge_version,purpose,action,previous_expiry,new_expiry,occurred_at
      FROM ds_wallet_merge_consent_events WHERE merge_id=? AND member_user_id=? ORDER BY seq DESC LIMIT 1`).bind(job.id,source.userId).first());
    assert.equal(withdrawal.purpose,walletMergePurpose);
    assert.equal(withdrawal.merge_version,job.version);
    assert.equal(withdrawal.action,"withdraw");
    assert.equal(withdrawal.new_expiry,null);
    assert.ok(withdrawal.previous_expiry>0 && withdrawal.occurred_at>0);
    await fixture.appDb(db => assert.rejects(db.prepare("DELETE FROM ds_wallet_merge_consent_events WHERE merge_id=?").bind(job.id).run(),
      /DS_WALLET_MERGE_CONSENT_EVENT_IMMUTABLE/u));
    assert.equal((await merge(actor,"execute",confirm(job))).data.error, "DS_WALLET_MERGE_CONSENT_REQUIRED");
    assert.equal((await walletBalance(source)).balance_micros, 40000);
    assert.equal((await walletBalance(kept)).balance_micros, 0);
    success(await merge(source,"finance-consent",consent(job)));
    assert.equal(success(await merge(actor,"finance-status",{id:job.id})).allConsented,true);
    const competing = success(await (await initialize(fixture,outsider,source,outsider)).confirm()).plan;
    rival = success(await merge(outsider,"prepare",{...choice(competing),clientKey:randomToken()})).job;
    for (const owner of [outsider,source]) success(await merge(owner,"finance-consent",consent(rival)));
  });

  await t.test("consent withdrawal and lost remote response leave a single recoverable stage", async () => {
    await fixture.appDb(db => db.prepare(`UPDATE chat_history_attempts SET state='streaming',
      updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id='source-retry-attempt'`).run());
    const busy = await merge(actor,"execute",confirm(job));
    assert.equal(busy.status,409);
    assert.equal(busy.data.error,"MERGE_HISTORY_GENERATION_IN_PROGRESS");
    assert.equal(await fixture.appDb(db => db.prepare("SELECT count(*) AS n FROM ds_account_merge_locks")
      .first("n")),0);
    await fixture.appDb(db => db.prepare(`UPDATE chat_history_attempts SET state='length',updated_at=?
      WHERE id='source-retry-attempt'`).bind(stamp).run());
    const stage = fixture.provider.pause("merge09_stage");
    const pending = merge(actor,"execute",confirm(job));
    const arrival = await Promise.race([stage.entered.then(() => null), pending]);
    assert.equal(arrival, null, JSON.stringify(arrival?.data));
    try {
      const competing = await merge(outsider,"execute",confirm(rival));
      assert.equal(competing.status,409);
      assert.equal(competing.data.error,"MERGE_ACCOUNT_ALREADY_CLAIMED");
      success(await merge(source,"finance-withdraw",{id:job.id}));
    } finally { stage.release(); }
    const paused = success(await pending).job;
    assert.equal(paused.state,"FAILED_RECOVERABLE");
    assert.equal(paused.reason,"merge09_authority_or_consent_changed");
    assert.equal(paused.archive.message,4);
    assert.equal((await merge(kept,"history",{id:job.id,page:0})).data.items.length,0);
    assert.deepEqual(await readTask18Profiles(fixture),profiles);
    success(await merge(source,"finance-consent",consent(job)));
    fixture.provider.loseResponse("merge09_stage");
    const interrupted = success(await merge(actor,"execute",confirm(job))).job;
    assert.equal(interrupted.state,"FAILED_RECOVERABLE");
    assert.equal(interrupted.reason,"AERIS_BRIDGE_UNAVAILABLE");
    assert.equal((await fixture.provider.query("SELECT state FROM aeris_ds_merges WHERE id=?",job.id).first()).state,"STAGED");
    staged = success(await merge(actor,"execute",confirm(job))).job;
    assert.equal(staged.state,"NEEDS_RECONCILIATION");
    assert.equal(staged.aeris.finance.duplicates,1);
    assert.equal(staged.aeris.conflicts.length,1);
    assert.equal(staged.aeris.conflicts[0].state,"NEEDS_REVIEW");
    assert.ok(!JSON.stringify(staged).includes(exactAmount));
  });

  await t.test("assigned reviewer keeps weak matches distinct and fresh proofs renew the same Merge ID", async () => {
    const item = staged.aeris.conflicts[0];
    const decision = {id:job.id,conflict:item.id,decision:"KEEP_DISTINCT",reason:"Checked independent source evidence"};
    assert.equal((await merge(actor,"review",decision)).status,403);
    assert.equal((await merge(reviewer,"review-list",{id:job.id})).status,403);
    await fixture.provider.query("INSERT INTO aeris_ds_merge_reviewers(merge_id,reviewer_id) VALUES(?,?)",job.id,reviewer.subject).run();
    const queue = success(await merge(reviewer,"review-list",{id:job.id})).conflicts;
    assert.equal(queue[0].evidence.length,2);
    assert.deepEqual(queue[0].evidence.map(row=>row.amount),["435","435"]);
    success(await merge(reviewer,"review",decision));
    await fixture.appDb(db => db.prepare(`UPDATE ds_account_merge_authorizations
      SET created_at=unixepoch()-10,accepted_at=unixepoch()-9,expires_at=unixepoch()-8 WHERE id=?`).bind(job.challenge.id).run());
    assert.equal((await merge(actor,"execute",confirm(job))).status,409);
    const task08 = await initialize(fixture, actor, kept, kept, source, [kept,source]);
    const renewedPlan = success(await task08.confirm()).plan;
    assert.notEqual(renewedPlan.id,job.previewId);
    const renewed = success(await merge(actor,"renew",{id:job.id,...choice(renewedPlan)})).job;
    assert.equal(renewed.id,job.id);
    assert.notEqual(renewed.challenge.id,job.challenge.id);
    assert.equal((await merge(actor,"execute",confirm(job))).status,409);
    job = renewed;
  });

  await t.test("concurrent commits, original records, exact money, refunds, membership and history", async () => {
    const both = await Promise.all([merge(actor,"execute",confirm(job)),merge(actor,"execute",confirm(job))]);
    for (const result of both) assert.equal(success(result).job.id,job.id);
    const done = success(await merge(actor,"execute",confirm(job))).job;
    assert.equal(done.state,"COMMITTED",JSON.stringify({state:done.state,reason:done.reason,audit:done.audit}));
    assert.deepEqual(done.archive,{conversation:2,message:4,profile:2,role:2,conversation_memory:2,
      branch:2,branch_message:4,attempt:2,branch_attempt:3,role_definition:2,role_version:3,role_default:2});
    const audit = done.audit.filter(row=>row.state==="COMMITTED");
    assert.equal(audit.length,1);
    const page = success(await merge(kept,"history",{id:job.id,page:0}));
    assert.equal(page.more,true);
    const list = [...page.items,...success(await merge(kept,"history",{id:job.id,page:1})).items];
    assert.equal(list.filter(row=>row.kind==="message" && row.text==="same message must be preserved").length,4);
    assert.deepEqual(await readTask18Profiles(fixture), profilesAfterMerge);
    for (const profile of profiles) {
      assert.ok(!list.some(row => row.originalId === profile.id || row.text?.includes(profile.content)));
      assert.equal((await merge(kept,"history-text",{ id:job.id,kind:"profile",record:profile.id,offset:0 })).status,404);
    }
    assert.equal(list.find(row=>row.kind==="role").roleKey,"general");
    assert.deepEqual(list.filter(row => row.kind === "role_definition").map(row => row.originalId).sort(),
      [roleIds.actor, roleIds.source].sort());
    assert.deepEqual(list.filter(row => row.kind === "role_default").map(row => row.roleKey).sort(),
      [roleIds.actor, roleIds.source].sort());
    const roleRecord = { id: job.id, kind: "role_version", record: JSON.stringify([roleIds.source, 1]), offset: 0 };
    const roleArchive = success(await merge(kept, "history-text", roleRecord));
    assert.equal(JSON.parse(roleArchive.text).settings.personality, "source settings v1");
    assert.equal(roleArchive.roleVersion, 1);
    assert.equal((await merge(outsider, "history-text", roleRecord)).status, 404);
    const record = {id:job.id,kind:"attempt",record:"source-retry-attempt",offset:0};
    const recordData = success(await merge(kept,"history-text",record));
    assert.match(recordData.text,/重试答复[\s\S]+供应商公开内容/);

    assert.deepEqual(recordData.web,archivedWeb);
    assert.equal(recordData.roleRef, roleIds.source);
    assert.equal(recordData.roleVersion, 2);
    assert.equal(recordData.webMode,"read");
    assert.equal(recordData.webContextOmitted,true);
    assert.deepEqual(recordData.files,[archivedFile]);
    const legacyAttempt = success(await merge(kept,"history-text",{...record,record:"source-first-attempt"}));
    assert.equal(legacyAttempt.roleVersion, 1);
    assert.equal(legacyAttempt.files,undefined);
    assert.equal(Object.hasOwn(recordData,"ciphertext"),false);
    assert.equal((await merge(outsider,"history-text",record)).status,404);
    const branchRows = await fixture.appDb(async db => (await db.prepare(`SELECT kind,original_id,source_user_id,payload
      FROM ds_account_merge_history WHERE merge_id=? AND conversation_id='t09-conv-source' ORDER BY kind,original_id`)
      .bind(job.id).all()).results.map(({payload,...row})=>({...row,payload:JSON.parse(payload)})));
    assert.ok(branchRows.every(row=>row.source_user_id===source.userId));
    assert.equal(branchRows.find(row=>row.kind==="conversation").payload.activeBranchId,"source-fork");
    assert.equal(branchRows.find(row=>row.original_id==="source-fork").payload.parentBranchId,"source-root");
    const retry = branchRows.find(row=>row.original_id==="source-retry-attempt").payload;
    assert.equal(retry.retryOf,"source-first-attempt");
    assert.equal(retry.model.name,"Retry model");
    assert.equal(retry.thinkingSelection.version,"v2");
    assert.equal(retry.state,"length");
    assert.deepEqual(retry.web,archivedWeb);
    assert.deepEqual(retry.files,[archivedFile]);
    assert.ok(!JSON.stringify([branchRows,recordData]).includes(privateProviderId));
    assert.ok(!JSON.stringify([branchRows,recordData]).includes(privateContentHash));
    assert.equal(await fixture.appDb(db => db.prepare("SELECT count(*) AS n FROM chat_history_web_replay").first("n")),0);
    assert.ok(!JSON.stringify(branchRows).includes("idempotency-"));
    assert.equal(success(await merge(actor,"history",{id:job.id,page:0})).items.length,0);
    assert.equal(success(await merge(outsider,"history",{id:job.id,page:0})).items.length,0);
    assert.equal(done.aeris.finance.distinct,6);
    assert.equal(done.aeris.membership.originalGrants,4);
    assert.equal(done.aeris.membership.archived,1);
    assert.ok(done.aeris.membership.coverage.some(row=>row.code==="language_english_access" && row.expiresAt===null));
    assert.ok(done.aeris.membership.coverage.some(row=>row.code==="tools_access" && row.expiresAt==="2032-09-01T00:00:00.000Z"));
    assert.ok(!done.aeris.membership.coverage.some(row=>row.code==="all_features_access"));
    const receipts = (await fixture.provider.query(`SELECT original_id,canonical_id,payload_json FROM aeris_ds_merge_receipts
      WHERE merge_id=? AND kind='FINANCE'`,job.id).all()).results;
    const find = id => receipts.find(row=>row.original_id===id);
    const payload = id => JSON.parse(find(id).payload_json);
    assert.equal(find("t09-tx-kept").canonical_id,find("t09-tx-duplicate").canonical_id);
    assert.equal(payload("t09-tx-duplicate").amount,exactAmount);
    assert.equal(payload("t09-tx-duplicate").raw[0].id,"t09-tx-duplicate-raw");
    assert.equal(payload("t09-tx-refund").refundOf,find("t09-tx-kept").canonical_id);
    assert.equal(payload("t09-tx-jpy").exponent,0);
    assert.equal(payload("t09-tx-transfer").kind,"transfer");
    assert.equal((await fixture.provider.query("SELECT count(*) AS n FROM aeris_ds_merge_events WHERE merge_id=? AND kind='STAGED'",job.id).first()).n,1);
    assert.deepEqual(await originalState(fixture),before);
  });

  if (browser) await t.test("390px and desktop Chromium show role-scoped archive and execution status", async () => {
    const mobile = await pageFor(kept,390);
    const desktop = await pageFor(actor,1280);
    try {
      await mobile.page.getByRole("heading",{name:"本次合户已完成"}).waitFor();
      await mobile.page.getByRole("button",{name:"读取归档"}).click();
      await mobile.page.getByText("same message must be preserved",{exact:true}).first().waitFor();
      assert.equal(await mobile.page.getByText("same message must be preserved",{exact:true}).count(),2);
      await mobile.page.getByRole("button",{name:"下一页"}).click();
      await mobile.page.getByRole("button",{name:"上一页"}).waitFor();
      assert.equal(await mobile.page.getByText("same message must be preserved",{exact:true}).count(),2);
      await desktop.page.getByRole("heading",{name:"本次合户已完成"}).waitFor();
      assert.equal(await desktop.page.getByRole("button",{name:"读取归档"}).count(),0);
      await desktop.page.getByRole("button",{name:"撤销本次合户"}).click();
      const confirmation = desktop.page.getByRole("checkbox",{name:"我确认停止共享本次合户归档并执行补偿。"});
      assert.equal(await confirmation.isChecked(),false);
      for (const {page} of [mobile,desktop]) {
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      }
    } finally { await Promise.all([mobile.close(),desktop.close()]); }
  });

  await t.test("scoped rollback survives a lost response and retains originals and evidence", async () => {
    assert.deepEqual(await walletBalance(kept), {balance_micros:40000,reserved_micros:0,available_micros:40000});
    assert.equal(await walletBalance(source), null);
    await fixture.appDb(db => db.prepare(`INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,
      quote_digest,quote_json,maximum_micros,created_at,expires_at)
      VALUES('kept-hold',?,'chat','kept-request','kept-request',?,'{}',1,unixepoch()*1000,(unixepoch()+60)*1000)`)
      .bind(kept.userId, "e".repeat(64)).run());
    assert.equal((await merge(actor,"rollback",{id:job.id,confirmed:true})).data.error, "DS_WALLET_MERGE_RECONCILIATION_REQUIRED");
    assert.deepEqual(await walletBalance(kept), {balance_micros:40000,reserved_micros:1,available_micros:39999});
    await fixture.appDb(db => db.prepare(`UPDATE ds_wallet_holds SET state='released',finished_at=unixepoch()*1000,
      release_proof='not_dispatched' WHERE id='kept-hold'`).run());
    fixture.provider.loseResponse("merge09_undo");
    const first = success(await merge(actor,"rollback",{id:job.id,confirmed:true})).job;
    assert.equal(first.state,"COMPENSATING");
    assert.equal(success(await merge(kept,"history",{id:job.id,page:0})).items.length,0);
    const done = success(await merge(actor,"rollback",{id:job.id,confirmed:true})).job;
    assert.equal(done.state,"COMPENSATED");
    assert.equal((await fixture.provider.query("SELECT state FROM aeris_ds_merges WHERE id=?",job.id).first()).state,"COMPENSATED");
    assert.deepEqual(await fixture.appDb(db => db.prepare(`SELECT count(*) AS records,count(payload) AS live
      FROM ds_account_merge_history WHERE merge_id=?`).bind(job.id).first()),{records:30,live:0});
    assert.equal(await fixture.appDb(db => db.prepare("SELECT count(*) AS n FROM ds_account_merge_locks WHERE merge_id=?").bind(job.id).first("n")),0);
    assert.deepEqual(await originalState(fixture),before);
    assert.deepEqual(await walletBalance(source), {balance_micros:40000,reserved_micros:0,available_micros:40000});
    assert.equal((await walletBalance(kept)).balance_micros, 0);
    assert.deepEqual(await fixture.appDb(db => db.prepare("SELECT id,user_id FROM ds_wallet_postings").all().then(r=>r.results)),
      [{id:"funding:legacy-merge-receipt",user_id:source.userId}]);
    assert.deepEqual(await readTask18Profiles(fixture),profilesAfterMerge);
  });

  await t.test("cancel before any writes and reject both privileged role types", async () => {
    const prepared = rival;
    const cancelled = success(await merge(outsider,"cancel",{id:prepared.id,confirmed:true})).job;
    assert.equal(cancelled.state,"CANCELLED");
    assert.equal(await fixture.appDb(db => db.prepare("SELECT count(*) AS n FROM ds_account_merge_history WHERE merge_id=?").bind(prepared.id).first("n")),0);
    assert.equal((await fixture.provider.query("SELECT count(*) AS n FROM aeris_ds_merge_receipts WHERE merge_id=?",prepared.id).first()).n,0);
    for (const target of [reviewer,superAdmin]) {
      const attempt = success(await fixture.ownership(kept,"start",{username:target.username,secret:target.password}));
      if (attempt.attempt?.state==="mfa") {
        success(await fixture.ownership(kept,"verify",{attemptId:attempt.attempt.id,code:await fixture.provider.code(target.subject,1)}));
      }
    }
    const state = success(await fixture.call(previewPath+"status",kept));
    for (const target of [reviewer,superAdmin]) {
      const entry = state.candidates.find(item=>item.username===target.username);
      assert.ok(entry && entry.role!=="user", target.username);
    }
    const blocked = success(await fixture.call(previewPath+"create",{
      ...kept,mergeContext:state.context,
    },{ sourceAccountKeys:state.candidates.filter(item=>!item.current).map(item=>item.key),
      keepAccountKey:"current",configAccountKey:"current" },{"X-DS-Merge-Context":state.context})).plan;
    assert.equal(blocked.confirmationBlocked,true);
    assert.equal((await merge(kept,"prepare",{...choice(blocked),clientKey:randomToken()})).data.error,"PRIVILEGED_REVIEW_REQUIRED");
  });
});
