import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { migrationNames } from "../db/migrations.mjs";

// Opt-in network acceptance. Uses the production UI, actual API router and a fresh local database.
const root = fileURLToPath(new URL("../../", import.meta.url));
const out = await mkdtemp(join(tmpdir(), "ds-task26-catalog-"));
const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
async function bundle(contents) {
  const result = await build({ stdin: { contents, resolveDir: root }, platform: "neutral",
    format: "esm", mainFields: ["module", "main"], bundle: true, write: false });
  return result.outputFiles[0].text;
}
const sync = await bundle('export * from "./server/ds-pricing/daily"; export { beijingPricingDay } from "./server/ds-pricing/store";');
const { synchronizePriceCatalog, beijingPricingDay } = await import("data:text/javascript;base64," + Buffer.from(sync).toString("base64"));
const script = await bundle('import {onRequest} from "./functions/api/[[path]]"; '
  + 'export default {fetch(request,env,ctx){return onRequest({request,env,waitUntil:ctx.waitUntil.bind(ctx)});}}');
const app = new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: "2026-11-18",
  host: "127.0.0.1", port: 0, bindings: { DS_ENV: "local" }, d1Databases: { DB: randomUUID() },
  assets: { directory: join(root, "dist"), run_worker_first: ["/api/*"], routerConfig: { has_user_worker: true },
    assetConfig: { not_found_handling: "single-page-application" } },
}));
try {
  const db = await app.getD1Database("DB");
  const migrations = join(root, "migrations");
  const files = (await migrationNames(migrations)).map(name => join(migrations, name));
  for (const file of files) {
    const sql = unstable_splitSqlQuery(await readFile(file, "utf8"));
    await db.batch(sql.map(statement => db.prepare(statement)));
  }
  const results = await synchronizePriceCatalog(db, beijingPricingDay(Date.now()));
  console.table(results);
  const origin = await app.ready;
  const response = await fetch(new URL("/api/prices", origin));
  assert.equal(response.status, 200);
  const catalog = await response.json();
  await writeFile(join(out, "catalog.json"), JSON.stringify(catalog, null, 2));
  const browser = await chromium.launch({ executablePath: process.env.DS_TASK11_CHROMIUM });
  try {
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      for (const colorScheme of ["light", "dark"]) {
        const page = await browser.newPage({ viewport: { width, height }, colorScheme, locale: "zh-CN",
          isMobile: width === 390, hasTouch: width === 390 });
        const delivered = page.waitForResponse(reply => new URL(reply.url()).pathname === "/api/prices");
        await page.goto(new URL("/pricing", origin).href);
        assert.deepEqual(await (await delivered).json(), catalog);
        await page.getByRole("heading", { name: "DeepSeek Flash", exact: true }).waitFor();
        assert.equal(await page.locator("tbody th[scope=row]").count(), catalog.rows.length);
        await page.getByRole("searchbox", { name: "搜索价目表" }).fill("gemini-3.1-flash-lite");
        const table = page.getByRole("table", { name: "Gemini · gemini-3.1-flash-lite价目", exact: true });
        for (const label of ["图片输入", "文档输入"]) {
          for (const hit of ["缓存命中", "缓存未命中"]) {
            await table.getByRole("rowheader", { name: label + "（" + hit + "）", exact: true }).waitFor();
          }
        }
        const row = table.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "文档输入（缓存命中）" }) });
        const disclosure = row.getByRole("button", { name: "计入缓存读取" });
        if (width === 390) await disclosure.tap();
        else await disclosure.press("Enter");
        await table.getByText("归属价格版本", { exact: true }).waitFor();
        assert.equal(await page.locator("html").evaluate(node => node.scrollWidth <= node.clientWidth), true);
        await page.screenshot({ path: join(out, `catalog-${width}-${colorScheme}.png`) });
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`Captured ${catalog.rows.length} rows and four screenshots in ${out}`);
} finally {
  await app.dispose();
}
