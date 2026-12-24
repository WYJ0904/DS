import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { noOverflow, readMemoryExport } from "./task18-memory-browser-flow.mjs";

const button = (owner, name) => owner.getByRole("button", { name, exact: true });
const row = (owner, content) => owner.getByRole("article", { name: content, exact: true });

async function capture(page, view) {
  const dir = process.env.DS_TASK19_BROWSER_EVIDENCE;
  if (!dir) return;
  assert.ok(isAbsolute(dir));
  const screen = page.viewportSize().width < 500 ? "mobile" : "desktop";
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, screen + "-" + view + ".png"), fullPage: true, animations: "disabled" });
}

export async function exerciseRoleMemory(page, { origin }, { context, headers }) {
  const marker = randomUUID().slice(0, 8);
  const name = "同名角色 " + marker;
  const fixtureRoles = [];
  const conversations = [];
  async function api(path, method = "GET", data, expected = 200) {
    const response = await context.request.fetch(origin + path, { headers, method, data });
    assert.equal(response.status(), expected, path + ": " + await response.text());
    return expected === 204 ? undefined : response.json();
  }
  const rolesPath = "/api/roles";
  const memoryPath = role => rolesPath + "/" + role.id + "/memory";
  const readMemory = role => api(memoryPath(role));
  async function createRole(description) {
    const { role } = await api(rolesPath, "POST", {
      requestId: randomUUID(), name, description, personality: "验收用角色",
      background: "", languageStyle: "", behavior: "", greeting: "",
    }, 201);
    fixtureRoles.push(role);
    return role;
  }
  async function createConversation(role) {
    const id = randomUUID();
    conversations.push(id);
    const { conversation } = await api("/api/history", "POST", { id, roleRef: role.id });
    assert.equal(conversation.id, id);
    return conversation;
  }
  async function selectRole(role) {
    const loaded = page.waitForResponse(response => new URL(response.url()).pathname === memoryPath(role)
      && response.request().method() === "GET" && response.status() === 200);
    await page.getByLabel("当前角色").selectOption(role.id);
    const snapshot = await (await loaded).json();
    await page.getByRole("switch", { name: "使用此角色的长期记忆" }).waitFor();
    return snapshot;
  }
  async function openChat(conversation) {
    const loaded = page.waitForResponse(response => new URL(response.url()).pathname === "/api/history/" + conversation.id
      && response.request().method() === "GET" && response.status() === 200);
    await page.goto(origin + "/#chat=" + conversation.id);
    assert.equal((await (await loaded).json()).conversation.id, conversation.id);
    await page.waitForFunction(() => document.querySelector("#draft") && !document.querySelector(".chat-history-status")
      && ![...document.querySelectorAll('[role="status"]')].some(node => node.textContent.trim() === "正在读取历史…"));
  }
  const panel = page.getByRole("region", { name: "角色记忆操作", exact: true });
  async function submit(text) {
    await page.getByRole("textbox", { name: "消息", exact: true }).fill(text);
    await button(page, "发送消息").click();
  }
  async function command(text, receipt) {
    await submit(text);
    await panel.getByRole("status").filter({ hasText: receipt }).waitFor();
  }

  try {
    const first = await createRole("合成角色甲");
    const second = await createRole("合成角色乙");
    const originalProfile = await api("/api/memory");
    await page.goto(origin + "/settings");
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("tab", { name: "数据管理", exact: true }).click();
    assert.equal(await settings.getByRole("link", { name: "用户记忆", exact: true }).getAttribute("href"), "/memory");
    await settings.getByRole("link", { name: "角色专属记忆", exact: true }).click();
    await page.getByRole("heading", { name: "角色专属记忆", exact: true, level: 1 }).waitFor();
    const selector = page.getByLabel("当前角色");
    await selector.locator("option[value='" + first.id + "']").waitFor({ state: "attached" });
    const labels = await selector.locator("option").allTextContents();
    assert.ok(labels.includes(name + " · " + first.id.slice(-8)));
    assert.ok(labels.includes(name + " · " + second.id.slice(-8)));
    assert.equal((await selectRole(first)).settings.enabled, false);
    await page.getByText("此角色还没有保存的记忆。", { exact: true }).waitFor();
    await noOverflow(page);

    const original = "验收角色约定 " + marker;
    const edited = "已修订角色约定 " + marker;
    await button(page, "添加记忆").click();
    let form = page.getByRole("form", { name: "添加记忆", exact: true });
    await form.getByLabel("记忆内容").fill(original);
    await form.getByRole("combobox", { name: "分类", exact: true }).selectOption("agreement");
    const eventTime = "2026-11-24T09:30";
    await form.getByLabel(/事件时间/).fill(eventTime);
    const asIso = await page.evaluate(value => new Date(value).toISOString(), eventTime);
    await button(form, "保存记忆").click();
    await row(page, original).waitFor();
    assert.equal(await row(page, original).getByText("手动添加", { exact: true }).count(), 1);
    assert.equal(await row(page, original).locator("time[datetime='" + asIso + "']").count(), 1);
    const manual = (await readMemory(first)).memories[0];
    assert.equal(manual.eventAt, asIso);
    assert.equal(manual.category, "agreement");
    assert.equal(manual.roleRef, first.id);
    await capture(page, "settings");
    await page.getByLabel("搜索记忆").fill("缺失");
    await page.getByText("没有匹配的记忆。", { exact: true }).waitFor();
    await page.getByLabel("搜索记忆").fill(marker);
    await page.getByLabel("按分类筛选").selectOption("event");
    await page.getByText("没有匹配的记忆。", { exact: true }).waitFor();
    await page.getByLabel("按分类筛选").selectOption("");
    await button(row(page, original), "记忆操作").click();
    await button(row(page, original), "编辑").click();
    form = page.getByRole("form", { name: "编辑记忆", exact: true });
    await form.getByLabel("记忆内容").fill(edited);
    await form.getByLabel(/事件时间/).fill("");
    await form.getByRole("combobox", { name: "分类", exact: true }).selectOption("ongoing");
    await button(form, "保存记忆").click();
    await row(page, edited).waitFor();
    const updated = (await readMemory(first)).memories[0];
    assert.equal(updated.id, manual.id);
    assert.equal(updated.eventAt, null);
    assert.equal(updated.category, "ongoing");
    await button(row(page, edited), "记忆操作").click();
    await button(row(page, edited), "停用此条").click();
    await row(page, edited).getByText("已停用", { exact: true }).waitFor();
    assert.equal((await readMemory(first)).memories[0].authorized, false);
    await button(row(page, edited), "记忆操作").click();
    await button(row(page, edited), "允许此角色使用").click();
    await row(page, edited).getByText("已授权 · 暂停使用", { exact: true }).waitFor();
    const toggle = page.getByRole("switch", { name: "使用此角色的长期记忆" });
    await toggle.click();
    await page.getByText("已开启此角色的长期记忆。", { exact: true }).waitFor();
    assert.equal((await readMemory(first)).settings.enabled, true);
    assert.deepEqual(await selectRole(second), { settings: { enabled: false, revision: 0 }, memories: [], roleStatus: "active" });
    await page.getByText("此角色还没有保存的记忆。", { exact: true }).waitFor();
    const secondFact = "角色乙单独事实 " + marker;
    const previousEvent = "角色乙以往事件 " + marker;
    await api(memoryPath(second), "POST", { content: secondFact, category: "fact", eventAt: "2026-11-24T00:00:00.000Z" }, 201);
    await api(memoryPath(second), "POST", { content: previousEvent, category: "event", eventAt: "2026-11-23T00:00:00.000Z" }, 201);
    await page.reload();
    await row(page, secondFact).waitFor();
    const visibleMemoryNames = () => page.getByRole("article").evaluateAll(rows => rows.map(item => item.getAttribute("aria-label")));
    assert.deepEqual(await visibleMemoryNames(), [secondFact, previousEvent]);
    await page.getByRole("combobox", { name: "排序方式", exact: true }).selectOption("updated");
    assert.deepEqual(await visibleMemoryNames(), (await readMemory(second)).memories.map(memory => memory.content));
    const exported = await readMemoryExport(page, page, "DS-角色记忆.json");
    assert.equal(exported.layer, "role");
    assert.equal(exported.roleRef, second.id);
    assert.deepEqual(exported.memories.map(memory => memory.content).sort(), [secondFact, previousEvent].sort());

    await page.goto(origin + "/");
    await page.getByRole("button", { name: /^角色，/u }).click();
    await button(page, "角色管理").click();
    const manager = page.getByRole("dialog", { name: "角色管理", exact: true });
    await manager.getByText(name + " · " + first.id.slice(-8), { exact: true }).click();
    const roleDetail = page.getByRole("dialog", { name: "角色详情", exact: true });
    await button(roleDetail, "角色专属记忆").click();
    const library = page.getByRole("dialog", { name: "角色专属记忆", exact: true });
    await row(library, edited).waitFor();
    const [width, scroll] = await library.evaluate(element => [element.clientWidth, element.scrollWidth]);
    assert.equal(width, scroll);
    await capture(page, "role-manager");
    await button(library, "返回").click();
    await roleDetail.waitFor();
    await button(roleDetail, "关闭角色管理").click();

    const source = await createConversation(first);
    const next = await createConversation(first);
    const unrelated = await createConversation(second);
    await openChat(source);
    const agreement = "我们约定每周讨论一次试验 " + marker;
    await command("记住" + agreement + "。", "已添加记忆。");
    const stored = (await readMemory(first)).memories.find(memory => memory.content === agreement);
    assert.deepEqual(stored.source, { conversationId: source.id, branchId: source.activeBranchId, messageId: null });
    await openChat(next);
    await command("你还记得我们之前的哪些事情？", "当前角色已授权的专属记忆");
    await panel.getByText(agreement, { exact: true }).waitFor();
    const changed = "每个月讨论一次试验 " + marker;
    await command("把我们之前的约定每周讨论一次试验 " + marker + "修改成" + changed + "。", "已更新记忆。");
    assert.ok((await readMemory(first)).memories.some(memory => memory.id === stored.id && memory.content === changed));
    const scoped = "此条需选择记忆范围 " + marker;
    const before = (await readMemory(first)).memories.length;
    await submit("记住" + scoped + "。");
    const chooser = page.getByRole("region", { name: "记忆操作", exact: true });
    await chooser.getByText("这项操作要用于哪类记忆？", { exact: true }).waitFor();
    assert.equal((await readMemory(first)).memories.length, before);
    assert.deepEqual(await api("/api/memory"), originalProfile);
    await button(chooser, "当前角色记忆").click();
    await panel.getByText("已添加记忆。", { exact: true }).waitFor();
    assert.ok((await readMemory(first)).memories.some(memory => memory.content === scoped));
    assert.deepEqual(await api("/api/memory"), originalProfile);
    await openChat(unrelated);
    await command("你还记得我们之前的哪些事情？", /当前角色/u);
    assert.equal(await panel.getByText(changed, { exact: true }).count(), 0);
    assert.equal(await panel.getByText(scoped, { exact: true }).count(), 0);

    await openChat(next);
    await command("你还记得我们之前的哪些事情？", "当前角色已授权的专属记忆");
    const link = panel.getByRole("link", { name: "角色专属记忆", exact: true });
    assert.equal(await link.getAttribute("href"), "/role-memory?role=" + first.id);
    await link.click();
    await row(page, changed).waitFor();
    assert.equal(await selector.inputValue(), first.id);
    const sourceLink = row(page, changed).getByRole("link", { name: "查看来源对话", exact: true });
    assert.equal(await sourceLink.getAttribute("href"), "/#chat=" + source.id + "&branch=" + source.activeBranchId);
    await button(row(page, edited), "记忆操作").click();
    await button(row(page, edited), "删除").click();
    await button(page.getByRole("dialog", { name: "删除这条记忆", exact: true }), "确认删除").click();
    await row(page, edited).waitFor({ state: "hidden" });
    assert.ok(!(await readMemory(first)).memories.some(memory => memory.id === manual.id));
    await button(page, "清除此角色的全部记忆").click();
    const clear = page.getByRole("dialog", { name: "清除此角色的全部记忆", exact: true });
    await clear.getByText(/全部 2 条记忆/u).waitFor();
    await button(clear, "取消").click();
    await row(page, changed).waitFor();
    await button(page, "清除此角色的全部记忆").click();
    await button(clear, "确认清除全部").click();
    await page.getByText("已清除此角色的全部记忆。", { exact: true }).waitFor();
    assert.deepEqual((await readMemory(first)).memories, []);
    assert.deepEqual(new Set((await readMemory(second)).memories.map(memory => memory.content)), new Set([secondFact, previousEvent]));
    assert.equal((await api("/api/history/" + source.id)).conversation.id, source.id);
    await noOverflow(page);
    await page.goto(origin + "/privacy");
    await page.getByRole("heading", { name: "记忆与上下文", exact: true }).waitFor();
    await page.goto(origin + "/privacy/2026-11-24-v2");
    await page.getByRole("heading", { name: "用户记忆", exact: true }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "角色专属记忆", exact: true }).count(), 0);
  } finally {
    for (const id of conversations) {
      const path = "/api/history/" + id;
      const { conversation } = await api(path);
      const { conversation: deleted } = await api(path, "PATCH", { action: "delete", revision: conversation.revision });
      await api(path, "PATCH", { action: "purge", revision: deleted.revision }, 204);
    }
    for (const role of fixtureRoles) {
      const path = rolesPath + "/" + role.id;
      const { role: current } = await api(path);
      await api(path, "DELETE", { revision: current.revision, confirmed: true });
      assert.equal((await api(memoryPath(role), "GET", undefined, 404)).error, "ROLE_NOT_FOUND");
    }
  }
}
