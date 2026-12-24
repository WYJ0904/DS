import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { memoryBrowserApp, signInMemoryBrowser } from "./memory-browser-fixture.mjs";

const evidence = process.env.DS_TASK31_BROWSER_EVIDENCE_DIR;
const profiles = [["desktop", { width: 1280, height: 960 }, false], ["mobile", { width: 390, height: 844 }, true]];

test("data settings export the authenticated owner's archive and confirm the Aeris handoff on desktop and mobile", { timeout: 100_000 }, async t => {
  const app = await memoryBrowserApp(t);
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  if (evidence) await mkdir(evidence, { recursive: true });
  const actors = [];
  for (const [label, viewport, mobile] of profiles) {
    actors.push(await signInMemoryBrowser(browser, app, label, viewport, mobile, 31));
  }
  const screenshots = [];
  for (const [index, [label, , mobile]] of profiles.entries()) {
    const actor = actors[index];
    const other = actors[1 - index];
    const endpoint = app.origin + "/api/account/export";
    const invalid = await actor.context.request.get(endpoint + "?dataset=chats", { headers: {
      ...actor.headers, "X-DS-Account-Context": other.headers["X-DS-Account-Context"],
    } });
    assert.equal(invalid.status(), 409);
    const foreign = await actor.context.request.get(endpoint + "?dataset=chats&userId=" + other.userId, { headers: actor.headers });
    assert.equal(foreign.status(), 400);
    const noCsrf = await actor.context.request.get(endpoint);
    assert.equal(noCsrf.status(), 403);
    const feed = await actor.context.request.get(endpoint + "?dataset=chats", { headers: actor.headers });
    assert.equal(feed.status(), 200, await feed.text());
    assert.deepEqual((await feed.json()).items.map(item => item.id), [actor.conversation]);

    const session = await actor.context.request.get(app.origin + "/api/auth/session", { headers: actor.headers });
    assert.equal(session.status(), 200);
    const { aerisOrigin } = await session.json();
    assert.match(aerisOrigin, /^http:\/\/127\.0\.0\.1:\d+$/u);
    assert.notEqual(aerisOrigin, app.origin);

    const tab = await actor.context.newPage();
    await tab.addInitScript(() => {
      window.task31Opened = [];
      window.open = (...args) => { window.task31Opened.push(args); return null; };
    });
    await tab.goto(app.origin + "/settings");
    await tab.getByRole("tab", { name: "数据管理", exact: true }).click();
    const exportButton = tab.getByRole("button", { name: "导出", exact: true });
    const closeAccount = tab.getByRole("button", { name: "查看注销流程", exact: true });
    const capture = async (name, theme) => {
      const file = name + "-" + label + "-" + theme + ".jpg";
      if (evidence) await tab.screenshot({ path: join(evidence, file), type: "jpeg", quality: 82, animations: "disabled" });
      screenshots.push(file);
    };
    for (const theme of ["light", "dark"]) {
      await tab.emulateMedia({ colorScheme: theme });
      await tab.locator('.workspace[data-theme=' + theme + ']').waitFor();
      await exportButton.scrollIntoViewIfNeeded();
      await capture("data", theme);
      if (mobile) await closeAccount.tap(); else await closeAccount.click();
      const confirm = tab.getByRole("dialog", { name: "前往 Aeris 注销账户" });
      await confirm.getByText(/此操作无法撤销/u).waitFor();
      assert.equal(await confirm.getByRole("button", { name: "取消", exact: true }).evaluate(el => el === document.activeElement), true);
      await capture("aeris", theme);
      if (mobile) await confirm.getByRole("button", { name: "取消", exact: true }).tap();
      else await tab.keyboard.press("Escape");
      await confirm.waitFor({ state: "hidden" });
      assert.equal(await closeAccount.isVisible(), true);
    }
    assert.deepEqual(await tab.evaluate(() => window.task31Opened), []);
    await closeAccount.click();
    await tab.getByRole("dialog", { name: "前往 Aeris 注销账户" })
      .getByRole("button", { name: "打开 Aeris", exact: true }).click();
    assert.deepEqual(await tab.evaluate(() => window.task31Opened),
      [[aerisOrigin + "/", "_blank", "noopener,noreferrer"]]);

    const downloadPromise = tab.waitForEvent("download");
    await exportButton.click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), "DS-账户数据.zip");
    const archive = await readFile(await download.path());
    assert.equal(archive.readUInt32LE(0), 0x04034b50);
    const data = archive.toString();
    assert.ok(data.includes(actor.original));
    assert.ok(data.includes("chats/" + actor.conversation + ".json"));
    assert.ok(data.includes("data/account-1.json"));
    assert.ok(data.includes("data/wallet-1.json"));
    assert.ok(!data.includes(other.conversation) && !data.includes(other.userId));
    assert.match(data, /verifiedEmail/u);
    assert.doesNotMatch(data, /grant_id|token_digest|supplier_request_id|credential_revision/u);
    await tab.getByText("已开始下载。", { exact: true }).waitFor();
    if (mobile) {
      await tab.getByRole("link", { name: "聊天管理", exact: true }).tap();
      const heading = tab.getByRole("heading", { name: "聊天管理", exact: true, level: 1 });
      await heading.waitFor({ state: "attached" });
      assert.equal(await heading.count(), 1);
      const pageTitle = await tab.locator(".placeholder-head").boundingBox();
      assert.ok(pageTitle && pageTitle.width <= 1);
      await tab.locator(".mobile-header-title").getByText("聊天管理", { exact: true }).waitFor();
      await tab.getByText("返回设置", { exact: true }).waitFor();
      await capture("history", "dark");
    }
    await tab.close();
  }
  const legacy = await actors[0].context.newPage();
  for (const aerisOrigin of [undefined, "javascript:alert(1)"]) {
    await legacy.route("**/api/auth/session**", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), aerisOrigin } });
    });
    await legacy.goto(app.origin + "/settings");
    await legacy.getByRole("tab", { name: "数据管理", exact: true }).click();
    await legacy.getByRole("button", { name: "查看注销流程", exact: true }).click();
    const confirm = legacy.getByRole("dialog", { name: "前往 Aeris 注销账户" });
    assert.equal(await confirm.getByRole("button", { name: "打开 Aeris", exact: true }).isDisabled(), true);
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(await legacy.getByRole("button", { name: "导出", exact: true }).isEnabled(), true);
    await legacy.unroute("**/api/auth/session**");
  }
  await legacy.close();

  const memorySizes = [600_000, 1_200_000, 600_000];
  const memoryIds = [];
  for (const [index, size] of memorySizes.entries()) {
    const id = randomUUID();
    memoryIds.push(id);
    await app.db.prepare(`INSERT INTO ds_profile_memories(id,user_id,content,content_fingerprint,category,source_type,
      confidence,user_confirmed,authorized,sensitive,visibility,revision)
      VALUES(?,?,?,?,'other','manual','unverified',0,0,0,'private',1)`)
      .bind(id, actors[0].userId, String(index).repeat(size), randomBytes(32).toString("hex")).run();
  }
  let next = null;
  for (const [index, size] of memorySizes.entries()) {
    const params = new URLSearchParams({ dataset: "profileMemory" });
    if (next) params.set("cursor", next);
    const response = await actors[0].context.request.get(app.origin + "/api/account/export?" + params, { headers: actors[0].headers });
    assert.equal(response.status(), 200);
    const { items, nextCursor } = await response.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].id, memoryIds[index]);
    assert.equal(items[0].content.length, size);
    next = nextCursor;
    assert.equal(typeof next === "string", index < memorySizes.length - 1);
  }

  const [locked, unaffected] = actors;
  const token = () => randomBytes(32).toString("base64url");
  const merge = token(), preview = token(), sandbox = token();
  await app.db.batch([
    app.db.prepare("INSERT INTO ds_account_merge_sandbox VALUES(?)").bind(sandbox),
    app.db.prepare(`INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,
      source_keys,proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,created_at,changed_at,expires_at)
      SELECT ?1,s.user_id,s.token_digest,s.grant_id,s.issuer,s.subject,'["fixture"]','["fixture"]','current','current',?2,
      'ds_merge_preview_v1',0,unixepoch(),unixepoch(),unixepoch()+300 FROM ds_sessions s WHERE s.user_id=?3 LIMIT 1`)
      .bind(preview, token(), locked.userId),
    app.db.prepare(`INSERT INTO ds_account_merges(id,preview_id,version,sandbox_id,client_key,actor_user_id,issuer,
      actor_subject,keep_user_id,config_user_id) SELECT ?1,id,?2,?3,?4,user_id,issuer,actor_subject,?5,?5
      FROM ds_merge_preview_plans WHERE id=?6`).bind(merge, token(), sandbox, token(), unaffected.userId, preview),
    app.db.prepare("INSERT INTO ds_account_merge_locks VALUES(?,?)").bind(locked.userId, merge),
  ]);
  const endpoint = app.origin + "/api/account/export?dataset=chats";
  const denied = await locked.context.request.get(endpoint, { headers: locked.headers });
  assert.equal(denied.status(), 409);
  assert.deepEqual(await denied.json(), { error: "HISTORY_LOCKED" });
  const allowed = await unaffected.context.request.get(endpoint, { headers: unaffected.headers });
  assert.equal(allowed.status(), 200);
  assert.deepEqual((await allowed.json()).items.map(item => item.id), [unaffected.conversation]);
  assert.deepEqual(app.httpErrors, []);
  assert.deepEqual(app.modelCalls, []);
  assert.equal(screenshots.length, 9);
});
