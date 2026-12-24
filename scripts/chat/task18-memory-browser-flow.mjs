import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

function button(parent, name) {
  return parent.getByRole("button", { name, exact: true });
}

function row(page, content) {
  return page.getByRole("article", { name: content, exact: true });
}

export async function noOverflow(page) {
  const [width, content] = await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
  assert.equal(content, width);
}

export async function readMemoryExport(page, scope, filename) {
  const downloading = page.waitForEvent("download");
  await button(scope, "导出记忆").click();
  const download = await downloading;
  assert.equal(download.suggestedFilename(), filename);
  return JSON.parse(await readFile(await download.path(), "utf8"));
}

async function image(page, file) {
  const dir = process.env.DS_TASK18_BROWSER_EVIDENCE;
  if (!dir) return;
  assert.ok(isAbsolute(dir), "Browser evidence directory must be absolute");
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, file + ".png"), fullPage: true, animations: "disabled" });
}

export async function exerciseManagement(page, app, actor, label) {
  await page.goto(app.origin + "/settings");
  const section = page.getByRole("dialog", { name: "设置", exact: true });
  await section.getByRole("tab", { name: "数据管理", exact: true }).click();
  await section.getByRole("link", { name: "用户记忆", exact: true }).click();
  await page.getByRole("heading", { name: "用户记忆", exact: true, level: 1 }).waitFor();
  const toggle = page.getByRole("switch", { name: "在聊天中使用记忆", exact: true });
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  const favorite = "我喜欢蓝色";
  const sensitive = "我的健康信息是合成验收内容";
  async function add(content, category) {
    await button(page, "添加记忆").click();
    const form = page.getByRole("form", { name: "添加记忆", exact: true });
    await form.getByRole("textbox", { name: "记忆内容", exact: true }).fill(content);
    await form.getByRole("combobox", { name: "分类", exact: true }).selectOption(category);
    await button(form, "保存记忆").click();
    await row(page, content).waitFor();
  }
  await add(favorite, "preference");
  await add(sensitive, "health");
  await row(page, favorite).getByText("手动添加", { exact: true }).waitFor();
  assert.ok(await row(page, favorite).locator("time").getAttribute("datetime"));
  await row(page, sensitive).getByText("敏感信息", { exact: true }).waitFor();
  await row(page, sensitive).getByText(/不会用于聊天/u).waitFor();
  await toggle.click();
  await page.getByText("已开启聊天记忆。", { exact: true }).waitFor();
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await row(page, sensitive).getByText(/不会用于聊天/u).waitFor();
  await button(row(page, sensitive), "记忆操作").click();
  await button(row(page, sensitive), "跨角色共享").click();
  const warning = page.getByRole("dialog", { name: "确认跨角色共享" });
  await warning.getByText(/包含敏感信息/u).waitFor();
  await image(page, label + "-sensitive-confirmation");
  await page.keyboard.press("Escape");
  await warning.waitFor({ state: "hidden" });
  await row(page, sensitive).getByText("未跨角色共享", { exact: true }).waitFor();
  await button(row(page, favorite), "记忆操作").click();
  await button(row(page, favorite), "跨角色共享").click();
  await button(warning, "确认共享").click();
  await row(page, favorite).getByText(/可用于各个角色/u).waitFor();
  await image(page, label + "-settings");
  await noOverflow(page);
  await page.getByRole("searchbox", { name: "搜索记忆" }).fill("蓝色");
  await row(page, sensitive).waitFor({ state: "hidden" });
  await row(page, favorite).waitFor();
  await page.getByRole("combobox", { name: "按分类筛选" }).selectOption("health");
  await page.getByText("没有匹配的记忆。", { exact: true }).waitFor();
  await page.getByRole("combobox", { name: "按分类筛选" }).selectOption("");
  await page.getByRole("searchbox").fill("");
  const changed = "我喜欢白色";
  await button(row(page, favorite), "记忆操作").click();
  await button(row(page, favorite), "编辑").click();
  let editor = page.getByRole("form", { name: "编辑记忆" });
  await editor.getByText("修改内容或分类后，需要重新确认跨角色共享。", { exact: true }).waitFor();
  await editor.getByRole("textbox").fill(changed);
  await button(editor, "保存记忆").click();
  await row(page, changed).getByText("未跨角色共享", { exact: true }).waitFor();
  await page.reload();
  await row(page, changed).getByText(/不会用于聊天/u).waitFor();
  assert.equal(await row(page, favorite).count(), 0);

  await button(row(page, changed), "记忆操作").click();
  await button(row(page, changed), "编辑").click();
  editor = page.getByRole("form", { name: "编辑记忆" });
  await editor.getByRole("textbox").fill("过期编辑版本");
  const live = await (await actor.context.request.get(app.origin + "/api/memory", { headers: actor.headers })).json();
  const record = live.memories.find(memory => memory.content === changed);
  const concurrent = await actor.context.request.patch(app.origin + "/api/memory/" + record.id, {
    headers: actor.headers, data: { revision: record.revision, content: "另一设备先保存", confirm: true },
  });
  assert.equal(concurrent.status(), 200);
  await button(editor, "保存记忆").click();
  await page.getByRole("alert").filter({ hasText: /已在另一处修改/u }).waitFor();
  assert.equal(await page.getByText("已更新记忆。", { exact: true }).count(), 0);
  await button(page, "重新读取记忆").click();
  const current = row(page, "另一设备先保存");
  await button(current, "记忆操作").click();
  await button(current, "删除").click();
  await button(page.getByRole("dialog", { name: "删除这条记忆" }), "确认删除").click();
  await current.waitFor({ state: "hidden" });
  const paged = app.db && label === "desktop" ? Array.from({ length: 16 }, (_, i) => `验收导出分页 ${i}`) : [];
  await Promise.all(paged.map(async content => {
    const added = await actor.context.request.post(app.origin + "/api/memory", {
      headers: actor.headers, data: { content, category: "other" },
    });
    assert.equal(added.status(), 201, await added.text());
  }));
  const exported = await readMemoryExport(page, page, "DS-用户记忆.json");
  assert.equal(exported.layer, "profile");
  assert.deepEqual(exported.memories.map(memory => memory.content).sort(), [sensitive, ...paged].sort());
  await button(page, "清除全部记忆").click();
  const clear = page.getByRole("dialog", { name: "清除全部记忆" });
  await clear.getByText(new RegExp(`全部 ${1 + paged.length} 条长期记忆`, "u")).waitFor();
  await button(clear, "取消").click();
  await row(page, sensitive).waitFor();
  await button(page, "清除全部记忆").click();
  await button(clear, "确认清除全部").click();
  await page.getByText("已清除全部长期记忆。", { exact: true }).waitFor();
  await page.getByText("暂无保存的记忆。", { exact: true }).waitFor();
  await toggle.click();
  await page.getByText("已关闭聊天记忆。", { exact: true }).waitFor();
  const after = await actor.context.request.get(app.origin + "/api/memory", { headers: actor.headers });
  assert.equal(after.status(), 200);
  const snapshot = await after.json();
  assert.deepEqual(snapshot.memories, []);
  assert.equal(snapshot.settings.enabled, false);
}

export async function exerciseCommands(page, app, actor) {
  async function openReadyConversation(navigate) {
    const loaded = page.waitForResponse(response => response.request().method() === "GET"
      && new URL(response.url()).pathname === "/api/history/" + actor.conversation && response.status() === 200);
    await navigate();
    const detail = await (await loaded).json();
    assert.equal(detail.conversation.id, actor.conversation);
    await page.waitForFunction(() => document.querySelector("#draft")
      && !document.querySelector(".chat-history-status")
      && ![...document.querySelectorAll('[role="status"]')].some(node => node.textContent.trim() === "正在读取历史…"));
  }
  await openReadyConversation(() => page.goto(app.origin + "/#chat=" + actor.conversation));
  if (actor.original) await page.getByText(actor.original, { exact: true }).waitFor();
  const panel = page.getByRole("region", { name: "用户记忆操作", exact: true });
  async function command(text, expected, duplicate = false) {
    await page.getByRole("textbox", { name: "消息", exact: true }).fill(text);
    await button(page, "发送消息").click();
    await (duplicate ? panel.getByRole("alert") : panel.getByRole("status")).filter({ hasText: expected }).waitFor();
  }
  await command("记住我喜欢蓝色。", "已添加记忆。");
  await command("记住我喜欢蓝色。", "这条记忆已经保存。", true);
  await command("把我之前喜欢蓝色的记忆改成喜欢白色。", "已更新记忆。");
  await command("你现在记得我的哪些信息？", "已授权给当前角色的用户画像");
  await panel.getByText("喜欢白色", { exact: true }).waitFor();
  await page.goto(app.origin + "/memory");
  await row(page, "喜欢白色").getByText("聊天中明确要求", { exact: true }).waitFor();
  const source = row(page, "喜欢白色").getByRole("link", { name: "查看来源对话", exact: true });
  assert.equal(await source.getAttribute("href"), "/#chat=" + actor.conversation);
  await openReadyConversation(() => source.click());
  await command("删除关于喜欢白色的记忆。", "已删除记忆。原对话仍保留。");
  await command("记住我喜欢步行。", "已添加记忆。");
  await command("清除你对我的所有长期记忆。", /清除全部 1 条长期记忆/u);
  await button(panel, "确认清除全部记忆").click();
  await panel.getByText("已清除 1 条长期记忆。", { exact: true }).waitFor();
  const read = await actor.context.request.get(app.origin + "/api/history/" + actor.conversation,
    { headers: actor.headers });
  assert.equal(read.status(), 200);
  if (actor.original) {
    const { messages } = await read.json();
    assert.ok(messages.some(message => message.id === actor.message && message.content === actor.original));
  }
  await noOverflow(page);
}
