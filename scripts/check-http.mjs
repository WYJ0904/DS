import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { before, test } from "node:test";

const origin = "http://127.0.0.1:18996";

function request(path, init) {
  return fetch(new URL(path, origin), { signal: AbortSignal.timeout(3000), ...init });
}

before(async () => {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await request("/api/health");
      await response.body?.cancel();
      return;
    } catch {
      await setTimeout(1000);
    }
  }
  throw new Error(`Local Pages server did not start at ${origin}`);
});

test("the Pages shell resolves all frontend routes", async () => {
  for (const path of ["/", "/account", "/wallet", "/usage", "/memory", "/settings", "/privacy", "/privacy/2026-11-23", "/privacy/2026-11-23-v2", "/admin"]) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/, path);
    assert.match(await response.text(), /id="app"/, path);
  }
});

test("the static shell grants microphone use only to this origin and permits local audio playback", async () => {
  const response = await request("/");
  assert.match(response.headers.get("content-security-policy") ?? "", /media-src 'self' blob:/u);
  assert.equal(response.headers.get("permissions-policy"), "microphone=(self)");
  await response.body?.cancel();
});

test("health reports only the running P0 stage", async () => {
  const response = await request("/api/health");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: "ok", stage: "local", release: "p0" });
});

test("D1 diagnostics are unavailable outside Access-protected Preview", async () => {
  const response = await request("/api/_diagnostics/d1");
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { error: "NOT_FOUND" });
});

test("chat requires a session", async () => {
  const response = await request("/api/chat", {
    method: "POST",
    headers: { Origin: origin, "X-DS-CSRF": "1" },
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "AUTHENTICATION_REQUIRED" });

  const models = await request("/api/chat/models", { headers: { "X-DS-CSRF": "1" } });
  assert.equal(models.status, 401);
  assert.deepEqual(await models.json(), { error: "AUTHENTICATION_REQUIRED" });

  const wrongMethod = await request("/api/chat");
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
});

test("the default Pages deployment cannot start an Aeris session", async () => {
  const response = await request("/api/auth/session");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(await response.json(), { error: "AUTH_UNAVAILABLE" });
});

test("reserved API paths cannot fall back to an HTML success response", async () => {
  for (const path of ["/api", "/api/account/merge", "/api/billing/orders", "/api/admin"]) {
    const response = await request(path, { method: "POST" });
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: "NOT_FOUND" }, path);
  }
});

test("the browser bundle keeps model credentials out and serves license notices", async () => {
  const assets = new URL("../dist/assets/", import.meta.url);
  const scripts = (await readdir(assets)).filter((name) => name.endsWith(".js"));
  const privateConfig = /DEEPSEEK_API_KEY|DS_TASK02_SYNTHETIC_|api\.deepseek\.com|AERIS_CLIENT_SECRET|DS_TASK05_SYNTHETIC_|DS_MODEL_KEYS|DS_OWNER_BOOTSTRAP_CODE_HASH|DS_TASK16_PRODUCTION_DEEPSEEK_KEY/;
  assert.ok(scripts.length > 0);
  assert.doesNotMatch(await readFile(new URL("../dist/index.html", import.meta.url), "utf8"), privateConfig);
  for (const name of scripts) {
    const source = await readFile(new URL(name, assets), "utf8");
    assert.doesNotMatch(source, privateConfig, name);
  }

  const attribution = await request("/licenses/ds-attribution.html");
  assert.equal(attribution.status, 200);
  const credits = await attribution.text();
  assert.ok(credits.includes('href="https://www.thewyj.uk">WYJ0904'));
  assert.ok(credits.includes('href="./deepseek-chat-demo.txt"'));
  const license = await request("/licenses/AGPL-3.0.txt");
  assert.equal(license.status, 200);
  assert.equal(await license.text(), await readFile(new URL("../LICENSE", import.meta.url), "utf8"));

  const upstream = await request("/licenses/deepseek-chat-demo.txt");
  assert.equal(upstream.status, 200);
  assert.match(await upstream.text(), /Copyright \(c\) 2026 DeepSeek/);

  const dependencies = await request("/licenses/npm-runtime.md");
  assert.equal(dependencies.status, 200);
  assert.match(await dependencies.text(), /react-dom - \d/);
});
