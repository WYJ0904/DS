import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { memoryBrowserApp, signInMemoryBrowser } from "./memory-browser-fixture.mjs";

const intelligentPath = "/api/memory/intelligent";
const profilePath = "/api/memory";
const compressionPath = intelligentPath + "/compression";
const old = "我喜欢靛蓝色";
const revised = "我现在最喜欢东方白";
const edited = "我偏好东方白";
const add = "我每周三复核资料";
const decline = "当前角色采用纸质笔记";

async function browserCall(actor, origin, path, method = "GET", data, expected = 200) {
  const res = await actor.context.request.fetch(origin + path,
    { method, data, headers: actor.headers, maxRedirects: 0 });
  assert.equal(res.status(), expected, method + " " + path);
  return res.json();
}

async function compileOperations() {
  const result = await build({
    entryPoints: ["server/ds-intelligent-memory/operations.ts"],
    bundle: true, format: "esm", platform: "node", write: false, logLevel: "silent",
  });
  return import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));
}

async function seedIntelligentMemory(app, actor, { submitMemoryProposal }) {
  const session = (await actor.context.cookies(app.origin)).find(cookie => cookie.name === "__Host-ds-session");
  assert.ok(session);
  const owner = { userId: actor.userId, tokenDigest: createHash("sha256").update(session.value).digest("base64url") };
  const timestamp = new Date().toISOString();
  const { status } = await browserCall(actor, app.origin, profilePath + "/chat", "POST", {
    text: "记住" + old + "。", roleRef: "general", conversationId: actor.conversation, branchId: actor.conversation, scope: "profile",
  });
  assert.equal(status, "created");
  const { memories, settings } = await browserCall(actor, app.origin, profilePath);
  assert.equal(settings.enabled, true, "First chat memory creation keeps the default enabled");
  const memory = memories.find(row => row.content === old);
  assert.ok(memory && memory.roleRef === "general" && memory.sourceType === "explicit",
    JSON.stringify(memories.map(({ content, roleRef, sourceType }) => ({ content, roleRef, sourceType }))));
  const { conversation } = await browserCall(actor, app.origin, "/api/history/" + actor.conversation);
  assert.equal(conversation.activeBranchId, actor.conversation);

  const specifications = [
    { content: revised, text: "我原先喜欢的颜色已经变了，" + revised + "。请改一下记忆。", type: "update", layer: "profile",
      target: memory, factKey: "preferred_colour" },
    { content: add, text: "记住，" + add + "。", type: "create", layer: "profile", factKey: "weekly_review" },
    { content: decline, text: "请在当前角色记住，" + decline + "。", type: "create", layer: "role", factKey: "fictional_notes" },
  ];
  const ids = [];
  for (const [index, fixture] of specifications.entries()) {
    const messageId = randomUUID();
    const source = { conversationId: actor.conversation, branchId: actor.conversation, messageId, historyRevision: conversation.revision };
    await app.db.batch([
      app.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content,created_at) VALUES(?,?,'user',?,?)")
        .bind(messageId, actor.conversation, fixture.text, timestamp),
      app.db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,?)")
        .bind(actor.conversation, actor.conversation, messageId, 2 + index),
    ]);
    const operation = {
      type: fixture.type, layer: fixture.layer, targetId: fixture.target?.id ?? null, expectedRevision: fixture.target?.revision ?? null,
      oldContent: fixture.target?.content ?? null, newContent: fixture.content, evidence: fixture.content, factKey: fixture.factKey,
      validFrom: null, validUntil: null, confidence: "high", requiresConfirmation: true, nature: "fact",
    };
    const result = await submitMemoryProposal(app.db, owner, {
      id: randomUUID(), source, operation, origin: "explicit", model: "deepseek-v4-flash", provider: "deepseek",
    }).catch(error => { throw new Error(fixture.type + " fixture: " + error.message); });
    assert.equal(result.status, "pending", JSON.stringify({ conflict: result.proposal?.conflict, reason: result.reason }));
    ids.push({ id: result.proposal.id, messageId, text: fixture.text, conflict: result.proposal.conflict });
  }

  const [fixture] = ids;
  const taskId = createHash("sha256").update(actor.userId + ":synthetic-budget").digest("hex");
  await app.db.prepare("INSERT INTO ds_intelligent_memory_tasks(id,account_id,usage_event_id,task,provider,model,conversation_id,"
    + "branch_id,message_id,source_revision,status,reason,created_at,updated_at)"
    + " VALUES(?,?,?,'extract','deepseek','deepseek-v4-flash',?,?,?,?,'authorization_required','budget_insufficient',?,?)")
    .bind(taskId, actor.userId, randomUUID(), actor.conversation, actor.conversation, fixture.messageId, conversation.revision,
      Date.parse(timestamp), Date.parse(timestamp)).run();
  return { update: ids[0], add: ids[1], decline: ids[2] };
}

async function expectReceipt(page, path, expected, status) {
  const response = await page.waitForResponse(result => new URL(result.url()).pathname === path
    && result.request().method() === "POST");
  assert.equal(response.status(), expected, path);
  const receipt = await response.json();
  if (status) assert.equal(receipt.status, status);
  return receipt;
}

async function profileContents(actor, origin) {
  return (await browserCall(actor, origin, profilePath)).memories.map(memory => memory.content);
}

async function noOverflow(page, region) {
  assert.ok(await page.locator("body").evaluate(body => body.scrollWidth <= body.clientWidth));
  assert.ok(await region.evaluate(node => node.scrollWidth <= node.clientWidth));
}

async function exerciseIntelligentMemory(page, app, actor, fixture, label, artifacts) {
  const path = app.origin + "/memory";
  const area = page.getByRole("region", { name: "智能记忆", exact: true });
  const proposals = area.getByRole("region", { name: "待确认记忆", exact: true });
  const suggestion = text => proposals.getByRole("article").filter({ hasText: text });
  const details = (text) => area.locator("summary").filter({ hasText: text });
  const expectedConflict = { correction: "事实纠正", conflict: "与已有记忆冲突", time_change: "事实随时间变化" };
  const button = (container, name) => container.getByRole("button", { name, exact: true });
  await page.goto(path);
  await area.getByRole("heading", { name: "智能记忆", exact: true }).waitFor();
  await suggestion(revised).getByText(old, { exact: true }).waitFor();
  assert.ok(expectedConflict[fixture.update.conflict], "Fixture must be a conflict/update");
  await suggestion(revised).getByText(expectedConflict[fixture.update.conflict], { exact: true }).waitFor();
  await noOverflow(page, area);
  if (artifacts) await page.screenshot({ path: join(artifacts, label + "-suggestions.png"), fullPage: true });

  await suggestion(revised).getByRole("link", { name: /查看来源消息/u }).click();
  await page.locator("[data-chat-message='" + fixture.update.messageId + "'][data-highlighted]")
    .getByText(fixture.update.text, { exact: true }).waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("branch"), actor.conversation);
  await page.goto(path);
  await details("自动记忆设置").click();
  const settings = area.getByRole("form", { name: "自动记忆设置", exact: true });
  assert.equal(await settings.getByLabel(/预算/u).count(), 0);
  assert.equal(await settings.getByRole("link").count(), 0);
  assert.doesNotMatch(await area.innerText(), /官方最高单价|供应商成本|毛利|×\s*2/u);
  const extraction = settings.getByRole("checkbox", { name: "自动提取记忆", exact: true });
  assert.equal(await extraction.isChecked(), true);
  assert.equal(await settings.getByRole("checkbox", { name: "自动更新已有记忆", exact: true }).isChecked(), true);
  assert.equal(await settings.getByRole("checkbox", { name: "保存新记忆前请我确认", exact: true }).isChecked(), true);
  assert.equal(await settings.getByRole("checkbox", { name: /其他模型供应商/u }).isChecked(), false);
  await extraction.uncheck();
  await extraction.check();
  await settings.getByRole("checkbox", { name: "用户画像", exact: true }).check();
  await settings.getByRole("checkbox", { name: "角色专属记忆", exact: true }).uncheck();
  await settings.getByRole("checkbox", { name: "当前会话记忆", exact: true }).uncheck();
  await settings.getByRole("checkbox", { name: "自动更新已有记忆", exact: true }).check();
  await settings.getByLabel("敏感信息处理", { exact: true }).selectOption("skip");
  const saving = expectReceipt(page, intelligentPath + "/settings", 200);
  const outbound = page.waitForRequest(request => new URL(request.url()).pathname === intelligentPath + "/settings"
    && request.method() === "POST");
  await button(settings, "保存自动记忆设置").click();
  const input = (await outbound).postDataJSON();
  assert.equal(Object.hasOwn(input, "dailyBudgetMicros"), false);
  assert.equal(Object.hasOwn(input, "periodBudgetMicros"), false);
  const { settings: saved } = await saving;
  assert.equal(saved.revision, input.revision + 1);
  assert.deepEqual(saved.layers, { profile: true, role: false, conversation: false });
  assert.equal(saved.sensitive, "skip");
  await area.getByText("已保存自动记忆设置。", { exact: true }).waitFor();
  await page.reload();
  await details("自动记忆设置").click();
  await extraction.waitFor();
  assert.equal(await extraction.isChecked(), true);
  assert.equal(await settings.getByLabel("敏感信息处理", { exact: true }).inputValue(), "skip");
  await noOverflow(page, area);
  if (artifacts) await page.screenshot({ path: join(artifacts, label + "-settings.png"), fullPage: true });
  await details("自动记忆设置").click();

  const update = suggestion(revised);
  await button(update, "修改建议").click();
  const editor = update.getByRole("form", { name: "修改记忆建议", exact: true });
  const editorField = editor.getByRole("textbox", { name: "修改后的内容", exact: true });
  await editorField.fill(edited);
  const updating = expectReceipt(page, intelligentPath + "/suggestions/" + fixture.update.id, 200, "applied");
  await button(editor, "修改并接受").click();
  assert.equal((await updating).change.newContent, edited);
  await area.getByText("已应用记忆变更。", { exact: true }).waitFor();
  assert.ok((await profileContents(actor, app.origin)).includes(edited));

  const rejected = expectReceipt(page, intelligentPath + "/suggestions/" + fixture.decline.id, 200, "rejected");
  await button(suggestion(decline), "拒绝建议").click();
  assert.equal((await rejected).reason, "rejected");
  await area.getByText("已拒绝建议。", { exact: true }).waitFor();
  await suggestion(decline).waitFor({ state: "hidden" });

  await button(suggestion(add), "接受建议").click();
  const give = page.getByRole("dialog", { name: "新增记忆", exact: true });
  await give.waitFor();
  const accepting = expectReceipt(page, intelligentPath + "/suggestions/" + fixture.add.id, 200, "applied");
  await button(give, "确认应用").click();
  const { change } = await accepting;
  assert.equal(change.newContent, add);
  await area.getByText("已应用记忆变更。", { exact: true }).waitFor();
  assert.ok((await profileContents(actor, app.origin)).includes(add));

  await details("记忆变更记录").click();
  const record = area.getByRole("article").filter({ hasText: add });
  await record.getByRole("link", { name: /查看来源消息/u }).waitFor();
  await button(record, "撤销变更").click();
  const confirm = page.getByRole("dialog", { name: "撤销这次记忆变更", exact: true });
  await confirm.waitFor();
  const undo = expectReceipt(page, intelligentPath + "/revisions/" + change.id + "/undo", 200, "undone");
  await button(confirm, "确认撤销").click();
  await undo;
  await area.getByText("已撤销记忆变更。", { exact: true }).waitFor();
  assert.ok(!(await profileContents(actor, app.origin)).includes(add));
  assert.ok((await profileContents(actor, app.origin)).includes(edited));
  const original = await browserCall(actor, app.origin, "/api/history/" + actor.conversation);
  assert.ok(original.messages.some(message => message.id === fixture.add.messageId));
  await details("自动任务状态").click();
  await area.getByText("任务暂停", { exact: true }).waitFor();
  assert.doesNotMatch(await area.innerText(), /等待正式钱包|每日预算|模型费用/u);
  await noOverflow(page, area);
  if (artifacts) await page.screenshot({ path: join(artifacts, label + "-records.png"), fullPage: true });

  const retired = randomUUID();
  await app.db.batch([
    app.db.prepare("UPDATE ds_memory_automation_settings SET model_id=?, revision=revision+1 WHERE user_id=?")
      .bind(retired, actor.userId),
    app.db.prepare("UPDATE ds_context_compression_settings SET model_mode='specific',model_id=?, revision=revision+1 WHERE user_id=?")
      .bind(retired, actor.userId),
  ]);
  await page.reload();
  await details("自动记忆设置").getByText("暂停", { exact: true }).waitFor();
  await details("自动记忆设置").click();
  await extraction.uncheck();
  const updatePreference = settings.getByRole("checkbox", { name: "自动更新已有记忆", exact: true });
  assert.equal(await updatePreference.isEnabled(), false);
  const paused = expectReceipt(page, intelligentPath + "/settings", 200);
  await button(settings, "保存自动记忆设置").click();
  assert.equal((await paused).settings.autoExtract, false);
  const preference = (await browserCall(actor, app.origin, intelligentPath)).settings;
  assert.deepEqual([preference.autoExtract, preference.autoUpdate, preference.modelId], [false, true, retired]);

  await details("上下文压缩").click();
  await details("上下文压缩").getByText("暂停", { exact: true }).waitFor();
  const compression = area.getByRole("form", { name: "上下文压缩设置", exact: true });
  await compression.getByRole("checkbox", { name: "自动整理较早的对话内容", exact: true }).uncheck();
  await button(compression, "保存压缩设置").click();
  await details("上下文压缩").getByText("已关闭", { exact: true }).waitFor();
  const closed = (await browserCall(actor, app.origin, compressionPath)).settings;
  assert.deepEqual([closed.enabled, closed.authorized, closed.modelId], [false, false, retired]);

  const profile = (await browserCall(actor, app.origin, profilePath)).settings;
  await browserCall(actor, app.origin, profilePath + "/settings", "PATCH", { enabled: false, revision: profile.revision });
  await browserCall(actor, app.origin, profilePath, "POST", { content: "关闭引用后手动保存的记忆" }, 201);
  assert.equal((await browserCall(actor, app.origin, profilePath)).settings.enabled, false);
}

test("Task 22 desktop and mobile Chromium read real settings and review, locate, reject and undo persisted suggestions",
  { timeout: 150_000 }, async t => {
    const app = await memoryBrowserApp(t, { intelligentMemory: true, roleMemory: true, conversationMemory: true,
      historyRetrieval: true, contextCompression: true, platformUsageOnly: true });
    const operations = await compileOperations();
    const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
    t.after(() => browser.close());
    const artifacts = process.env.DS_TASK22_BROWSER_EVIDENCE_DIR;
    if (artifacts) {
      assert.ok(isAbsolute(artifacts));
      await mkdir(artifacts, { recursive: true });
    }
    for (const [label, viewport, mobile] of [["desktop", { width: 1280, height: 900 }, false],
      ["mobile", { width: 390, height: 844 }, true]]) {
      const actor = await signInMemoryBrowser(browser, app, label, viewport, mobile, 22);
      try {
        const fixture = await seedIntelligentMemory(app, actor, operations);
        const page = await actor.context.newPage();
        page.setDefaultTimeout(12_000);
        const errors = [];
        page.on("pageerror", error => errors.push(error.name));
        await exerciseIntelligentMemory(page, app, actor, fixture, label, artifacts);
        assert.deepEqual(errors, []);
      } finally { await actor.context.close(); }
    }
    assert.deepEqual(app.modelCalls, []);
    assert.deepEqual(app.httpErrors, []);
  });
