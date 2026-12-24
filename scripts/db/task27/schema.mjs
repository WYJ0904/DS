import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { unstable_splitSqlQuery } from "wrangler";
import { projectMigrations } from "../local.mjs";
import { migrationNames } from "../migrations.mjs";

export const usageBaseline = "0067_ds_supplier_call_reviews.sql";

// Let an isolated fixture insert historical records between two real migration prefixes.
// Record each whole file with its ledger row in the same transaction.
export async function applyFixtureMigrations(db, through) {
  const names = await migrationNames(projectMigrations);
  const end = through === undefined ? names.length : names.indexOf(through) + 1;
  assert.ok(end > 0, "Unknown fixture migration " + through);
  await db.prepare("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, "
    + "name TEXT UNIQUE NOT NULL, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)").run();
  const { results } = await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all();
  assert.deepEqual(results.map(row => row.name), names.slice(0, results.length));
  assert.ok(results.length <= end, "Fixture already migrated past its requested prefix");
  for (const name of names.slice(results.length, end)) {
    const sql = await readFile(join(projectMigrations, name), "utf8");
    await db.batch([...unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)),
      db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name)]);
  }
}
