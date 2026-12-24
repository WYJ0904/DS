import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { ownershipFixture } from "./ds-ownership-fixture.mjs";

test("Chromium mobile and desktop exercise the read-only merge plan against both real Providers", { timeout: 240_000 }, async t => {
  const playwright = process.env.DS_TASK07_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK07_CHROMIUM;
  assert.ok(playwright && isAbsolute(playwright), "Set DS_TASK07_PLAYWRIGHT to the local Playwright index.mjs");
  assert.ok(executablePath && isAbsolute(executablePath), "Set DS_TASK07_CHROMIUM to a local Chromium executable");
  assert.ok(process.env.DS_TASK07_AERIS_WORKTREE, "This suite requires a real isolated Aeris Provider");
  const { chromium } = await import(pathToFileURL(playwright).href);
  const fixture = await ownershipFixture(t, { browser: true });
  assert.equal(fixture.provider.real, true);

  const { actor, target, address } = await fixture.pair("merge-browser", { mfa: true });
  const owner = await fixture.makeParticipant("merge-browser-super", { email: address });
  const unrelated = await fixture.makeParticipant("merge-browser-unproved", { email: address });
  await fixture.provider.query("UPDATE task12_users SET role='super_admin' WHERE id=?", owner.subject).run();
  const stamp = new Date().toISOString();
  const expires = new Date(Date.now() + 86400_000).toISOString();
  const membershipId = "merge-browser-membership";
  await fixture.provider.query(`INSERT INTO task13_user_memberships(id,user_id,plan_code,starts_at,expires_at,
    created_at,updated_at,status) VALUES(?,?,'tools_monthly',?,?,?,?,'active')`, membershipId,target.subject,stamp,expires,stamp,stamp).run();
  const savedMembership = () => fixture.provider.query("SELECT * FROM task13_user_memberships WHERE id=?", membershipId).first();
  const savedRole = () => fixture.provider.query("SELECT role FROM task12_users WHERE id=?", owner.subject).first();
  const identities = () => fixture.appDb(db=>db.prepare("SELECT issuer,subject,user_id FROM aeris_identities ORDER BY subject").all());
  const initialIdentityRows = (await identities()).results;
  const initialMembership = await savedMembership();
  const initialRole = await savedRole();

  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const requests = [];
  const exceptions = [];
  const track = page => {
    page.on("request", event=>requests.push(new URL(event.url()).origin));
    page.on("pageerror", error=>exceptions.push(error.name));
    return page;
  };
  const mobile = await browser.newContext({ viewport:{width:390,height:845}, isMobile:true, hasTouch:true });
  const page = track(await mobile.newPage());
  const artifacts = fileURLToPath(new URL("../../.wrangler/task08-evidence/", import.meta.url));
  await mkdir(artifacts, { recursive:true });

  async function signIn(web, account) {
    const form = web.locator("form.account-form:has(input[name=secret])").first();
    await form.locator("input[name=username]").fill(account.username);
    await form.locator("input[name=secret]").fill(account.password);
    await form.locator("button[type=submit]").click();
    await web.getByText("已通过 Aeris 登录",{exact:true}).last().waitFor();
  }

  async function json(web,path) {
    return web.evaluate(async route=>{
      const response=await fetch(route,{headers:{"X-DS-CSRF":"1"},cache:"no-store",signal:AbortSignal.timeout(12000)});
      return {status:response.status,data:await response.json()};
    },path);
  }

  async function sameSession(web, baselineCookie) {
    const session=await json(web,"/api/auth/session");
    assert.equal(session.status,200);
    assert.equal(session.data.userId,actor.userId);
    const current=(await web.context().cookies()).find(cookie=>cookie.name==="__Host-ds-session");
    assert.ok(current?.value && current.value===baselineCookie,"Plan selection and confirmation must keep the same DS session");
  }

  async function prove(web, account, mfa) {
    const panel=web.locator("#ds-ownership");
    const summary=panel.locator(":scope > summary");
    if (!await panel.evaluate(element=>element.open)) await summary.click();
    await panel.getByRole("button",{name:"添加另一个 Aeris 账户",exact:true}).click();
    await web.locator("#ds-ownership-username").fill(account.username);
    await web.locator("#ds-ownership-password").fill(account.password);
    await panel.getByRole("button",{name:"开始验证",exact:true}).click();
    if (mfa) {
      await web.locator("#ds-ownership-code").fill(await fixture.provider.code(account.subject));
      await panel.getByRole("button",{name:"确认验证",exact:true}).click();
    }
    await panel.getByText(account.username,{exact:true}).waitFor();
  }

  const panelOf = web=>web.locator("#ds-merge-preview");
  async function openPreview(web) {
    const panel=panelOf(web);
    if (!await panel.evaluate(element=>element.open)) await panel.locator(":scope > summary").click();
    await panel.getByRole("button",{name:"刷新合户预览",exact:true}).waitFor();
    return panel;
  }

  const sourceCheck = (panel,account)=>panel.getByRole("checkbox",{name:account.username,exact:true});
  const refresh = panel=>panel.getByRole("button",{name:"刷新合户预览",exact:true}).click();
  const planPanel = panel=>panel.getByRole("region",{name:"我的预览计划",exact:true});
  async function pick(panel, account, keep = account, configuration = account) {
    await sourceCheck(panel,account).check();
    await panel.getByLabel(/^保留账户/).selectOption({label:keep.username});
    await panel.getByLabel(/^配置来源/).selectOption({label:configuration.username});
    await panel.getByRole("button",{name:"生成合户预览",exact:true}).click();
    const plan=planPanel(panel);
    await plan.getByText("已生成预览",{exact:true}).waitFor();
    assert.match(await plan.innerText(),new RegExp("保留账户\\s+"+keep.username));
    assert.match(await plan.innerText(),new RegExp("配置来源\\s+"+configuration.username));
    return plan;
  }

  async function acknowledge(plan) {
    await plan.locator("input[name=accepted]").check();
    await plan.getByRole("button",{name:"提交确认书",exact:true}).click();
    await plan.getByText("已提交预览确认书",{exact:true}).waitFor();
  }

  async function viewport(web, size) {
    const dimensions=await web.evaluate(()=>[document.documentElement.clientWidth,document.documentElement.scrollWidth]);
    assert.deepEqual(dimensions,[size,size]);
  }

  await page.goto(fixture.origin+"/account");
  await signIn(page,actor);
  const actorCookie=(await mobile.cookies()).find(cookie=>cookie.name==="__Host-ds-session")?.value;
  assert.ok(actorCookie);
  const narrow=await openPreview(page);
  await narrow.getByText(new RegExp(actor.username)).first().waitFor();
  for (const account of [target,owner,unrelated]) assert.equal(await narrow.getByText(account.username,{exact:true}).count(),0);
  await prove(page,target,true);
  await refresh(narrow);
  const targetInfo=narrow.locator(".ds-merge-account").filter({hasText:target.username});
  await targetInfo.locator("summary").click();
  await targetInfo.getByText(/工具箱包月会员/).first().waitFor();
  assert.match(await targetInfo.innerText(),/实付充值点数[\s\S]*暂无可用数据/);
  assert.match(await targetInfo.innerText(),/Aeris 私人财务[\s\S]*待核验/);
  await viewport(page,390);
  await narrow.screenshot({path:join(artifacts,"merge-preview-390.png")});
  const cancelled=await pick(narrow,target);
  await cancelled.getByRole("button",{name:"取消计划",exact:true}).click();
  await cancelled.getByText("预览计划已取消",{exact:true}).waitFor();
  await sameSession(page,actorCookie);

  const desktop=await browser.newContext({viewport:{width:1280,height:900},storageState:await mobile.storageState()});
  const widePage=track(await desktop.newPage());
  await widePage.goto(fixture.origin+"/account");
  const wide=await openPreview(widePage);
  const confirmed=await pick(wide,target,target,actor);
  await acknowledge(confirmed);
  await confirmed.getByRole("button",{name:"二次确认预览",exact:true}).click();
  await confirmed.getByText("预览计划已确认",{exact:true}).waitFor();
  await viewport(widePage,1280);
  await wide.screenshot({path:join(artifacts,"merge-preview-desktop-safe.png")});
  await sameSession(widePage,actorCookie);
  await confirmed.getByRole("button",{name:"撤销确认",exact:true}).click();
  await confirmed.getByText("预览确认已撤销",{exact:true}).waitFor();

  await prove(widePage,owner,false);
  await refresh(wide);
  const supervisor=wide.locator(".ds-merge-account").filter({hasText:owner.username});
  await supervisor.locator("summary").click();
  await supervisor.getByText(/未经继任核验/).waitFor();
  const blocked=await pick(wide,owner,actor,owner);
  await acknowledge(blocked);
  const second=blocked.getByRole("button",{name:"二次确认预览",exact:true});
  assert.equal(await second.isDisabled(),true);
  await blocked.getByRole("button",{name:"取消计划",exact:true}).click();
  await blocked.getByText("预览计划已取消",{exact:true}).waitFor();
  assert.deepEqual(await savedMembership(),initialMembership);
  assert.deepEqual(await savedRole(),initialRole);
  assert.deepEqual((await identities()).results,initialIdentityRows);

  await widePage.getByRole("button",{name:"切换账户",exact:true}).click();
  await signIn(widePage,unrelated);
  const clean=await openPreview(widePage);
  await clean.getByText(unrelated.username,{exact:true}).waitFor();
  assert.equal(await planPanel(clean).count(),0);
  assert.equal(await clean.getByText(target.username,{exact:true}).count(),0);
  await widePage.getByRole("button",{name:"退出 DS",exact:true}).click();
  await widePage.getByText("未登录",{exact:true}).last().waitFor();
  assert.equal(await panelOf(widePage).count(),0);
  assert.deepEqual(exceptions,[]);
  assert.deepEqual([...new Set(requests)],[fixture.origin]);
});
