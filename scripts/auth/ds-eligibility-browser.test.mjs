import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { ownershipFixture } from "./ds-ownership-fixture.mjs";
import { randomToken } from "./harness.mjs";

test("DS eligibility uses the live account, resists stale status and supports 390px, desktop and keyboard use", { timeout: 240_000 }, async t => {
  const playwrightPath = process.env.DS_TASK07_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK07_CHROMIUM;
  const axePath = process.env.DS_TASK10_AXE;
  assert.ok(playwrightPath && isAbsolute(playwrightPath), "Set DS_TASK07_PLAYWRIGHT to the local Playwright index.mjs");
  assert.ok(executablePath && isAbsolute(executablePath), "Set DS_TASK07_CHROMIUM to a local Chromium executable");
  assert.ok(axePath && isAbsolute(axePath), "Set DS_TASK10_AXE to a local axe.min.js");
  assert.ok(process.env.DS_TASK07_AERIS_WORKTREE, "Use the isolated Aeris Provider worktree");

  const { chromium } = await import(pathToFileURL(playwrightPath).href);
  const axe = await readFile(axePath, "utf8");
  const fixture = await ownershipFixture(t, { browser: true, eligibilityEnabled: true, mergeSandbox: randomToken() });
  assert.equal(fixture.provider.real, true);
  const address = "eligibility-browser@example.test";
  const owner = await fixture.makeParticipant("eligibility-browser-owner", { email: address });
  const newAccount = await fixture.makeParticipant("eligibility-browser-unverified");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const artifacts = fileURLToPath(new URL("../../.wrangler/task10-browser/", import.meta.url));
  await mkdir(artifacts, { recursive: true });
  const errors = [];
  const origins = new Set();

  async function pageFor(viewport, isMobile, storageState) {
    const context = await browser.newContext({ viewport, isMobile, hasTouch: isMobile, storageState });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => origins.add(new URL(request.url()).origin));
    await page.goto(fixture.origin + "/account");
    return page;
  }

  async function signIn(page, login) {
    const form = page.locator("form.account-form:has(input[name=secret])").first();
    await form.locator("input[name=username]").fill(login.username);
    await form.locator("input[name=secret]").fill(login.password);
    await form.getByRole("button", { name: "登录", exact: true }).click();
    await page.getByText("已通过 Aeris 登录", { exact: true }).last().waitFor();
  }

  const region = page => page.getByRole("region", { name: "DS 准入", exact: true });

  async function status(panel, label) {
    await panel.getByRole("status").getByText(label, { exact: true }).waitFor();
  }

  async function audit(page, width) {
    await page.evaluate(axe);
    const { violations, dimensions } = await page.evaluate(async () => ({
      violations: (await window.axe.run(".ds-eligibility-settings")).violations.map(({ id, nodes }) => ({
        id, targets: nodes.map(node => node.target),
      })),
      dimensions: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
    }));
    assert.deepEqual(violations, []);
    assert.deepEqual(dimensions, [width, width]);
  }

  const mobile = await pageFor({ width: 390, height: 844 }, true);
  const loaded = mobile.waitForResponse(response => new URL(response.url()).pathname === "/api/account/eligibility");
  await signIn(mobile, owner);
  const initial = await loaded;
  assert.equal(initial.status(), 200, await initial.text());
  const panel = region(mobile);
  const age = panel.getByRole("checkbox", { name: "我声明自己已年满 18 周岁。", exact: true });
  const terms = panel.getByRole("checkbox", { name: "我同意当前 DS 服务条款。", exact: true });
  const submit = panel.getByRole("button", { name: "提交声明和条款确认", exact: true });
  await age.waitFor();
  assert.ok(await panel.getByText("尚未声明", { exact: true }).isVisible());
  assert.equal(await age.isChecked(), false);
  assert.equal(await terms.isChecked(), false);
  const policy = panel.locator("summary");
  await policy.focus();
  await mobile.keyboard.press("Enter");
  assert.ok(await panel.locator("details").evaluate(element => element.open));
  await audit(mobile, 390);
  await panel.screenshot({ path: join(artifacts, "eligibility-390-declaration.png") });
  await age.focus();
  await mobile.keyboard.press("Space");
  assert.ok(await age.isChecked());
  await submit.click();
  assert.equal(await terms.evaluate(input => input.validity.valueMissing), true);
  assert.equal(await terms.evaluate(input => document.activeElement === input), true);
  await mobile.keyboard.press("Space");
  await submit.focus();
  await mobile.keyboard.press("Enter");
  await status(panel, "DS 准入条件已满足");
  await panel.screenshot({ path: join(artifacts, "eligibility-390-ready.png") });
  const desktop = await pageFor({ width: 1280, height: 900 }, false, await mobile.context().storageState());
  const desktopPanel = region(desktop);
  await status(desktopPanel, "DS 准入条件已满足");

  const eligibilityRoute = "**/api/account/eligibility";
  const refresh = desktopPanel.getByRole("button", { name: "刷新准入状态", exact: true });
  await desktop.route(eligibilityRoute, route => route.abort());
  await refresh.click();
  await desktopPanel.getByRole("alert").getByText(/暂时无法核查/).waitFor();
  assert.equal(await desktopPanel.getByText("DS 准入条件已满足", { exact: true }).count(), 0);
  await desktop.unroute(eligibilityRoute);
  await refresh.click();
  await status(desktopPanel, "DS 准入条件已满足");

  await fixture.makeParticipant("eligibility-browser-duplicate", { email: address });
  await refresh.click();
  await status(desktopPanel, "当前未获 DS 准入");
  await desktopPanel.getByText(/此 DS 邮箱已在多个账户完成验证/).waitFor();
  const ownership = desktopPanel.getByRole("link", { name: "前往账户所有权验证", exact: true });
  assert.equal(await ownership.getAttribute("href"), "#ds-ownership");
  await audit(desktop, 1280);
  await desktopPanel.screenshot({ path: join(artifacts, "eligibility-desktop-conflict.png") });
  await ownership.click();
  assert.equal(new URL(desktop.url()).hash, "#ds-ownership");

  await desktop.getByRole("button", { name: "切换账户", exact: true }).click();
  assert.equal(await desktopPanel.count(), 0);
  await signIn(desktop, newAccount);
  await desktopPanel.getByText(/^尚未验证 ·/).waitFor();
  assert.equal(await desktopPanel.getByText(/此 DS 邮箱已在多个账户完成验证/).count(), 0);
  assert.equal(await desktopPanel.getByText("已声明年满 18 周岁", { exact: true }).count(), 0);
  await desktop.getByRole("button", { name: "退出 DS", exact: true }).click();
  await desktop.getByText("未登录", { exact: true }).last().waitFor();
  assert.equal(await desktopPanel.count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual([...origins], [fixture.origin]);
});
