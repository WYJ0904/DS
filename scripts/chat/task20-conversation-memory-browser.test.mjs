import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { memoryBrowserApp, signInMemoryBrowser } from "./memory-browser-fixture.mjs";
import { readMemoryExport } from "./task18-memory-browser-flow.mjs";

const path = "/api/conversation-memory";
const shared = "共同路线沿着北岸行进";
const rootOnly = "原对话在港口会合";
const initialReply = "第一版回复记录了北岸路线。";
const memory = (page) => page.getByRole("dialog", { name: "会话记忆", exact: true });
const button = (scope, name) => scope.getByRole("button", { name, exact: true });

async function requestReceipt(page, endpoint, action) {
  const response = await page.waitForResponse(item => item.request().method() === "POST"
    && new URL(item.url()).pathname === endpoint && (!action || item.request().postDataJSON().action === action));
  assert.equal(response.status(), 200, await response.text());
  return response.json();
}

async function addMemory(page, content, source = false) {
  const dialog = memory(page);
  await button(dialog, "添加记忆").click();
  await dialog.getByRole("textbox", { name: "记忆内容", exact: true }).fill(content);
  await dialog.getByLabel("分类").selectOption("event");
  if (source) await dialog.getByRole("checkbox", { name: "关联当前定位的回复版本" }).check();
  const receipt = requestReceipt(page, path, "create");
  await button(dialog, "保存记忆").click();
  const snapshot = await receipt;
  await dialog.getByText("已添加会话记忆。", { exact: true }).waitFor();
  return snapshot.memories.find(item => item.content === content);
}

function attemptStatements(db, actor, attempt, answer, position) {
  return [
    db.prepare(`INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,
      persona,thinking_json,state,answer) VALUES(?,?,?,?,?,'{"name":"隔离供应商"}','general','{"choice":"off"}','done',?)`)
      .bind(attempt, actor.conversation, actor.conversation, actor.message, attempt, answer),
    db.prepare("INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position) VALUES(?,?,?,?)")
      .bind(actor.conversation, actor.message, attempt, position),
  ];
}

async function addFork(db, actor, originalAttempt) {
  const branch = randomUUID();
  const diverging = randomUUID();
  const edited = randomUUID();
  await db.batch([
    db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user',?),(?,?,'user',?)")
      .bind(diverging, actor.conversation, "在港口见面", edited, actor.conversation, "在山顶见面"),
    db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,2)")
      .bind(actor.conversation, actor.conversation, diverging),
    db.prepare("INSERT INTO chat_history_branches(id,conversation_id,parent_branch_id,fork_message_id) VALUES(?,?,?,?)")
      .bind(branch, actor.conversation, actor.conversation, diverging),
    db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1),(?,?,?,2)")
      .bind(branch, actor.conversation, actor.message, branch, actor.conversation, edited),
    db.prepare("INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position) VALUES(?,?,?,1)")
      .bind(branch, actor.message, originalAttempt),
    db.prepare("UPDATE conversations SET revision=revision+1 WHERE id=?").bind(actor.conversation),
  ]);
  return branch;
}

test("Task 20 desktop and mobile Chromium manage scoped conversation memory and source replies",
  { timeout: 180_000 }, async t => {
    const app = await memoryBrowserApp(t, { roleMemory: true, conversationMemory: true });
    const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
    t.after(() => browser.close());
    const evidence = process.env.DS_TASK20_BROWSER_EVIDENCE_DIR;
    if (evidence) {
      assert.ok(isAbsolute(evidence));
      await mkdir(evidence, { recursive: true });
    }
    for (const [label, viewport, mobile] of [["desktop", { width: 1280, height: 900 }, false],
      ["mobile", { width: 390, height: 844 }, true]]) {
      const actor = await signInMemoryBrowser(browser, app, label, viewport, mobile, 20);
      try {
        const page = await actor.context.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        const attempt = randomUUID();
        await app.db.batch(attemptStatements(app.db, actor, attempt, initialReply, 1));
        const chatUrl = app.origin + "/#chat=" + actor.conversation;
        await page.goto(chatUrl + "&message=" + actor.message + "&attempt=" + attempt);
        await page.locator("[data-chat-attempt='" + attempt + "'][data-highlighted]").waitFor();
        const open = button(page, "会话记忆");
        const actions = page.locator(".chat-header-role-tools");
        const checkActions = async () => {
          assert.equal(await actions.getByRole("button", { name: "会话记忆", exact: true }).count(), 1);
          const visibleButtons = actions.locator("button:visible");
          assert.equal(await visibleButtons.last().getAttribute("aria-label"), "会话记忆");
          const bounds = await visibleButtons.evaluateAll(buttons => buttons.map(element => {
            const { top, bottom, left, right } = element.getBoundingClientRect();
            return { top, bottom, left, right };
          }));
          const width = await page.evaluate(() => window.innerWidth);
          assert.equal(bounds.length, 4);
          assert.ok(bounds.every((rect, i) => rect.left >= 0 && rect.right <= width
            && rect.top < bounds[0].bottom && rect.bottom > bounds[0].top && (!i || rect.left >= bounds[i - 1].right)));
        };
        await checkActions();
        if (mobile) {
          await page.setViewportSize({ ...viewport, width: 320 });
          await checkActions();
          await page.setViewportSize(viewport);
        }
        const dialog = memory(page);
        await open.click();
        await dialog.getByText(/原对话/u).first().waitFor();
        const recall = dialog.getByRole("switch", { name: "使用此对话的会话记忆" });
        assert.equal(await recall.getAttribute("aria-checked"), "false");
        const enabled = requestReceipt(page, path, "settings");
        await recall.click();
        assert.equal((await enabled).settings.enabled, true);
        const inherited = await addMemory(page, shared, true);
        assert.equal(inherited.source.messageId, actor.message);
        assert.equal(inherited.source.attemptId, attempt);
        await addMemory(page, rootOnly);
        await button(dialog, "关闭").click();
        if (!mobile) assert.ok(await open.evaluate(element => element === document.activeElement));

        const branch = await addFork(app.db, actor, attempt);
        await page.reload();
        const branchPicker = page.getByLabel("对话分支", { exact: true });
        await branchPicker.selectOption(branch);
        await page.getByText("在山顶见面", { exact: true }).waitFor();
        await open.click();
        await dialog.getByText(/分支 1/u).first().waitFor();
        assert.equal(await recall.getAttribute("aria-checked"), "true");
        const inheritedRow = dialog.getByRole("listitem").filter({ hasText: shared });
        await inheritedRow.getByText("继承自共同历史", { exact: true }).waitFor();
        assert.equal(await button(inheritedRow, "记忆操作").count(), 0);
        assert.equal(await dialog.getByText(rootOnly, { exact: true }).count(), 0);
        const draft = page.getByRole("textbox", { name: "消息", exact: true });
        await button(dialog, "关闭").click();
        await draft.fill("记住：新的约定在周五见面。");
        await button(page, "发送消息").click();
        const selector = page.getByRole("region", { name: "记忆操作", exact: true });
        await button(selector, "用户画像").waitFor();
        await button(selector, "当前角色记忆").waitFor();
        const commandReceipt = requestReceipt(page, "/api/memory/chat");
        await button(selector, "当前会话记忆").click();
        assert.equal((await commandReceipt).scope, "conversation");
        const receiptPanel = page.getByRole("region", { name: "会话记忆操作", exact: true });
        await receiptPanel.getByText("已添加记忆。", { exact: true }).waitFor();
        await button(receiptPanel, "管理会话记忆").click();
        await dialog.getByText("新的约定在周五见面", { exact: true }).waitFor();
        const saved = dialog.getByRole("listitem").filter({ hasText: "新的约定在周五见面" });
        await button(saved, "记忆操作").click();
        await button(saved, "编辑").click();
        await dialog.getByRole("textbox", { name: "记忆内容", exact: true }).fill("新的约定在周六见面");
        const updateReceipt = requestReceipt(page, path, "update");
        await button(dialog, "保存记忆").click();
        assert.ok((await updateReceipt).memories.some(item => item.content === "新的约定在周六见面"));
        await dialog.getByText("已更新会话记忆。", { exact: true }).waitFor();
        const filter = dialog.getByRole("searchbox", { name: "搜索此分支的记忆" });
        await filter.fill("周六");
        await inheritedRow.waitFor({ state: "hidden" });
        await dialog.getByText("新的约定在周六见面", { exact: true }).waitFor();
        const exported = await readMemoryExport(page, dialog, "DS-会话记忆.json");
        assert.equal(exported.layer, "conversation");
        assert.equal(exported.conversationId, actor.conversation);
        assert.equal(exported.branchId, branch);
        assert.deepEqual(exported.memories.map(item => item.content).sort(), [shared, "新的约定在周六见面"].sort());
        await filter.fill("");
        await inheritedRow.waitFor();
        const rebuild = requestReceipt(page, path, "rebuild");
        await button(dialog, "整理摘要").click();
        assert.equal((await rebuild).summary.coverage.position, 2);
        await dialog.getByRole("link", { name: "覆盖第 1 至 2 条消息" }).waitFor();
        assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth));
        if (evidence) await dialog.screenshot({ path: join(evidence, label + "-conversation-memory.png") });
        await button(dialog, "关闭").click();
        await branchPicker.selectOption(actor.conversation);
        await page.getByText("在港口见面", { exact: true }).waitFor();
        await open.click();
        await dialog.getByText(rootOnly, { exact: true }).waitFor();
        assert.equal(await dialog.getByText("新的约定在周六见面", { exact: true }).count(), 0);
        const rootSummary = requestReceipt(page, path, "rebuild");
        await button(dialog, "整理摘要").click();
        assert.equal((await rootSummary).summary.state, "current");
        await button(dialog, "关闭").click();

        const newAttempt = randomUUID();
        await app.db.batch([
          ...attemptStatements(app.db, actor, newAttempt, "第二版回复描述了新路线。", 2),
          app.db.prepare("UPDATE conversations SET revision=revision+1 WHERE id=?").bind(actor.conversation),
        ]);
        await page.reload();
        await open.click();
        await dialog.getByText("对话已变化。此摘要已过期，暂停召回。", { exact: true }).waitFor();
        const oldSource = dialog.getByRole("listitem").filter({ hasText: shared });
        await oldSource.getByText("来源已失效，暂停召回", { exact: true }).waitFor();
        await oldSource.getByRole("link", { name: "查看来源回复版本" }).click();
        await dialog.waitFor({ state: "hidden" });
        await page.locator("[data-chat-attempt='" + attempt + "'][data-highlighted]")
          .getByText(initialReply, { exact: true }).waitFor();

        await open.click();
        const rootRow = dialog.getByRole("listitem").filter({ hasText: rootOnly });
        await button(rootRow, "记忆操作").click();
        await button(rootRow, "删除").click();
        const deleted = requestReceipt(page, path, "delete");
        await button(page.getByRole("dialog", { name: "删除会话记忆" }), "删除记忆").click();
        assert.ok(!(await deleted).memories.some(item => item.content === rootOnly));
        await rootRow.waitFor({ state: "hidden" });
        await button(dialog, "清除整个对话的会话记忆").click();
        const clear = page.getByRole("dialog", { name: "清除整个对话的会话记忆" });
        await clear.getByText(/所有分支/u).waitFor();
        const cleared = requestReceipt(page, path, "clear");
        await button(clear, "清除会话记忆").click();
        assert.deepEqual((await cleared).memories, []);
        await button(dialog, "关闭").click();
        await page.getByText(actor.original, { exact: true }).waitFor();
        const historyUrl = app.origin + "/api/history/" + actor.conversation;
        const history = await actor.context.request.get(historyUrl, { headers: actor.headers });
        const { conversation } = await history.json();
        const archived = await actor.context.request.patch(historyUrl, { headers: actor.headers,
          data: { action: "archive", revision: conversation.revision } });
        assert.equal(archived.status(), 200);
        await page.goto(chatUrl);
        await open.click();
        await dialog.getByText("归档期间暂停召回。", { exact: true }).waitFor();
        const disabled = requestReceipt(page, path, "settings");
        await recall.click();
        assert.equal((await disabled).settings.enabled, false);
        assert.deepEqual(errors, []);
      } finally {
        await actor.context.close();
      }
    }
    assert.deepEqual(app.httpErrors, []);
    assert.deepEqual(app.modelCalls, []);
  });
