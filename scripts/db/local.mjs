import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getPlatformProxy } from "wrangler";
import { migrationLedger, migrationNames } from "./migrations.mjs";

const execFileAsync = promisify(execFile);
const wranglerBin = fileURLToPath(new URL("./bin/wrangler.js", import.meta.resolve("wrangler/package.json")));
export const projectConfig = fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url));
export const projectMigrations = join(dirname(projectConfig), "migrations");
const projectState = join(dirname(projectConfig), ".wrangler", "state");

export async function openLocalDatabase({ configPath = projectConfig, statePath }) {
  const proxy = await getPlatformProxy({
    configPath,
    remoteBindings: false,
    // Wrangler's --persist-to adds v3. The platform proxy takes the full path.
    persist: { path: join(statePath, "v3") },
  });
  return { database: proxy.env.DB, dispose: () => proxy.dispose() };
}

export async function withLocalDatabase(options, action) {
  const { database, dispose } = await openLocalDatabase(options);
  try {
    return await action(database);
  } finally {
    await dispose();
  }
}

export async function migrateLocal({ configPath = projectConfig, statePath = projectState } = {}) {
  const names = await migrationNames(join(dirname(configPath), "migrations"));
  const inspect = () => withLocalDatabase({ configPath, statePath }, (db) => migrationLedger(db, names));
  const before = await inspect();

  let output;
  try {
    output = await execFileAsync(process.execPath, [
      wranglerBin, "d1", "migrations", "apply", "DB",
      "--local", "--config", configPath, "--persist-to", statePath,
    ], { cwd: dirname(configPath), maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    let ledger;
    try {
      ledger = await inspect();
    } catch (inspectionError) {
      throw new AggregateError([error, inspectionError], "Wrangler failed and the local migration version could not be verified");
    }
    throw new Error(`Wrangler failed. Last verified local migration version: ${ledger.at(-1)?.name ?? '0'}`, { cause: error });
  }

  const after = await inspect();
  assert.deepEqual(after.map(({ name }) => name), names, "Local D1 did not reach the expected migration version");
  assert.deepEqual(after.slice(0, before.length), before, "Previous migration records changed");
  return { before, after, ...output };
}
