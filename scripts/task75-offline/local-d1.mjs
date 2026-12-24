// This compatibility check accepts only migrated, read-only memory SQLite fixtures.
// The destination is always disposable and created here. There is no remote D1 argument.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_splitSqlQuery } from "wrangler";
import { randomUUID } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const id = (name) => '"' + name.replaceAll('"', '""') + '"';
function requireMatch(condition, code) {
  if (!condition) throw new Error(code);
}
async function batches(db, statements, size = 48) {
  const output = [];
  for (let i = 0; i < statements.length; i += size)
    output.push(...(await db.batch(statements.slice(i, i + size))));
  return output;
}

function describe(source) {
  const names = source
    .prepare(
      "SELECT name,wr FROM pragma_table_list WHERE schema='main' AND type='table' AND (name NOT GLOB 'sqlite_*' OR name='sqlite_sequence') ORDER BY name='sqlite_sequence',name",
    )
    .all();
  return names.map(({ name, wr }) => {
    const fields = source
      .prepare("SELECT * FROM pragma_table_xinfo(?) WHERE hidden=0 ORDER BY cid")
      .all(name);
    const columns = fields.map((f) => f.name);
    const primary = fields.filter((f) => f.pk).sort((x, y) => x.pk - y.pk);
    if (!wr && !(primary.length === 1 && primary[0].type.toUpperCase() === "INTEGER"))
      columns.unshift("_rowid_");
    const order = wr ? primary.map((c) => c.name) : ["_rowid_"];
    const projection = columns.map(
      (column, i) => "typeof(" + id(column) + ")||':'||hex(CAST(" + id(column) + " AS BLOB)) AS c" + i,
    );
    const compare =
      "SELECT " + projection.join(",") + " FROM " + id(name) + " ORDER BY " + order.map(id).join(",");
    return { name, columns, compare };
  });
}

function insertRows(source, db, name, columns) {
  const query = source.prepare("SELECT " + columns.map(id).join(",") + " FROM " + id(name));
  query.setReadBigInts(true);
  query.setReturnArrays(true);
  return query.all().map((row) => {
    const placeholders = row.map((value) => (typeof value === "bigint" ? "CAST(? AS INTEGER)" : "?"));
    const values = row.map((value) => (typeof value === "bigint" ? value.toString() : value));
    return db
      .prepare(
        "INSERT INTO " +
          id(name) +
          "(" +
          columns.map(id).join(",") +
          ") VALUES(" +
          placeholders.join(",") +
          ")",
      )
      .bind(...values);
  });
}

async function install(source, db, site) {
  const tables = describe(source);
  const schema = source
    .prepare(
      "SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid",
    )
    .all();
  const allowed = new Set(tables.map((x) => x.name));
  const search =
    site === "aeris" ? ["task48_knowledge_fts"] : ["ds_history_index_fts", "ds_history_index_short_fts"];
  const definitions = schema.filter(
    (x) => x.type === "table" && (allowed.has(x.name) || search.includes(x.name)),
  );
  // Exclude shadow tables and automatic indexes. Explicit unique indexes must exist for FK references.
  await batches(
    db,
    definitions.map((x) => db.prepare(x.sql)),
  );
  await batches(
    db,
    schema.filter((x) => x.type === "index").map((x) => db.prepare(x.sql)),
  );
  const rows = [db.prepare("PRAGMA defer_foreign_keys=ON")];
  for (const { name, columns } of tables) {
    if (name === "sqlite_sequence") rows.push(db.prepare("DELETE FROM sqlite_sequence"));
    rows.push(...insertRows(source, db, name, columns));
  }
  // One transaction for this small fixture. A larger source needs an independently
  // checked chunk plan; splitting this batch would release deferred constraints.
  await db.batch(rows);
  if (site === "aeris") {
    await batches(
      db,
      insertRows(source, db, search[0], ["chunk_id", "doc_id", "user_id", "title_tokens", "content_tokens"]),
    );
  } else {
    for (const name of search) {
      await db.prepare("INSERT INTO " + name + "(" + name + ",rank) VALUES('secure-delete',1)").run();
      await db.prepare("INSERT INTO " + name + "(" + name + ") VALUES('rebuild')").run();
    }
  }
  await batches(
    db,
    schema.filter((x) => x.type === "view").map((x) => db.prepare(x.sql)),
  );
  await batches(
    db,
    schema.filter((x) => x.type === "trigger").map((x) => db.prepare(x.sql)),
  );
  const counts = await db
    .prepare(
      "SELECT type,name FROM sqlite_schema WHERE type IN ('trigger','view','index') AND sql IS NOT NULL ORDER BY type,name",
    )
    .all();
  const sourceCounts = source
    .prepare(
      "SELECT type,name FROM sqlite_schema WHERE type IN ('trigger','view','index') AND sql IS NOT NULL ORDER BY type,name",
    )
    .all();
  requireMatch(JSON.stringify(counts.results) === JSON.stringify(sourceCounts), "D1_SCHEMA");
  const results = await batches(
    db,
    tables.map((item) => db.prepare(item.compare)),
  );
  for (const [index, item] of tables.entries()) {
    requireMatch(
      JSON.stringify(results[index].results) === JSON.stringify(source.prepare(item.compare).all()),
      "D1_ROW_MISMATCH_" + item.name,
    );
  }
  requireMatch((await db.prepare("PRAGMA foreign_key_check").all()).results.length === 0, "D1_FK");
  requireMatch((await db.prepare("PRAGMA quick_check").first("quick_check")) === "ok", "D1_QUICK_CHECK");
  for (const name of search) {
    if (site === "ds")
      await db.prepare("INSERT INTO " + name + "(" + name + ",rank) VALUES('integrity-check',1)").run();
    else await db.prepare("INSERT INTO " + name + "(" + name + ") VALUES('integrity-check')").run();
  }
  const probes =
    site === "aeris"
      ? ["SELECT chunk_id FROM task48_knowledge_fts WHERE task48_knowledge_fts MATCH 'needle'"]
      : [
          "SELECT rowid FROM ds_history_index_fts WHERE ds_history_index_fts MATCH 'lantern'",
          "SELECT rowid FROM ds_history_index_short_fts WHERE ds_history_index_short_fts MATCH 'ax'",
          "SELECT owner_id,paid_micros,gift_micros,reserved_micros,available_micros FROM ds_wallet_split_balances ORDER BY owner_id",
          "SELECT id,user_id,maximum_micros FROM ds_wallet_holds WHERE state='unknown' ORDER BY id",
        ];
  for (const sql of probes) {
    const expected = source.prepare(sql).all();
    requireMatch(
      expected.length && JSON.stringify((await db.prepare(sql).all()).results) === JSON.stringify(expected),
      "D1_PROBE",
    );
  }
  return { site, tables: tables.length, indexes: search.length, quickCheck: true, foreignKeys: true };
}

function checkSource(source, site) {
  requireMatch(
    ["aeris", "ds"].includes(site) &&
      source.prepare("PRAGMA query_only").get().query_only === 1 &&
      source
        .prepare("PRAGMA database_list")
        .all()
        .every((record) => record.file === ""),
    "MEMORY_ONLY",
  );
}

function isolated() {
  return new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {fetch(){return new Response(null)}}",
      compatibilityDate: "2026-11-17",
      d1Databases: { DB: randomUUID() },
      d1Persist: false,
      cf: false,
      outboundService() {
        throw new Error("OFFLINE_ONLY");
      },
    }),
  );
}

export async function localD1Rehearsal(source, site) {
  checkSource(source, site);
  const mf = isolated();
  try {
    return await install(source, await mf.getD1Database("DB"), site);
  } finally {
    await mf.dispose();
  }
}

async function apply(db, directory, prefix) {
  const names = readdirSync(directory).filter((n) => n.startsWith(prefix + "_") && n.endsWith(".sql"));
  requireMatch(names.length === 1, "AMBIGUOUS_MIGRATION");
  const sql = readFileSync(join(directory, names[0]), "utf8");
  await db.batch(unstable_splitSqlQuery(sql).map((q) => db.prepare(q)));
}

export async function cutoverRehearsal(aeris, ds, aerisMigrations) {
  checkSource(aeris, "aeris");
  checkSource(ds, "ds");
  const dsMigrations = fileURLToPath(new URL("../../migrations/", import.meta.url));
  const a = isolated(),
    b = isolated();
  try {
    const adb = await a.getD1Database("DB"),
      ddb = await b.getD1Database("DB");
    const before = [await install(aeris, adb, "aeris"), await install(ds, ddb, "ds")];
    const stamps = [];
    const verify = async (stage) => {
      for (const [db, source, queries] of [
        [
          adb,
          aeris,
          [
            "SELECT id,deleted FROM task12_users ORDER BY id",
            "SELECT * FROM task13_payment_orders ORDER BY id",
          ],
        ],
        [
          ddb,
          ds,
          [
            "SELECT * FROM aeris_identities ORDER BY issuer,subject",
            "SELECT rowid,* FROM ds_wallet_orders ORDER BY rowid",
            "SELECT * FROM ds_wallet_postings ORDER BY id",
            "SELECT * FROM ds_wallet_holds ORDER BY id",
            "SELECT owner_id,paid_micros,gift_micros,reserved_micros,available_micros,gift_reserved_micros,frozen_micros FROM ds_wallet_split_balances ORDER BY owner_id",
          ],
        ],
      ]) {
        for (const sql of queries)
          requireMatch(
            JSON.stringify((await db.prepare(sql).all()).results) ===
              JSON.stringify(source.prepare(sql).all()),
            "CUTOVER_DRIFT_" + stage,
          );
        requireMatch(
          (await db.prepare("PRAGMA foreign_key_check").all()).results.length === 0 &&
            (await db.prepare("PRAGMA quick_check").first("quick_check")) === "ok",
          "CUTOVER_INTEGRITY",
        );
      }
      const total = await ddb
        .prepare(
          "SELECT COUNT(*) AS n,SUM(maximum_micros) AS amount FROM ds_wallet_holds WHERE state='unknown'",
        )
        .first();
      requireMatch(total.n === 3 && total.amount === 330380, "UNKNOWN_CHANGED");
      stamps.push(stage);
    };
    await verify("restored");
    const started = Date.now();
    await apply(ddb, dsMigrations, "0093");
    const finished = Date.now();
    await verify("ds-0093");
    const lot = await ddb
      .prepare("SELECT expires_at FROM ds_wallet_gift_lots WHERE id='legacy:only-synthetic'")
      .first("expires_at");
    requireMatch(lot >= started + 7776000000 && lot <= finished + 7776000000, "EXPIRY_BOUNDARY");
    const checks = readFileSync(new URL("../../docs/task68/reconcile.sql", import.meta.url), "utf8")
      .split(";")
      .filter((part) => part.trim())
      .slice(0, 5);
    requireMatch(checks.length === 5, "NO_RECONCILIATION");
    for (const query of checks)
      requireMatch(Object.values(await ddb.prepare(query).first())[0] === 0, "CUTOVER_LEDGER");
    for (const version of ["0068", "0069"]) {
      await apply(adb, aerisMigrations, version);
      await verify("aeris-" + version);
    }
    requireMatch(
      (await ddb
        .prepare("SELECT gift_bonus_micros FROM ds_wallet_orders WHERE id='terms'")
        .first("gift_bonus_micros")) === 122000000,
      "HISTORIC_TERMS",
    );
    await ddb
      .prepare(
        "INSERT INTO ds_wallet_orders(id,user_id,provider,amount_micros,operation_key,created_at,gift_bonus_micros) VALUES('new','second','alipay',888000000,'recharge-b:new',?,112000000)",
      )
      .bind(Date.now())
      .run();
    requireMatch(
      (await ddb
        .prepare("SELECT gift_bonus_micros FROM ds_wallet_orders WHERE id='new'")
        .first("gift_bonus_micros")) === 112000000,
      "NEW_TERMS",
    );
    return { before, stamps, oldBonus: 122000000, newBonus: 112000000 };
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
  }
}
