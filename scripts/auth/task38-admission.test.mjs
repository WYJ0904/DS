import assert from "node:assert/strict";
import { cp, mkdir, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";
import { buildWorker, cookies, now, randomToken, request, startPages } from "./harness.mjs";
import { startProvider, fixturePassword } from "./native-provider.mjs";

const cleanup = [];
const sent = [];
const version = "ds-terms-2026-12-v2";
const browserModule = process.env.DS_TASK11_PLAYWRIGHT;
const browserExecutable = process.env.DS_TASK11_CHROMIUM;
const evidence = process.env.DS_TASK38_ADMISSION_EVIDENCE;
let origin, provider, statePath;
let deliveryAvailable = true;

before(async (t) => {
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
  });
  const folder = await temporaryDirectory(t);
  await cp(projectConfig, join(folder, "wrangler.jsonc"));
  const [worker, state] = await Promise.all([buildWorker(folder), migratedState(folder)]);
  if (browserModule && browserExecutable) {
    await cp(fileURLToPath(new URL("../../dist", import.meta.url)), join(folder, "dist"), { recursive: true });
  }
  statePath = state;
  await rename(worker, join(worker, "..", "application.js"));
  await writeFile(worker, `
    import application from "./application.js";
    export default {
      fetch(request, env, ctx) {
        const DS_EMAIL_DELIVERY = { fetch: (_url, init) => fetch(env.FIXTURE_MAIL_URL, init) };
        return application.fetch(request, { ...env, DS_EMAIL_DELIVERY }, ctx);
      },
    };
  `);
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (deliveryAvailable) sent.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(deliveryAvailable ? 204 : 503).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  cleanup.push(() => new Promise(resolve => {
    receiver.close(resolve);
    receiver.closeAllConnections();
  }));
  const fixtureMail = "http://127.0.0.1:" + receiver.address().port;
  provider = await startProvider(cleanup);
  origin = await startPages(cleanup, folder, statePath, "local", url => ({
    ...provider.bindings(url), DS_TERMS_VERSION: version, DS_ELIGIBILITY_ENABLED: "true",
    DS_EMAIL_HMAC_KEY: randomToken(), FIXTURE_MAIL_URL: fixtureMail,
  }));
  provider.register(origin);
});

async function read(path, cookie = []) {
  return request(origin, path, { cookie, headers: { "X-DS-CSRF": "1" } });
}

async function post(path, input, cookie = [], headers = {}) {
  return request(origin, path, { method: "POST", cookie, body: JSON.stringify(input),
    headers: { "Content-Type": "application/json", ...headers } });
}

async function login(username) {
  const response = await post("/api/auth/login", { username, secret: fixturePassword });
  assert.equal(response.status, 200);
  return cookies(response).slice(0, 1);
}

const approval = context => ({ context, declared18OrOlder: true, acceptedTermsVersion: version });
const registration = (username, email, code, challengeId) => ({
  username, email, code, challengeId, secret: fixturePassword, confirm_secret: fixturePassword,
  terms_accepted: true, acceptedTermsVersion: version, policy_versions: { terms: "fixture" },
});

test("signup requires a verified browser-bound code and current agreement, then admits and logs in", async () => {
  const email = "signup@example.test";
  const start = await post("/api/auth/register/code", { email: "SIGNUP@example.test" });
  assert.equal(start.status, 200);
  const browser = cookies(start);
  const { challengeId } = await start.json();
  assert.equal(sent.at(-1).email, email);
  const { code } = sent.at(-1);
  const payload = registration("commercial-new-user", email, code, challengeId);

  assert.equal((await post("/api/auth/register", payload)).status, 410);
  assert.equal((await post("/api/auth/register", { ...payload, terms_accepted: false }, browser)).status, 400);
  const wrong = code === "000000" ? "111111" : "000000";
  const wrongResponse = await post("/api/auth/register", { ...payload, code: wrong }, browser);
  assert.equal(wrongResponse.status, 400);
  assert.equal((await wrongResponse.json()).error, "DS_EMAIL_WRONG_CODE");
  assert.equal(provider.operations.filter(op => op === "register").length, 0);
  assert.equal((await post("/api/auth/register/code", { email }, browser)).status, 429);

  const response = await post("/api/auth/register", payload, browser);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  assert.equal((await response.json()).stage, "authenticated");
  const session = await (await read("/api/auth/session", cookies(response))).json();
  assert.equal(session.admissionRequired, false);
  assert.equal(session.attestation.acceptedTermsVersion, version);
  assert.equal((await (await read("/api/account/eligibility", cookies(response))).json()).status, "READY");
  assert.equal((await post("/api/auth/register", payload, browser)).status, 410);
  assert.equal(provider.operations.filter(op => op === "register").length, 1);
});

test("expired and undelivered registration codes cannot create an identity", async () => {
  const receiver = "signup-expired@example.test";
  deliveryAvailable = false;
  const unavailable = await post("/api/auth/register/code", { email: "failed-send@example.test" });
  deliveryAvailable = true;
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.getSetCookie().length, 0);

  const start = await post("/api/auth/register/code", { email: receiver });
  const { challengeId } = await start.json();
  await withLocalDatabase({ statePath }, db =>
    db.prepare("UPDATE ds_registration_email SET created_at=?1,expires_at=?2 WHERE id=?3")
      .bind(now() - 900, now() - 1, challengeId).run());
  const response = await post("/api/auth/register", registration("expired-user", receiver, sent.at(-1).code, challengeId), cookies(start));
  assert.equal(response.status, 410);
  assert.equal(provider.operations.filter(op => op === "register").length, 1);
});

test("trusted existing Aeris email needs only the current agreement and does not resend", async () => {
  provider.configure("aeris-with-verified-email", {
    security: { email: "Aeris-VERIFIED@example.test", email_verified_at: "2026-01-01T01:00:00Z" },
  });
  const browser = await login("aeris-with-verified-email");
  assert.equal((await (await read("/api/auth/session", browser)).json()).admissionRequired, true);
  const pending = await (await read("/api/account/eligibility", browser)).json();
  assert.equal(pending.aerisEmailAvailable, true);
  const receipts = sent.length;
  for (const path of ["/api/chat/models", "/api/history", "/api/chat/files/library", "/api/roles", "/api/memory", "/api/account/wallet", "/api/account/recharge", "/api/account/usage", "/api/admin/models"]) {
    const response = await read(path, browser);
    assert.equal(response.status, 403, path);
    assert.equal((await response.json()).error, "ELIGIBILITY_REQUIRED", path);
  }
  const denial = await post("/api/account/eligibility", { ...approval(pending.context), acceptedTermsVersion: "ds-terms-2026-11-v1" }, browser);
  assert.equal(denial.status, 400);
  const confirmed = await post("/api/account/eligibility", approval(pending.context), browser);
  assert.equal((await confirmed.json()).status, "READY");
  assert.equal((await (await read("/api/auth/session", browser)).json()).admissionRequired, false);
  assert.equal(sent.length, receipts);
});

test("client email fields cannot supply proof and a duplicate Aeris email does not displace the DS owner", async () => {
  provider.configure("different-user-same-aeris-email", {
    security: { email: "aeris-verified@example.test", email_verified_at: "2026-01-01T01:00:00Z" },
  });
  const browser = await login("different-user-same-aeris-email");
  const pending = await (await read("/api/account/eligibility", browser)).json();
  assert.equal(pending.aerisEmailAvailable, false);
  assert.equal(pending.emailVerified, false);
  const forged = await post("/api/account/eligibility", { ...approval(pending.context), emailVerified: true }, browser);
  assert.equal(forged.status, 400);
  const real = await post("/api/account/eligibility", approval(pending.context), browser);
  assert.equal((await real.json()).status, "ACTION_REQUIRED");
  const original = await login("aeris-with-verified-email");
  assert.equal((await (await read("/api/auth/session", original)).json()).admissionRequired, false);
});

test("Chromium registration and existing-email admission preserve input, navigation and viewport geometry",
  { skip: !browserModule || !browserExecutable }, async () => {
    const { chromium } = await import(pathToFileURL(browserModule).href);
    const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });
    if (evidence) await mkdir(evidence, { recursive: true });
    try {
      const desktop = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light",
        ...(evidence ? { recordVideo: { dir: evidence, size: { width: 1280, height: 900 } } } : {}),
      });
      const signup = await desktop.newPage();
      await signup.goto(origin + "/account");
      await signup.locator(".account-mode-selector").getByRole("button", { name: "注册", exact: true }).click();
      const register = signup.locator("form.account-form");
      const agreement = register.getByRole("checkbox");
      await agreement.waitFor();
      if (evidence) await register.locator("[name=code]").evaluate(input => input.setAttribute("type", "password"));
      assert.equal(await agreement.count(), 1);
      assert.equal(await agreement.isChecked(), false);
      if (evidence) await signup.screenshot({ path: join(evidence, "signup-desktop-initial.png") });
      await register.locator("[name=username]").fill("browser-commercial-user");
      await register.locator("[name=new_secret]").fill(fixturePassword);
      await register.locator("[name=confirm_secret]").fill(fixturePassword);
      await register.locator("[name=email]").fill("browser-signup@example.test");
      await register.getByRole("button", { name: "获取验证码" }).click();
      await register.getByText("验证码已发送，请检查邮箱。").waitFor();
      const code = sent.at(-1).code;
      await register.locator("[name=code]").fill(code === "000000" ? "111111" : "000000");
      await agreement.check();
      await register.getByRole("button", { name: "注册", exact: true }).click();
      await register.getByText("验证码不正确。").waitFor();
      assert.equal(await register.locator("[name=email]").inputValue(), "browser-signup@example.test");
      assert.equal(await register.locator("[name=new_secret]").inputValue(), fixturePassword);
      assert.equal(await agreement.isChecked(), true);
      if (evidence) await signup.screenshot({ path: join(evidence, "signup-desktop.png") });
      await register.locator("[name=code]").fill(code);
      await register.getByRole("button", { name: "注册", exact: true }).click();
      await signup.waitForURL(origin + "/");

      const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        colorScheme: "dark", reducedMotion: "reduce",
        ...(evidence ? { recordVideo: { dir: evidence, size: { width: 390, height: 844 } } } : {}),
      });
      const page = await mobile.newPage();
      provider.configure("aeris-browser-verified", { security: {
        email: "aeris-browser-verified@example.test", email_verified_at: "2026-01-01T01:00:00Z",
      } });
      await page.goto(origin + "/account");
      await page.locator("[name=username]").fill("aeris-browser-verified");
      await page.locator("[name=secret]").fill(fixturePassword);
      await page.locator("form.account-form").getByRole("button", { name: "登录", exact: true }).tap();
      await page.getByRole("heading", { name: "完成 DS 准入" }).waitFor();
      await page.goto(origin + "/wallet");
      await page.getByText("已核实 Aeris 的邮箱验证。").waitFor();
      assert.equal(await page.getByRole("button", { name: "发送验证码" }).count(), 0);
      assert.equal(await page.locator(".admission-page-content").evaluate(node => getComputedStyle(node).animationName), "none");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (evidence) await page.screenshot({ path: join(evidence, "aeris-admission-mobile.png") });
      const checkbox = page.getByRole("checkbox");
      assert.equal(await checkbox.isChecked(), false);
      await checkbox.check();
      await page.getByRole("button", { name: "确认并继续" }).tap();
      await page.getByRole("heading", { name: "余额", exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, "/wallet");
      const video = page.video();
      await mobile.close();
      if (evidence && video) await video.saveAs(join(evidence, "aeris-admission-mobile.webm"));
      const desktopVideo = signup.video();
      await desktop.close();
      if (evidence && desktopVideo) await desktopVideo.saveAs(join(evidence, "signup-desktop.webm"));
    } finally {
      await browser.close();
    }
  });
