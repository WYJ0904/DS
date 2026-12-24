import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const config = JSON.parse(source.replace(/^\s*\/\/.*$/gm, ""));
const local = config.d1_databases ?? [];
const preview = config.env?.preview?.d1_databases ?? [];
assert.equal(config.name, "ds-open-source");
assert.equal(config.pages_build_output_dir, "./dist");
assert.equal(config.vars?.DS_ENV, "local");
assert.equal(config.env?.preview?.vars?.DS_ENV, "preview");
assert.equal(config.env?.production?.vars?.DS_ENV, "disabled");
assert.deepEqual(Object.keys(config.vars ?? {}), ["DS_ENV"], "Local vars must not hardcode extra config or secrets");
assert.deepEqual(config.env?.preview?.vars, {
  DS_ENV: "preview",
  DS_AERIS_SSO_ENABLED: "false",
  DS_AUTH_ORIGIN: "https://preview-09.example.invalid",
  DS_AUTH_ALT_ORIGIN: "https://preview-10.example.invalid",
  DS_OWNERSHIP_ENABLED: "false",
  DS_OWNERSHIP_ORIGIN: "https://preview-11.example.invalid",
  DS_OWNERSHIP_AERIS_ORIGIN: "https://preview-08.example.invalid",
  DS_MERGE_PREVIEW_ENABLED: "false",
  DS_MERGE_PREVIEW_ORIGIN: "https://preview-12.example.invalid",
  AERIS_ISSUER: "https://preview-07.example.invalid",
  AERIS_CLIENT_ID: "ds-example-preview",
}, "Public preview template must remain disabled and use reserved origins; configure a separate private deployment");
assert.deepEqual(Object.keys(config.env?.production?.vars ?? {}), ["DS_ENV"], "Production vars must stay minimal while disabled");
assert.deepEqual(config.env?.production?.d1_databases ?? [], [], "Production D1 must remain unbound");
assert.deepEqual(config.env?.production?.r2_buckets ?? [], [], "Production R2 must remain unbound");
assert.deepEqual(config.services ?? [], []);
assert.deepEqual(config.env?.production?.services ?? [], []);
assert.deepEqual(config.env?.preview?.services ?? [], [
  { binding: "DS_EMAIL_DELIVERY", service: "ds-example-email-preview" },
]);
const mail = JSON.parse((await readFile(new URL("../wrangler.ds-email-preview.jsonc", import.meta.url), "utf8"))
  .replace(/^\s*\/\/.*$/gm, ""));
assert.equal(mail.name, "ds-example-email-preview");
assert.equal(mail.workers_dev, false);
assert.equal(mail.preview_urls, false);
assert.deepEqual(mail.routes ?? [], []);
assert.deepEqual(mail.vars ?? {}, {});
assert.deepEqual(mail.send_email ?? [], []);
assert.equal(local.length, 1);
assert.equal(local[0].binding, "DB");
assert.equal(local[0].database_name, "ds-local");
assert.ok(local[0].database_id);
assert.equal(preview.length, 1, "Preview must bind exactly one DS preview D1 database");
for (const db of preview) {
  assert.equal(db.binding, "DB");
  assert.match(db.database_name, /^ds-.*preview$/i);
  assert.ok(db.database_id);
  assert.notEqual(db.database_id, local[0].database_id);
}
for (const r2 of config.env?.preview?.r2_buckets ?? []) {
  assert.match(r2.bucket_name ?? "", /^ds-.*preview$/i);
}
console.log("PASS: local, placeholder preview, and disabled production environments are separated.");
console.log("NOTE: Real Cloudflare bindings and Access policies require remote verification.");
