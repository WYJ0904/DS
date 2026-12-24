import assert from "node:assert/strict";
import { appendFile, cp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, memory, seedDatabase } from "./fixtures.mjs";
import { migrateLocal, projectMigrations, withLocalDatabase } from "./local.mjs";
import { initialMigration, migrationLedger, migrationNames, roleKeyMigration, rows } from "./migrations.mjs";
import { appData, migrationProject, snapshot, temporaryDirectory } from "./test-database.mjs";

for (const { files, error, label } of [
  { label: "an invalid filename", files: ["02-Bad.SQL"], error: /Invalid migration filename/ },
  { label: "a duplicate version", files: ["0002_first.sql", "0002_second.sql"], error: /gap or duplicate/ },
  { label: "a version gap", files: ["0003_gap.sql"], error: /Expected migration version 0002/ },
]) {
  test(`migration validation rejects ${label}`, async (t) => {
    const { migrations } = await migrationProject(await temporaryDirectory(t), [initialMigration]);
    for (const file of files) {
      await writeFile(join(migrations, file), "SELECT 1;\n");
    }
    await assert.rejects(() => migrationNames(migrations), error);
  });
}

test("migration validation rejects absent, edited or empty migration files", async (t) => {
  const { migrations } = await migrationProject(await temporaryDirectory(t), [roleKeyMigration]);
  await assert.rejects(() => migrationNames(migrations), /Missing deployed initial migration/);

  await cp(join(projectMigrations, initialMigration), join(migrations, initialMigration));
  await writeFile(join(migrations, roleKeyMigration), "-- no statements\n/* comment */ ;\n");
  await assert.rejects(() => migrationNames(migrations), /Empty migration: 0002/);

  await appendFile(join(migrations, initialMigration), "\n-- Changed after deployment\n");
  await assert.rejects(() => migrationNames(migrations), /Deployed migration 0001_initial.sql was modified/);
});

test("a fresh D1 reaches the current version and Wrangler skips every applied migration on rerun", async (t) => {
  const statePath = join(await temporaryDirectory(t), "state");
  const expected = await migrationNames(projectMigrations);
  const { before, after } = await migrateLocal({ statePath });
  assert.deepEqual(before, []);
  assert.deepEqual(after.map(({ name }) => name), expected);
  assert.ok(expected.includes(roleKeyMigration), "The role key migration must be present");

  const baseline = await withLocalDatabase({ statePath }, async (db) => {
    await seedDatabase(db);
    return snapshot(db);
  });
  const second = await migrateLocal({ statePath });
  assert.match(second.stdout, /No migrations to apply/);
  assert.deepEqual(second.before, after);
  assert.deepEqual(second.after, after);
  assert.deepEqual(await withLocalDatabase({ statePath }, snapshot), baseline);
});

test("a populated 0001 D1 upgrades with all legacy data and the existing ledger record intact", async (t) => {
  const previous = await migrationProject(await temporaryDirectory(t), [initialMigration]);
  const { after: originalLedger } = await migrateLocal(previous);
  const originalData = await withLocalDatabase(previous, async (db) => {
    await seedDatabase(db);
    // Version 0001 allowed blank role keys. Preserve the row and allow a correction.
    await memory(db, { id: "ds-test-role-legacy", scope: "role", roleKey: "" }).run();
    return appData(db);
  });

  const expected = await migrationNames(projectMigrations);
  for (const name of expected.slice(1)) {
    await cp(join(projectMigrations, name), join(previous.migrations, name));
  }
  const { before, after } = await migrateLocal(previous);
  assert.deepEqual(before, originalLedger);
  assert.deepEqual(after.map(({ name }) => name), expected);
  assert.deepEqual(await withLocalDatabase(previous, appData), originalData);

  await withLocalDatabase(previous, async (db) => {
    await assert.rejects(() => db.prepare("UPDATE memory_entries SET content = 'Changed' WHERE id = 'ds-test-role-legacy'").run(),
      /Role memory requires a nonblank role_key/);
    await db.prepare("UPDATE memory_entries SET role_key = ? WHERE id = 'ds-test-role-legacy'").bind(fixture.roleKey).run();
    assert.deepEqual(await rows(db, "SELECT role_key FROM memory_entries WHERE id = 'ds-test-role-legacy'"),
      [{ role_key: fixture.roleKey }]);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});

test("a file recorded in the actual D1 ledger cannot disappear from the migration directory", async (t) => {
  const names = await migrationNames(projectMigrations);
  const project = await migrationProject(await temporaryDirectory(t), names);
  await migrateLocal(project);
  const baseline = await withLocalDatabase(project, snapshot);
  await rm(join(project.migrations, names.at(-1)));
  await assert.rejects(() => migrateLocal(project), /Missing migration file recorded in d1_migrations/);
  assert.deepEqual(await withLocalDatabase(project, snapshot), baseline);
});

test("an unordered ledger or a ledger claiming an absent schema cannot pass preflight", async (t) => {
  const project = await migrationProject(await temporaryDirectory(t), [initialMigration]);
  await migrateLocal(project);
  await cp(join(projectMigrations, roleKeyMigration), join(project.migrations, roleKeyMigration));
  await withLocalDatabase(project, (db) =>
    db.prepare("UPDATE d1_migrations SET name = ? WHERE id = 1").bind(roleKeyMigration).run(),
  );
  await assert.rejects(() => migrateLocal(project), /ordered prefix/);

  await withLocalDatabase(project, (db) => db.batch([
    db.prepare("UPDATE d1_migrations SET name = ? WHERE id = 1").bind(initialMigration),
    db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(roleKeyMigration),
  ]));
  await assert.rejects(() => migrateLocal(project), /ledger and schema disagree on trigger/);
});

test("a failing migration rolls back its own SQL, preserves prior migrations, and supports restore and retry", async (t) => {
  const names = await migrationNames(projectMigrations);
  const directory = await temporaryDirectory(t);
  const project = await migrationProject(directory, names);
  await migrateLocal(project);
  const baseline = await withLocalDatabase(project, async (db) => {
    await seedDatabase(db);
    return snapshot(db);
  });
  // Copy closed local D1 state, including the schema, ledger and any SQLite sidecar files.
  const backup = join(directory, "backup");
  await cp(project.statePath, backup, { recursive: true });

  const fixtureName = (offset, name) => `${String(names.length + offset).padStart(4, "0")}_${name}.sql`;
  const preceding = fixtureName(1, "recovery_first");
  const failing = fixtureName(2, "recovery_failure");
  const following = fixtureName(3, "recovery_last");
  await writeFile(join(project.migrations, preceding), `
    CREATE TABLE recovery_probe (value TEXT NOT NULL) STRICT;
    INSERT INTO recovery_probe VALUES ('first completed');
  `);
  await writeFile(join(project.migrations, failing), `
    CREATE TABLE failure_probe (id TEXT PRIMARY KEY) STRICT;
    UPDATE conversations SET title = 'Uncommitted change';
    INSERT INTO users (id) VALUES ('${fixture.alice}');
  `);
  await writeFile(join(project.migrations, following), `
    INSERT INTO recovery_probe VALUES ('last completed');
  `);
  const allNames = await migrationNames(project.migrations);

  await assert.rejects(() => migrateLocal(project), (error) => {
    assert.ok(error.message.endsWith(`Last verified local migration version: ${preceding}`));
    assert.match(error.cause.stderr, /UNIQUE constraint failed: users\.id/i);
    return true;
  });

  await withLocalDatabase(project, async (db) => {
    const ledger = await migrationLedger(db, allNames);
    assert.deepEqual(ledger.slice(0, names.length), baseline.ledger);
    assert.deepEqual(ledger.map(({ name }) => name), [...names, preceding]);
    assert.deepEqual(await rows(db, "SELECT value FROM recovery_probe"), [{ value: "first completed" }]);
    assert.deepEqual(await rows(db, "SELECT name FROM sqlite_schema WHERE name = 'failure_probe'"), []);
    assert.deepEqual(await appData(db), baseline.data);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });

  const restored = join(directory, "restored");
  await cp(backup, restored, { recursive: true });
  await withLocalDatabase({ statePath: restored }, async (db) => {
    assert.deepEqual(await snapshot(db), baseline);
    assert.deepEqual(await rows(db, "PRAGMA quick_check"), [{ quick_check: "ok" }]);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
  const noChange = await migrateLocal({ statePath: restored });
  assert.deepEqual(noChange.after, baseline.ledger);

  // Only the unrecorded synthetic file is replaced for the retry.
  await writeFile(join(project.migrations, failing), "INSERT INTO recovery_probe VALUES ('retry completed');\n");
  const retry = await migrateLocal(project);
  assert.deepEqual(retry.after.map(({ name }) => name), allNames);
  await withLocalDatabase(project, async (db) => {
    assert.deepEqual(await rows(db, "SELECT value FROM recovery_probe ORDER BY rowid"), [
      { value: "first completed" }, { value: "retry completed" }, { value: "last completed" },
    ]);
    assert.deepEqual(await appData(db), baseline.data);
  });
});
