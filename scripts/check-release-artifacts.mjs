import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const [publicDirectory = "dist", workerInput = ".wrangler/pages-worker.js", ...extra] = process.argv.slice(2);
assert.equal(extra.length, 0, "Usage: node scripts/check-release-artifacts.mjs [asset-directory] [worker-file-or-directory]");
const assetRoot = resolve(publicDirectory);
const workerRoot = resolve(workerInput);

async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(path));
    else {
      assert.ok(entry.isFile(), "Release output must contain regular files only");
      result.push(path);
    }
  }
  return result.sort();
}

const assetFiles = await files(assetRoot);
const workerIsDirectory = (await stat(workerRoot)).isDirectory();
const workerFiles = workerIsDirectory ? await files(workerRoot) : [workerRoot];
const assetNames = assetFiles.map(path => relative(assetRoot, path).split(sep).join("/"));
assert.ok(assetNames.includes("index.html") && assetNames.includes("_routes.json"));
assert.ok(assetNames.some(path => /^assets\/[^/]+\.js$/.test(path)), "Browser scripts missing");
assert.ok(workerFiles.some(path => path.endsWith(".js")), "Compiled Pages Functions missing");
assert.ok(assetNames.every(path => !/^_worker\.js(?:\/|$)/.test(path)), "Pass the assets before placing the compiled Worker with them");

function rejectMarkers(content, path, isPublic) {
  const forbidden = [
    /\/__demo\/inbox/i,
    /\bDS_TASK(?:02|05)_SYNTHETIC_\w+\b/,
    /Synthetic-Aeris-Workerd-DS-Password/,
    /\b(?:DS_TASK(?:14|16|17)_BROWSER_(?:MARKER|SALT|PROOF)|task(?:14|16|17)_preview_installation)\b|\/__task(?:14|16|17)\/(?:access|login|modes)/,
    /\b(?:DS_TASK16RELEASE_BROWSER_(?:MARKER|SALT|PROOF)|task16release_preview_installation|VOICE_RELEASE_FIXTURE_ONLY)\b|\/__task16release\/(?:access|login|modes)/,
    /<meta[^>]*name=["']ds-task(?:16|17)-preview["']/i,
    /\/__task11openai\/login|task11-openai-synthetic|task11_openai_preview_installation|sk-task11-openai-synthetic-fixture-no-provider-calls/i,
    /codex\/ds-task10-demo261121/,
    /Task (?:02|13–24|18–24|25–26|27–29)/,
    /WWW-Authenticate[^\n]{0,100}Basic/i,
  ];
  if (isPublic) forbidden.push(/\b(?:AERIS_CLIENT_SECRET|DS_EMAIL_HMAC_KEY|DEEPSEEK_API_KEY|DS_MODEL_KEYS|DS_OWNER_BOOTSTRAP_CODE_HASH|DS_TASK16_PRODUCTION_DEEPSEEK_KEY|DS_HISTORY_IMPORT_KEY)\b/);
  if (isPublic) forbidden.push(/\b(?:DS_DEEPSEEK_BALANCE_KEY|DS_OPENAI_ADMIN_KEY|DS_GOOGLE_BILLING_SERVICE_ACCOUNT)\b/);
  for (const pattern of forbidden) {
    assert.ok(!pattern.test(content), `Forbidden release marker (${pattern}) in ${path}`);
  }
}

function rejectPublicPricingDisclosure(content, path) {
  const forbidden = [
    /官方(?:公开)?最高(?:计费)?(?:单)?价|官方(?:原)?价(?:格)?(?:的)?\s*(?:两倍|二倍|2\s*倍|乘以\s*[二2])/u,
    /(?:2|两|二)\s*倍计费|(?:[×✕]|&times;|\\u00d7)\s*2\s*(?:计费|收费)|200\s*%\s*(?:计费|收费)/iu,
    /供应商(?:实际|计费|采购)*成本|内部采购价|毛利/u,
    /\b(?:pricing[\s_-]*multiplier|price[\s_-]*markup|supplier[\s_-]*(?:actual[\s_-]*)?cost|gross[\s_-]*margin|officialRateId|officialMinorUnitsPerUnit)\b/iu,
  ];
  for (const pattern of forbidden) {
    assert.ok(!pattern.test(content), `Internal pricing disclosure (${pattern}) in ${path}`);
  }
}

const manifest = [];
for (const [scope, entries, root] of [["assets", assetFiles, assetRoot], ["worker", workerFiles, workerRoot]]) {
  for (const path of entries) {
    const name = (path === root ? basename(path) : relative(root, path)).split(sep).join("/");
    assert.ok(!/(?:^|\/)(?:docs|evidence|fixtures|node_modules|tests?|__demo|\.git|\.wrangler)(?:\/|$)|(?:^|\/)\.(?:env|dev\.vars)(?:\.|$)|\.(?:sql|log|map|sqlite3?)$/i.test(name),
      `Forbidden release file ${name}`);
    const bytes = await readFile(path);
    if (/\.(?:m?js|html|json)$/.test(name)) rejectMarkers(bytes.toString("utf8"), name, scope === "assets");
    if (scope === "assets") rejectPublicPricingDisclosure(bytes.toString("utf8"), name);
    manifest.push({ name: `${scope}/${name}`, bytes: bytes.length, sha256: sha256(bytes) });
  }
}
manifest.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

console.log(JSON.stringify({
  fileCount: manifest.length,
  bytes: manifest.reduce((sum, file) => sum + file.bytes, 0),
  packageLockSha256: sha256(await readFile("package-lock.json")),
  manifestSha256: sha256(JSON.stringify(manifest)),
  files: manifest,
}, null, 2));
