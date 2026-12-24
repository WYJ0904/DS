import assert from "node:assert/strict";
import { migrateLocal, projectMigrations } from "./local.mjs";
import { migrationNames } from "./migrations.mjs";

const command = process.argv[2];
assert.equal(process.argv.length, 3, "Use check or migrate without additional arguments");

if (command === "check") {
  console.log(`Verified migration files: ${(await migrationNames(projectMigrations)).join(', ')}`);
} else {
  assert.equal(command, "migrate", "Use check or migrate");
  const { after, stdout, stderr } = await migrateLocal();
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  console.log(`Verified local D1 migration version: ${after.at(-1).name}`);
}
