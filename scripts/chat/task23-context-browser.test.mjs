import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { memoryBrowserApp, signInMemoryBrowser } from "./memory-browser-fixture.mjs";

const evidence = process.env.DS_TASK23_BROWSER_EVIDENCE_DIR;
const endpoint = "/api/memory/intelligent/compression";
const confirmation = "已保存上下文压缩设置。";
const omission = "部分较早的对话未参与本次生成。";
const summaryText = "北岸的测绘进度已记录，回程需要核对桥梁。";

async function api(app, actor, path) {
  const response = await actor.context.request.get(app.origin + path, { headers: actor.headers, maxRedirects: 0 });
  assert.equal(response.status(),200, await response.text());
  return response.json();
}

async function save(page, form) {
  const response = page.waitForResponse(item => new URL(item.url()).pathname === endpoint && item.request().method() === "PUT");
  await form.getByRole("button", { name: "保存压缩设置" }).click();
  const result = await response;
  assert.equal(result.status(), 200, await result.text());
  const notice = page.getByText(confirmation, { exact: true });
  await notice.waitFor();
  assert.equal(await notice.getAttribute("role"), "status");
  return (await result.json()).settings;
}

async function noOverflow(locator) {
  assert.ok(await locator.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "horizontal overflow");
}

async function seedSummary(app, actor, historyRevision, settingsRevision) {
  const id = randomUUID();
  const attempt = randomUUID();
  const usage = randomUUID();
  const at = new Date().toISOString();
  const expires = new Date(Date.now() + 86_400_000).toISOString();
  const settle = { sale: { currency: { code: "USD", minorUnitExponent: 2 },
    minorUnits: { numerator: "125", denominator: "100" } } };
  const entries = [{ kind: "event", text: summaryText, sources: [{ messageId: actor.message, attemptId: attempt, position: 1 }] }];
  await app.db.batch([
    app.db.prepare("INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,"
      + "persona,thinking_json,state,answer,context_omitted) VALUES(?,?,?,?,?,'{\"name\":\"隔离供应商\"}','general',"
      + "'{\"choice\":\"off\"}','done',?,1)")
      .bind(attempt, actor.conversation, actor.conversation, actor.message, attempt, "隔离测试回复。"),
    app.db.prepare("INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position) VALUES(?,?,?,1)")
      .bind(actor.conversation, actor.message, attempt),
    app.db.prepare("INSERT INTO ds_intelligent_memory_tasks(id,account_id,usage_event_id,task,provider,model,conversation_id,"
      + "branch_id,message_id,source_revision,status,settlement_id,measured_json,created_at,updated_at)"
      + " VALUES(?,?,?,'compress','deepseek','deepseek-v4-flash',?,?,?,?,'completed',?,?,?,?)")
      .bind(randomUUID(), actor.userId, usage, actor.conversation, actor.conversation, actor.message, historyRevision,
        randomUUID(), JSON.stringify(settle), Date.now(), Date.now()),
    app.db.prepare("INSERT INTO ds_context_summaries(id,user_id,conversation_id,branch_id,role_ref,revision,history_revision,"
      + "settings_revision,provider,model,usage_event_id,from_position,through_position,oldest_source_at,newest_source_at,expires_at,"
      + "created_at,entries_json,memory_refs_json,raw_refs_json) VALUES(?,?,?,?,'general',1,?,?,'deepseek','deepseek-v4-flash',?,1,1,?,?,?,?,?,'[]',?)")
      .bind(id, actor.userId, actor.conversation, actor.conversation, historyRevision, settingsRevision, usage,
        at, at, expires, at, JSON.stringify(entries), JSON.stringify(entries[0].sources)),
  ]);
  return { id, attempt };
}

test("Task23 real Chromium compression settings and summary provenance",
  { timeout: 180_000 }, async t => {
    const app = await memoryBrowserApp(t, { conversationMemory: true, intelligentMemory: true, contextCompression: true, platformUsageOnly: true });
    const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
    if (evidence) {
      assert.ok(isAbsolute(evidence));
      await mkdir(evidence, { recursive: true });
    }
    t.after(() => browser.close());
    for (const [label, viewport, mobile] of [["desktop", { width: 1280, height: 960 }, false],
      ["mobile", { width: 390, height: 844 }, true]]) {
      const actor = await signInMemoryBrowser(browser, app, label, viewport, mobile, 23);
      try {
        const page = await actor.context.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        const openSettings = async () => {
          await page.goto(app.origin + "/memory");
          await page.locator("summary").filter({ hasText: "上下文压缩" }).click();
          const form = page.getByRole("form", { name: "上下文压缩设置" });
          await form.waitFor();
          return form;
        };
        let form = await openSettings();
        const enabled = () => form.getByRole("checkbox", { name: "自动整理较早的对话内容" });
        assert.equal(await enabled().isChecked(), true);
        assert.equal(await form.getByLabel(/预算/u).count(), 0);
        await enabled().uncheck();
        const optedOut = await save(page, form);
        assert.equal(optedOut.enabled, false);
        assert.equal(optedOut.authorized, false);
        await enabled().check();
        await form.getByRole("checkbox", { name: "允许其他供应商处理压缩所需的对话片段" }).check();
        const settings = await save(page, form);
        assert.equal(settings.revision, optedOut.revision + 1);
        assert.equal(settings.enabled, true);
        assert.equal(settings.authorized, true);
        assert.equal(settings.modelMode, "current");
        assert.equal(settings.allowCrossProvider, true);
        form = await openSettings();
        assert.ok(await enabled().isChecked());
        assert.equal(await form.getByLabel(/预算/u).count(), 0);
        await noOverflow(page.locator("body"));
        await noOverflow(form);
        if (evidence) await page.screenshot({ path: join(evidence, label + "-compression-settings.png"), fullPage: true });

        const { conversation } = await api(app, actor, "/api/history/" + actor.conversation);
        const direct = endpoint + "/summary?" + new URLSearchParams({
          conversationId: actor.conversation, branchId: actor.conversation, revision: String(conversation.revision),
        });
        assert.equal((await api(app,actor,direct)).summary,null);
        const seeded = await seedSummary(app, actor, conversation.revision, settings.revision);
        assert.equal((await api(app,actor,direct)).summary.id,seeded.id);
        await page.goto(app.origin + "/#chat=" + actor.conversation + "&message=" + actor.message + "&attempt=" + seeded.attempt);
        await page.getByText("隔离测试回复。", { exact: true }).waitFor();
        assert.equal(await page.getByText(omission, { exact: true }).count(), 0);
        await page.getByRole("button",{name:"会话记忆",exact:true}).click();
        let summary = page.getByRole("region",{name:"压缩摘要",exact:true});
        await summary.getByText(summaryText,{exact:false}).waitFor();
        assert.doesNotMatch(await summary.innerText(), /费用|预算/u);
        await noOverflow(summary);
        if (evidence) await page.screenshot({ path: join(evidence, label + "-compression-summary.png") });
        await summary.getByRole("link",{name:"查看第 1 条消息的来源"}).click();
        await page.locator("[data-chat-attempt='"+seeded.attempt+"'][data-highlighted]").waitFor();

        form = await openSettings();
        await enabled().uncheck();
        assert.equal(await enabled().isChecked(),false);
        const revoked = await save(page,form);
        assert.equal(revoked.authorized,false);
        assert.equal((await api(app,actor,direct)).summary,null);
        assert.equal((await api(app,actor,"/api/history/"+actor.conversation)).messages[0].content,actor.original);
        assert.deepEqual(errors,[]);
      } finally { await actor.context.close(); }
    }
    assert.deepEqual(app.modelCalls,[]);
    assert.deepEqual(app.httpErrors,[]);
  });
