import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { fixturePassword } from "../auth/native-provider.mjs";
import { memoryBrowserApp, signInMemoryBrowser } from "../chat/memory-browser-fixture.mjs";

const compiled = await build({ stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), contents: [
  'export * from "./server/ds-pricing/authorities"; export * from "./server/ds-pricing/store";',
  'export * from "./server/ds-wallet/supplier-call"; export * from "./server/ds-wallet/supplier-quote";',
  'export * from "./server/ds-wallet/orders"; export * from "./server/ds-usage/calls";',
].join("\n") }, platform: "node", format: "esm", bundle: true, write: false });
const service = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].contents).toString("base64"));
const digest = value => createHash("sha256").update(value).digest("hex");
const meter = service.publicScopes.find(scope => scope.meter.service === "standalone_search").meter;
const caps = [{ meter, units: "6", estimateUnits: "3" }];
const measured = { status: "completed", rawUsage: { http_status: 200, result_count: 2 },
  meters: [{ meter: "successful_requests", unit: "request", units: "1" }] };
const directory = process.env.DS_TASK27_BROWSER_EVIDENCE_DIR;
const profiles = [["desktop", { width:1280, height:960 }, false], ["mobile", { width:390, height:844 }, true]];
const principal = async (db, userId) => ({ userId,
  tokenDigest: await db.prepare("SELECT token_digest FROM ds_sessions WHERE user_id=? AND revoked_at IS NULL").bind(userId).first("token_digest") });

async function seedCalls(db, actor, staff, label) {
  const payer = await principal(db, actor.userId);
  const amount = { currency:"CNY", minorUnits:100 };
  const order = await service.createWalletOrder(db, payer, { provider:"alipay", amount, idempotencyKey:"order-" + label });
  const verified = await service.reviewWalletOrder(db, staff,
    { orderId:order.id, status:"confirmed", transactionReference:"test-order-" + label }, async (provider, reference) => ({
      provider, source:"receiving_account_statement", direction:"credit", state:"settled", matchedOrderId:order.id,
      transactionReference:reference, receivingAccountDigest:digest("fixture-account"), verificationDigest:digest(reference),
      receivedAmount:amount, receivedAt:new Date().toISOString(),
    }));
  assert.equal(verified?.status,"confirmed");
  const scope = kind => ({ id:label + "-call-" + kind, accountId:actor.userId, requestId:label + "-request-" + kind,
    sourceId:label + "-source-" + kind, activity:"search", provider:"deepseek", model:null });
  for (const funding of ["free","unbilled","platform_sponsored"]) {
    const call = scope(funding);
    await service.beginSupplierCall(db, { ...call, funding, saleCaps:caps });
    await service.finishSupplierCall(db, call.id, measured);
  }
  async function claim(kind) {
    const call = scope(kind);
    const quote = await service.quoteWalletSupplierCall(db, call, caps);
    assert.equal(quote.maximumMicros, "3");
    const held = await service.reserveWalletSupplierCall(db, payer, call, caps, { purpose:"wallet_debit", id:"fixture-approval-" + call.id,
      accountId:actor.userId, callId:call.id, requestId:call.requestId, quoteDigest:quote.digest, quotedAt:quote.sale.quotedAt,
      expiresAt:Date.now()+60000 });
    assert.equal(held.status, "reserved");
    const ref = { accountId:actor.userId, usageEventId:call.id, reservationId:held.reservation.id };
    assert.equal(await service.claimWalletSupplierCall(db,payer,ref),true);
    return ref;
  }
  const pending = await claim("pending");
  assert.equal(await service.finishWalletSupplierCall(db,pending,{ status:"failed" }),null);
  const released = await claim("released");
  assert.equal(await service.finishWalletSupplierCall(db,released,{ status:"failed" }),null);
  assert.equal(await service.releaseWalletSupplierCall(db,released,{ proof:"supplier_no_charge", evidenceDigest:digest("no-charge-"+label) }),true);
  const paid = await claim("paid");
  const posting = await service.finishWalletSupplierCall(db,paid,{ ...measured, requestId:"internal-supplier-request-" + label,
    supplierCost:{amount:"0.12345",currency:"USD"} });
  assert.deepEqual(posting,{id:"usage:" + paid.reservationId, chargedMicros:"1"});
  return { paid, posting };
}

async function read(app, actor, endpoint) {
  const response = await actor.context.request.get(app.origin + endpoint, {headers:actor.headers});
  assert.equal(response.status(),200,await response.text());
  return response.json();
}

async function checkAppearance(page, label, mobile, surface, title) {
  const heading = page.getByRole("heading", { name:title, level:1 });
  assert.equal(await heading.count(),1);
  const clip = await heading.evaluate(el => getComputedStyle(el.parentElement).clipPath);
  assert.equal(clip, mobile ? "inset(50%)" : "none");
  assert.equal(await page.locator(".mobile-header-title").isVisible(),mobile);
  const primary = mobile ? "dark" : "light";
  for (const theme of [primary, mobile ? "light" : "dark"]) {
    await page.emulateMedia({colorScheme:theme});
    await page.locator('.workspace[data-theme="' + theme + '"]').waitFor();
    assert.equal(await page.locator("main").evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
    if (directory) {
      const suffix = theme === primary ? "" : "-" + theme;
      await page.screenshot({path:join(directory,"linked-"+surface+"-"+label+suffix+".jpg"),quality:85,animations:"disabled"});
    }
  }
}

async function verifyRestrictedWalletProjections(app, actor, reviewer, settled) {
  const { db } = app;
  const verify = async () => {
    const wallet = await actor.context.request.get(app.origin + "/api/account/wallet", { headers:actor.headers });
    assert.equal(wallet.status(),403);
    const page = await read(app,actor,"/api/account/usage?view=calls");
    const record = page.records.find(item => item.id===settled.id);
    assert.deepEqual(record.sale,settled.sale);
    assert.deepEqual(record.meters,settled.meters);
    assert.deepEqual(record.billing,{state:"unconfirmed",chargedAmount:null});
    assert.deepEqual(page.records.find(item => item.id.endsWith("-released")).billing,record.billing);
    assert.equal(page.records.find(item => item.id.endsWith("-platform_sponsored")).billing.state,"no_charge");
  };
  const scope = await db.prepare("SELECT issuer,subject,token_digest,grant_id FROM ds_sessions WHERE user_id=? AND revoked_at IS NULL")
    .bind(actor.userId).first();
  const merge = "m".repeat(43), preview = "p".repeat(43), sandbox = "s".repeat(43);
  await db.batch([
    db.prepare("INSERT INTO ds_account_merge_sandbox VALUES(?)").bind(sandbox),
    db.prepare(`INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,source_keys,
      proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,state,created_at,changed_at,expires_at)
      VALUES(?,?,?,?,?,?,'["fixture"]','["proof"]','current','current',?,'ds_merge_preview_v1',0,'DRAFT',1,1,300)`)
      .bind(preview,actor.userId,scope.token_digest,scope.grant_id,scope.issuer,scope.subject,"v".repeat(43)),
    db.prepare(`INSERT INTO ds_account_merges(id,preview_id,version,sandbox_id,client_key,actor_user_id,issuer,actor_subject,
      keep_user_id,config_user_id) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .bind(merge,preview,"v".repeat(43),sandbox,"k".repeat(43),actor.userId,scope.issuer,scope.subject,actor.userId,actor.userId),
    db.prepare("INSERT INTO ds_account_merge_locks(user_id,merge_id) VALUES(?,?)").bind(actor.userId,merge),
  ]);
  await verify();
  await db.prepare("DELETE FROM ds_account_merge_locks WHERE user_id=? AND merge_id=?").bind(actor.userId,merge).run();
  assert.deepEqual((await read(app,actor,"/api/account/usage?view=calls")).records.find(row=>row.id===settled.id).billing,settled.billing);

  const action = kind => db.prepare("INSERT INTO ds_admin_events(id,actor_user_id,actor_role,user_id,action) VALUES(?,?,'admin',?,?)")
    .bind("fixture-"+kind,reviewer.userId,actor.userId,kind);
  await db.batch([action("delete"),action("restore")]);
  const csrf = { Origin:app.origin, "X-DS-CSRF":"1" };
  const login = await actor.context.request.post(app.origin+"/api/auth/login",{headers:csrf,
    data:{username:"task27-browser-joint-desktop",secret:fixturePassword}});
  assert.equal(login.status(),200);
  const session = await actor.context.request.get(app.origin+"/api/auth/session",{headers:csrf});
  const identity = await session.json();
  assert.equal(identity.userId,actor.userId);
  actor.headers = {...csrf, "X-DS-Account-Context":identity.accountContext};
  // Exercise the wallet guard independently of session revocation with an unrestored historical deletion marker.
  await db.prepare("UPDATE ds_admin_deletions SET restored_at=NULL WHERE user_id=?").bind(actor.userId).run();
  await verify();
}

test("Task 27 real usage and wallet views share the supplier call and immutable debit", {timeout:180000}, async t => {
  const app = await memoryBrowserApp(t);
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({headless:true, executablePath:process.env.DS_TASK11_CHROMIUM});
  t.after(() => browser.close());
  if (directory) await mkdir(directory, {recursive:true});
  const staff = await signInMemoryBrowser(browser, app, "joint-finance",profiles[0][1],false,27);
  await app.db.prepare(`INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)
    ON CONFLICT(user_id) DO UPDATE SET role='admin',billing_reconcile=1`).bind(staff.userId).run();
  const reviewer = await principal(app.db,staff.userId);
  const at = Date.now();
  await service.publishPriceObservation(app.db,{dayStart:service.beijingPricingDay(at),checkedAt:at,state:"verified",
    snapshotSha256:digest("fixture-list-price"),tariffs:[{meter,rates:[{id:"test-list",basis:"list",priceForUnits:"4000000",
      priceMinorUnits:{numerator:"100",denominator:"1"}}]}]});
  for (const [label, viewport, mobile] of profiles) {
    const actor = await signInMemoryBrowser(browser, app, "joint-"+label,viewport,mobile,27);
    const {paid, posting} = await seedCalls(app.db,actor,reviewer,label);
    const calls = (await read(app,actor,"/api/account/usage?view=calls")).records;
    const wallet = await read(app,actor,"/api/account/wallet");
    assert.equal(calls.length,6);
    assert.ok(calls.every(item => item.id.startsWith(label+"-")));
    assert.doesNotMatch(JSON.stringify(calls),/internal-supplier-request|0\.12345|quoteDigest|evidence_digest|source_id|cost_amount|revenue|margin/u);
    const settled = calls.find(item => item.id===paid.usageEventId);
    const debit = wallet.records.find(row => row.kind==="usage");
    assert.equal(debit.id,posting.id);
    assert.equal(debit.usageEventId,settled.id);
    assert.equal(debit.amountMicros,settled.billing.chargedAmount.minorUnits.numerator);
    assert.equal(settled.billing.state,"wallet_settled");
    assert.equal(settled.sale.estimated,"0.0000015");
    assert.equal(settled.sale.maximum,"0.000003");
    assert.equal(settled.sale.calculated,"0.0000005");
    for (const item of calls.filter(row => row.id!==settled.id)) {
      assert.deepEqual(item.billing,{ state:item.id.endsWith("-pending") ? "unconfirmed" : "no_charge", chargedAmount:null });
    }
    assert.deepEqual(wallet.summary,{balanceMicros:"999999",reservedMicros:"3",frozenMicros:"3",availableMicros:"999996",fundingMicros:"1000000",usageMicros:"1"});
    const page = await actor.context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(app.origin+"/usage");
    await page.getByRole("button",{name:"调用明细"}).click();
    const paidRow = page.locator(".usage-receipt").filter({hasText:"调用编号 "+settled.id});
    await paidRow.getByText("实扣金额",{exact:true}).waitFor();
    assert.equal(await paidRow.locator("dt").filter({hasText:"实扣金额"}).locator("..").locator("dd").innerText(),"¥0.000001");
    assert.equal(await paidRow.locator("dt").filter({hasText:"按实际用量计算"}).locator("..").locator("dd").innerText(),"¥0.0000005");
    const detail = paidRow.locator("summary");
    if (mobile) await detail.tap(); else { await detail.focus(); await page.keyboard.press("Enter"); }
    await paidRow.getByText("价格版本 "+settled.sale.lines[0].priceVersion,{exact:true}).waitFor();
    await paidRow.getByText("调用编号 "+settled.id,{exact:true}).waitFor();
    assert.equal(await page.getByText("核对状态",{exact:true}).count(),0);
    await checkAppearance(page,label,mobile,"usage","用量记录");
    await page.getByRole("link",{name:"钱包余额",exact:true}).click();
    const entry=page.locator(".wallet-entry").filter({hasText:"消费结算"});
    await entry.locator("summary").click();
    await entry.getByText(settled.id,{exact:true}).waitFor();
    await entry.getByText(posting.id,{exact:true}).waitFor();
    await entry.getByText("−¥0.000001",{exact:true}).waitFor();
    await checkAppearance(page,label,mobile,"wallet","余额");
    if (!mobile) {
      // Long valid physical call IDs must survive both the browser parser and a page-boundary cursor.
      const history = Array.from({ length:21 }, (_, n) => {
        const id = "archive-" + "a".repeat(210) + "-" + String(n).padStart(2,"0");
        return [
          app.db.prepare(`INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,activity,funding,
            started_at,finished_at,status,evidence_state) VALUES(?,?,'historical','historical','deepseek','search','unbilled',
            1000,1001,'unknown','reconciliation_required')`).bind(id,actor.userId),
          app.db.prepare(`INSERT INTO ds_call_sales(call_id,quoted_at,lines_json,state) VALUES(?,1000,'[]','reconciliation_required')`).bind(id),
        ];
      }).flat();
      await app.db.batch(history);
      const first = await read(app,actor,"/api/account/usage?view=calls");
      assert.equal(first.records.length,25);
      assert.ok(first.nextCursor.length>256);
      const tail = await read(app,actor,"/api/account/usage?" + new URLSearchParams({view:"calls",cursor:first.nextCursor}));
      assert.equal(new Set([...first.records,...tail.records].map(item=>item.id)).size,27);
      await page.getByRole("link",{name:"用量记录",exact:true}).click();
      await page.getByRole("button",{name:"调用明细"}).click();
      await page.getByRole("button",{name:"加载更多"}).click();
      await page.waitForFunction(()=>document.querySelectorAll(".usage-receipt").length===27);
      assert.equal(await page.getByText("未提供",{exact:true}).count(),0);
      await verifyRestrictedWalletProjections(app,actor,reviewer,settled);
    }
    assert.deepEqual(errors,[]);
    await actor.context.close();
  }
  assert.deepEqual(app.modelCalls,[]);
  assert.deepEqual(app.httpErrors,[]);
});
