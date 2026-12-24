import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { temporaryDirectory } from "../db/test-database.mjs";

const wrangler = fileURLToPath(new URL("./bin/wrangler.js", import.meta.resolve("wrangler/package.json")));
const repo = fileURLToPath(new URL("../../", import.meta.url));
const deliveryUrl = "https://ds-email.internal/verification";
const productionUrl = `${deliveryUrl}/production`;

async function buildEmailWorker(t, config) {
  const folder = await temporaryDirectory(t);
  await promisify(execFile)(process.execPath, [
    wrangler, "deploy", "--config", config, "--dry-run", "--outdir", folder,
  ], { cwd: repo });
  return (await import(pathToFileURL(join(folder, "ds-email-worker.js")).href)).default;
}

test("private Preview email Worker accepts only its fixed template, recipient and provider receipt", async (t) => {
  const worker = await buildEmailWorker(t, "wrangler.ds-email-preview.jsonc");
  const email = "permitted@example.test";
  const code = "123456";
  const messages = [];
  const env = {
    DS_EMAIL_PREVIEW_RECIPIENT: email,
    EMAIL: { send: async message => { messages.push(message); return { messageId: "fixture-receipt" }; } },
  };
  const send = (body = { email, code }, vars = env, url = deliveryUrl) => worker.fetch(
    new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), vars,
  );
  assert.equal((await send({ email, code }, {})).status, 503);
  assert.equal((await send({ email: "other@example.test", code })).status, 403);
  assert.equal((await send({ email, code, html: "other content" })).status, 400);
  assert.equal((await send({ email, code: "anything else" })).status, 400);
  assert.equal((await send({ email, code }, env, "https://public.example/verification")).status, 404);
  assert.equal((await send({ email, code }, env, productionUrl)).status, 404);
  assert.equal((await send({ email, code }, { ...env, EMAIL: { send: () => ({}) } })).status, 503);
  assert.equal((await send({ email, code }, { ...env, EMAIL: { send: () => { throw new Error("provider rejected"); } } })).status, 503);
  assert.equal(messages.length, 0);
  assert.equal((await send()).status, 204);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, email);
  assert.equal(messages[0].from.email, "noreply@example.invalid");
  assert.equal(messages[0].subject, "DS 邮箱验证码");
  assert.match(messages[0].text, /123456/);
  assert.match(messages[0].html, /<strong>123456<\/strong>/);
});

test("private Production email Worker requires explicit enablement, a normalized recipient and a receipt", async (t) => {
  const configPath = "wrangler.ds-email-production.jsonc";
  const config = JSON.parse(await readFile(join(repo, configPath), "utf8"));
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.route, undefined);
  assert.equal(config.routes, undefined);
  assert.equal(config.vars.DS_EMAIL_PRODUCTION_ENABLED, "false");
  assert.deepEqual(config.send_email, [{ name: "EMAIL", allowed_sender_addresses: ["noreply@example.invalid"] }]);
  const worker = await buildEmailWorker(t, configPath);
  const messages = [];
  const env = {
    ...config.vars,
    EMAIL: { send: async message => { messages.push(message); return { messageId: "fixture-receipt" }; } },
  };
  const active = { ...env, DS_EMAIL_PRODUCTION_ENABLED: "true" };
  const email = "arbitrary.recipient+ds@example.test";
  const code = "123456";
  const send = (vars, body = { email, code }, url = productionUrl) => worker.fetch(
    new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), vars,
  );
  assert.equal((await send(env)).status, 503);
  assert.equal((await send({ ...active, DS_EMAIL_PREVIEW_RECIPIENT: email })).status, 503);
  assert.equal((await send({ ...active, EMAIL: undefined })).status, 503);
  assert.equal((await send(active, { email, code }, deliveryUrl)).status, 404);
  assert.equal((await send(active, { email, code }, `${productionUrl}?override=1`)).status, 404);
  assert.equal((await worker.fetch(new Request(productionUrl), active)).status, 404);
  assert.equal((await send(active, { email: "Arbitrary.Recipient+ds@example.test", code })).status, 400);
  assert.equal((await send(active, { email, code, subject: "other content" })).status, 400);
  assert.equal((await send(active, { email, code: "12345\n" })).status, 400);
  assert.equal((await send({ ...active, EMAIL: { send: async () => ({ messageId: "" }) } })).status, 503);
  assert.equal((await send({ ...active, EMAIL: { send: async () => { throw new Error("provider failure"); } } })).status, 503);
  assert.deepEqual(messages, []);
  assert.equal((await send(active)).status, 204);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, email);
  assert.deepEqual(messages[0].from, { email: "noreply@example.invalid", name: "DS" });
  assert.equal(messages[0].subject, "DS 邮箱验证码");
  assert.match(messages[0].text, /123456/);
  assert.match(messages[0].html, /<strong>123456<\/strong>/);
});

test("recharge review Worker delivers only the allowlisted fixed notice", async t => {
  const worker = await buildEmailWorker(t, "wrangler.ds-email-production.jsonc");
  const email = "recharge-operator@example.test";
  const endpoint = "https://ds-email.internal/recharge-review";
  const packet = { email, orderId: "00000000-0000-4000-8000-0123456789ab", provider: "wechat_pay", paidFen: 88800, giftFen: 12200 };
  const messages = [];
  const env = {
    DS_EMAIL_PRODUCTION_ENABLED: "false",
    DS_RECHARGE_NOTIFICATIONS_ENABLED: "true",
    DS_RECHARGE_REVIEW_EMAIL_RECIPIENTS: email,
    EMAIL: { send: async message => { messages.push(message); return { messageId: "synthetic-email-receipt" }; } },
  };
  const send = (input, vars = env, url = endpoint) => worker.fetch(new Request(url, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }), vars);
  assert.equal((await send(packet, { ...env, DS_RECHARGE_NOTIFICATIONS_ENABLED: "false" })).status, 503);
  assert.equal((await send({ ...packet, email: "other@example.test" })).status, 403);
  assert.equal((await send({ ...packet, transactionReference: "must-not-be-rendered" })).status, 400);
  assert.equal((await send({ ...packet, paidFen: 100, giftFen: 12200 })).status, 400);
  assert.equal((await send(packet, env, "https://public.example/recharge-review")).status, 404);
  assert.deepEqual(messages, []);
  assert.equal((await send(packet)).status, 204);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, email);
  assert.match(messages[0].text, /888\.00.*122\.00/u);
  assert.match(messages[0].html, /https:\/\/ds\.thewyj\.uk\/admin/u);
  assert.equal((await send(packet, { ...env, EMAIL: { send: async () => { throw new Error("unknown acceptance"); } } })).status, 502);
});
