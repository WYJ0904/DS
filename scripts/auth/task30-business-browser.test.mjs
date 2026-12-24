import assert from "node:assert/strict";
import { cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";
import { buildWorker, now, randomToken, sha256, startPages } from "./harness.mjs";
import { fixturePassword, startProvider } from "./native-provider.mjs";

const capture = process.env.DS_TASK30_CAPTURE_DIR;
const business = "/api/admin/business";
const date = "2026-01-15";
const range = { preset: "custom", from: date, to: date };
const midnight = Date.parse(date + "T00:00:00+08:00");
const day = 86_400_000;
const utcStart = Date.parse(date + "T00:00:00Z") / 1000;
const utcEnd = utcStart + day / 1000;
const model = "models/task30-browser-model";
const callId = "generation:task30-browser-in:1";
const callPath = "/calls/" + encodeURIComponent(callId);
const pendingModel = "task30-browser-pending";
const excludedModel = "task30-browser-outside";
const sourceMarker = "task30-synthetic-source-evidence";

async function seed(statePath) {
  await withLocalDatabase({ statePath }, async db => {
    const statement = db.prepare("INSERT INTO ds_supplier_calls "
      + "(id,account_id,request_id,source_id,provider,model,actual_model,activity,thinking,funding,started_at,finished_at,status,"
      + "evidence_state,token_total,raw_usage_json,meters_json,cost_amount,currency) "
      + "VALUES(?, 'task30-browser-account', ?, ?, 'deepseek', ?, ?, 'chat', 'low', 'platform', ?, ?,"
      + "'completed', ?, ?, ?, ?, ?, ?)");
    const call = (id, name, at, measured, cost) => statement.bind(id, id + "-request", id + "-source", name, name, at, at + 1,
      measured ? "measured" : "reconciliation_required", measured ? 40 : null,
      measured ? JSON.stringify({ input_tokens: 30, output_tokens: 10, fixture: sourceMarker }) : null,
      measured ? JSON.stringify([{ meter: "output", unit: "token", units: "10" }]) : null,
      cost, cost === null ? null : "CNY");
    await db.batch([
      db.prepare("INSERT INTO users(id, status, created_at) VALUES('task30-browser-account','active',?)")
        .bind(new Date(midnight).toISOString()),
      db.prepare("INSERT INTO conversations(id,user_id,role_key,title) "
        + "VALUES('task30-browser-conversation','task30-browser-account','general','Synthetic browser fixture')"),
      db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content,created_at) "
        + "VALUES('task30-browser-message','task30-browser-conversation','user','Synthetic browser fixture',?)")
        .bind(new Date(midnight).toISOString()),
      call(callId, model, midnight, true, "0.000123456789"),
      call("task30-browser-pending", pendingModel, midnight + day - 2, false, null),
      call("task30-browser-before", excludedModel, midnight - 1, true, "9"),
      call("task30-browser-after", excludedModel, midnight + day, true, "9"),
      db.prepare("INSERT INTO ds_billing_syncs(id,provider,source,scope,trigger,started_at,finished_at,period_start,period_end,status) "
        + "VALUES('task30-browser-sync','openai','fixture-costs','org-fixture/proj-fixture','scheduled',?,?,?,?,'posted')")
        .bind(utcEnd + 60, utcEnd + 62, utcStart, utcEnd),
      db.prepare("INSERT INTO ds_billing_lines(sync_id,line_no,period_start,period_end,category,metric,quantity,unit,currency,label,evidence_json) "
        + "SELECT id,0,period_start,period_end,'project_cost','posted_amount','0.125','currency','USD','synthetic-model-cost','{}' "
        + "FROM ds_billing_syncs WHERE id='task30-browser-sync'"),
      db.prepare("INSERT INTO ds_billing_syncs(id,provider,source,scope,trigger,started_at,finished_at,status,error_code) "
        + "VALUES('task30-browser-sync-failed','openai','fixture-costs','org-fixture/proj-fixture','scheduled',?,?,'failed','FIXTURE_FAILURE')")
        .bind(utcEnd + 120, utcEnd + 122),
    ]);
  });
}

async function login(page, origin, username) {
  await page.goto(origin + "/account");
  const form = page.locator("form.account-form:has(input[name=secret])");
  await form.getByLabel("Aeris 账号名").fill(username);
  await form.getByLabel("密码", { exact: true }).fill(fixturePassword);
  await form.getByRole("button", { name: "登录", exact: true }).click();
  await page.getByText("已通过 Aeris 登录", { exact: true }).waitFor();
}

function businessResponse(page, path, filters = {}) {
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === business + path
      && Object.entries(filters).every(([name, value]) => url.searchParams.get(name) === value);
  });
}

async function successful(response) {
  assert.equal(response.status(), 200, await response.text());
  return response.json();
}

async function openBusiness(page, origin) {
  await page.goto(origin + "/admin");
  const navigation = page.getByRole("navigation", { name: "管理后台" });
  const pending = businessResponse(page, "/operations", { preset: "month" });
  await navigation.getByRole("button", { name: "商业运营", exact: true }).click();
  await successful(await pending);
  return navigation;
}

async function readGeometry(page, width, colorScheme) {
  await page.emulateMedia({ colorScheme });
  const background = colorScheme === "dark" ? "rgb(16, 30, 29)" : "rgb(246, 248, 246)";
  await page.waitForFunction(({ theme, background }) =>
    document.querySelector(".workspace")?.getAttribute("data-theme") === theme
      && getComputedStyle(document.querySelector("main")).backgroundColor === background, { theme: colorScheme, background });
  const geometry = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
    main: document.querySelector("main").clientWidth,
    mainScroll: document.querySelector("main").scrollWidth,
    theme: document.querySelector(".workspace").getAttribute("data-theme"),
    background: getComputedStyle(document.querySelector("main")).backgroundColor,
  }));
  assert.equal(geometry.viewport, width);
  assert.equal(geometry.document, geometry.viewport);
  assert.equal(geometry.mainScroll, geometry.main);
  assert.equal(geometry.background, background);
  return geometry;
}

async function adminFetch(page, path, options = {}) {
  return page.evaluate(async ({ path, options }) => {
    const headers = { "X-DS-CSRF": "1" };
    const session = await fetch("/api/admin/session", { headers }).then(response => response.json());
    if (session.context) headers["X-DS-Admin-Context"] = session.context;
    if (options.body) headers["Content-Type"] = "application/json";
    const response = await fetch(path, {
      headers, method: options.body ? "POST" : "GET",
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    return { status: response.status, content: await response.text() };
  }, { path, options });
}

test("商业运营由隔离 D1 和真实浏览器验证香港日期、明细和财务角色", { timeout: 180_000 }, async t => {
  const modulePath = process.env.DS_TASK11_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK11_CHROMIUM;
  assert.ok(modulePath && isAbsolute(modulePath), "Set DS_TASK11_PLAYWRIGHT to a local Playwright index.mjs");
  assert.ok(executablePath && isAbsolute(executablePath), "Set DS_TASK11_CHROMIUM to a local Chromium executable");
  if (capture) await mkdir(capture, { recursive: true });
  const cleanup = [];
  t.after(async () => { for (const stop of cleanup.reverse()) await stop(); });

  const dir = await temporaryDirectory(t);
  await cp(projectConfig, join(dir, "wrangler.jsonc"));
  const [state] = await Promise.all([migratedState(dir), buildWorker(dir)]);
  await seed(state);
  for (const file of await readdir("dist")) {
    if (file !== "_worker.js") await cp(join("dist", file), join(dir, "dist", file), { recursive: true });
  }
  const setupCode = randomToken();
  const provider = await startProvider(cleanup);
  const origin = await startPages(cleanup, dir, state, "local", site => ({
    ...provider.bindings(site),
    DS_PLATFORM_USAGE_ONLY: "true",
    DS_OWNER_BOOTSTRAP_CODE_HASH: sha256(setupCode),
    DS_OWNER_BOOTSTRAP_EXPIRES_AT: String(now() + 600),
  }));
  provider.register(origin);
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const browser = await chromium.launch({ executablePath, headless: true });
  cleanup.push(() => browser.close());
  const pageErrors = [];
  const results = [];
  async function pageIn(context) {
    const page = await context.newPage();
    page.on("pageerror", error => pageErrors.push(error.message));
    return page;
  }

  const desktop = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: "America/Los_Angeles" });
  const owner = await pageIn(desktop);
  await login(owner, origin, "task30-browser-owner");
  await owner.goto(origin + "/admin");
  await owner.getByLabel("一次性初始化代码").fill(setupCode);
  await owner.getByRole("button", { name: "绑定所有者账户" }).click();
  await owner.getByRole("navigation", { name: "管理后台" }).waitFor();
  const ownerId = await owner.evaluate(async () => (await (await fetch("/api/auth/session")).json()).userId);
  const ledgerReady = await withLocalDatabase({ statePath: state }, async db => {
    const ready = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='ds_wallet_realized_revenue'").first();
    if (!ready) return false;
    await db.prepare("UPDATE ds_access_roles SET billing_reconcile=1,billing_adjust=1 WHERE user_id=?").bind(ownerId).run();
    return true;
  });

  const staffContext = await browser.newContext();
  const staff = await pageIn(staffContext);
  await login(staff, origin, "task30-browser-operator");
  const { userId } = await staff.evaluate(async () => (await fetch("/api/auth/session")).json());
  const granted = await adminFetch(owner, "/api/admin/roles", { body: { action: "grant_admin", userId } });
  assert.equal(granted.status, 200, granted.content);
  await staffContext.close();

  async function record(page, key, width) {
    for (const colorScheme of ["light", "dark"]) {
      const geometry = await readGeometry(page, width, colorScheme);
      results.push({ view: key, ...geometry });
      if (capture) {
        if (key === "user-wallet") {
          await page.getByRole("heading", { name: "钱包", exact: true }).evaluate(element => element.scrollIntoView({ block: "start" }));
        } else {
          await page.locator(".placeholder-scroll").evaluate(element => element.scrollTop = 0);
        }
        await page.screenshot({ path: join(capture, key + "-" + width + "-" + colorScheme + ".png"), animations: "disabled" });
      }
    }
  }

  const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "Europe/London",
    isMobile: true, hasTouch: true, storageState: await desktop.storageState() });
  const mobile = await pageIn(mobileContext);

  for (const [page, width] of [[owner, 1280], [mobile, 390]]) {
    await openBusiness(page, origin);
    const mobileTitle = page.locator(".mobile-header-title");
    const adminTitle = page.locator("#route-title");
    assert.equal(await mobileTitle.isVisible(), width === 390);
    assert.equal(await mobileTitle.getAttribute("aria-hidden"), "true");
    assert.equal(await adminTitle.textContent(), "管理后台");
    assert.equal(await adminTitle.evaluate(element => getComputedStyle(element.parentElement).clipPath),
      width === 390 ? "inset(50%)" : "none");
    await page.getByRole("button", { name: "运营总览", exact: true, pressed: true }).waitFor();
    const select = page.getByRole("button", { name: "统计日期", exact: true });
    await select.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("listbox", { name: "统计日期" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("listbox", { name: "统计日期" }).waitFor({ state: "hidden" });

    const today = businessResponse(page, "/operations", { preset: "today" });
    await (width === 390 ? select.tap() : select.click());
    await page.getByRole("option", { name: "今日", exact: true }).click();
    await successful(await today);

    await select.click();
    await page.getByRole("option", { name: "自定义", exact: true }).click();
    const custom = businessResponse(page, "/operations", range);
    await page.getByLabel("开始日期", { exact: true }).fill(date);
    await page.getByLabel("结束日期", { exact: true }).fill(date);
    await page.getByRole("button", { name: "应用日期", exact: true }).click();
    const operation = await successful(await custom);
    assert.deepEqual(operation.range, { from: date, to: date, start: midnight, end: midnight + day });
    assert.deepEqual(operation.models.map(row => row.model).sort(), [model, pendingModel].sort());
    assert.equal(operation.usage.calls, 2);
    assert.equal(operation.usage.pendingUsage, 1);
    assert.equal(operation.usage.tokens, "40");
    assert.equal(operation.usage.userMessages, 1);
    assert.equal(operation.accounts.active, 1);
    assert.equal(operation.accounts.chat, 1);
    assert.ok(!JSON.stringify(operation).includes(sourceMarker));
    assert.ok(!JSON.stringify(operation).includes("0.000123456789"));
    await page.getByText(model, { exact: true }).waitFor();
    await record(page, "operations", width);

    const byDate = businessResponse(page, "/calls", { ...range, day: date });
    await page.getByRole("button", { name: "查看当日调用", exact: true }).click();
    const calls = await successful(await byDate);
    assert.equal(calls.totals.calls, 2);
    assert.equal(calls.totals.pendingCost, 1);
    assert.deepEqual(calls.totals.actualCosts, [{ currency: "CNY", amount: "0.000123456789", calls: 1 }]);
    assert.equal(calls.calls.find(row => row.id === "task30-browser-pending").purchaseCost, null);
    await page.getByRole("heading", { name: "逐次调用", exact: true }).waitFor();
    await page.getByText("0.000123456789 CNY", { exact: true }).waitFor();
    await record(page, "calls", width);

    const call = page.getByRole("listitem").filter({ hasText: "用量已核验" });
    const detail = businessResponse(page, callPath);
    await call.getByRole("button", { name: "查看凭证", exact: true }).click();
    const evidence = await successful(await detail);
    assert.deepEqual(evidence.rawUsage, { input_tokens: 30, output_tokens: 10 });
    assert.deepEqual(evidence.meters, [{ meter: "output", unit: "token", units: "10" }]);
    assert.ok(!JSON.stringify(evidence).includes(sourceMarker));
    await call.locator("summary", { hasText: "计量、价格版本与原始凭证" }).click();
    const usageJSON = call.locator("pre", { hasText: '"input_tokens": 30' });
    await usageJSON.waitFor();
    assert.ok(!(await usageJSON.innerText()).includes(sourceMarker));

    const finance = businessResponse(page, "/finance", range);
    await page.getByRole("button", { name: "供应商财务", exact: true }).click();
    const supplierReport = await successful(await finance);
    const openai = supplierReport.suppliers.find(row => row.provider === "openai");
    assert.equal(openai.status, "failed");
    assert.equal(openai.lastPosted.id, "task30-browser-sync");
    assert.equal(supplierReport.lines.find(row => row.syncId === "task30-browser-sync").fullBucket, false);
    await page.locator("summary", { hasText: "OpenAI · 项目费用 · 0.125 USD" }).click();
    await page.getByText("synthetic-model-cost", { exact: true }).waitFor();
    await page.getByText("账期跨筛选边界，未计入汇总。", { exact: true }).waitFor();
    await page.getByText("OpenAI · 账务同步失败", { exact: true }).waitFor();
    await record(page, "finance", width);

    const commerceReport = businessResponse(page, "/commerce", range);
    await page.getByRole("button", { name: "经营财务", exact: true }).click();
    const commerce = await successful(await commerceReport);
    assert.equal(commerce.grossMarginCny, null);
    assert.equal(commerce.purchase.pendingCost, 1);
    await page.getByText("已核验采购成本", { exact: true }).waitFor();
    if (ledgerReady) {
      await page.getByText("期末实付预收负债", { exact: true }).waitFor();
      await page.getByText("已核验调用毛利", { exact: true }).waitFor();
      const downloading = page.waitForEvent("download");
      await page.getByRole("button", { name: "导出经营财务", exact: true }).click();
      assert.equal((await downloading).suggestedFilename(), `DS-经营财务-${date}-${date}.json`);
    } else {
      await page.getByText("钱包账本尚未接入。", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "导出经营财务", exact: true }).count(), 0);
    }
    await record(page, "commerce", width);

    const overview = businessResponse(page, "/operations", range);
    await page.getByRole("button", { name: "运营总览", exact: true }).click();
    await successful(await overview);
    const byModel = businessResponse(page, "/calls", { ...range, provider: "deepseek", model, reasoning: "low" });
    await page.getByRole("button", { name: "查看 " + model + " 调用", exact: true }).click();
    assert.deepEqual((await successful(await byModel)).calls.map(row => row.id), [callId]);
  }

  if (ledgerReady) {
    await mobile.getByRole("navigation", { name: "管理后台" }).getByRole("button", { name: "用户", exact: true }).click();
    await mobile.getByRole("searchbox", { name: "搜索用户", exact: true }).fill("task30-browser-account");
    await mobile.getByRole("button", { name: "搜索", exact: true }).click();
    await mobile.getByRole("button", { name: "查看详情 task30-browser-account", exact: true }).click();
    await mobile.getByRole("button", { name: "查看钱包", exact: true }).tap();
    await mobile.getByRole("heading", { name: "钱包", exact: true }).waitFor();
    await mobile.getByLabel("金额（人民币）", { exact: true }).fill("1.25");
    await mobile.getByLabel("调整原因", { exact: true }).fill("隔离浏览器赠额验收");
    await mobile.getByRole("button", { name: "提交赠额调整", exact: true }).tap();
    await mobile.getByRole("dialog", { name: "确认增加赠额 ¥1.25？" }).getByRole("button", { name: "增加赠额", exact: true }).tap();
    await mobile.getByText("赠额调整已入账。", { exact: true }).waitFor();
    await mobile.getByText("¥1.25 · 可用 ¥1.25", { exact: true }).waitFor();
    await record(mobile, "user-wallet", 390);
  }

  const ordinary = await pageIn(await browser.newContext({ viewport: { width: 1280, height: 900 } }));
  await login(ordinary, origin, "task30-browser-operator");
  const navigation = await openBusiness(ordinary, origin);
  assert.equal(await ordinary.getByRole("button", { name: "成本分析", exact: true }).count(), 0);
  assert.equal(await ordinary.getByRole("button", { name: "供应商财务", exact: true }).count(), 0);
  assert.equal(await ordinary.getByRole("button", { name: "经营财务", exact: true }).count(), 0);
  await navigation.getByRole("button", { name: "供应商账务", exact: true }).waitFor();
  const denied = await adminFetch(ordinary, business + "/finance?" + new URLSearchParams(range));
  assert.equal(denied.status, 403, denied.content);
  const deniedDetail = await adminFetch(ordinary, business + callPath);
  assert.equal(deniedDetail.status, 403, deniedDetail.content);
  assert.ok(!denied.content.includes(sourceMarker));
  assert.ok(!denied.content.includes("0.000123456789"));
  assert.deepEqual(pageErrors, []);
  if (capture) await writeFile(join(capture, "browser.json"), JSON.stringify({ date, results }, null, 2) + "\n");
});
