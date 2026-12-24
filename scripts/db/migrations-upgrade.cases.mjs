import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, seedDatabase } from "./fixtures.mjs";
import { migrateLocal, projectMigrations, withLocalDatabase } from "./local.mjs";
import { mergePreviewCancellationMigration, migrationLedger, migrationNames, rows } from "./migrations.mjs";
import { appData, migrationProject, temporaryDirectory } from "./test-database.mjs";

test("0006 upgrades a populated Task 06 D1 without changing email, session, chat, or account records", async (t) => {
  const names = await migrationNames(projectMigrations);
  const project = await migrationProject(await temporaryDirectory(t), names.slice(0, names.indexOf("0006_ds_account_ownership.sql")));
  const { after: originalLedger } = await migrateLocal(project);
  const businessTables = ["users", "aeris_identities", "ds_age_attestation", "ds_sessions",
    "conversations", "chat_messages", "memory_entries", "ds_email_challenges", "ds_email_send_events"];
  const counts = async (db) => {
    const entries = await Promise.all(businessTables.map(async table => [table, await rows(db, `SELECT * FROM ${table}`)]));
    return Object.fromEntries(entries);
  };
  const originalData = await withLocalDatabase(project, async (db) => {
    await seedDatabase(db);
    await db.prepare("UPDATE users SET verified_email = ?, email_verified_at = ? WHERE id = ?")
      .bind(fixture.email, fixture.time, fixture.alice).run();
    await db.prepare(`INSERT INTO ds_sessions (token_digest, user_id, issuer, subject, grant_id, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, unixepoch(), unixepoch() + 1200)`)
      .bind("A".repeat(43), fixture.alice, fixture.issuer, fixture.aliceSubject, "B".repeat(43)).run();
    return counts(db);
  });

  const name = "0006_ds_account_ownership.sql";
  await cp(join(projectMigrations, name), join(project.migrations, name));
  const { before, after } = await migrateLocal(project);
  assert.deepEqual(before, originalLedger);
  assert.deepEqual(after.slice(0, -1), originalLedger);
  assert.equal(after.at(-1).name, name);
  await withLocalDatabase(project, async (db) => {
    assert.deepEqual(await counts(db), originalData);
    assert.deepEqual(await rows(db, "SELECT * FROM ds_ownership_attempts"), []);
    assert.deepEqual(await rows(db, "SELECT * FROM ds_ownership_proofs"), []);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});

test("a DS recovery point needs ban, role and session replay before the account entry can reopen", async (t) => {
  const directory = await temporaryDirectory(t);
  const live = { statePath: join(directory, "live") };
  const restored = { statePath: join(directory, "restored") };
  const { after } = await migrateLocal(live);
  const addBan = (db, event) => db.prepare(`
    INSERT INTO ds_account_restrictions(operation_id,user_id,action,previous_status,operator_ref,case_ref,created_at)
    VALUES (?,?,?,?,?,?,?)
  `).bind(event.operation_id, event.user_id, event.action, event.previous_status,
    event.operator_ref, event.case_ref, event.created_at);
  const revokeSessions = db => db.prepare("UPDATE ds_sessions SET revoked_at=max(unixepoch(),created_at) WHERE revoked_at IS NULL");
  const demote = db => db.prepare("UPDATE ds_access_roles SET role='user',changed_at=unixepoch() WHERE user_id=? AND role='admin'")
    .bind(fixture.bob);
  const liveCount = async db => (await db.prepare("SELECT count(*) AS n FROM ds_sessions WHERE revoked_at IS NULL").first()).n;
  const role = async db => (await db.prepare("SELECT role FROM ds_access_roles WHERE user_id=?").bind(fixture.bob).first()).role;

  await withLocalDatabase(live, async db => {
    await seedDatabase(db);
    await db.batch([
      db.prepare("INSERT INTO ds_access_roles (user_id,role) VALUES (?,'admin')").bind(fixture.bob),
      db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
        VALUES (?,?,?,?,?,unixepoch(),unixepoch()+1800),(?,?,?,?,?,unixepoch(),unixepoch()+1800)`)
        .bind("A".repeat(43), fixture.alice, fixture.issuer, fixture.aliceSubject, "B".repeat(43),
          "C".repeat(43), fixture.bob, fixture.issuer, fixture.bobSubject, "D".repeat(43)),
    ]);
  });
  await cp(live.statePath, restored.statePath, { recursive: true });

  const delta = await withLocalDatabase(live, async db => {
    await db.batch([
      addBan(db, {
        operation_id: "recovery-probe-ban", user_id: fixture.alice, action: "ban", previous_status: "pending",
        operator_ref: "synthetic-recovery", case_ref: "restore-fixture", created_at: Math.floor(Date.now() / 1000),
      }),
      demote(db),
      revokeSessions(db),
    ]);
    assert.equal(await liveCount(db), 0);
    assert.equal(await role(db), "user");
    return db.prepare("SELECT * FROM ds_account_restrictions").first();
  });
  await withLocalDatabase(restored, async db => {
    assert.equal(await liveCount(db), 2);
    assert.equal(await role(db), "admin");
    await db.batch([addBan(db, delta), demote(db), revokeSessions(db)]);
    await assert.rejects(() => addBan(db, delta).run(), /DS_RESTRICTION_OPERATION_EXISTS/);
    assert.deepEqual(await rows(db, "SELECT * FROM ds_account_restrictions"), [delta]);
    assert.deepEqual(await rows(db, "SELECT status FROM users WHERE id=?", fixture.alice), [{ status: "suspended" }]);
    assert.equal(await role(db), "user");
    assert.equal(await liveCount(db), 0);
    assert.deepEqual(await migrationLedger(db, await migrationNames(projectMigrations)), after);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});

test("0009 replaces only the merge-preview state guard and keeps existing plans and audit events", async t => {
  const names = await migrationNames(projectMigrations);
  const prefix = names.slice(0, names.indexOf(mergePreviewCancellationMigration));
  const project = await migrationProject(await temporaryDirectory(t), prefix);
  const firstApply = await migrateLocal(project);
  const id = "P".repeat(43);
  const version = "V".repeat(43);
  const stamp = Math.floor(Date.now() / 1000);
  const schema = db => rows(db, "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
  const events = db => rows(db, "SELECT * FROM ds_merge_preview_events WHERE plan_id=? ORDER BY id", id);
  const plan = db => rows(db, "SELECT * FROM ds_merge_preview_plans WHERE id=?", id);
  const cancel = db => db.prepare("UPDATE ds_merge_preview_plans SET state='CANCELLED' WHERE id=?").bind(id).run();

  const before = await withLocalDatabase(project, async db => {
    await seedDatabase(db);
    await db.prepare(`INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,
      source_keys,proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,created_at,changed_at,expires_at)
      VALUES (?,?,?,?,?,?,?,?,'current','current',?,'ds_merge_preview_v1',0,?,?,?)`).bind(id, fixture.alice,
      "S".repeat(43), "G".repeat(43), fixture.issuer, fixture.aliceSubject, JSON.stringify(["C".repeat(43)]),
      JSON.stringify(["R".repeat(43)]), version, stamp, stamp, stamp + 600).run();
    await db.prepare("UPDATE ds_merge_preview_plans SET state='ACKNOWLEDGED' WHERE id=?").bind(id).run();
    await db.prepare("UPDATE ds_merge_preview_plans SET state='NEEDS_REAUTHENTICATION' WHERE id=?").bind(id).run();
    await assert.rejects(() => cancel(db), /invalid merge preview transition/);
    return { schema: await schema(db), events: await events(db), plan: await plan(db), accounts: await appData(db) };
  });

  await cp(join(projectMigrations, mergePreviewCancellationMigration), join(project.migrations, mergePreviewCancellationMigration));
  const upgraded = await migrateLocal(project);
  assert.deepEqual(upgraded.before, firstApply.after);
  assert.deepEqual(upgraded.after.map(row => row.name), [...prefix, mergePreviewCancellationMigration]);
  assert.deepEqual(upgraded.after.slice(0, -1), firstApply.after);

  await withLocalDatabase(project, async db => {
    const fresh = await schema(db);
    assert.deepEqual(fresh.map(row => [row.type, row.name]), before.schema.map(row => [row.type, row.name]));
    assert.deepEqual(fresh.filter((row, index) => row.sql !== before.schema[index].sql).map(row => row.name),
      ["ds_merge_preview_plan_transition"]);
    assert.deepEqual(await events(db), before.events);
    assert.deepEqual(await plan(db), before.plan);
    assert.deepEqual(await appData(db), before.accounts);
    await cancel(db);
    const history = await events(db);
    assert.deepEqual(history.slice(0, -1), before.events);
    assert.equal(history.at(-1).state, "CANCELLED");
    assert.equal(history.at(-1).snapshot_version, version);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    await assert.rejects(() => db.prepare("UPDATE ds_merge_preview_plans SET state='CONFIRMED' WHERE id=?").bind(id).run(),
      /invalid merge preview transition/);
  });
});


test("Task 12 migrations preserve existing connection, model bucket and generation evidence", async t => {
  const names = await migrationNames(projectMigrations);
  const project = await migrationProject(await temporaryDirectory(t), names.slice(0, 16));
  const { after: priorLedger } = await migrateLocal(project);
  const modelId = "4c2f9d88-8844-4337-b619-123dbdd72730";
  const operation = "a924170d-7942-4c42-aaad-ba2a586a4903";
  const attempt = "017e47bb-f1a7-4ae6-a4ac-620e3ea60299";
  const selected = [
    "SELECT provider,ciphertext,nonce,key_version,credential_revision,state FROM ds_model_connections",
    "SELECT id,external_id,rollout_key,rollout_algorithm,mode,percent,enabled,available FROM ds_models",
    "SELECT id,model_id,attempts,outcome,output_tokens,upstream_id FROM ds_generation_events",
  ];
  const capture = db => Promise.all(selected.map(sql => rows(db, sql)));
  const preserved = await withLocalDatabase(project, async db => {
    await seedDatabase(db);
    await db.batch([
      db.prepare("INSERT INTO ds_model_connections VALUES('deepseek','Fixture','enabled',?,?,1,3,4,?,unixepoch())")
        .bind("S".repeat(48), "N".repeat(16), operation),
      db.prepare("INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id) " +
        "VALUES(?,'deepseek','deepseek-flash','Fixture Flash','percentage',37,?,?)")
        .bind(modelId, "K".repeat(43), operation),
      db.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision," +
        "purpose,started_at,lease_until,finished_at,outcome,attempts,upstream_id,output_tokens) " +
        "VALUES(?,?,?,'deepseek',1,3,'chat',unixepoch(),unixepoch()+60,unixepoch(),'completed',1,'fixture-id',4)")
        .bind(attempt, fixture.alice, modelId),
    ]);
    return capture(db);
  });
  for (const name of names.slice(16)) await cp(join(projectMigrations, name), join(project.migrations, name));
  const { before, after } = await migrateLocal(project);
  assert.deepEqual(before, priorLedger);
  assert.deepEqual(after.map(row => row.name), names);
  await withLocalDatabase(project, async db => {
    assert.deepEqual(await capture(db), preserved);
    assert.deepEqual(await rows(db, "SELECT recommended,sort_order,catalog_category FROM ds_models"),
      [{ recommended: 0, sort_order: 100, catalog_category: null }]);
    assert.deepEqual(await rows(db, "SELECT retry_of,thinking_config_json,discovery_generation FROM ds_generation_events"),
      [{ retry_of: null, thinking_config_json: null, discovery_generation: null }]);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});
