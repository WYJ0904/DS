import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { memoryBrowserApp, signInMemoryBrowser } from "../chat/memory-browser-fixture.mjs";
import { applyFixtureMigrations, usageBaseline } from "./task27/schema.mjs";

const endpoint = "/api/account/wallet";
const evidence = process.env.DS_TASK27_BROWSER_EVIDENCE_DIR;
const settlementEvidence = process.env.DS_TASK28_WALLET_BROWSER_EVIDENCE_DIR;
const sha = value => createHash("sha256").update(value).digest("hex");
const profiles = [["desktop", { width: 1280, height: 960 }, false], ["mobile", { width: 390, height: 844 }, true]];

async function seedOldWallet(db, owner, label) {
  const ownerId = owner.userId;
  const at = Date.now() - 60_000;
  const receipts = Array.from({ length: 21 }, (_, index) => {
    const id = label + "-" + String(index + 1).padStart(3, "0");
    return db.prepare(`INSERT INTO ds_wallet_funding_receipts(id,user_id,order_id,provider,
      receiving_account_digest,transaction_digest,verification_digest,amount_micros,received_at,verified_at)
      VALUES(?,?,?,'wechat_pay',?,?,?,1000000,?,?)`)
      .bind("fixture-receipt-" + id, ownerId, "fixture-order-" + id, sha("fixture-receiver"), sha(id), sha("proof-" + id),
        Math.floor(at / 1000), Math.floor(at / 1000));
  });
  // Legacy rows are written into 0053 before applying the Task 27 migration candidate.
  await db.batch(receipts);
  const expired = label + "-unclaimed";
  await db.prepare(`INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,
    quote_json,maximum_micros,created_at,expires_at) VALUES(?,?,'chat',?,?,?,'{}',1000000,?,?)`)
    .bind(expired, ownerId, expired, expired, sha(expired), at, at + 30000).run();
  for (const [index, maximum] of [[1, 5000], [2, 25000]]) {
    const id = label + "-hold-" + index;
    const event = label + "-usage-" + index;
    await db.batch([
      db.prepare(`INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,
        quote_json,maximum_micros,created_at,expires_at) VALUES(?,?,'chat',?,?,?,'{}',?,?,?)`)
        .bind(id, ownerId, event, id, sha("quote-" + id), maximum, at + index, at + 30000),
      db.prepare("UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=? WHERE id=?").bind(at + 3, id),
      index === 2 ? db.prepare("UPDATE ds_wallet_holds SET state='unknown' WHERE id=?").bind(id)
        : db.prepare(`INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,
            hold_id,evidence_digest,created_at) VALUES(?,?,'usage','prepaid_liability','usage_revenue',1234,?,?,?)`)
          .bind("usage:" + id, ownerId, id, sha("fixture-meter-" + id), at + 4),
    ]);
  }
}

async function checkResponse(app, actor, path = endpoint) {
  const result = await actor.context.request.get(app.origin + path, { headers: actor.headers });
  assert.equal(result.status(), 200, await result.text());
  assert.equal(result.headers()["cache-control"], "no-store");
  return result.json();
}

test("Task 27 wallet reads isolated D1 from authenticated desktop and responsive Chromium", { timeout: 180000 }, async t => {
  const app = await memoryBrowserApp(t, { throughMigration: usageBaseline });
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  if (evidence) await mkdir(evidence, { recursive: true });
  const actors = [];
  for (const [label, viewport, mobile] of profiles) {
    const actor = await signInMemoryBrowser(browser, app, label, viewport, mobile, 27);
    await seedOldWallet(app.db, actor, label);
    actors.push(actor);
  }
  const finance = await signInMemoryBrowser(browser, app, "finance", profiles[0][1], false, 27);
  const pending = await signInMemoryBrowser(browser, app, "pending", profiles[0][1], false, 27, { preserveUserStatus: true });
  assert.equal(await app.db.prepare("SELECT status FROM users WHERE id=?").bind(pending.userId).first("status"), "pending");
  await seedOldWallet(app.db, pending, "pending");
  const retry = await finance.context.newPage();
  await retry.goto(app.origin + "/wallet");
  await retry.getByRole("alert").filter({ hasText: "暂时无法读取钱包。" }).waitFor();
  assert.equal(await retry.locator(".wallet-totals").count(), 0);
  await applyFixtureMigrations(app.db);
  await retry.getByRole("button", { name: "重试" }).click();
  await retry.getByText("还没有钱包交易记录。").waitFor();
  await retry.close();
  assert.equal((await checkResponse(app, pending)).summary.balanceMicros, "20998766");
  await app.db.prepare("UPDATE users SET status='suspended' WHERE id=?").bind(pending.userId).run();
  const suspended = await pending.context.request.get(app.origin + endpoint, { headers: pending.headers });
  assert.equal(suspended.status(), 401);
  assert.equal((await suspended.json()).summary, undefined);
  const tokenDigest = await app.db.prepare("SELECT token_digest FROM ds_sessions WHERE user_id=?")
    .bind(finance.userId).first("token_digest");
  await app.db.prepare(`INSERT INTO ds_access_roles(user_id,role,billing_adjust) VALUES(?,'admin',1)
    ON CONFLICT(user_id) DO UPDATE SET role='admin',billing_adjust=1`).bind(finance.userId).run();
  const module = await build({ stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
    contents: 'export * from "./server/ds-wallet/ledger"; export * from "./server/ds-wallet/orders";' },
    bundle: true, format: "esm", platform: "neutral", write: false });
  const { postWalletCorrection, createWalletOrder } = await import("data:text/javascript;base64," + Buffer.from(module.outputFiles[0].text).toString("base64"));
  for (const [index, [label, , mobile]] of profiles.entries()) {
    const actor = actors[index];
    const correction = async input => {
      const key = "fixture-" + label + "-" + input.kind;
      const result = await postWalletCorrection(app.db, { userId: finance.userId, tokenDigest }, {
        ownerId: actor.userId, operationKey: key, businessRef: key, evidenceDigest: sha(key),
        reason: "private finance fixture", ...input,
      });
      assert.equal(result.status, "posted");
      return result.postingId;
    };
    await correction({ kind: "refund", sourcePostingId: "usage:" + label + "-hold-1", amountMicros: "234" });
    const adjustment = await correction({ kind: "adjustment", direction: "credit", amountMicros: "10000" });
    await correction({ kind: "reversal", sourcePostingId: adjustment });
    const orderToken = await app.db.prepare("SELECT token_digest FROM ds_sessions WHERE user_id=?")
      .bind(actor.userId).first("token_digest");
    const order = await createWalletOrder(app.db, { userId: actor.userId, tokenDigest: orderToken },
      { provider: "alipay", amount: { currency: "CNY", minorUnits: 500 }, idempotencyKey: label + "-pending" });
    assert.equal(order.reviewStatus, "pending_review");
    const wallet = await checkResponse(app, actor);
    assert.deepEqual(wallet.summary, { balanceMicros: "20999000", availableMicros: "20974000", reservedMicros: "25000",
      frozenMicros: "25000", fundingMicros: "21000000", usageMicros: "1234" });
    assert.equal(wallet.entitlement, "wallet");
    assert.deepEqual(wallet.sources, { paidMicros: "20999000", giftMicros: "0", paidReservedMicros: "25000", giftReservedMicros: "0",
      paidAvailableMicros: "20974000", giftAvailableMicros: "0" });
    assert.equal(wallet.records.length, 20);
    const next = await checkResponse(app, actor, endpoint + "?" + new URLSearchParams({ cursor: wallet.nextCursor }));
    assert.equal(next.nextCursor, null);
    assert.equal(new Set([...wallet.records, ...next.records].map(r => r.id)).size, 27);
    assert.doesNotMatch(JSON.stringify([wallet,next]), /private finance fixture|evidence_digest|transaction_digest|supplier|verification_digest/u);
    assert.ok(!next.records.some(row => row.orderId.includes(index ? "desktop" : "mobile")));
    for (const [path, headers, status] of [
      [endpoint, { ...actor.headers, "X-DS-Account-Context": actors[1-index].headers["X-DS-Account-Context"] }, 409],
      [endpoint, { ...actor.headers, Origin: "https://unrelated.example.test" }, 403],
      [endpoint + "?userId=" + actors[1-index].userId, actor.headers, 400], [endpoint + "?cursor=broken", actor.headers, 400],
    ]) assert.equal((await actor.context.request.get(app.origin + path, { headers })).status(), status);
    assert.equal((await actor.context.request.post(app.origin + endpoint, { headers: actor.headers, data: {} })).status(), 405);
    const page = await actor.context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    for(const [lang, title, total, activity] of [["en", "CNY wallet", "Available balance", "Transactions"], ["ja", "人民元ウォレット", "利用可能額", "取引履歴"]]){
      await page.goto(app.origin + "/wallet?lang=" + lang);
      const section=page.getByRole("region", {name:title});
      await section.getByText(total, {exact:true}).waitFor();
      await section.getByText(activity,{exact:true}).first().waitFor();
      await section.getByText("¥20.974",{exact:true}).waitFor();
      assert.ok(await section.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      if(evidence)await page.screenshot({path:join(evidence,label+"-"+lang+".png")});
    }
    await page.goto(app.origin + "/settings");
    await page.getByRole("tab", { name: "账户", exact: true }).click();
    await page.getByRole("link", { name: "余额", exact: true }).click();
    await page.getByText("¥20.974", { exact: true }).waitFor();
    await page.getByText("¥0.001234", { exact: true }).waitFor();
    await page.getByText("待核对金额包含在预留金额中。", { exact: false }).waitFor();
    await page.getByText("付费消费暂未开放。", { exact: true }).waitFor();
    await page.getByRole("status").filter({ hasText: "充值暂未开放。" }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "消费预算" }).count(), 0);
    assert.equal(await page.locator(".wallet-entry summary").filter({ hasText: /已入账|已预留/u }).count(), 0);
    assert.equal(await page.getByText("香港时间", { exact: true }).filter({visible:true}).count(), 0);
    const select = page.getByRole("button", { name: "筛选交易类型" });
    const filter = async name => {
      if (mobile) await select.tap(); else { await select.focus(); await page.keyboard.press("ArrowDown"); }
      await page.getByRole("option", { name, exact: true }).click();
    };
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.workspace[data-theme=' + theme + ']').waitFor();
      if (evidence) await page.screenshot({ path: join(evidence, "wallet-" + label + "-" + theme + ".jpg"), quality: 85, animations: "disabled" });
    }
    await filter("消费");
    const usage = page.locator(".wallet-entry summary").filter({ hasText: "消费结算" });
    await usage.waitFor();
    assert.equal(await select.evaluate(el => document.activeElement === el), true);
    assert.equal(await page.getByRole("listitem").filter({ has: page.locator(".wallet-entry") }).count(), 1);
    await usage.focus(); await page.keyboard.press("Enter");
    await page.getByText(label + "-usage-1", { exact: true }).waitFor();
    await filter("预留");
    await page.locator(".wallet-entry").getByText(/待核对/u).waitFor();
    await filter("退款");
    await page.locator(".wallet-entry summary").filter({ hasText: "退款" }).click();
    await page.getByText("usage:" + label + "-hold-1", { exact: true }).waitFor();
    await filter("充值");
    await page.locator(".wallet-entry summary").filter({ hasText: "待核验" }).click();
    await page.getByText(order.id, { exact: true }).waitFor();
    await page.getByText("支付宝", { exact: true }).waitFor();
    await page.getByRole("button", { name: "下一页" }).click();
    await page.waitForFunction(() => document.querySelectorAll(".wallet-entry").length === 2);
    await page.waitForFunction(() => document.activeElement?.textContent === "交易记录");
    await page.locator(".wallet-entry summary").last().click();
    await page.getByText("fixture-order-" + label + "-001", { exact: true }).waitFor();
    await page.locator(".wallet-entry[open]").getByText("微信支付", { exact: true }).waitFor();
    await page.getByRole("button", { name: "上一页" }).click();
    await page.waitForFunction(() => document.querySelectorAll(".wallet-entry").length === 20);
    await page.waitForFunction(() => document.activeElement?.textContent === "交易记录");
    // Delay the next real D1 page while switching the filter. Its response must never replace the new results.
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const delayed = url => url.pathname === endpoint && url.searchParams.has("cursor");
    await page.route(delayed, async route => {
      const response = await route.fetch();
      started.resolve();
      await release.promise;
      try { await route.fulfill({ response }); } finally { finished.resolve(); }
    }, { times: 1 });
    await page.getByRole("button", { name: "下一页" }).click();
    await started.promise;
    try {
      await filter("调整");
      await page.locator(".wallet-entry summary").filter({ hasText: "人工调整" }).waitFor();
    } finally { release.resolve(); }
    await finished.promise;
    assert.equal(await page.locator(".wallet-entry").count(), 1);
    assert.equal(await page.locator(".wallet-entry summary").filter({ hasText: "人工调整" }).count(), 1);
    for (const status of [200, 403]) {
      await page.route(url => url.pathname === endpoint, route => route.fulfill(status === 200
        ? { status, contentType: "text/html", body: "invalid upstream response" }
        : { status, json: { error: "WALLET_ACCESS_UNAVAILABLE" } }), { times: 1 });
      await filter(status === 200 ? "冲正" : "退款");
      await page.getByRole("alert").filter({ hasText: "暂时无法读取钱包" }).waitFor();
      assert.equal(await page.locator(".wallet-totals,.wallet-entry").count(), 0);
      await page.getByRole("button", { name: "重试" }).click();
      await page.locator(".wallet-entry summary").filter({ hasText: status === 200 ? "冲正" : "退款" }).waitFor();
    }
    assert.equal(await page.getByRole("button", { name: /支付|充值/u }).count(), 0);
    assert.equal(await page.locator(".ds-wallet").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await page.getByRole("link", { name: "用量记录", exact:true }).click();
    await page.getByRole("link", { name: "钱包余额", exact:true }).click();
    await page.getByText("¥20.974", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
  const empty = await checkResponse(app, finance);
  assert.deepEqual(empty.records, []);
  assert.equal(empty.summary.balanceMicros, "0");
  const signedOut = await browser.newContext();
  const guest = await signedOut.newPage();
  let walletRequests = 0;
  guest.on("request", req => { if (new URL(req.url()).pathname === endpoint) walletRequests++; });
  await guest.goto(app.origin + "/wallet");
  await guest.getByRole("link", { name: "登录后查看钱包余额" }).waitFor();
  assert.equal(walletRequests, 0);
  assert.equal((await signedOut.request.get(app.origin + endpoint, { headers: { "X-DS-CSRF": "1" } })).status(), 401);
  assert.deepEqual(app.modelCalls, []);
  assert.deepEqual(app.httpErrors, []);
});

test("Task 28 wallet displays role entitlement and supports changing or removing one CNY spending budget", { timeout: 120000 }, async t => {
  const app = await memoryBrowserApp(t, { walletCharging: true, walletAutomaticCharging: true });
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  if (settlementEvidence) await mkdir(settlementEvidence, { recursive: true });
  for (const [label, viewport, mobile] of profiles) {
    const actor = await signInMemoryBrowser(browser, app, label, viewport, mobile, 28);
    const path = endpoint + "/spending";
    const page = await actor.context.newPage();
    await page.goto(app.origin + "/wallet");
    const field = page.getByRole("textbox", { name: "总预算（人民币，选填）" });
    const paid = page.getByRole("checkbox", { name: "允许从钱包扣费" });
    const automatic = page.getByRole("checkbox", { name: "允许后台任务自动付费" });
    const save = page.getByRole("button", { name: "保存消费设置" });
    await field.waitFor();
    assert.equal(await field.inputValue(), "");
    assert.equal(await paid.isChecked(), false);
    assert.equal(await automatic.isEnabled(), false);
    await field.fill("1e2");
    await save.click();
    await page.getByRole("alert").filter({ hasText: /请输入有效的人民币金额/u }).waitFor();
    assert.equal((await checkResponse(app, actor, path)).revision, 0);
    await field.fill("32.123456");
    if (mobile) {
      await paid.tap();
      await automatic.tap();
      await save.tap();
    } else {
      for (const control of [paid, automatic, save]) { await control.focus(); await page.keyboard.press("Space"); }
    }
    await page.getByRole("status").filter({ hasText: "消费设置已保存。" }).waitFor();
    assert.deepEqual(await checkResponse(app, actor, path), { revision: 1, budgetMicros: "32123456", committedMicros: "0",
      enabled: true, automatic: true, automaticAvailable: true });
    await page.reload();
    await automatic.waitFor();
    assert.equal(await field.inputValue(), "32.123456");
    assert.equal(await automatic.isChecked(), true);
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.workspace[data-theme=' + theme + ']').waitFor();
      assert.equal(await page.locator(".ds-wallet").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
      if (settlementEvidence) await page.screenshot({ path: join(settlementEvidence, "budget-" + label + "-" + theme + ".jpg"), quality: 85, animations: "disabled" });
    }
    await field.fill("");
    await Promise.all([
      page.waitForResponse(response => response.url() === app.origin + path && response.request().method() === "POST" && response.ok()),
      save.click(),
    ]);
    await page.getByRole("status").filter({ hasText: "消费设置已保存。" }).waitFor();
    assert.deepEqual(await checkResponse(app, actor, path), { revision: 2, budgetMicros: "0", committedMicros: "0",
      enabled: true, automatic: true, automaticAvailable: true });
    assert.equal(await field.inputValue(), "");
    const remote = await actor.context.request.post(app.origin + path, { headers: actor.headers,
      data: { revision: 2, budgetMicros: "33000000", enabled: true, automatic: false } });
    assert.equal(remote.status(), 200, await remote.text());
    await save.click();
    await page.getByRole("alert").filter({ hasText: /授权设置已变更/u }).waitFor();
    assert.equal((await checkResponse(app, actor, path)).revision, 3);
    await page.waitForFunction(() => document.querySelector(".wallet-spending input")?.value === "33.00");
    await paid.uncheck();
    assert.equal(await automatic.isEnabled(), false);
    await save.click();
    await page.getByRole("status").filter({ hasText: "消费设置已保存。" }).waitFor();
    assert.deepEqual(await checkResponse(app, actor, path), { revision: 4, budgetMicros: "33000000", committedMicros: "0",
      enabled: false, automatic: false, automaticAvailable: true });

    await app.db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(actor.userId, mobile ? "super_admin" : "admin").run();
    assert.equal((await checkResponse(app, actor)).entitlement, "unlimited");
    await page.reload();
    await page.getByText("无限额度", { exact: true }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "消费预算" }).count(), 0);
    assert.equal((await checkResponse(app, actor)).summary.balanceMicros, "0");
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.workspace[data-theme=' + theme + ']').waitFor();
      assert.equal(await page.locator(".ds-wallet").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
      if (settlementEvidence) await page.screenshot({ path: join(settlementEvidence, "entitlement-" + label + "-" + theme + ".jpg"), quality: 85, animations: "disabled" });
    }
    if (!mobile) {
      await app.db.prepare("UPDATE ds_access_roles SET role='user',changed_at=unixepoch() WHERE user_id=? AND role='admin'").bind(actor.userId).run();
      assert.equal((await checkResponse(app, actor)).entitlement, "wallet");
      await page.reload();
      await field.waitFor();
      assert.equal(await page.getByText("无限额度", { exact: true }).count(), 0);
      assert.equal(await paid.isChecked(), false);
    }
    await actor.context.close();
  }
  assert.deepEqual(app.modelCalls, []);
  assert.deepEqual(app.httpErrors, []);
});
