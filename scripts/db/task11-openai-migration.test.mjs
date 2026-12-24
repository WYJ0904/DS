import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { fixture, seedDatabase } from "./fixtures.mjs";
import { migrateLocal, projectMigrations, withLocalDatabase } from "./local.mjs";
import { attachmentVisionMigration, migrationNames, openAIProviderMigration, rows } from "./migrations.mjs";
import { migrationProject, temporaryDirectory } from "./test-database.mjs";

const retainedTables = ["ds_model_connections", "ds_models", "ds_model_events", "ds_generation_events", "ds_web_standalone_calls",
  "users", "conversations", "chat_messages", "ds_access_roles", "ds_voice_production_control", "ds_voice_production_consents",
  "ds_history_import_maintenance_guard", "ds_history_originals"];

async function saveRows(db) {
  const tablePairs = await Promise.all(retainedTables.map(async table => {
    // 0071 adds two explicitly granted finance capabilities to retained administrative roles.
    const columns = table === "ds_access_roles" ? "user_id,role,changed_at" : "*";
    return [table, await rows(db, `SELECT ${columns} FROM ${table} ORDER BY rowid`)];
  }));
  return { ...Object.fromEntries(tablePairs),
    historyFileGuard: await rows(db, "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='chat_history_attempt_files_authorize'") };
}

async function credentialModule() {
  const { outputFiles } = await build({
    entryPoints: ["server/ds-models/credentials.ts"], bundle: true, write: false, format: "esm", platform: "browser",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
}

test("OpenAI migrations preserve populated D1 0034 credentials, retries, web usage, native history, voice and private originals", async t => {
  const names = await migrationNames(projectMigrations);
  const firstOpenAI = names.indexOf(openAIProviderMigration);
  assert.equal(firstOpenAI, 34);
  const database = await migrationProject(await temporaryDirectory(t), names.slice(0, firstOpenAI));
  const { after: priorLedger } = await migrateLocal(database);
  const credentialEnv = { DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: randomBytes(32).toString("base64url") } }) };
  const credentials = await credentialModule();
  const options = [
    { provider: "deepseek", externalId: "deepseek-flash", key: "synthetic-deepseek-fixture", mode: "percentage", percent: 37, protocol: "deepseek-chat-completions" },
    { provider: "google", externalId: "gemini-chat-fixture", key: "synthetic-gemini-fixture", mode: "admins", percent: 0, protocol: "gemini-stream-generate-content" },
  ];
  const previous = await withLocalDatabase(database, async db => {
    await seedDatabase(db);
    for (const { provider, externalId, key, mode, percent, protocol } of options) {
      const { ciphertext, nonce, keyVersion } = await credentials.encryptCredential(credentialEnv, provider, key);
      const model = randomUUID(), operation = randomUUID(), request = randomUUID(), retry = randomUUID();
      await db.batch([
        db.prepare(`INSERT INTO ds_model_connections
          (provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at,discovery_generation)
          VALUES(?,?,'enabled',?,?,?,4,5,?,100,3)`).bind(provider, provider, ciphertext, nonce, keyVersion, operation),
        db.prepare(`INSERT INTO ds_models
          (id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,catalog_category,sort_order,effort_metadata,chat_compatibility)
          VALUES(?,?,?,?,?,?,?,?,'reasoning',50,'{"provenance":"fixture"}','text_chat')`)
          .bind(model, provider, externalId, externalId, mode, percent, randomBytes(32).toString("base64url"), operation),
        db.prepare(`INSERT INTO ds_model_events(operation_id,actor_user_id,provider,model_id,action,enabled,mode,percent)
          VALUES(?,?,?,?,'import',1,?,?)`).bind(operation, fixture.alice, provider, model, mode, percent),
        db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,
          started_at,lease_until,finished_at,outcome,attempts,thinking_protocol)
          VALUES(?,?,?, ?,1,4,'chat',100,150,101,'completed',1,?)`)
          .bind(request, fixture.alice, model, provider, protocol),
        db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,
          started_at,lease_until,outcome,retry_of,external_model_id,thinking_protocol,thinking_config_json,access_class)
          VALUES(?,?,?,?,1,4,'chat',102,152,'started',?,?,?,'{"fixture":true}','staff')`)
          .bind(retry, fixture.alice, model, provider, request, externalId, protocol),
        db.prepare(`INSERT INTO ds_web_standalone_calls
          (request_id,user_id,endpoint,reserved_at,state,http_status,finished_at) VALUES(?,?,'search',100,'charged',200,101)`)
          .bind(request, fixture.alice),
      ]);
    }
    await db.batch([
      db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(fixture.bob),
      db.prepare("INSERT INTO ds_voice_production_consents(user_id,policy_version,granted_at,revision) VALUES(?,'fixture',100,1)").bind(fixture.alice),
      db.prepare("INSERT INTO ds_history_import_maintenance_guard(id,environment,installation_id,enabled) VALUES(1,'preview',?,0)").bind(randomUUID()),
      db.prepare(`INSERT INTO ds_history_originals
        (id,user_id,source_session_id,source_file_id,conversation_id,name,mime,bytes,sha256,object_key,state,job_id,job_lease)
        VALUES(?,?,'fixture-session','fixture-image',?,'fixture.jpg','image/jpeg',2048,?,?,'ready',?,?)`)
        .bind(randomUUID(), fixture.alice, fixture.aliceConversation, "a".repeat(64), "ds-history-original/v1/" + randomUUID(),
          randomUUID(), randomUUID()),
    ]);
    return saveRows(db);
  });

  for (const name of names.slice(firstOpenAI)) await cp(join(projectMigrations, name), join(database.migrations, name));
  const { before, after } = await migrateLocal(database);
  assert.deepEqual(before, priorLedger);
  assert.deepEqual(after.slice(0, firstOpenAI), priorLedger);
  assert.deepEqual(after.map(({ name }) => name), names);

  const migrationSql = await readFile(join(projectMigrations, attachmentVisionMigration), "utf8");
  const guardStart = migrationSql.indexOf("CREATE TRIGGER chat_history_attempt_files_authorize ");
  assert.ok(guardStart >= 0, "The unified attachment migration must install the file authorization trigger");
  const expectedGuard = migrationSql.slice(guardStart).replace(/\r\n/gu, "\n").trim().replace(/;$/u, "");
  const libraryImageAuthorization = "          OR (f.kind='image' AND EXISTS (SELECT 1 FROM ds_library_attachment_links l JOIN ds_library_files d ON d.id=l.file_id\n"
    + "            WHERE l.attachment_id=f.id AND d.user_id=f.user_id AND d.state='ready'))\n";

  await withLocalDatabase(database, async db => {
    const { historyFileGuard, ...currentRows } = await saveRows(db);
    const { historyFileGuard: previousGuard, ...previousRows } = previous;
    assert.deepEqual(currentRows, previousRows);
    assert.equal(previousGuard.length, 1);
    assert.equal(historyFileGuard.length, 1);
    const installedGuard = historyFileGuard[0].sql.replace(/\r\n/gu, "\n");
    assert.ok(installedGuard.includes(libraryImageAuthorization), "A ready Library image needs its owner-scoped attachment fence");
    assert.equal(installedGuard.replace(libraryImageAuthorization, ""), expectedGuard);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    assert.deepEqual(await rows(db, "PRAGMA quick_check"), [{ quick_check: "ok" }]);
    assert.deepEqual(await rows(db, "SELECT user_id,billing_reconcile,billing_adjust FROM ds_access_roles ORDER BY rowid"),
      previous.ds_access_roles.map(({ user_id }) => ({ user_id, billing_reconcile: 0, billing_adjust: 0 })));
    for (const record of previous.ds_model_connections) {
      const option = options.find(value => value.provider === record.provider);
      assert.equal(await credentials.decryptCredential(credentialEnv, record.provider, {
        ciphertext: record.ciphertext, nonce: record.nonce, keyVersion: record.key_version,
      }), option.key);
    }
    const registry = provider => db.prepare(`INSERT INTO ds_model_connections
      (provider,name,state,credential_revision,revision,operation_id,discovered_at) VALUES(?,?,'removed',1,1,?,100)`)
      .bind(provider, provider, randomUUID()).run();
    const model = (provider, mode) => db.prepare(`INSERT INTO ds_models
      (id,provider,external_id,discovered_name,enabled,mode,percent,rollout_key,operation_id)
      VALUES(?,?,'fixture-openai-chat','Synthetic OpenAI',0,?,0,?,?)`)
      .bind(randomUUID(),provider,mode,randomBytes(32).toString("base64url"),randomUUID()).run();
    const generation = (provider, protocol) => db.prepare(`INSERT INTO ds_generation_events
      (id,user_id,model_id,provider,model_revision,credential_revision,purpose,started_at,lease_until,thinking_protocol)
      VALUES(?,?,?, ?,1,1,'model_test',100,150,?)`)
      .bind(randomUUID(),fixture.bob,randomUUID(),provider,protocol).run();
    await assert.rejects(() => registry("unsupported"), /CHECK constraint failed/u);
    await registry("openai");
    await model("openai", "admins");
    await assert.rejects(() => model("openai", "all"), /CHECK constraint failed/u);
    await generation("openai", "openai-responses");
    await assert.rejects(() => generation("unsupported", "openai-responses"), /CHECK constraint failed/u);
    await assert.rejects(() => generation("openai", "openai-unverified-protocol"), /CHECK constraint failed/u);
    await assert.rejects(() => db.prepare("UPDATE ds_models SET rollout_key=? WHERE provider='deepseek'")
      .bind(randomBytes(32).toString("base64url")).run(), /DS_MODEL_IDENTITY_IMMUTABLE/u);
    await assert.rejects(() => db.prepare("DELETE FROM ds_model_events WHERE provider='deepseek'").run(), /DS_MODEL_AUDIT_IMMUTABLE/u);
    await assert.rejects(() => db.prepare("DELETE FROM ds_web_standalone_calls").run(), /DS_WEB_DISPATCH_RETAINED/u);
    await assert.rejects(() => db.prepare("UPDATE ds_web_standalone_calls SET state='no_charge'").run(), /DS_WEB_DISPATCH_IMMUTABLE/u);
    assert.deepEqual(await rows(db, "SELECT * FROM ds_openai_budget_periods"), []);
    assert.deepEqual(await rows(db, "SELECT * FROM ds_openai_price_versions"), []);
    assert.deepEqual(await rows(db, "SELECT * FROM ds_openai_usage_reservations"), []);
  });
});
