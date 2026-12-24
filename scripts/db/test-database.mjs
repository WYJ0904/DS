import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateLocal, projectConfig, projectMigrations, withLocalDatabase } from "./local.mjs";
import { baseTables, migrationNames, rows } from "./migrations.mjs";
import { applyFixtureMigrations } from "./task27/schema.mjs";

export async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "ds-d1-test-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  return directory;
}

export async function migrationProject(directory, names) {
  const configPath = join(directory, "wrangler.jsonc");
  const migrations = join(directory, "migrations");
  await cp(projectConfig, configPath);
  await mkdir(migrations);
  for (const name of names) {
    await cp(join(projectMigrations, name), join(migrations, name));
  }
  return { configPath, statePath: join(directory, "state"), migrations };
}

export async function migratedState(directory, through) {
  if (through) {
    const names = await migrationNames(projectMigrations);
    const count = names.indexOf(through) + 1;
    if (!count) throw Error("Unknown fixture migration " + through);
    const project = await migrationProject(directory, names.slice(0, count));
    await migrateLocal(project);
    return project.statePath;
  }
  const statePath = join(directory, "state");
  await migrateLocal({ statePath });
  return statePath;
}

export async function migratedFixtureState(directory) {
  const statePath = join(directory, "state");
  await withLocalDatabase({ statePath }, applyFixtureMigrations);
  return statePath;
}

export async function databaseCopy(t, source, action) {
  const statePath = join(await temporaryDirectory(t), "state");
  await cp(source, statePath, { recursive: true });
  return withLocalDatabase({ statePath }, action);
}

export async function appData(db) {
  const data = {};
  for (const table of baseTables) {
    const order = table === "aeris_identities" ? "issuer, subject" : "id";
    const columns = table === "conversations" ? "id,user_id,role_key,title,created_at,updated_at" : "*";
    data[table] = await rows(db, `SELECT ${columns} FROM ${table} ORDER BY ${order}`);
  }
  return data;
}

export async function snapshot(db) {
  return {
    schema: await rows(db, "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name"),
    ledger: await rows(db, "SELECT * FROM d1_migrations ORDER BY id"),
    data: await appData(db),
  };
}
