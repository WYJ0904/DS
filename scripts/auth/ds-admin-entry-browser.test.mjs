import assert from "node:assert/strict";
import { cp, mkdir, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { applyFixtureMigrations } from "../db/task27/schema.mjs";
import { temporaryDirectory } from "../db/test-database.mjs";
import { buildWorker, now, randomToken, sha256, startPages } from "./harness.mjs";
import { fixturePassword, startProvider } from "./native-provider.mjs";

test("DS admin entry follows the live account and role on desktop and a 390px drawer", { timeout: 180_000 }, async t => {
  const modulePath = process.env.DS_TASK11_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK11_CHROMIUM;
  assert.ok(modulePath && isAbsolute(modulePath), "Set DS_TASK11_PLAYWRIGHT to a local Playwright index.mjs");
  assert.ok(executablePath && isAbsolute(executablePath), "Set DS_TASK11_CHROMIUM to a local Chromium executable");
  const cleanup = [];
  t.after(async () => {
    const results = await Promise.allSettled(cleanup.reverse().map(stop => stop()));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  });

  const dir = await temporaryDirectory(t);
  await cp(projectConfig, join(dir, "wrangler.jsonc"));
  const state = join(dir, "state");
  await Promise.all([withLocalDatabase({ statePath: state }, applyFixtureMigrations), buildWorker(dir)]);
  for (const file of await readdir("dist")) {
    if (file !== "_worker.js") await cp(join("dist", file), join(dir, "dist", file), { recursive: true });
  }
  const setupCode = randomToken();
  const provider = await startProvider(cleanup);
  const origin = await startPages(cleanup, dir, state, "local", site => ({
    ...provider.bindings(site),
    DS_OWNER_BOOTSTRAP_CODE_HASH: sha256(setupCode),
    DS_OWNER_BOOTSTRAP_EXPIRES_AT: String(now() + 600),
  }));
  provider.register(origin);
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const browser = await chromium.launch({ executablePath, headless: true });
  cleanup.push(() => browser.close());
  const errors = [];
  function track(page) {
    page.on("pageerror", error => errors.push(error.message));
    return page;
  }
  async function login(page, actor) {
    const form = page.locator("form.account-form:has(input[name=secret])");
    await form.getByLabel("Aeris 账号名").fill(actor);
    await form.getByLabel("密码", { exact: true }).fill(fixturePassword);
    await form.getByRole("button", { name: "登录", exact: true }).click();
    await page.locator(".account-panel").getByText("已通过 Aeris 登录", { exact: true }).waitFor();
  }
  const links = page => page.locator('a[href="/admin"]');
  const focus = page => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const account = page => page.evaluate(async () => (await fetch("/api/auth/session")).json());
  const checkFinished = (page, status) => page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/admin/session" && response.status() === status);
  async function openAdminFromSettings(page) {
    await page.locator("aside").getByRole("link", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置" });
    await settings.getByRole("tab", { name: "账户", exact: true }).click();
    await settings.getByRole("link", { name: "管理后台", exact: true }).click();
    await page.getByRole("navigation", { name: "管理后台" }).waitFor();
  }

  const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const owner = track(await desktopContext.newPage());
  await owner.goto(origin + "/account");
  const ownerBeforeSetup = checkFinished(owner, 403);
  await login(owner, "ds-entry-fixture-owner");
  await ownerBeforeSetup;
  assert.equal(await links(owner).count(), 0);
  const setup = track(await desktopContext.newPage());
  await setup.goto(origin + "/admin");
  await setup.getByLabel("一次性初始化代码").fill(setupCode);
  await setup.getByRole("button", { name: "绑定所有者账户" }).click();
  await setup.getByRole("navigation", { name: "管理后台" }).waitFor();
  await setup.close();
  await focus(owner);

  const accountLink = owner.locator("main").getByRole("link", { name: "管理后台", exact: true });
  await accountLink.waitFor();
  await accountLink.click();
  await owner.getByRole("navigation", { name: "管理后台" }).waitFor();
  await owner.goto(origin);
  assert.equal(await owner.locator("aside").getByRole("link", { name: "管理后台", exact: true }).count(), 0);
  await openAdminFromSettings(owner);
  const seconds = now();
  await withLocalDatabase({ statePath: state }, db => db.batch([
    db.prepare(`INSERT INTO ds_openai_budget_periods(id,organization_id,project_id,starts_at,ends_at,granted_micros,
      balance_verified_at,monthly_budget_micros,daily_budget_micros,request_limit_micros,enabled)
      VALUES('billing-grant-active','org-billing','proj_billing',?,?,70000000,?,69990000,5000000,500000,1),
      ('billing-grant-expired','org-billing','proj_billing',?,?,15000000,?,0,0,0,0),
      ('billing-grant-unverified','org-pending','proj_pending',?,?,0,NULL,0,0,0,0)`)
      .bind(seconds-300, seconds+3600, seconds-200, seconds-7200, seconds-600, seconds-7000, seconds-300, seconds+3600)
   ]));
  async function checkBilling(page) {
    await page.getByRole("button", { name: "供应商账务", exact: true }).click();
    await page.getByText("未同步", { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "刷新 DeepSeek", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "缺少同步配置。" }).waitFor();
    await page.getByText("proj_billing · 有效", { exact: true }).waitFor();
    await page.getByText("proj_billing · 已到期", { exact: true }).waitFor();
    await page.getByText("proj_pending · 待核验", { exact: true }).waitFor();
    await page.getByText("proj_billing · 69.99 USD", { exact: true }).waitFor();
    const grant = page.locator("li").filter({ has: page.getByText("proj_billing · 有效", { exact: true }) });
    assert.equal(await grant.getByText("70.00 USD", { exact: true }).count() > 0, true);
    await page.getByText("核验新账期 · proj_billing", { exact: true }).click();
    const newGrant = page.locator("details[open]").filter({ hasText: "核验新账期" });
    assert.equal(await newGrant.getByLabel("已领取（USD）").inputValue(), "");
    if (page.viewportSize().width === 1280) {
      const asHongKong = (value) => new Date((value + 28800) * 1000).toISOString().slice(0, 19);
      await newGrant.getByLabel("开始（香港）").fill(asHongKong(seconds - 180));
      await newGrant.getByLabel("到期（香港）").fill(asHongKong(seconds + 1200));
      await newGrant.getByLabel("核验时间（香港）").fill(asHongKong(seconds - 120));
      await newGrant.getByLabel("已领取（USD）").fill("17");
      await newGrant.getByLabel("已使用（USD）").fill("1");
      await newGrant.getByLabel("已核对 OpenAI 账期及金额").check();
      await newGrant.getByRole("button", { name: "保存", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "账期有冲突，请核对后重试。" }).waitFor();
      assert.equal(await newGrant.getByLabel("已领取（USD）").inputValue(), "17");
    }
    await newGrant.locator("summary").click();
    await page.getByRole("button", { name: "分组", exact: true }).press("ArrowDown");
    await page.getByRole("listbox", { name: "分组" }).getByRole("option", { name: "模型", exact: true }).press("Enter");
    await page.getByText("筛选", { exact: true }).click();
    await page.getByLabel("只看待核对").check();
    await page.getByRole("button", { name: "查询用量" }).click();
    await page.getByText("所选范围内没有调用", { exact: true }).waitFor();
    const dimensions = await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
    assert.equal(dimensions[0], dimensions[1]);
    if (process.env.DS_TASK25_CAPTURE_DIR) {
      for (const colorScheme of ["light","dark"]) {
        await page.emulateMedia({colorScheme});
        await page.waitForFunction(theme => {
          const view = document.querySelector(".workspace");
          const main = document.querySelector("main");
          return view?.getAttribute("data-theme") === theme && main &&
            getComputedStyle(main).backgroundColor === (theme === "dark" ? "rgb(16, 30, 29)" : "rgb(246, 248, 246)");
        }, colorScheme);
        await page.locator(".placeholder-scroll").evaluate(element => element.scrollTop = 0);
        if (colorScheme === "dark") {
          assert.equal(await page.locator(".ds-admin-billing .ds-merge-fields > div").first()
            .evaluate(element => getComputedStyle(element).borderTopColor), "rgba(255, 255, 255, 0.08)");
        }
        await page.screenshot({path:join(process.env.DS_TASK25_CAPTURE_DIR, `billing-${dimensions[0]}-${colorScheme}.png`)});
      }
    }
  }
  await checkBilling(owner);
  const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true, storageState: await desktopContext.storageState() });
  const mobile = track(await mobileContext.newPage());
  await mobile.goto(origin);
  await mobile.getByRole("button", { name: "打开侧边栏" }).click();
  await openAdminFromSettings(mobile);
  await checkBilling(mobile);
  assert.deepEqual(await mobile.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [390, 390]);

  const captureDirectory = process.env.DS_TASK32_CAPTURE_DIR;
  if (captureDirectory) await mkdir(captureDirectory, { recursive: true });
  async function checkReporting(page) {
    const { width } = page.viewportSize();
    const details = "合成举报 · Chromium " + width;
    async function capture(surface, scope) {
      if (!captureDirectory) return;
      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme });
        await page.locator(`.workspace[data-theme="${colorScheme}"]`).waitFor();
        await scope.screenshot({ path: join(captureDirectory, `reports-${surface}-${width}-${colorScheme}.png`) });
      }
    }
    await page.goto(origin + "/account");
    const entry = page.getByRole("button", { name: "举报问题", exact: true });
    await entry.press("Enter");
    const form = page.getByRole("dialog", { name: "举报问题", exact: true });
    const input = form.getByLabel("问题描述");
    assert.equal(await input.evaluate(element => element === document.activeElement), true);
    await input.fill(details);
    await capture("submit", form);
    await form.getByRole("button", { name: "提交举报", exact: true }).click();
    await form.getByRole("status").filter({ hasText: "举报已提交。" }).waitFor();
    await form.getByRole("button", { name: "完成", exact: true }).click();
    await form.waitFor({ state: "hidden" });
    await page.locator("main").getByRole("link", { name: "管理后台", exact: true }).click();
    await page.getByRole("button", { name: "举报管理", exact: true }).click();
    const queue = page.getByRole("region", { name: "举报管理" });
    const report = queue.getByRole("listitem").filter({ hasText: details });
    await report.getByRole("button", { name: "标记为已处理", exact: true }).waitFor();
    await capture("queue", queue);
    await report.getByRole("button", { name: "标记为已处理", exact: true }).click();
    await queue.getByRole("status").filter({ hasText: "已标记为处理完毕。" }).waitFor();
    await report.waitFor({ state: "hidden" });
    await queue.getByRole("button", { name: "已处理", exact: true }).click();
    await report.waitFor();
    assert.equal(await report.getByRole("button").count(), 0);
    assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [width, width]);
  }
  await checkReporting(owner);
  await checkReporting(mobile);

  await mobile.goto(origin + "/account");
  await mobile.locator("main").getByRole("link", { name: "管理后台", exact: true }).waitFor();

  const member = track(await browser.newPage());
  await member.goto(origin + "/account");
  const denied = checkFinished(member, 403);
  await login(member, "ds-entry-fixture-member");
  await denied;
  assert.equal(await links(member).count(), 0);
  const { userId: memberId } = await account(member);
  async function setRole(action) {
    const status = await owner.evaluate(async ({ action, memberId }) => {
      const session = await fetch("/api/admin/session", { headers: { "X-DS-CSRF": "1" } }).then(r => r.json());
      return (await fetch("/api/admin/roles", {
        method: "POST", body: JSON.stringify({ action, userId: memberId }),
        headers: { "Content-Type": "application/json", "X-DS-CSRF": "1", "X-DS-Admin-Context": session.context },
      })).status;
    }, { action, memberId });
    assert.equal(status, 200);
  }
  await setRole("grant_admin");
  await focus(member);
  await member.locator(".account-panel").getByText("会话已失效", { exact: true }).waitFor();
  await login(member, "ds-entry-fixture-member");
  await member.locator("main").getByRole("link", { name: "管理后台", exact: true }).waitFor();
  await setRole("revoke_admin");
  await focus(member);
  await member.locator(".account-panel").getByText("会话已失效", { exact: true }).waitFor();
  assert.equal(await links(member).count(), 0);
  assert.equal(await member.evaluate(async () => (await fetch("/api/admin/users", { headers: { "X-DS-CSRF": "1" } })).status), 401);

  await owner.goto(origin + "/account");
  await accountLink.waitFor();
  const oldReply = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  await owner.route("**/api/admin/session", async route => {
    if (!first) return route.continue();
    first = false;
    const response = await route.fetch();
    oldReply.resolve(response.status());
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  const cancelled = owner.waitForEvent("requestfailed", request => request.url() === origin + "/api/admin/session");
  await focus(owner);
  assert.equal(await oldReply.promise, 200);
  await owner.getByRole("button", { name: "切换账户" }).click();
  await cancelled;
  assert.equal(await links(owner).count(), 0);
  release.resolve();
  const switched = checkFinished(owner, 403);
  await login(owner, "ds-entry-fixture-member");
  await switched;
  assert.equal(await links(owner).count(), 0);
  assert.equal(await owner.evaluate(async () => (await fetch("/api/admin/users", { headers: { "X-DS-CSRF": "1" } })).status), 403);

  await mobile.getByRole("button", { name: "退出 DS" }).click();
  await mobile.locator(".account-panel").getByText("未登录", { exact: true }).waitFor();
  assert.equal(await links(mobile).count(), 0);
  assert.deepEqual(errors, []);
});
