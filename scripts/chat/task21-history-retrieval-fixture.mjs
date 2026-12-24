import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { cookies } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { migrationNames } from "../db/migrations.mjs";
import { seedHistoryCorpus } from "./task21-history-retrieval-corpus.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const migrations = join(root, "migrations");
const origin = "http://127.0.0.1:9124";
export const corpusScale = process.env.DS_TASK21_EVAL_SCALE === "bulk" ? "bulk" : "compact";

const instrumentedWorker = [
  'import { onRequest } from "./functions/api/[[path]].ts";',
  'function meter(db, costs) {',
  '  const internal = new WeakMap();',
  '  const record = result => {',
  '    costs.statements++;',
  '    costs.rowsRead += result.meta.rows_read ?? 0;',
  '    costs.rowsWritten += result.meta.rows_written ?? 0;',
  '    if (result.meta.rows_read === undefined || result.meta.rows_written === undefined) costs.unmeasured++;',
  '    return result;',
  '  };',
  '  function wrap(statement) {',
  '    const wrapper = {',
  '      bind: (...parameters) => wrap(statement.bind(...parameters)),',
  '      all: () => statement.all().then(record),',
  '      run: () => statement.run().then(record),',
  '      async first(column) {',
  '        const row = (await statement.all().then(record)).results[0];',
  '        if (!row) return null;',
  '        if (column === undefined) return row;',
  '        if (!Object.hasOwn(row,column)) throw new Error("D1_COLUMN_NOTFOUND");',
  '        return row[column];',
  '      },',
  '      raw(...args) { costs.unmeasured++; return statement.raw(...args); },',
  '    };',
  '    internal.set(wrapper, statement);',
  '    return wrapper;',
  '  }',
  '  return {',
  '    prepare: sql => wrap(db.prepare(sql)),',
  '    async batch(statements) { return (await db.batch(statements.map(st => internal.get(st)))).map(record); },',
  '    withSession: (...args) => meter(db.withSession(...args), costs),',
  '  };',
  '}',
  'export default { async fetch(request, env, ctx) {',
  '  const costs = { statements:0, rowsRead:0, rowsWritten:0, unmeasured:0 };',
  '  const response = await onRequest({ request, env: { ...env, DB: meter(env.DB,costs) }, waitUntil: ctx.waitUntil.bind(ctx) });',
  '  const headers = new Headers(response.headers);',
  '  headers.set("X-Task21-D1-Meta",JSON.stringify(costs));',
  '  return new Response(response.body,{status:response.status,headers});',
  '} };',
].join("\n");

async function migrated(db, names) {
  const digests = {};
  for (const name of names) {
    const source = await readFile(join(migrations, name), "utf8");
    const sql = unstable_splitSqlQuery(source);
    const ledger = db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name);
    await db.batch([...sql.map(statement => db.prepare(statement)), ledger]);
    digests[name] = createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex");
  }
  return digests;
}

export async function fixture(t, { through = Infinity, extraRecords = [], extraBindings = {}, supplier } = {}) {
  const releases = [];
  t.after(async () => { for (const release of releases.reverse()) await release(); });
  const identity = await startProvider(releases, undefined, { rollingGrants: true });
  identity.register(origin);
  const identityBindings = identity.bindings(origin);
  const endpoint = identityBindings.AERIS_ISSUER + "/api/internal/ds-identity/v1";
  const { outputFiles } = await build({
    stdin: { contents: instrumentedWorker, resolveDir: root, loader: "ts" },
    bundle: true, write: false, format: "esm", platform: "neutral", mainFields: ["module", "main"],
  });
  const attemptedProviderCalls = [];
  const worker = new Miniflare(convertV4MiniflareOptions({
    name: "task21-isolated-retrieval-evaluation",
    modules: true, script: outputFiles[0].text, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
    bindings: { ...identityBindings, DS_ENV: "local", DS_HISTORY_RETRIEVAL_ENABLED: "true",
      DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true", DS_USER_MEMORY_ENABLED: "true",
      DS_ROLE_MEMORY_ENABLED: "true", DS_CONVERSATION_MEMORY_ENABLED: "true", ...extraBindings },
    outboundService: async request => {
      if (request.url === endpoint) return fetch(endpoint, { method: "POST", headers: request.headers, body: await request.text() });
      attemptedProviderCalls.push(new URL(request.url).origin);
      if (supplier) return supplier(request);
      return new Response(null, { status: 502 });
    },
  }));
  releases.push(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  const names = (await migrationNames(migrations)).filter(name => Number(name.slice(0, 4)) <= through);
  const pending = names.filter(name => Number(name.slice(0, 4)) >= 42);
  assert.ok(pending.length > 0, "Task 21 migration required");
  await db.prepare("CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE)").run();
  await migrated(db, names.filter(name => !pending.includes(name)));

  async function call(actor, path, { method = "GET", data, code = 200, headers: extra = {}, raw = false } = {}) {
    const headers = { Origin: origin, "X-DS-CSRF": "1", ...extra,
      ...(data === undefined ? {} : { "Content-Type": "application/json" }),
      ...(actor ? { Cookie: actor.cookie.join("; "), "X-DS-Account-Context": actor.accountContext } : {}) };
    const started = performance.now();
    const response = await worker.dispatchFetch(origin + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
    const payload = response.status === 204 ? null : raw ? await response.text() : await response.json();
    assert.equal(response.status, code, method + " " + path + " " + JSON.stringify(payload));
    const measured = JSON.parse(response.headers.get("X-Task21-D1-Meta"));
    return { payload, response, measured, elapsedMs: performance.now() - started };
  }

  async function login(name) {
    const signIn = await call(null, "/api/auth/login", { method: "POST", data: { username: name, secret: fixturePassword } });
    assert.equal(signIn.payload.stage, "authenticated");
    const cookie = cookies(signIn.response).filter(value => value.startsWith("__Host-ds-session="));
    assert.equal(cookie.length, 1);
    const session = await call(null, "/api/auth/session", { headers: { Cookie: cookie[0] } });
    assert.equal(session.payload.status, "authenticated");
    return { ...session.payload, cookie };
  }

  const owner = await login("task21-fixture-owner");
  const peer = await login("task21-fixture-peer");
  for (const [name, actor] of [["owner", owner], ["peer", peer]]) {
    await db.batch([
      db.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
        .bind(name + "@example.test", "2026-11-25T08:00:00.000Z", actor.userId),
      db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
        .bind(actor.userId, eligibilityTerms.version),
    ]);
    const ready = await call(actor, "/api/account/eligibility");
    const activation = await call(actor, "/api/account/eligibility", { method: "POST", data: { context: ready.payload.context } });
    assert.equal(activation.payload.status, "READY");
  }
  const seeded = await seedHistoryCorpus(db, { owner: owner.userId, peer: peer.userId }, corpusScale, "task21-eval", extraRecords);
  const migrationHashes = await migrated(db, pending);
  return { db, owner, peer, call, login, seeded, pending, migrationHashes, attemptedProviderCalls };
}
