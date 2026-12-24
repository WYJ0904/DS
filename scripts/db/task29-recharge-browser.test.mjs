import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { memoryBrowserApp, signInMemoryBrowser } from "../chat/memory-browser-fixture.mjs";
import { addTestReceipt, applyRechargeFixture } from "./task29/fixture.mjs";

const evidence = process.env.DS_TASK29_BROWSER_EVIDENCE_DIR;
const walletPath = "/api/account/wallet";
const userPath = "/api/account/recharge";
const adminPath = "/api/admin/recharge";
const fixtureInstructions = "模拟按订单金额付款。";

const profiles = [
  { label: "desktop", viewport: { width: 1280, height: 960 }, mobile: false, provider: "wechat_pay", channel: "微信支付" },
  { label: "mobile", viewport: { width: 390, height: 844 }, mobile: true, provider: "alipay", channel: "支付宝" },
];

function openPage(context, errors) {
  return context.newPage().then(page => {
    page.setDefaultTimeout(12_000);
    page.on("pageerror", error => errors.push(error.message));
    return page;
  });
}

async function openWallet(page, origin) {
  await page.goto(origin + "/settings");
  await page.getByRole("tab", { name: "账户", exact: true }).click();
  await page.getByRole("link", { name: "余额", exact: true }).click();
  await page.getByRole("heading", { name: "充值订单", exact: true }).waitFor();
}

async function checkResponse(action, page, path, method, statuses) {
  const [response] = await Promise.all([
    page.waitForResponse(item => new URL(item.url()).pathname.startsWith(path) && item.request().method() === method),
    action(),
  ]);
  const body = await response.text();
  assert.ok(statuses.includes(response.status()), `${method} ${response.url()}: ${response.status()} ${body}`);
  return { body: JSON.parse(body), status: response.status() };
}

async function choose(page, label, name, mobile, within = page) {
  const control = within.getByRole("button", { name: label, exact: true });
  if (mobile) {
    await control.tap();
    await page.getByRole("option", { name, exact: true }).tap();
  } else {
    await control.focus();
    await page.keyboard.press("ArrowDown");
    const option = page.getByRole("option", { name, exact: true });
    await option.focus();
    await page.keyboard.press("Enter");
    assert.equal(await control.evaluate(element => element === document.activeElement), true);
  }
}

function orderRow(page, orderId) {
  return page.getByRole("region", { name: "充值订单", exact: true }).locator("details").filter({ hasText: orderId });
}

async function createOrder(page, profile, { custom = false } = {}) {
  await page.getByRole("button", { name: "测试充值", exact: true }).click();
  const create = page.getByRole("dialog");
  await choose(page, "支付渠道", profile.channel, profile.mobile);
  await choose(page, "充值金额", custom ? "自定义金额" : "¥10.00", profile.mobile);
  if (custom) {
    const input = create.getByLabel(/金额（元）/u);
    await input.fill("4.99");
    await create.getByRole("button", { name: "创建订单", exact: true }).click();
    await create.getByRole("alert").filter({ hasText: "请输入范围内的金额" }).waitFor();
    await input.fill("10.00");
  }
  const { body } = await checkResponse(() => create.getByRole("button", { name: "创建订单", exact: true }).click(),
    page, userPath, "POST", [200]);
  await create.waitFor({ state: "hidden" });
  const orderId = body.order.id;
  assert.match(orderId, /^[0-9a-f-]{36}$/u);
  await orderRow(page, orderId).getByText(orderId, { exact: true }).waitFor();
  await orderRow(page, orderId).locator("summary").filter({ hasText: "待支付" }).waitFor();
  return orderId;
}

async function capture(page, target, profile, name, anchor = target) {
  const geometry = [];
  for (const theme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: theme });
    await page.locator(`.workspace[data-theme="${theme}"]`).waitFor();
    await anchor.scrollIntoViewIfNeeded();
    const dimensions = await target.evaluate(element => ({
      viewport: document.documentElement.clientWidth,
      root: document.documentElement.scrollWidth,
      content: element.clientWidth,
      scroll: element.scrollWidth,
    }));
    assert.equal(dimensions.viewport, profile.viewport.width);
    assert.ok(dimensions.root <= dimensions.viewport + 1, `${name} ${theme}: root horizontal overflow`);
    assert.ok(dimensions.scroll <= dimensions.content + 1, `${name} ${theme}: content horizontal overflow`);
    geometry.push({ theme, ...dimensions });
    if (evidence) await page.screenshot({ path: join(evidence, `${name}-${profile.label}-${theme}.png`), animations: "disabled" });
  }
  return geometry;
}

async function configureChannel(page, profile) {
  await page.getByRole("button", { name: "收款渠道", exact: true }).click();
  const form = page.getByRole("form", { name: profile.channel, exact: true });
  const enabled = form.getByRole("checkbox", { name: "启用测试渠道", exact: true });
  assert.equal(await enabled.isChecked(), false);
  await enabled.check();
  await choose(page, "测试收款码", profile.mobile ? "测试码 B" : "测试码 A", profile.mobile, form);
  await form.getByLabel("支付须知", { exact: true }).fill(fixtureInstructions);
  await form.getByText("充值金额与有效期", { exact: true }).click();
  await form.getByLabel("充值档位（元，以逗号分隔）", { exact: true }).fill("10");
  await form.getByLabel("自定义最低金额（元）", { exact: true }).fill("5");
  await form.getByLabel("自定义最高金额（元）", { exact: true }).fill("25");
  await form.getByLabel("订单有效期（分钟）", { exact: true }).fill("30");
  const { body } = await checkResponse(() => form.getByRole("button", { name: "保存渠道", exact: true }).click(),
    page, adminPath, "POST", [200]);
  await form.getByRole("status").filter({ hasText: "渠道已保存" }).waitFor();
  assert.deepEqual(body.channel, { provider: profile.provider, enabled: true, qrVariant: profile.mobile ? "b" : "a",
    instructions: fixtureInstructions, presets: [1_000], customMin: 500, customMax: 2_500, validityMinutes: 30 });
  await page.getByRole("button", { name: "返回订单列表", exact: true }).click();
}

async function walletBalance(actor, app, expected) {
  const response = await actor.context.request.get(app.origin + walletPath, { headers: actor.headers });
  assert.equal(response.status(), 200, await response.text());
  const result = await response.json();
  assert.equal(result.summary.balanceMicros, expected);
  assert.equal(result.summary.availableMicros, expected);
  return result.records;
}

async function orderLedger(db, orderId) {
  const { results } = await db.prepare(`SELECT o.amount_micros AS orderAmount, review.decision,
      r.amount_micros AS receiptAmount,p.kind,p.amount_micros AS postedAmount,p.debit_account AS debit,p.credit_account AS credit
    FROM ds_wallet_orders o LEFT JOIN ds_wallet_order_reviews review ON review.order_id=o.id
    LEFT JOIN ds_wallet_funding_receipts r ON r.order_id=o.id
    LEFT JOIN ds_wallet_postings p ON p.funding_receipt_id=r.id WHERE o.id=?`).bind(orderId).all();
  return results;
}

async function checkExpiryRefresh(page, profile, app) {
  const orderId = await createOrder(page, profile);
  const order = orderRow(page, orderId);
  const qr = order.getByRole("img", { name: /测试二维码/u });
  await qr.waitFor();
  // Shorten only the isolated fixture's payment window. Chromium and the worker continue using the real clock.
  const expiresAt = Date.now() + 6_000;
  await app.db.prepare("UPDATE ds_recharge_order_flow SET expires_at=? WHERE order_id=?").bind(expiresAt, orderId).run();
  const { body } = await checkResponse(() => page.getByRole("button", { name: "刷新订单", exact: true }).click(),
    page, userPath, "GET", [200]);
  const pending = body.orders.find(item => item.id === orderId);
  assert.equal(pending.status, "pending_payment");
  assert.equal(pending.expiresAt, expiresAt);
  await qr.waitFor();
  const automatic = await page.waitForResponse(item => new URL(item.url()).pathname === userPath && item.request().method() === "GET");
  assert.equal(automatic.status(), 200);
  assert.equal((await automatic.json()).orders.find(item => item.id === orderId).status, "expired");
  await order.locator("summary").filter({ hasText: "已超时" }).waitFor();
  assert.equal(await qr.count(), 0);
  assert.equal(await order.getByRole("button", { name: "提交付款信息", exact: true }).count(), 0);
  assert.equal((await orderLedger(app.db, orderId))[0].postedAmount, null);
  return { orderId, status: "expired", timerFetchStatus: automatic.status() };
}

async function checkCancelledDispute(page, admin, profile, actor, app) {
  const orderId = await createOrder(page, profile);
  const order = orderRow(page, orderId);
  await order.getByRole("button", { name: "取消订单", exact: true }).click();
  const cancel = page.getByRole("dialog", { name: "取消订单？", exact: true });
  const cancelled = await checkResponse(() => cancel.getByRole("button", { name: "取消订单", exact: true }).click(),
    page, userPath, "POST", [200]);
  assert.equal(cancelled.body.order.status, "cancelled");
  await order.locator("summary").filter({ hasText: "已取消" }).waitFor();
  assert.equal(await order.getByRole("img", { name: /二维码/u }).count(), 0);

  await order.getByRole("button", { name: "申请人工处理", exact: true }).click();
  const dispute = page.getByRole("dialog", { name: "申请人工处理", exact: true });
  await choose(page, "问题类型", "超时付款", profile.mobile);
  await dispute.getByLabel("情况说明", { exact: true }).fill("隔离测试：取消后申报较晚付款。");
  const disputed = await checkResponse(() => dispute.getByRole("button", { name: "提交", exact: true }).click(),
    page, userPath, "POST", [200]);
  assert.equal(disputed.body.order.status, "disputed");
  await order.locator("summary").filter({ hasText: "争议处理中" }).waitFor();

  await admin.getByRole("button", { name: "返回订单列表", exact: true }).click();
  await choose(admin, "订单状态", "争议处理中", profile.mobile);
  await admin.getByLabel("订单号", { exact: true }).fill(orderId);
  await admin.getByRole("button", { name: "查询订单", exact: true }).click();
  await admin.getByRole("button", { name: `查看订单 ${orderId}`, exact: true }).click();
  await admin.getByRole("button", { name: "处理争议", exact: true }).click();
  const resolve = admin.getByRole("dialog", { name: "处理争议", exact: true });
  await choose(admin, "处理结果", "转退款复核", profile.mobile);
  const note = "隔离测试：已转退款复核。";
  await resolve.getByLabel("处理说明", { exact: true }).fill(note);
  const resolved = await checkResponse(() => resolve.getByRole("button", { name: "保存处理结果", exact: true }).click(),
    admin, adminPath, "POST", [200]);
  assert.equal(resolved.body.order.resolution.outcome, "refund_required");
  await page.getByRole("button", { name: "刷新订单", exact: true }).click();
  await order.getByText(note, { exact: true }).waitFor();
  await order.getByText("待退款处理", { exact: true }).waitFor();
  const ledger = await orderLedger(app.db, orderId);
  assert.deepEqual(ledger, [{ orderAmount: 10_000_000, decision: null, receiptAmount: null,
    kind: null, postedAmount: null, debit: null, credit: null }]);
  await walletBalance(actor, app, "10000000");
  return { orderId, events: ["cancelled", "disputed", "refund_required"], ledger };
}

test("Task 29A isolated Chromium recharge and manual settlement through the wallet authority", { timeout: 180_000 }, async t => {
  const modulePath = process.env.DS_TASK11_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK11_CHROMIUM;
  assert.ok(modulePath && isAbsolute(modulePath), "Set DS_TASK11_PLAYWRIGHT to an absolute Playwright module path");
  assert.ok(executablePath && isAbsolute(executablePath), "Set DS_TASK11_CHROMIUM to an absolute Chromium executable path");
  if (evidence) {
    assert.ok(isAbsolute(evidence), "Set DS_TASK29_BROWSER_EVIDENCE_DIR to an absolute evidence path");
    await mkdir(evidence, { recursive: true });
  }
  const app = await memoryBrowserApp(t, { rechargeTest: true, platformUsageOnly: true });
  await applyRechargeFixture(app.db);
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const errors = [];
  const report = { source: "isolated D1 with synthetic receiving records", defaultClosed: false, profiles: [] };

  const closed = await signInMemoryBrowser(browser, app, "default-closed", profiles[0].viewport, false, 29);
  const closedPage = await openPage(closed.context, errors);
  await openWallet(closedPage, app.origin);
  await closedPage.getByText("暂无充值订单。", { exact: true }).waitFor();
  await closedPage.getByText("付费消费暂未开放。", { exact: true }).waitFor();
  await closedPage.getByRole("status").filter({ hasText: "当前账户暂无可用充值渠道。" }).waitFor();
  assert.equal(await closedPage.getByRole("button", { name: "测试充值", exact: true }).count(), 0);
  assert.equal(await closedPage.getByRole("img", { name: /二维码/u }).count(), 0);
  report.defaultClosed = true;
  await closed.context.close();

  for (const profile of profiles) {
    const actor = await signInMemoryBrowser(browser, app, profile.label, profile.viewport, profile.mobile, 29);
    const finance = await signInMemoryBrowser(browser, app, `${profile.label}-finance`, profile.viewport, profile.mobile, 29);
    try {
      await app.db.prepare(`INSERT INTO ds_access_roles(user_id,role,billing_reconcile,billing_adjust) VALUES(?,'admin',1,1)
        ON CONFLICT(user_id) DO UPDATE SET role='admin',billing_reconcile=1,billing_adjust=1`).bind(finance.userId).run();
      const admin = await openPage(finance.context, errors);
      await admin.goto(app.origin + "/admin");
      await admin.getByRole("button", { name: "充值审核", exact: true }).click();
      await configureChannel(admin, profile);

      const page = await openPage(actor.context, errors);
      await openWallet(page, app.origin);
      const orderId = await createOrder(page, profile, { custom: profile.mobile });
      const order = orderRow(page, orderId);
      const qr = order.getByRole("img", { name: `${profile.channel}测试二维码`, exact: true });
      await qr.waitFor();
      await order.getByText("测试二维码，请勿转账。", { exact: true }).waitFor();
      await order.getByText(fixtureInstructions, { exact: true }).waitFor();
      await page.waitForFunction(() => [...document.images].some(image => image.alt.includes("二维码")
        && image.complete && image.naturalWidth > 0));
      const qrUrl = new URL(await qr.getAttribute("src"), app.origin);
      assert.equal(qrUrl.origin, app.origin);
      assert.equal(qrUrl.pathname, `/ds-recharge-test/${profile.provider}-${profile.mobile ? "b" : "a"}.png`);
      const qrGeometry = await capture(page, page.locator(".ds-wallet"), profile, "recharge-qr", qr);

      const receiptRef = `DSTEST-BROWSER-${profile.label.toUpperCase()}`;
      await order.getByRole("button", { name: "提交付款信息", exact: true }).click();
      const claim = page.getByRole("dialog");
      await claim.getByLabel("付款流水号", { exact: true }).fill(receiptRef);
      const hongKongTime = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 19);
      await claim.getByLabel("付款时间（香港时间）", { exact: true }).fill(hongKongTime);
      await checkResponse(() => claim.getByRole("button", { name: "提交", exact: true }).click(), page, userPath, "POST", [200]);
      await order.locator("summary").filter({ hasText: "待审核" }).waitFor();
      await walletBalance(actor, app, "0");
      assert.deepEqual(await orderLedger(app.db, orderId), [{ orderAmount: 10_000_000, decision: null, receiptAmount: null,
        kind: null, postedAmount: null, debit: null, credit: null }]);
      assert.equal((await actor.context.request.get(app.origin + adminPath, { headers: actor.headers })).status(), 403);

      await admin.getByLabel("订单号", { exact: true }).fill(orderId);
      await admin.getByRole("button", { name: "查询订单", exact: true }).click();
      await admin.getByRole("button", { name: `查看订单 ${orderId}`, exact: true }).click();
      const lookup = admin.getByRole("button", { name: "查询到账记录", exact: true });
      assert.equal(await admin.getByLabel("收款流水号", { exact: true }).inputValue(), receiptRef);
      const missing = await checkResponse(() => lookup.click(), admin, adminPath, "GET", [200]);
      assert.deepEqual(missing.body, { receipt: null });
      await admin.getByRole("status").filter({ hasText: "收款记录中没有这笔流水" }).waitFor();
      const confirm = admin.getByRole("button", { name: "确认到账", exact: true });
      assert.ok(await confirm.count() === 0 || await confirm.isDisabled(), "unmatched evidence exposed confirmation");
      await walletBalance(actor, app, "0");

      await addTestReceipt(app.db, { provider: profile.provider, transactionReference: receiptRef, matchedOrderId: orderId,
        minorUnits: 1_000 });
      await lookup.click();
      await confirm.waitFor();
      assert.equal(await confirm.isEnabled(), true);
      const reviewGeometry = await capture(admin, admin.locator(".ds-recharge-admin"), profile, "recharge-review", confirm);
      await confirm.click();
      const confirmation = admin.getByRole("dialog", { name: "确认测试到账", exact: true });
      await checkResponse(() => confirmation.getByRole("button", { name: "确认", exact: true }).click(), admin, adminPath, "POST", [200]);
      await admin.getByText("已到账", { exact: true }).first().waitFor();
      await admin.getByText("审核记录", { exact: true }).first().waitFor();

      await page.getByRole("button", { name: "刷新订单", exact: true }).click();
      await order.locator("summary").filter({ hasText: "已确认到账" }).waitFor();
      await page.locator(".wallet-totals").getByText("¥10.00", { exact: true }).first().waitFor();
      await page.getByRole("list", { name: "钱包交易明细" }).locator("summary").filter({ hasText: "充值入账" }).waitFor();
      const funding = (await walletBalance(actor, app, "10000000")).filter(item => item.kind === "funding");
      assert.equal(funding.length, 1);
      assert.equal(funding[0].orderId, orderId);
      const ledger = await orderLedger(app.db, orderId);
      assert.deepEqual(ledger, [{ orderAmount: 10_000_000, decision: "confirmed", receiptAmount: 10_000_000,
        kind: "funding", postedAmount: 10_000_000, debit: "cash", credit: "prepaid_liability" }]);
      const walletGeometry = await capture(page, page.locator(".ds-wallet"), profile, "recharge-posted");
      const autoExpiry = profile.mobile ? null : await checkExpiryRefresh(page, profile, app);
      const dispute = profile.mobile ? null : await checkCancelledDispute(page, admin, profile, actor, app);
      report.profiles.push({ label: profile.label, channel: profile.channel, orderId, amountMicros: 10_000_000,
        missingReceiptStatus: missing.status, qrGeometry, reviewGeometry, walletGeometry, ledger, autoExpiry, dispute });
    } finally {
      await actor.context.close();
      await finance.context.close();
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(app.modelCalls, []);
  assert.deepEqual(app.httpErrors, []);
  if (evidence) await writeFile(join(evidence, "browser-receipt.json"), JSON.stringify(report, null, 2) + "\n");
});

test("Task 29B Chromium on desktop and mobile with protected QR and proof", { timeout: 180_000 }, async t => {
  const modulePath = process.env.DS_TASK11_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK11_CHROMIUM;
  assert.ok(modulePath && isAbsolute(modulePath));
  assert.ok(executablePath && isAbsolute(executablePath));
  if (evidence) await mkdir(evidence, { recursive: true });
  const app = await memoryBrowserApp(t, { rechargeCandidate: true, platformUsageOnly: true, walletCharging: true });
  await applyRechargeFixture(app.db);
  const assets = new URL("../../public/ds-recharge-test/", import.meta.url);
  for (const [key, fixture] of [
    ["wechat", "wechat_pay-a.png"], ["alipay/88800", "alipay-b.png"],
  ]) {
    await app.rechargeBucket.put("recharge/synthetic/qr/" + key, await readFile(new URL(fixture, assets)),
      { httpMetadata: { contentType: "image/png" } });
  }
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const errors = [];
  const report = [];
  for (const profile of profiles) {
    const actor = await signInMemoryBrowser(browser, app, "fixed-" + profile.label, profile.viewport, profile.mobile, 29);
    const finance = await signInMemoryBrowser(browser, app, "fixed-finance-" + profile.label, profile.viewport, profile.mobile, 29);
    try {
      const page = await openPage(actor.context, errors);
      for (const [lang, name, submit] of [["en","Test top-up","Go to payment"],["ja","テスト入金","支払いに進む"]]) {
        await page.goto(app.origin + "/wallet?lang=" + lang + "#recharge");
        await page.getByRole("button", { name, exact:true }).click();
        const prompt=page.getByRole("dialog");
        await prompt.getByRole("button",{name:submit,exact:true}).waitFor();
        assert.ok(await prompt.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await page.keyboard.press("Escape");
      }
      await openWallet(page, app.origin);
      await page.getByRole("heading", { name: "消费预算", exact: true }).waitFor();
      assert.equal(await page.getByText("充值暂未开放。", { exact: true }).count(), 0);
      assert.equal(await page.evaluate(() => {
        const recharge = document.querySelector(".recharge-head");
        const spending = document.querySelector(".wallet-spending");
        return Boolean(recharge && spending && (recharge.compareDocumentPosition(spending) & Node.DOCUMENT_POSITION_FOLLOWING));
      }), true);
      await page.getByRole("button", { name: "测试充值", exact: true }).click();
      const dialog = page.getByRole("dialog");
      assert.equal(await dialog.getByRole("radio", { name: "微信支付", exact: true }).isChecked(), true);
      await dialog.getByText("推荐使用微信支付，充值更快捷。", { exact: true }).waitFor();
      await dialog.getByText("赠额仅限最低思考档", { exact: true }).waitFor();
      await dialog.getByText("付款条款", { exact: true }).click();
      await dialog.getByText(/通常充值不提供主动退款或提现/u).waitFor();
      await dialog.getByText("付款条款", { exact: true }).click();
      if (profile.mobile) await dialog.getByRole("radio", { name: profile.channel, exact: true }).check();
      await choose(page, "充值金额", "¥888.00 + ¥112.00 赠额", profile.mobile, dialog);
      const createGeometry = await capture(page, dialog, profile, "recharge-fixed-create");
      const { body } = await checkResponse(() => dialog.getByRole("button", { name: "去付款", exact: true }).click(),
        page, userPath, "POST", [200]);
      const orderId = body.order.id;
      const order = orderRow(page, orderId);
      const qr = order.getByRole("img", { name: profile.channel + "收款二维码", exact: true });
      await qr.waitFor();
      assert.match(await qr.getAttribute("src"), /^blob:/u);
      await page.waitForFunction(() => [...document.images].some(image => image.alt.includes("收款二维码")
        && image.complete && image.naturalWidth > 0));
      const qrGeometry = await capture(page, page.locator(".ds-wallet"), profile, "recharge-fixed-qr", qr);
      const transactionReference = "DSTEST-FIXED-" + profile.label.toUpperCase();
      await order.getByRole("button", { name: "付款完成", exact: true }).click();
      const claimDialog = page.getByRole("dialog");
      if (profile.mobile) {
        await claimDialog.getByLabel("付款流水号", { exact: true }).fill(transactionReference + "-TYPO");
        await claimDialog.getByLabel("付款时间（香港时间）", { exact: true }).fill(
          new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 19),
        );
        await claimDialog.getByLabel("付款成功截图", { exact: true }).setInputFiles({
          name: "synthetic-proof.png", mimeType: "image/png", buffer: await readFile(new URL("alipay-b.png", assets)),
        });
      } else {
        assert.match(body.order.matchingCode, /^\d{6}$/u);
        assert.equal(await order.getByText(body.order.matchingCode, { exact: true }).count(), 1);
        await claimDialog.getByRole("checkbox", { name: "我已将匹配码正确填入付款备注", exact: true }).check();
      }
      await checkResponse(() => claimDialog.getByRole("button", { name: "提交", exact: true }).click(),
        page, userPath, "POST", [200]);
      await order.locator("summary").filter({ hasText: "待审核" }).waitFor();
      assert.equal(await qr.count(), 0);
      await walletBalance(actor, app, "0");
      if (profile.mobile) {
        await order.getByRole("button", { name: "申请人工处理", exact: true }).tap();
        const dispute = page.getByRole("dialog", { name: "申请人工处理", exact: true });
        await choose(page, "问题类型", "其他", true, dispute);
        await dispute.getByLabel("情况说明", { exact: true }).fill("合成测试：填写的流水号有误。");
        await checkResponse(() => dispute.getByRole("button", { name: "提交", exact: true }).tap(),
          page, userPath, "POST", [200]);
        await order.getByRole("button", { name: "更正付款流水号", exact: true }).tap();
        const correction = page.getByRole("dialog", { name: "更正付款流水号", exact: true });
        await correction.getByLabel("付款流水号", { exact: true }).fill(transactionReference);
        const { body: revised } = await checkResponse(() => correction.getByRole("button", { name: "提交", exact: true }).tap(),
          page, userPath, "POST", [200]);
        assert.equal(revised.order.payment.transactionReference, transactionReference);
        assert.equal(revised.order.hasPaymentEvidence, true);
        await walletBalance(actor, app, "0");
      }
      await addTestReceipt(app.db, { provider: profile.provider, transactionReference, matchedOrderId: orderId,
        minorUnits: 88800, paymentMemo: body.order.matchingCode });
      await app.db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)")
        .bind(finance.userId).run();
      const admin = await openPage(finance.context, errors);
      await admin.goto(app.origin + "/admin");
      await admin.getByRole("button", { name: "充值审核", exact: true }).click();
      if (profile.mobile) {
        await choose(admin, "订单状态", "争议处理中", true);
        await admin.getByRole("button", { name: "查询订单", exact: true }).tap();
      }
      await admin.getByRole("button", { name: "查看订单 " + orderId, exact: true }).click();
      if (profile.mobile) {
        await admin.getByRole("button", { name: "查看付款截图", exact: true }).click();
        await admin.getByRole("img", { name: "付款截图", exact: true }).waitFor();
      } else await admin.getByLabel("收款流水号", { exact: true }).fill(transactionReference);
      await admin.getByRole("button", { name: "查询到账记录", exact: true }).click();
      await admin.getByRole("button", { name: "确认到账", exact: true }).click();
      const confirm = admin.getByRole("dialog", { name: "确认测试到账", exact: true });
      await checkResponse(() => confirm.getByRole("button", { name: "确认", exact: true }).click(),
        admin, adminPath, "POST", [200]);
      await walletBalance(actor, app, "1000000000");
      report.push({ profile: profile.label, createGeometry, qrGeometry, status: "confirmed", ...body.order.amount });
    } finally {
      await actor.context.close();
      await finance.context.close();
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(app.httpErrors, []);
  assert.deepEqual(app.modelCalls, []);
  if (evidence) await writeFile(join(evidence, "recharge-fixed-browser-receipt.json"), JSON.stringify(report, null, 2) + "\n");
});

test("Task 29 Chromium records a personally verified receiving statement only for the enabled production channel", { timeout: 120_000 }, async t => {
  const modulePath = process.env.DS_TASK11_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK11_CHROMIUM;
  assert.ok(modulePath && isAbsolute(modulePath));
  assert.ok(executablePath && isAbsolute(executablePath));
  if (evidence) await mkdir(evidence, { recursive: true });
  const app = await memoryBrowserApp(t, { rechargeCandidate: true });
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const errors = [];
  const report = [];
  for (const profile of profiles) {
    const finance = await signInMemoryBrowser(browser, app, "statement-" + profile.label, profile.viewport, profile.mobile, 29);
    try {
      await app.db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)")
        .bind(finance.userId).run();
      const page = await openPage(finance.context, errors);
      const reference = "DSTEST-PERSONAL-" + profile.label;
      const receivedAt = Math.floor((Date.now() - 60_000) / 1000) * 1000;
      const paymentMemo = profile.mobile ? null : "021762";
      const order = {
        id: "29292929-2929-4929-8929-292929292929", accountId: "isolated-statement-payer", provider: profile.provider,
        amount: { currency: "CNY", minorUnits: 88800 }, status: "pending_review", createdAt: receivedAt - 60_000,
        expiresAt: receivedAt + 60_000, fixedContract: true, giftMinorUnits: 11200, reviewAvailable: true,
        payment: profile.mobile ? { transactionReference: reference, paidAt: receivedAt } : null,
        matchingCode: paymentMemo, reportedMatchingCode: !profile.mobile, review: null, resolution: null,
      };
      let mode = profile.mobile ? "collection" : "synthetic";
      let personalStatementProviders = profile.mobile ? ["wechat_pay"] : ["wechat_pay", "alipay"];
      const submissions = [];
      // UI-only projection and error cases. The D1 tests exercise real settlement authorization and writes.
      await page.route(url => url.origin === app.origin && url.pathname === adminPath, async route => {
        if (route.request().method() === "GET") {
          await route.fulfill({ json: { mode, personalStatementProviders, orders: [order], channels: [], nextCursor: null } });
          return;
        }
        submissions.push(route.request().postDataJSON());
        if (submissions.length === 1) {
          await route.fulfill({ status: 403, json: { error: "RECENT_AUTHENTICATION_REQUIRED" } });
          return;
        }
        await route.fulfill({ json: { order: { ...order, status: "confirmed",
          review: { reviewerId: finance.userId, reviewedAt: Date.now(), verificationDigest: null, receivedAt } } } });
      });
      const openOrder = async () => {
        await page.goto(app.origin + "/admin");
        await page.getByRole("button", { name: "充值审核", exact: true }).click();
        await page.getByRole("button", { name: "查看订单 " + order.id, exact: true }).click();
      };
      await openOrder();
      const confirm = page.getByRole("button", { name: "按个人账单核销", exact: true });
      assert.equal(await confirm.count(), 0);
      mode = "collection";
      personalStatementProviders = [profile.provider];
      await openOrder();
      if (profile.mobile) await confirm.tap();
      else {
        await confirm.focus();
        await page.keyboard.press("Enter");
      }
      const dialog = page.getByRole("dialog", { name: "核对个人账单", exact: true });
      const confirmCredit = dialog.getByRole("button", { name: "确认入账", exact: true });
      const referenceInput = dialog.getByLabel("到账流水号", { exact: true });
      const amountInput = dialog.getByLabel("实收金额（元）", { exact: true });
      const memoInput = dialog.getByLabel("微信账单备注中的匹配码", { exact: true });
      const checked = dialog.getByRole("checkbox");
      assert.equal(await referenceInput.evaluate(element => element === document.activeElement), true);
      assert.equal(await confirmCredit.isDisabled(), true);
      await referenceInput.fill(profile.mobile ? reference + "-OTHER" : reference);
      await amountInput.fill("887.99");
      await dialog.getByLabel("到账时间（香港时间）", { exact: true }).fill(
        new Date(receivedAt + 8 * 3_600_000).toISOString().slice(0, 19));
      if (profile.mobile) assert.equal(await memoInput.count(), 0);
      else await memoInput.fill("111111");
      assert.equal(await confirmCredit.isDisabled(), true);
      await checked.check();
      await confirmCredit.click();
      await dialog.getByRole("alert").filter({ hasText: "到账金额须与订单应付金额一致" }).waitFor();
      await amountInput.fill("888.00");
      await confirmCredit.click();
      await dialog.getByRole("alert").filter({ hasText: profile.mobile ? "到账流水号与用户提交的流水号不一致"
        : "到账备注与订单的微信匹配码不一致" }).waitFor();
      assert.equal(submissions.length, 0);
      if (profile.mobile) await referenceInput.fill(reference);
      else await memoInput.fill(paymentMemo);
      await checkResponse(() => confirmCredit.click(), page, adminPath, "POST", [403]);
      await dialog.getByRole("alert").filter({ hasText: "请重新登录后，在五分钟内完成本操作" }).waitFor();
      await checked.uncheck();
      const geometry = await capture(page, dialog, profile, "recharge-personal-statement");
      await checked.check();
      await checkResponse(() => confirmCredit.click(), page, adminPath, "POST", [200]);
      await dialog.waitFor({ state: "hidden" });
      await page.getByRole("status").filter({ hasText: "已确认到账" }).waitFor();
      assert.equal(await page.getByRole("heading", { name: "订单详情", exact: true })
        .evaluate(element => element === document.activeElement), true);
      const expected = { action: "confirm", orderId: order.id, transactionReference: reference, confirmPersonalStatement: true,
        statementAmountFen: 88800, statementReceivedAt: receivedAt, statementPaymentMemo: paymentMemo };
      assert.deepEqual(submissions, [expected, expected]);
      report.push({ profile: profile.label, geometry, settlementResponse: 200, recentAuthenticationResponse: 403 });
    } finally {
      await finance.context.close();
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(app.httpErrors, []);
  assert.deepEqual(app.modelCalls, []);
  if (evidence) await writeFile(join(evidence, "recharge-personal-statement-browser-receipt.json"), JSON.stringify(report, null, 2) + "\n");
});
