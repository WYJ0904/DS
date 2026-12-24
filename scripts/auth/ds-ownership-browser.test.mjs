import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { ownershipFixture } from "./ds-ownership-fixture.mjs";

test("390px Chromium verifies, cancels and revokes ownership entirely inside DS", { timeout: 120_000 }, async t => {
  const playwright = process.env.DS_TASK07_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK07_CHROMIUM;
  assert.ok(playwright && isAbsolute(playwright), "Set DS_TASK07_PLAYWRIGHT to the local Playwright index.mjs");
  assert.ok(executablePath && isAbsolute(executablePath), "Set DS_TASK07_CHROMIUM to a local Chromium executable");
  const { chromium } = await import(pathToFileURL(playwright).href);
  const fixture = await ownershipFixture(t, { browser: true });
  const { actor, target, address } = await fixture.pair("browser", { mfa: true });
  const other = await fixture.makeParticipant("owner-browser-other", { email: address });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const client = await browser.newContext({
    viewport: { width: 390, height: 845 }, isMobile: true, hasTouch: true,
  });
  const page = await client.newPage();
  const routed = [];
  const exceptions = [];
  page.on("request", request => routed.push(new URL(request.url()).origin));
  page.on("pageerror", error => exceptions.push(error.message));

  async function signIn(account) {
    const username = page.locator("form input[name=username]").first();
    const password = page.locator("form input[name=secret]").first();
    await username.fill(account.username);
    await password.fill(account.password);
    const response = page.waitForResponse(result => new URL(result.url()).pathname === "/api/auth/login"
      && result.request().method() === "POST");
    await page.locator("form.account-form:has(input[name=secret]) button[type=submit]").first().click();
    assert.equal((await response).status(), 200);
    await password.waitFor({ state: "hidden" });
    await page.getByText("已通过 Aeris 登录", { exact: true }).last().waitFor();
  }

  await page.goto(fixture.origin + "/account");
  await signIn(actor);
  const section = page.locator("#ds-ownership");
  await section.locator("summary").click();
  async function credentials(secret) {
    await section.getByRole("button", { name: "添加另一个 Aeris 账户" }).click();
    await page.locator("#ds-ownership-username").fill(target.username);
    await page.locator("#ds-ownership-password").fill(secret);
    await section.getByRole("button", { name: "开始验证" }).click();
  }

  await credentials("Synthetic-Wrong-Password-07!");
  await section.getByRole("alert").waitFor();
  assert.equal(await section.getByText(target.username, { exact: true }).count(), 0);
  // The alert appears before reconciliation restores the open credential form.
  const userField = page.locator("#ds-ownership-username");
  const passwordField = page.locator("#ds-ownership-password");
  await userField.waitFor();
  assert.equal(await passwordField.inputValue(), "");
  await userField.fill(target.username);
  await passwordField.fill(target.password);
  await section.getByRole("button", { name: "开始验证" }).click();
  await page.locator("#ds-ownership-code").waitFor();
  assert.equal(await section.getByText(target.username, { exact: true }).count(), 0);
  await section.getByRole("button", { name: "取消验证" }).click();
  await section.getByText("上次验证已取消。", { exact: true }).waitFor();
  await credentials(target.password);
  await page.locator("#ds-ownership-code").fill(await fixture.provider.code(target.subject));
  await section.getByRole("button", { name: "确认验证" }).click();
  await section.getByText("所有权已验证", { exact: true }).waitFor();
  assert.equal(await section.getByText(target.username, { exact: true }).count(), 1);

  const width = await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
  assert.deepEqual(width, [390, 390]);
  const evidence = fileURLToPath(new URL("../../.wrangler/task07-evidence/", import.meta.url));
  await mkdir(evidence, { recursive: true });
  await section.screenshot({ path: join(evidence, "browser-verified-390.png") });

  await section.getByRole("button", { name: "撤销证明" }).click();
  await section.getByText("证明已撤销", { exact: true }).waitFor();
  assert.equal(await section.getByText(target.username, { exact: true }).count(), 0);
  await page.getByRole("button", { name: "切换账户", exact: true }).click();
  await signIn(other);
  await section.locator("summary").click();
  await section.getByRole("button", { name: "添加另一个 Aeris 账户" }).waitFor();
  assert.equal(await section.getByText("证明已撤销", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "退出 DS", exact: true }).click();
  await page.getByText("未登录", { exact: true }).last().waitFor();
  assert.equal(await section.count(), 0);
  assert.equal(new URL(page.url()).origin, fixture.origin);
  assert.ok(!routed.includes(fixture.provider.issuer));
  assert.deepEqual(exceptions, []);
});
