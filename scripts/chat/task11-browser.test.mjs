import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { imageAttachments } from "./task15-image-fixtures.mjs";
import { chooseDialogModel } from "./task14-browser-controls.mjs";
import "./task15-video-browser.test.mjs";
import "../auth/task30-business-browser.test.mjs";

const dist = process.env.DS_BROWSER_DIST ?? fileURLToPath(new URL("../../dist", import.meta.url));
const context = "fixture-admin-context";
const session = {
  status: "authenticated", userId: "task11-owner", accountContext: "fixture-account-context",
  expiresAt: Math.floor(Date.now() / 1000) + 600,
};
const initialUser = {
  id: "task11-member", createdAt: "2026-11-22T01:00:00.000Z", localStatus: "active",
  displayName: "示例用户", role: "user", deleted: 0, restriction: null, revocationsPending: 0,
};

const fixtures = {
  deepseek: ["DeepSeek", "deepseek-fixture"],
  google: ["Google Gemini", "gemini-fixture"],
};

const fixtureThinking = provider => ({
  version: "fixture-capability-v1",
  protocol: provider === "google" ? "gemini-stream-generate-content" : "deepseek-chat-completions",
  status: "supported",
  levels: provider === "google" ? ["minimal", "low", "medium", "high"] : ["low", "high", "max"],
  budget: null,
  canDisable: provider === "deepseek",
  defaultBehavior: provider === "deepseek" ? "high" : "dynamic",
});

const model = (id, name, provider, overrides = {}) => ({
  id, name, provider, externalId: provider === "google" ? "models/" + id : id,
  category: provider === "google" ? "everyday" : "reasoning",
  family: provider === "google" ? "Gemini 模拟家族" : "DeepSeek 模拟家族",
  version: null,
  recommended: false,
  sortOrder: 100,
  availability: "ready",
  thinkingCapability: fixtureThinking(provider),
  ...overrides,
});

function largeCatalog() {
  const versions = Array.from({ length: 36 }, (_, index) =>
    model("gemini-version-" + index, "Gemini 测试版 " + index, "google", {
      version: index === 35 ? "Latest" : "2026-preview-" + index,
      sortOrder: index + 10,
    }));
  return [
    model("deepseek-fixture", "DeepSeek 模拟模型", "deepseek", { recommended: true, sortOrder: 1 }),
    model("gemini-fixture", "Google Gemini 模拟模型", "google", { recommended: true, sortOrder: 2 }),
    ...versions,
    model("transcribe-fixture", "Gemini 转录", "google", {
      category: "specialized", family: null, availability: "unsupported",
    }),
  ];
}

const modelsForChat = connections => Object.values(connections)
  .flatMap(connection => connection.models
    .filter(item => item.enabled)
    .map(({ id, name, provider }) => model(id, name, provider, { recommended: true })));

function json(response, body, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

function stream(response, input, state) {
  state.chatInputs.push(input);
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
  const send = event => response.write("data: " + JSON.stringify(event) + "\n\n");
  const message = input.turns.at(-1).content;
  const item = (state.catalog ?? modelsForChat(state.connections)).find(item => item.id === input.modelId);
  if (input.thinking && item) send({ type: "meta", modelId: input.modelId, requestId: input.requestId,
    externalId: item.externalId, thinking: input.thinking });
  if (message === "模拟配额错误") {
    send({ type: "error", error: "PROVIDER_QUOTA", requestId: input.requestId });
    response.end();
    return;
  }
  send({ type: "delta", channel: "thinking", text: "浏览器测试思考增量" });
  send({ type: "delta", channel: "answer", text: "模拟回复首段" });
  if (message === "模拟断流" && !input.retryOf) {
    response.end();
    return;
  }
  if (message.startsWith("测试截断")) {
    send({ type: "done", reason: "length" });
    response.end();
    return;
  }
  if (message === "等待取消") {
    response.on("close", () => { state.cancelled = true; });
    return;
  }
  const timer = setTimeout(() => {
    send({ type: "delta", channel: "answer", text: "与尾段" });
    send({ type: "done", reason: "stop" });
    response.end();
  }, 180);
  response.on("close", () => clearTimeout(timer));
}

function api(state, url, input, response) {
  const connections = state.connections;
  const listing = () => ({ connections: Object.values(connections) });
  switch (url.pathname) {
    case "/api/auth/session": return json(response, state.session ?? session);
    case "/api/admin/session": return state.canAdmin
      ? json(response, { role: "super_admin", context })
      : json(response, { error: "ADMIN_REQUIRED" }, 403);
    case "/api/admin/users":
      return json(response, { users: !url.searchParams.get("q") || url.searchParams.get("q") === state.user.displayName
        ? [state.user] : [], page: Number(url.searchParams.get("page") ?? 1), hasMore: false });
    case "/api/admin/users/" + initialUser.id:
      if (input?.action === "profile") state.user.displayName = input.displayName;
      return json(response, { user: { ...state.user, dsEmail: null, issuer: "https://example.test" } });
    case "/api/admin/roles":
      if (input?.action === "grant_admin") state.user.role = "admin";
      return json(response, { users: [state.user], page: 1, hasMore: false });
    case "/api/admin/models": {
      if (input?.action === "import") {
        state.lastPolicy = { mode: input.mode, percent: input.percent };
        if (input.apiKey === "browser-invalid-key") {
          response.setHeader("X-DS-Request-Id", "2ee566e4-8a1d-4d59-b08c-853050d9089a");
          response.setHeader("X-DS-Model-Stage", "provider_discovery");
          return json(response, { error: "PROVIDER_KEY_INVALID" }, 424);
        }
        if (input.apiKey === "browser-html-error") {
          response.writeHead(502, { "Content-Type": "text/html", "CF-Ray": "0011223344556677-HKG" });
          return response.end("<p>Synthetic upstream body must stay hidden</p>");
        }
        const [name, id] = fixtures[input.provider];
        const timestamp = Math.floor(Date.now() / 1000);
        const imported = {
          ...model(id, name + " 模拟模型", input.provider),
          chatCompatibility: "text_chat", mode: input.mode,
          percent: input.percent, enabled: true, available: true, removed: false, inputTokenLimit: null,
          outputTokenLimit: null, contextWindow: null, thinking: null, verifiedAt: null, revision: 1,
        };
        connections[input.provider] = {
          provider: input.provider, name: input.name, maskedKey: "••••1234", enabled: true,
          discoveredAt: timestamp, revision: 1, models: [imported],
        };
      } else if (input?.action === "update_model") {
        const model = Object.values(connections).flatMap(provider => provider.models).find(item => item.id === input.id);
        Object.assign(model, { name: input.name, enabled: input.enabled, mode: input.mode, percent: input.percent,
          ...input.presentation, revision: model.revision + 1 });
      }
      return json(response, listing());
    }
    case "/api/history": return json(response, { error: "HISTORY_DISABLED" }, 501);
    case "/api/roles": return json(response, { roles: [], defaultRoleRef: null, nextCursor: null });
    case "/api/chat/models": return state.requiresClaim
      ? json(response, { error: "ELIGIBILITY_REQUIRED", reasons: ["CLAIM_REQUIRED"] }, 403)
      : json(response, { models: state.catalog ?? modelsForChat(connections) });
    case "/api/chat/cancel":
      state.cancelRequest = input.requestId;
      response.writeHead(202).end();
      return;
    case "/api/chat": return state.chatStream ? state.chatStream(response, input) : stream(response, input, state);
    default: return json(response, { error: "NOT_FOUND" }, 404);
  }
}

async function startFixture(t, { useProductionCsp = false } = {}) {
  const state = { canAdmin: true, user: { ...initialUser }, connections: {}, chatInputs: [], cancelled: false };
  const assets = new Set(await readdir(join(dist, "assets")));
  const contentSecurityPolicy = useProductionCsp
    ? (await readFile(join(dist, "_headers"), "utf8")).match(/^\s*Content-Security-Policy: (.+)$/mu)?.[1] : undefined;
  const contentTypes = { js: "text/javascript", css: "text/css", png: "image/png", svg: "image/svg+xml" };
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.startsWith("/api/")) {
        let input = null;
        if (request.method === "POST") {
          const chunks = [];
          for await (const chunk of request) chunks.push(chunk);
          input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        }
        api(state, url, input, response);
      } else if (["/", "/temporary", "/admin", "/account", "/settings", "/settings/history", "/library", "/usage", "/pricing"].includes(url.pathname)) {
        response.writeHead(200, { "Content-Type": "text/html", ...(contentSecurityPolicy ? { "Content-Security-Policy": contentSecurityPolicy } : {}) });
        response.end(await readFile(join(dist, "index.html")));
      } else if (url.pathname === "/brand/aeris-monogram.png") {
        response.writeHead(200, { "Content-Type": "image/png" });
        response.end(await readFile(join(dist, "brand/aeris-monogram.png")));
      } else {
        const filename = url.pathname.slice("/assets/".length);
        if (!url.pathname.startsWith("/assets/") || !assets.has(filename)) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, { "Content-Type": contentTypes[filename.split(".").at(-1)] ?? "application/octet-stream" });
        response.end(await readFile(join(dist, "assets", filename)));
      }
    } catch {
      if (!response.headersSent) json(response, { error: "FIXTURE_ERROR" }, 500);
      else response.destroy();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { state, origin: "http://127.0.0.1:" + server.address().port };
}

async function openHistoryManagement(page) {
  const sidebar = page.getByRole("complementary", { name: "对话侧边栏" });
  if (!await sidebar.isVisible()) await page.getByRole("button", { name: "打开侧边栏" }).click();
  await sidebar.getByRole("link", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("tab", { name: "数据管理", exact: true }).click();
  await settings.getByRole("link", { name: "聊天管理", exact: true }).click();
  return page.getByRole("region", { name: "归档与已删除", exact: true });
}

test("Task 11 UI handles desktop and 390px admin and streaming chat with synthetic HTTP responses", { timeout: 120_000 }, async t => {
  const modulePath = process.env.DS_TASK11_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK11_CHROMIUM;
  assert.ok(modulePath && isAbsolute(modulePath), "Set DS_TASK11_PLAYWRIGHT to the absolute playwright-core index.mjs path");
  assert.ok(executablePath && isAbsolute(executablePath), "Set DS_TASK11_CHROMIUM to an installed Chromium executable");
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());

  for (const width of [1280, 390]) await t.test(width + "px", async t => {
    const { origin, state } = await startFixture(t);
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 });
    page.setDefaultTimeout(8000);
    t.after(() => page.close());
    const errors = [];
    const outside = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => { if (!request.url().startsWith(origin + "/")) outside.push(request.url()); });
    const checkWidth = () => page.evaluate(() => ({
      client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
    })).then(dimensions => assert.deepEqual(dimensions, { client: width, scroll: width }));

    await page.goto(origin + "/admin");
    await page.getByRole("button", { name: "查看详情 示例用户" }).click();
    await page.getByRole("textbox", { name: "DS 显示名称" }).fill("已更新的示例用户");
    await page.getByRole("button", { name: "保存资料" }).click();
    await page.getByText("DS 资料已保存。").waitFor();
    await page.getByRole("button", { name: "返回用户列表" }).click();
    await page.getByRole("searchbox", { name: "搜索用户" }).fill("已更新的示例用户");
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    await page.getByRole("button", { name: "查看详情 已更新的示例用户" }).waitFor();
    await page.getByRole("button", { name: "管理员角色" }).click();
    await page.getByRole("button", { name: "授予管理员" }).click();
    await page.getByRole("dialog", { name: "授予管理员权限？" }).getByRole("button", { name: "授予管理员权限" }).click();
    await page.getByText("已授予管理员权限。").waitFor();
    await checkWidth();

    await page.getByRole("button", { name: "模型接入" }).click();
    await page.getByText("尚未连接模型供应商。").waitFor();
    const importer = page.getByRole("region", { name: "导入模型" });
    await importer.getByLabel("API Key", { exact: true }).fill("browser-invalid-key");
    await importer.getByRole("button", { name: "导入模型" }).click();
    const modelAlert = page.getByRole("alert");
    await modelAlert.getByText(/供应商拒绝了 API Key/).waitFor();
    await modelAlert.getByText(/供应商模型列表校验.*PROVIDER_KEY_INVALID.*HTTP 424.*2ee566e4-8a1d-4d59-b08c-853050d9089a/).waitFor();

    await importer.getByLabel("API Key", { exact: true }).fill("browser-html-error");
    await importer.getByRole("button", { name: "导入模型" }).click();
    await modelAlert.getByText(/MODEL_HTTP_ERROR.*HTTP 502.*0011223344556677-HKG/).waitFor();
    assert.doesNotMatch(await modelAlert.innerText(), /Synthetic upstream body/);

    await page.route("**/api/admin/models", route => route.abort(), { times: 1 });
    await importer.getByLabel("API Key", { exact: true }).fill("browser-network-error");
    await importer.getByRole("button", { name: "导入模型" }).click();
    await modelAlert.getByText("MODEL_NETWORK_ERROR", { exact: true }).waitFor();

    await importer.getByLabel("API Key", { exact: true }).fill("browser-synthetic-deepseek-1234");
    await importer.getByRole("button", { name: "导入模型" }).click();
    await page.getByRole("heading", { name: "DeepSeek", exact: true }).waitFor();
    assert.deepEqual(state.lastPolicy, { mode: "admins", percent: 0 });
    assert.equal(await importer.getByLabel("API Key", { exact: true }).inputValue(), "");
    await importer.getByLabel("供应商").selectOption("google");
    await importer.getByLabel("API Key", { exact: true }).fill("browser-synthetic-gemini-1234");
    await importer.getByLabel("开放范围").selectOption("percentage");
    await importer.getByLabel("合格普通用户比例（%）").fill("42");
    await importer.getByRole("button", { name: "导入模型" }).click();
    await page.getByRole("heading", { name: "Google Gemini", exact: true }).waitFor();
    assert.deepEqual(state.lastPolicy, { mode: "percentage", percent: 42 });
    await page.getByRole("button", { name: /Google Gemini 模拟模型/ }).click();
    const editor = page.getByRole("region", { name: "模型详情" });
    await editor.getByLabel("开放范围").selectOption("all");
    await editor.getByLabel("用途分类").selectOption("reasoning");
    await editor.getByLabel("家族", { exact: true }).fill("Gemini 分类测试");
    await editor.getByRole("button", { name: "保存模型" }).click();
    await page.getByText("模型设置已保存，新请求将使用此设置。").waitFor();
    assert.equal(state.connections.google.models[0].mode, "all");
    assert.equal(state.connections.google.models[0].category, "reasoning");
    assert.equal(state.connections.google.models[0].family, "Gemini 分类测试");
    assert.doesNotMatch(await page.locator("body").innerText(), /browser-synthetic-/);
    await checkWidth();

    state.requiresClaim = true;
    await page.getByRole("link", { name: "返回聊天" }).click();
    await page.getByRole("status").getByText(/点击「申请 DS 准入」/).waitFor();
    assert.equal(await page.getByRole("link", { name: "打开账户中心", exact: true }).getAttribute("href"), "/account");
    assert.equal(await page.getByRole("button", { name: "发送消息" }).isDisabled(), true);
    state.requiresClaim = false;
    const model = page.getByRole("button", { name: /^模型，/ });
    const picker = page.getByRole("dialog", { name: "选择模型" });
    assert.equal(await page.getByRole("button", { name: "刷新模型列表" }).count(), 0);
    await page.reload();
    await model.click();
    await chooseDialogModel(picker, "Google Gemini 模拟模型");
    await page.getByRole("button", { name: /^角色，/ }).click();
    await page.getByRole("button", { name: "编程助手", exact: true }).click();
    await page.getByLabel("消息", { exact: true }).fill("浏览器流式发送");
    await page.getByRole("button", { name: "发送消息" }).click();
    await page.getByText("模拟回复首段与尾段").waitFor();
    await page.getByText("思考过程", { exact: true }).click();
    await page.getByText("浏览器测试思考增量").waitFor();
    assert.equal(state.chatInputs[0].modelId, "gemini-fixture");
    assert.equal(state.chatInputs[0].persona, "coding");
    await page.getByLabel("消息", { exact: true }).fill("等待取消");
    await page.getByRole("button", { name: "发送消息" }).click();
    await page.getByText("模拟回复首段", { exact: true }).waitFor();
    await page.getByRole("button", { name: "停止生成" }).click();
    await page.getByText("已停止生成。").waitFor();
    await page.getByLabel("消息", { exact: true }).fill("模拟配额错误");
    await page.getByRole("button", { name: "发送消息" }).click();
    await page.getByRole("alert").getByText(/配额不足/).waitFor();
    assert.equal(state.cancelled, true);
    assert.equal(state.cancelRequest, state.chatInputs[1].requestId);
    await checkWidth();
    await page.reload();
    await model.click();
    await chooseDialogModel(picker, "DeepSeek 模拟模型");
    assert.equal(await page.getByText("浏览器流式发送", { exact: true }).count(), 0);
    state.canAdmin = false;
    await page.goto(origin + "/admin");
    await page.getByRole("alert").getByText("当前账户没有 DS 管理员权限。").waitFor();
    assert.equal(await page.getByRole("button", { name: "模型接入" }).count(), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(outside, []);
  });
});

test("Task 12 browser preserves exact choices, authorized catalog, and recoverable chat state", { timeout: 90_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());

  for (const width of [1280, 390]) await t.test(width + "px", async t => {
    const { origin, state } = await startFixture(t);
    state.catalog = largeCatalog();
    const page = await browser.newPage({
      viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390,
    });
    page.setDefaultTimeout(8000);
    t.after(() => page.close());
    const trigger = page.getByRole("button", { name: /^模型，/ });
    const picker = page.getByRole("dialog", { name: "选择模型" });
    const search = picker.getByRole("searchbox", { name: "搜索全部可见模型" });
    const draft = page.getByRole("textbox", { name: "消息", exact: true });
    const thinking = picker.getByRole("slider", { name: "思考档位", exact: true });
    const send = page.getByRole("button", { name: "发送消息" });
    const choose = async name => {
      await trigger.click();
      await chooseDialogModel(picker, name);
    };

    await page.goto(origin);
    await page.waitForFunction(() => document.querySelector(".model-picker-trigger:enabled"));
    await draft.fill("模型搜索时保留的草稿");
    await trigger.click();
    await picker.getByRole("button", { name: /DeepSeek 模拟模型/ }).waitFor();
    assert.equal(await search.count(), 0);
    assert.equal(await picker.locator("button.model-picker-row:visible").count(), 1);
    await picker.getByRole("button", { name: "查看全部模型", exact: true }).click();
    const provider = picker.getByRole("button", { name: /Google Gemini.*38 个/u });
    assert.equal(await provider.getAttribute("aria-expanded"), "false");
    await provider.click();
    assert.equal(await provider.getAttribute("aria-expanded"), "true");
    const panel = picker.locator(".model-picker-results");
    await panel.evaluate(element => Promise.allSettled(element.getAnimations({ subtree: true }).map(animation => animation.finished)));
    assert.equal(await panel.evaluate(element => element.scrollHeight > element.clientHeight), true);
    await provider.press("Enter");
    assert.equal(await provider.getAttribute("aria-expanded"), "false");
    await search.fill("models/gemini-version-35");
    assert.equal(await search.evaluate(element => element.form === null && element.closest("form") === null), true);
    await search.dispatchEvent("compositionstart", { data: "模" });
    const compositionAllowed = await search.evaluate(element => element.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", isComposing: true, bubbles: true, cancelable: true,
    })));
    assert.equal(compositionAllowed, true);
    await search.dispatchEvent("compositionend", { data: "型号" });
    await search.press("Enter");
    assert.equal(await picker.isVisible(), true);
    assert.equal(await search.evaluate(element => element === document.activeElement), true);
    assert.equal(await search.inputValue(), "models/gemini-version-35");
    assert.equal(await draft.inputValue(), "模型搜索时保留的草稿");
    assert.equal(await page.getByRole("article", { name: "你的消息" }).count(), 0);
    assert.equal(state.chatInputs.length, 0);
    await search.press("ArrowDown");
    assert.match(await page.locator(":focus").innerText(), /Latest/);
    await page.keyboard.press("Enter");
    await picker.waitFor({ state: "hidden" });
    assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
    assert.match(await trigger.innerText(), /Gemini 测试版 35/);
    await trigger.click();
    await picker.getByRole("button", { name: "查看全部模型", exact: true }).click();
    await search.fill("未授权内部型号");
    await picker.getByText(/没有匹配的模型/u).waitFor();
    await search.fill("transcribe-fixture");
    assert.equal(await picker.getByRole("button", { name: /Gemini 转录/ }).isDisabled(), true);
    await picker.getByText("当前聊天暂未适配").waitFor();
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });

    await choose("Google Gemini 模拟模型");
    await trigger.click();
    assert.equal(await picker.getByRole("button", { name: "关闭", exact: true }).count(), 0);
    await picker.getByRole("button", { name: "最低", exact: true }).click();
    await page.keyboard.press("Escape");
    await choose("DeepSeek 模拟模型");
    await trigger.click();
    assert.equal(await thinking.getAttribute("aria-valuetext"), "高");
    assert.equal(await picker.getByRole("button", { name: "关闭", exact: true }).count(), 1);
    await thinking.press("ArrowLeft");
    assert.equal(await thinking.getAttribute("aria-valuetext"), "低");
    await page.keyboard.press("Escape");

    await draft.fill("模拟断流");
    if (width === 1280) {
      await draft.press("Shift+Enter");
      assert.equal(state.chatInputs.length, 0);
      await draft.press("Enter");
    } else {
      await send.click();
    }
    await page.getByRole("alert").getByText(/回复传输中断/).waitFor();
    await page.getByText("模拟回复首段", { exact: true }).waitFor();
    assert.equal(state.chatInputs.length, 1);
    assert.equal(state.chatInputs[0].modelId, "deepseek-fixture");
    assert.deepEqual(state.chatInputs[0].thinking, { choice: "low", version: "fixture-capability-v1" });
    await page.getByRole("button", { name: "重新生成" }).click();
    await page.getByText("模拟回复首段与尾段", { exact: true }).waitFor();
    await page.getByText("已完成", { exact: true }).waitFor();
    assert.notEqual(state.chatInputs[1].requestId, state.chatInputs[0].requestId);
    assert.equal(state.chatInputs[1].retryOf, state.chatInputs[0].requestId);
    await page.getByText("此前的回复尝试（1）").click();
    await page.getByText("模拟回复首段", { exact: true }).waitFor();

    await page.getByRole("button", { name: "编辑我的消息" }).click();
    await page.getByRole("textbox", { name: "编辑消息" }).fill("从编辑开始的新路线");
    await page.getByRole("button", { name: "发送到新分支" }).click();
    await page.getByText("已完成", { exact: true }).waitFor();
    assert.deepEqual(state.chatInputs[2].turns, [{ role: "user", content: "从编辑开始的新路线" }]);
    const branches = page.getByLabel("对话分支", { exact: true });
    await branches.selectOption({ label: "原对话" });
    await page.getByText("模拟断流", { exact: true }).waitFor();
    assert.equal(await page.getByText("从编辑开始的新路线", { exact: true }).count(), 0);
    await branches.selectOption({ label: "分支 1" });
    await draft.fill("仅在新分支继续");
    await send.click();
    await page.getByText("已完成", { exact: true }).nth(1).waitFor();
    assert.deepEqual(state.chatInputs[3].turns.filter(turn => turn.role === "user").map(turn => turn.content),
      ["从编辑开始的新路线", "仅在新分支继续"]);

    const longPrompt = "测试截断：" + "中".repeat(4001);
    await draft.fill(longPrompt);
    assert.equal(await send.isEnabled(), true);
    await send.click();
    await page.getByText("回复未能完整显示。", { exact: true }).waitFor();
    assert.equal(state.chatInputs[4].turns.at(-1).content, longPrompt);
    assert.equal(state.chatInputs[4].turns.length, 5);
    await draft.fill("网络恢复后可继续");
    await page.route("**/api/chat", route => route.abort(), { times: 1 });
    await send.click();
    await page.getByRole("alert").getByText(/连接失败/).waitFor();
    await page.getByText("网络恢复后可继续", { exact: true }).waitFor();
    assert.equal(state.chatInputs.length, 5);

    state.catalog = state.catalog.filter(item => item.id !== "deepseek-fixture");
    assert.equal(await page.getByRole("button", { name: "刷新模型列表" }).count(), 0);
    await page.route("**/api/chat", route => route.fulfill({ status: 409, json: { error: "MODEL_UNAVAILABLE" } }), { times: 1 });
    await draft.fill("校验失效模型自动更新");
    const refresh = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat/models");
    await send.click();
    await refresh;
    await page.getByRole("status").getByText(/此模型已不可用或未向你的账户开放/).waitFor();
    assert.match(await trigger.innerText(), /DeepSeek 模拟模型/);
    await draft.fill("保留的输入");
    assert.equal(await send.isDisabled(), true);

    state.session = { status: "anonymous" };
    state.catalog = [];
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByRole("link", { name: "登录后使用聊天" }).waitFor();
    assert.equal(await page.getByText("网络恢复后可继续", { exact: true }).count(), 0);
    assert.equal(await draft.inputValue(), "");
    const dimensions = await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
    assert.deepEqual(dimensions, [width, width]);
  });
});


test("Task 38 keeps the quick model panel with 2, 5, or 6 catalog entries", { timeout: 45_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());

  for (const [count, width] of [[2, 320], [5, 390], [6, 1280]]) {
    const { origin, state } = await startFixture(t);
    state.catalog = Array.from({ length: count }, (_, index) =>
      model("picker-threshold-" + index, "阈值模型 " + (index + 1), count === 5 && index === 1 ? "google" : "deepseek", {
        category: "reasoning",
        sortOrder: index,
        recommended: index < 2,
        availability: count === 6 && index === 2 ? "provider_unavailable" : "ready",
      }));
    const page = await browser.newPage({
      viewport: { width, height: 800 }, isMobile: width < 600, hasTouch: width < 600,
      colorScheme: width === 390 ? "dark" : "light",
    });
    t.after(() => page.close());
    await page.goto(origin);
    const trigger = page.getByRole("button", { name: /^模型，/u });
    const panel = page.getByRole("dialog", { name: "选择模型" });
    const thinking = panel.getByRole("slider", { name: "思考档位", exact: true });
    assert.equal(await page.getByRole("button", { name: "刷新模型列表" }).count(), 0);
    await trigger.click();
    assert.equal(await panel.getAttribute("data-model-layout"), "compact");
    assert.equal(await thinking.isVisible(), true);
    const rect = await panel.boundingBox();
    assert.ok(rect.x >= 0 && rect.x + rect.width <= width + 1);
    assert.ok(rect.y >= 0 && rect.y + rect.height <= 801);
    const search = panel.getByRole("searchbox", { name: "搜索全部可见模型" });
    assert.equal(await search.count(), 0);
    assert.equal(await panel.locator("[data-model-row][aria-current=true]").evaluate(node => node === document.activeElement), true);
    await panel.getByRole("button", { name: "查看全部模型", exact: true }).click();
    assert.equal(await panel.getAttribute("data-model-layout"), "catalog");
    if (count === 5) {
      assert.equal(await panel.getByRole("button", { name: /DeepSeek.*4 个/u }).count(), 1);
      assert.equal(await panel.getByRole("button", { name: /Google Gemini.*1 个/u }).count(), 1);
    }
    if (count === 6) {
      await search.fill("picker-threshold-2");
      assert.equal(await panel.getByRole("button", { name: /阈值模型 3.*供应商暂不可用/u }).isDisabled(), true);
      await search.clear();
    }
    await panel.evaluate(element => Promise.allSettled(element.getAnimations({ subtree: true }).map(animation => animation.finished)));
    const searchBefore = await search.boundingBox();
    await search.fill("picker-threshold-" + (count - 1));
    const searchAfter = await search.boundingBox();
    assert.equal(searchAfter.y, searchBefore.y);
    assert.equal(searchAfter.width, searchBefore.width);
    assert.equal(await panel.locator("button.model-picker-row:visible").count(), 1);
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    assert.doesNotMatch(await panel.locator(".model-picker-results").innerText(), /picker-threshold-/u);
    await panel.getByRole("button", { name: new RegExp("阈值模型 " + count, "u") }).click();
    await panel.waitFor({ state: "hidden" });
    assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
    assert.match(await trigger.innerText(), new RegExp("阈值模型 " + count, "u"));
    await trigger.click();
    await panel.getByRole("button", { name: "低", exact: true }).click();
    assert.equal(await thinking.getAttribute("aria-valuetext"), "低");
    await page.keyboard.press("Escape");
    assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
    await page.getByRole("textbox", { name: "消息", exact: true }).fill("校验合并模型入口");
    await page.getByRole("button", { name: "发送消息" }).click();
    await page.getByText("模拟回复首段与尾段", { exact: true }).waitFor();
    assert.equal(state.chatInputs[0].modelId, "picker-threshold-" + (count - 1));
    assert.deepEqual(state.chatInputs[0].thinking, { choice: "low", version: "fixture-capability-v1" });
  }
});

test("Task 12 open model picker follows the viewport and composer without losing search", { timeout: 45_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.catalog = largeCatalog();
  const page = await browser.newPage({ viewport: { width: 1280, height: 844 } });
  page.setDefaultTimeout(8000);
  const trigger = page.getByRole("button", { name: /^模型，/ });
  const picker = page.getByRole("dialog", { name: "选择模型" });
  const search = picker.getByRole("searchbox", { name: "搜索全部可见模型" });
  const query = "gemini";

  function verifyFit(sheet, aligned) {
    return page.waitForFunction(({ sheet, aligned, query }) => {
      const panel = document.querySelector("dialog.model-picker");
      const source = document.querySelector(".model-picker-trigger");
      if (!panel?.open || panel.hasAttribute("data-sheet") !== sheet || !source) return false;
      const search = panel.querySelector("input[type=search]");
      if (search !== document.activeElement || search.value !== query) return false;
      const view = window.visualViewport;
      const rect = panel.getBoundingClientRect();
      const left = view.offsetLeft;
      const top = view.offsetTop;
      const right = left + view.width;
      const bottom = top + view.height;
      if (rect.left < left - 1 || rect.right > right + 1 || rect.top < top - 1 || rect.bottom > bottom + 1) return false;
      if (sheet) return Math.abs(rect.left - left) < 1 && Math.abs(rect.right - right) < 1 && Math.abs(rect.bottom - bottom) < 1;
      if (!aligned) return true;
      const anchor = source.getBoundingClientRect();
      const expectedLeft = Math.min(Math.max(anchor.left, left + 12), right - rect.width - 12);
      return Math.abs(rect.left - expectedLeft) < 1 && Math.abs(rect.bottom - (anchor.top - 8)) < 1;
    }, { sheet, aligned, query });
  }

  await page.goto(origin);
  await page.getByRole("button", { name: "展开侧边栏" }).click();
  await trigger.click();
  await picker.getByRole("button", { name: "查看全部模型", exact: true }).click();
  await search.fill(query);
  for (const width of [1280, 700, 390, 700, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await verifyFit(width === 390, width !== 390);
  }

  const originalAnchor = await trigger.boundingBox();
  await page.locator('.sidebar button[aria-label="收起侧边栏"]').evaluate(button => button.click());
  await page.waitForFunction(x => Math.abs(document.querySelector(".model-picker-trigger").getBoundingClientRect().left - x) > 5,
    originalAnchor.x);
  await verifyFit(false, true);

  const scrollStyle = await page.addStyleTag({
    content: "html{overflow-y:scroll!important}body{overflow:visible!important}body::after{content:'';display:block;height:180px}",
  });
  await page.evaluate(() => window.scrollTo(0, 80));
  await page.waitForFunction(() => window.scrollY === 80);
  await verifyFit(false, true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await scrollStyle.evaluate(element => element.remove());
  await verifyFit(false, true);

  const devtools = await page.context().newCDPSession(page);
  for (const { scale, sheet } of [{ scale: 1.8, sheet: false }, { scale: 2.5, sheet: true }, { scale: 1, sheet: false }]) {
    await devtools.send("Emulation.setPageScaleFactor", { pageScaleFactor: scale });
    await page.waitForFunction(scale => Math.abs(window.visualViewport.scale - scale) < 0.01, scale);
    await verifyFit(sheet, scale === 1);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await verifyFit(true, false);
  await page.evaluate(() => {
    // A headless browser has no onscreen keyboard. Exercise the reduced,
    // offset visual viewport without changing its layout viewport.
    Object.defineProperties(window.visualViewport, {
      height: { configurable: true, value: 244 },
      offsetTop: { configurable: true, value: 48 },
    });
    window.visualViewport.dispatchEvent(new Event("resize"));
  });
  await verifyFit(true, false);
  await page.evaluate(() => {
    Reflect.deleteProperty(window.visualViewport, "height");
    Reflect.deleteProperty(window.visualViewport, "offsetTop");
    window.visualViewport.dispatchEvent(new Event("resize"));
  });

  await page.setViewportSize({ width: 390, height: 240 });
  await verifyFit(true, false);
  const form = picker.locator(".model-picker-results");
  assert.equal(await form.evaluate(element => element.scrollHeight > element.clientHeight), true);
  await form.evaluate(element => { element.scrollTop = 50; });
  assert.ok(await form.evaluate(element => element.scrollTop) > 0);
  await search.press("Escape");
  await picker.waitFor({ state: "hidden" });
  assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
  assert.equal(state.chatInputs.length, 0);
});

test("Task 38 checks model motion, quick reversal, touch and reduced motion", { timeout: 90_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.catalog = largeCatalog();
  const evidence = process.env.DS_TASK38_UI_EVIDENCE;
  if (evidence) await mkdir(evidence, { recursive: true });

  for (const scenario of [
    { name: "desktop", width: 1440, reducedMotion: "no-preference", cpu: 1, touch: false },
    { name: "touch-slow", width: 390, reducedMotion: "no-preference", cpu: 4, touch: true },
    { name: "reduced", width: 390, reducedMotion: "reduce", cpu: 1, touch: true },
  ]) await t.test(scenario.name, async () => {
    const page = await browser.newPage({
      viewport: { width: scenario.width, height: 844 }, reducedMotion: scenario.reducedMotion,
      isMobile: scenario.touch, hasTouch: scenario.touch, colorScheme: scenario.touch ? "dark" : "light",
      recordVideo: evidence ? { dir: evidence, size: { width: scenario.width, height: 844 } } : undefined,
    });
    try {
      const cdp = await page.context().newCDPSession(page);
      if (scenario.cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: scenario.cpu });
      if (evidence) await page.context().tracing.start({ screenshots: true, snapshots: true });
      await page.goto(origin);
      const trigger = page.getByRole("button", { name: /^模型，/ });
      const panel = page.getByRole("dialog", { name: "选择模型" });
      const expand = panel.getByRole("button", { name: "查看全部模型" });
      const back = panel.getByRole("button", { name: "返回快捷模型" });
      const search = panel.getByRole("searchbox");
      const slider = panel.getByRole("slider", { name: "思考档位", exact: true });
      const chooseLow = panel.getByRole("button", { name: "低", exact: true });
      await trigger.click();
      if (evidence) {
        await panel.evaluate(async dialog => {
          await new Promise(requestAnimationFrame);
          await Promise.allSettled(dialog.getAnimations({ subtree: true }).map(animation => animation.finished));
        });
        await page.screenshot({ path: join(evidence, scenario.name + "-quick.png") });
      }
      const frames = await panel.evaluate(async (dialog, reduced) => {
        const geometry = () => {
          const rect = dialog.getBoundingClientRect();
          return { time: performance.now(), width: rect.width, height: rect.height, left: rect.left, top: rect.top,
            transform: getComputedStyle(dialog).transform, animations: dialog.getAnimations().length };
        };
        const frames = [geometry()];
        dialog.querySelector(".model-picker-expand").click();
        for (let frame = 0; frame < (reduced ? 3 : 27); frame++) {
          await new Promise(requestAnimationFrame);
          frames.push(geometry());
        }
        return frames;
      }, scenario.reducedMotion === "reduce");
      await panel.evaluate(dialog => Promise.allSettled(dialog.getAnimations({ subtree: true }).map(animation => animation.finished)));
      const settled = await panel.boundingBox();
      if (evidence) await writeFile(join(evidence, scenario.name + "-frame-timings.json"),
        JSON.stringify({ browser: browser.version(), scenario, frames }, null, 2));
      assert.equal(await panel.getAttribute("data-model-layout"), "catalog");
      assert.ok(settled.width > frames[0].width);
      if (scenario.reducedMotion === "reduce") {
        assert.equal(await panel.evaluate(dialog => dialog.getAnimations().length), 0);
      } else {
        assert.ok(frames.slice(1).some(frame => frame.width > frames[0].width + 2 && frame.width < settled.width - 2));
      }
      if (evidence) await page.screenshot({ path: join(evidence, scenario.name + "-catalog.png") });
      await search.fill("gemini-version-35");
      await panel.getByRole("button", { name: /Gemini 测试版 35/u }).waitFor();
      await back.click();
      await expand.evaluate(button => button.click());
      await back.evaluate(button => button.click());
      assert.equal(await panel.getAttribute("data-model-layout"), "compact");
      assert.equal(await expand.evaluate(button => button === document.activeElement), true);
      await chooseLow.click();
      if (scenario.touch) {
        await slider.evaluate(element => Promise.allSettled(element.closest("dialog").getAnimations().map(animation => animation.finished)));
        // CDP touch events use raw coordinates and skip Playwright's hit-test and stability checks.
        await slider.click({ trial: true });
        const { start, middle, end, beyond, y } = await slider.evaluate(element => {
          const track = element.getBoundingClientRect();
          return {
            start: track.left + 10,
            middle: track.left + track.width * .44,
            end: track.right - 10,
            beyond: Math.min(element.closest("dialog").getBoundingClientRect().right + 4, window.innerWidth - 1),
            y: track.top + track.height / 2,
          };
        });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: start, y }] });
        for (const x of [middle, end, beyond]) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await slider.press("End");
      }
      assert.equal(await slider.getAttribute("aria-valuetext"), "最高");
      assert.equal(await panel.locator("[data-dragging]").count(), 0);
      await expand.evaluate(button => button.click());
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "hidden" });
      assert.equal(await trigger.evaluate(button => button === document.activeElement), true);
      await trigger.click();
      if (scenario.touch) await page.touchscreen.tap(1, 1);
      else await page.mouse.click(1, 1);
      await panel.waitFor({ state: "hidden" });
      for (const width of scenario.touch ? [320, 360, 390, 412] : [768, 1024, 1280, 1440, 1920, 2560]) {
        await page.setViewportSize({ width, height: 844 });
        await trigger.click();
        const box = await panel.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width + 1);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "hidden" });
      }
      assert.equal(state.chatInputs.length, 0);
      if (evidence) {
        await page.context().tracing.stop({ path: join(evidence, scenario.name + "-trace.zip") });

      }
    } finally {
      const video = page.video();
      await page.close();
      if (evidence && video) await video.saveAs(join(evidence, scenario.name + ".webm"));
    }
  });
});

test("Task 12 chat handles IME, scroll following and session changes", { timeout: 60_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());

  for (const width of [1280, 390]) await t.test(width + "px", async t => {
    const { origin, state } = await startFixture(t);
    state.catalog = largeCatalog();
    const context = await browser.newContext({
      viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390,
    });
    t.after(() => context.close());
    const page = await context.newPage();
    await page.addInitScript(() => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = (url, init) => {
        if (url !== "/api/chat" || !init?.body) return originalFetch(url, init);
        const input = JSON.parse(init.body);
        if (input.turns.at(-1).content !== "检查流式滚动") return originalFetch(url, init);
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            const send = (event) => controller.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\n\n"));
            send({ type: "meta", modelId: input.modelId, requestId: input.requestId,
              externalId: input.modelId, thinking: input.thinking });
            const longAnswer = Array.from({ length: 60 }, (_, index) =>
              "流式段落 " + (index + 1) + " " + "较长行文".repeat(20)).join("\n\n");
            const codeFence = String.fromCharCode(96).repeat(3);
            send({ type: "delta", channel: "answer", text: longAnswer + "\n\n" + codeFence + "text\n"
              + "x".repeat(600) + "\n" + codeFence + "\n\n" });
            window.advanceScrollFixture = () => send({ type: "delta", channel: "answer", text: "后续流式段落" });
            init.signal.addEventListener("abort", () => {
              window.scrollFixtureAborted = true;
              controller.error(init.signal.reason);
            }, { once: true });
          },
        });
        return Promise.resolve(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
      };
    });

    await page.goto(origin);
    const draft = page.getByRole("textbox", { name: "消息", exact: true });
    const send = page.getByRole("button", { name: "发送消息" });
    const transcript = page.getByRole("region", { name: "消息记录" });
    await draft.fill("中文输入中");
    await draft.dispatchEvent("compositionstart", { data: "中" });
    await draft.evaluate(element => element.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", isComposing: true, bubbles: true, cancelable: true,
    })));
    assert.equal(state.chatInputs.length, 0);
    await draft.dispatchEvent("compositionend", { data: "中文" });
    await draft.fill("中文已上屏");
    if (width === 1280) await draft.press("Enter");
    else await send.click();
    await page.getByText("已完成", { exact: true }).waitFor();
    assert.equal(state.chatInputs[0].turns.at(-1).content, "中文已上屏");

    await draft.fill("限制边界" + "中".repeat(3898));
    await send.click();
    await page.getByText("已完成", { exact: true }).nth(1).waitFor();
    const followUp = "上下文问题" + "文".repeat(40);
    await draft.fill(followUp);
    await send.click();
    await page.getByText("已完成", { exact: true }).nth(2).waitFor();
    assert.deepEqual(state.chatInputs[2].turns.filter(turn => turn.role === "user").map(turn => turn.content),
      ["中文已上屏", "限制边界" + "中".repeat(3898), followUp]);
    assert.equal(state.chatInputs[2].turns.length, 5);

    await draft.fill("检查流式滚动");
    await send.click();
    await transcript.getByRole("button", { name: "复制 text 代码" }).waitFor();
    const overflow = await transcript.evaluate(element => ({
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      bottomGap: element.scrollHeight - element.clientHeight - element.scrollTop,
    }));
    assert.ok(overflow.scrollHeight > overflow.clientHeight);
    assert.ok(overflow.bottomGap < 5);

    await transcript.evaluate(element => { element.scrollTop = 0; });
    const latest = page.getByRole("button", { name: "返回最新消息" });
    await latest.waitFor();
    await page.evaluate(() => window.advanceScrollFixture());
    await transcript.getByText("后续流式段落", { exact: true }).waitFor();
    assert.ok(await transcript.evaluate(element => element.scrollTop) < 5);
    await latest.click();
    assert.equal(await transcript.evaluate(element => document.activeElement === element), true);
    assert.ok(await transcript.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop) < 5);
    assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]),
      [width, width]);

    await draft.fill("旧会话未发送的内容");
    const other = await context.newPage();
    await other.goto(origin);
    state.session = { status: "signed_out" };
    await other.evaluate(() => {
      const channel = new BroadcastChannel("ds-session-changed");
      channel.postMessage("changed");
      channel.close();
    });
    await page.getByRole("link", { name: "重新登录" }).waitFor();
    await page.waitForFunction(() => window.scrollFixtureAborted === true);
    assert.equal(await draft.inputValue(), "");
    assert.equal(await transcript.getByText("中文已上屏", { exact: true }).count(), 0);

    state.session = { ...session, userId: "new-fixture-member", accountContext: "new-fixture-account-context" };
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await draft.fill("切换会话前草稿");
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await page.getByRole("button", { name: /^模型，/ }).waitFor();
    assert.equal(await draft.inputValue(), "");
  });
});

test("Task 13 history UI keeps authenticated history, pages and generation receipts across layouts", { timeout: 90_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.catalog = largeCatalog();
  const page = await browser.newPage({ viewport: { width: 1280, height: 844 } });
  page.setDefaultTimeout(8000);
  t.after(() => page.close());
  const time = "2026-11-22T12:00:00.000Z";
  const entry = {
    id: "00000000-0000-4000-8000-000000000013", title: "中文历史标题".repeat(10), roleKey: "general", revision: 1,
    activeBranchId: "root", pinned: false, archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time,
  };
  const savedAnswer = {
    id: "history-attempt", model: { ...state.catalog[0], name: "保存时的模型名称" }, persona: "general",
    thinkingSelection: { choice: "low", version: "original-capability" }, state: "interrupted",
    answer: "已保存的部分正文", thinking: "历史公开思考内容", errorCode: "PROVIDER_STREAM_INTERRUPTED",
    retryOf: null, createdAt: time, updatedAt: time, upstreamAcceptedAt: time, contextOmitted: 1,
  };
  const oldMessage = { id: "old-chinese-message", role: "user", content: "可搜索的中文消息", createdAt: time, attempts: [savedAnswer] };
  const newerMessage = {
    id: "newer-chinese-message", role: "user", content: "一段较长的消息", createdAt: time,
    attempts: [{ ...savedAnswer, id: "newer-attempt", state: "done", answer: "长代码\n\n" + String.fromCharCode(96).repeat(3)
      + "text\n" + "x".repeat(900) + "\n" + String.fromCharCode(96).repeat(3) }],
  };
  const expired = { ...entry, id: "expired-history", title: "早已超过恢复期的对话", deletedAt: "2000-01-01T00:00:00.000Z" };
  const placeholders = Array.from({ length: 46 }, (_, index) =>
    ({ ...entry, id: "test-" + index, title: "其他对话 " + index }));
  const branches = [{ id: "root", parentBranchId: null, forkMessageId: null, createdAt: time },
    { id: "alternate", parentBranchId: "root", forkMessageId: newerMessage.id, createdAt: time }];
  const observedChat = [];
  const latest = [newerMessage];

  await page.route("**/api/history**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    assert.equal(request.headers()["x-ds-account-context"], session.accountContext);
    if (url.pathname === "/api/history") {
      const q = url.searchParams.get("q");
      const more = url.searchParams.has("cursor");
      const view = url.searchParams.get("view");
      const rows = view === "deleted" ? [expired, ...(entry.deletedAt ? [entry] : [])] :
        view === "recent" && !entry.deletedAt ? (q ? [{ ...entry, messageId: oldMessage.id, branchId: "root", excerpt: oldMessage.content }]
          : more ? placeholders : [entry, ...placeholders.slice(0, 20)]) : [];
      return route.fulfill({ json: { items: rows, nextCursor: !q && !more && view === "recent" ? "fixture-next" : null, recoveryDays: 30 } });
    }
    if (url.pathname.endsWith("/export")) {
      const bucket = url.searchParams.get("bucket");
      if (!bucket) return route.fulfill({ status: 413, json: { error: "HISTORY_EXPORT_USE_PAGES" } });
      const cursor = url.searchParams.get("cursor");
      const items = bucket === "messages" ? [cursor ? newerMessage : oldMessage] : [];
      return route.fulfill({ json: {
        schema_version: 1, conversation: entry, bucket, items, nextCursor: bucket === "messages" && !cursor ? "export-next" : null,
      } });
    }
    const branchId = url.searchParams.get("branchId") ?? entry.activeBranchId;
    if (request.method() === "PATCH") {
      const data = request.postDataJSON();
      assert.equal(data.revision, entry.revision);
      entry.revision++;
      if (data.action === "selectBranch") entry.activeBranchId = data.branchId;
      if (data.action === "pin" || data.action === "unpin") entry.pinned = data.action === "pin";
      if (data.action === "delete") entry.deletedAt = new Date().toISOString();
      if (data.action === "restore") entry.deletedAt = null;
      return route.fulfill({ json: { conversation: entry } });
    }
    const older = url.searchParams.has("cursor") || url.searchParams.has("around");
    return route.fulfill({ json: {
      branches, branchId, conversation: entry,
      messages: older ? [oldMessage] : latest,
      nextCursor: older ? null : "older-page",
      newerCursor: url.searchParams.has("around") ? "newer-page" : null,
    } });
  });

  await page.route("**/api/chat", async route => {
    const input = route.request().postDataJSON();
    observedChat.push(input);
    const message = { id: input.requestId, role: "user", content: input.history.prompt, createdAt: time, attempts: [] };
    latest.push(message);
    entry.revision++;
    const history = { conversationId: entry.id, branchId: entry.activeBranchId, messageId: message.id, revision: entry.revision, contextOmitted: 0 };
    message.attempts = [{ ...savedAnswer, id: input.requestId, state: "done", answer: "服务端确认的持久回复", contextOmitted: 0 }];
    await route.fulfill({ contentType: "text/event-stream", body: [
      { type: "meta", requestId: input.requestId, modelId: input.modelId, externalId: state.catalog[0].externalId, thinking: input.thinking, history },
      { type: "delta", channel: "answer", text: message.attempts[0].answer },
      { type: "done", reason: "stop" },
    ].map(event => "data: " + JSON.stringify(event) + "\n\n").join("") });
  });

  await page.goto(origin);
  const sidebar = page.getByRole("complementary", { name: "对话侧边栏" });
  await page.getByRole("button", { name: "展开侧边栏" }).click();
  const originalTitle = sidebar.getByRole("button", { name: entry.title, exact: true });
  await originalTitle.click();
  await page.getByRole("button", { name: "加载更早消息" }).click();
  await page.getByText("已保存的部分正文", { exact: true }).waitFor();
  const savedReply = page.getByRole("article", { name: "保存时的模型名称 的回复", exact: true }).first();
  assert.equal(await savedReply.getByText("保存时的模型名称", { exact: true }).filter({ visible: true }).count(), 0);
  await savedReply.getByText("回复详情", { exact: true }).click();
  await savedReply.getByText("保存时的模型名称", { exact: true }).waitFor();
  await page.getByRole("button", { name: "复制 text 代码" }).waitFor();
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("在服务器历史上继续");
  await page.getByRole("button", { name: "发送消息" }).click();
  await page.getByText("服务端确认的持久回复", { exact: true }).waitFor();
  await page.getByRole("button", { name: "发送消息" }).waitFor();
  assert.equal(observedChat.length, 1);
  assert.equal(observedChat[0].history.prompt, "在服务器历史上继续");
  assert.equal(observedChat[0].history.conversationId, entry.id);
  assert.equal(Object.hasOwn(observedChat[0], "turns"), false);

  await page.reload();
  await page.getByText("服务端确认的持久回复", { exact: true }).waitFor();
  assert.equal(observedChat.length, 1);
  for (const width of [1280, 700, 390]) {
    await page.setViewportSize({ width, height: 844 });
    if (width < 768) await page.getByRole("button", { name: "打开侧边栏" }).click();
    const search = sidebar.getByRole("searchbox", { name: "搜索会话与消息" });
    await search.fill(oldMessage.content);
    const result = sidebar.getByRole("button", { name: new RegExp(oldMessage.content) });
    await result.waitFor();
    await result.focus();
    await result.press("Enter");
    await page.locator("[data-chat-message='old-chinese-message'][data-highlighted]").waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("data-chat-message")), oldMessage.id);
    assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [width, width]);
    await page.getByRole("button", { name: "加载更新消息" }).click();
    await page.getByRole("button", { name: "复制 text 代码" }).waitFor();
  }
  await page.setViewportSize({ width: 1280, height: 844 });
  await sidebar.getByRole("searchbox").fill("");
  await page.evaluate((id) => { window.location.hash = "chat=" + id; }, entry.id);
  await page.getByText("服务端确认的持久回复", { exact: true }).waitFor();
  assert.equal(await page.locator("[data-highlighted]").count(), 0);
  const more = sidebar.getByLabel(entry.title + "的对话操作");
  const beforeOpening = await more.evaluate(element => element.closest(".history-row").offsetHeight);
  await more.press("ArrowDown");
  assert.equal(await more.evaluate(element => element.closest(".history-row").offsetHeight), beforeOpening);
  const options = more.locator("..").locator(".history-options");
  assert.equal(await options.evaluate(element => getComputedStyle(element).gridTemplateColumns.split(" ").length), 1);
  await page.keyboard.press("End");
  assert.equal(await page.locator(":focus").innerText(), "导出 Markdown");
  await page.keyboard.press("Escape");
  assert.equal(await more.getAttribute("aria-expanded"), "false");
  assert.equal(await more.evaluate(element => document.activeElement === element), true);
  await more.click();
  await sidebar.getByRole("button", { name: "导出 Markdown", exact: true }).click();
  await sidebar.getByRole("alert").getByText(/请选择导出 JSON/).waitFor();
  await sidebar.getByLabel(entry.title + "的对话操作").click();
  const downloadReady = page.waitForEvent("download");
  await sidebar.getByRole("button", { name: "导出 JSON", exact: true }).click();
  const download = await downloadReady;
  const stream = await download.createReadStream();
  const parts = [];
  for await (const part of stream) parts.push(part);
  const data = JSON.parse(Buffer.concat(parts).toString("utf8"));
  assert.equal(data.schema_version, 1);
  assert.deepEqual(data.messages.map(({ id }) => id), [oldMessage.id, newerMessage.id]);
  await more.click();
  await sidebar.getByRole("button", { name: "置顶", exact: true }).click();
  await sidebar.getByRole("list", { name: "置顶对话", exact: true }).getByRole("button", { name: entry.title, exact: true }).waitFor();
  await more.click();
  await sidebar.getByRole("button", { name: "取消置顶", exact: true }).click();
  await sidebar.getByRole("list", { name: "最近对话", exact: true }).getByRole("button", { name: entry.title, exact: true }).waitFor();
  await sidebar.getByRole("button", { name: "更多对话" }).click();
  await sidebar.getByText("其他对话 45", { exact: true }).waitFor();
  assert.equal(await sidebar.locator(".sider-list-wrap").evaluate(element => element.scrollHeight > element.clientHeight), true);
  await sidebar.getByLabel(entry.title + "的对话操作").click();
  await sidebar.getByRole("button", { name: "删除", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "删除" });
  await dialog.getByText(/30 天内恢复。到期后对话仍留在这里/).waitFor();
  await dialog.getByRole("button", { name: "删除", exact: true }).click();
  const management = await openHistoryManagement(page);
  await management.getByRole("button", { name: "已删除", exact: true }).click();
  await management.getByText(/到期后无法恢复，对话仍留在此处/).waitFor();
  const expiredMenu = management.getByLabel(expired.title + "的对话操作");
  await expiredMenu.click();
  const expiredActions = expiredMenu.locator("..");
  assert.equal(await expiredActions.getByRole("button", { name: "恢复", exact: true }).count(), 0);
  await expiredActions.getByRole("button", { name: "永久删除", exact: true }).click();
  const purge = page.getByRole("dialog", { name: "永久删除" });
  await purge.getByText(/对话和消息将永久删除，无法恢复/).waitFor();
  await purge.getByRole("button", { name: "取消", exact: true }).click();
  await management.getByLabel(entry.title + "的对话操作").click();
  await management.getByRole("button", { name: "恢复", exact: true }).click();
  await management.getByText("恢复成功。", { exact: true }).waitFor();
  await page.getByRole("link", { name: "返回设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await sidebar.getByRole("link", { name: "DS 对话", exact: true }).click();
  await originalTitle.click();
  assert.equal(entry.deletedAt, null);

  const returnRenewal = Promise.withResolvers();
  await page.route("**/api/auth/session/activity", async route => {
    await returnRenewal.promise;
    await route.fulfill({ json: session });
  }, { times: 1 });
  const activity = page.waitForRequest(request => new URL(request.url()).pathname === "/api/auth/session/activity");
  try {
    await page.getByRole("textbox", { name: "消息", exact: true }).click();
    await activity;
    state.session = { status: "signed_out" };
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    returnRenewal.resolve();
    await page.getByRole("link", { name: "重新登录" }).waitFor();
  } finally {
    returnRenewal.resolve();
  }
  assert.equal(await sidebar.getByText(entry.title, { exact: true }).count(), 0);
  assert.equal(await page.getByText("服务端确认的持久回复", { exact: true }).count(), 0);
});

test("Task 14 browser separates generation admission, reconciliation, and exact-request replay", { timeout: 60_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t, { useProductionCsp: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 844 } });
  page.setDefaultTimeout(6_000);
  const time = "2026-11-22T12:00:00.000Z";
  const conversation = {
    id: "00000000-0000-4000-8000-000000000014", title: "额度和发送状态", roleKey: "general", roleRef: "general",
    revision: 1, activeBranchId: "root", pinned: false, archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time,
  };
  const branches = [{ id: "root", parentBranchId: null, forkMessageId: null, createdAt: time }];
  const messages = [];
  const requests = [];
  const createStarted = Promise.withResolvers();
  const finishCreate = Promise.withResolvers();
  const rejectAdmission = Promise.withResolvers();
  const admitRead = Promise.withResolvers();
  const persistPartial = Promise.withResolvers();
  t.after(() => {
    finishCreate.resolve();
    rejectAdmission.resolve();
    admitRead.resolve();
    persistPartial.resolve();
  });
  const chatModel = model("deepseek-fixture", "DeepSeek 限流验收模型", "deepseek", { recommended: true });
  state.catalog = [chatModel];
  const partialAnswer = "部分回复已保留";
  let holdRead;
  let releaseReadRequested = false;
  let free = false;
  let conversationCreated = false;
  const answerWithLinks = [
    "原请求仅保存一次", "", "[原始页面](https://example.com/ds-original) 和 [参考文章][original]。",
    "", "[拒绝执行](javascript:alert%281%29) [也拒绝](data:text/html,hello)", "",
    "[original]: https://example.com/ds-reference", "", "| 项目 | 数值 |", "| --- | ---: |", "| 审核 | 42 |",
    "", "```txt", "https://example.com/in-code/" + "x".repeat(1200), "```",
    "", "行内 $x^2 + y^2 = z^2$。", "", "$$", "\\int_0^1 x \\;dx = \\frac12", "$$",
    "", "```typescript", "const total: number = 42;", "```",
    "", "```mermaid", "flowchart LR", "A[阶段一] --> B[阶段二]", "```",
  ].join("\n");

  let freeQuestions = 4;
  const freeTimeZone = "Asia/Hong_Kong";
  const freeMonth = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", timeZone: freeTimeZone }).format(new Date());
  await page.route("**/api/chat/models", route => route.fulfill({ json: {
    models: state.catalog, usage: free
      ? { mode: "free", freeModelId: chatModel.id, thinking: "low" } : { mode: "staff" },
    ...(free ? { freeQuota: { month: freeMonth, timeZone: freeTimeZone, questions: freeQuestions, tokens: 1000,
      questionLimit: 5, tokenLimit: 1_000_000 } } : {}),
  } }));
  await page.route("**/api/history**", async route => {
    if (new URL(route.request().url()).pathname === "/api/history") {
      if (route.request().method() === "POST") {
        const input = route.request().postDataJSON();
        createStarted.resolve();
        await finishCreate.promise;
        conversation.id = input.id;
        conversationCreated = true;
        return route.fulfill({ json: { conversation } });
      }
      return route.fulfill({ json: { items: [conversation], nextCursor: null, recoveryDays: 30 } });
    }
    if (holdRead) {
      releaseReadRequested = true;
      await holdRead;
    }
    return route.fulfill({ json: { branches, branchId: "root", conversation, messages, nextCursor: null } });
  });
  await page.route("**/api/chat", async route => {
    const raw = route.request().postData();
    const input = JSON.parse(raw);
    requests.push(raw);
    if (requests.length === 1) {
      await rejectAdmission.promise;
      holdRead = admitRead.promise;
      return route.fulfill({ status: 429, headers: { "Retry-After": "7" }, json: { error: "GENERATION_RATE_LIMIT" } });
    }
    if (requests.length === 3) return route.abort("failed");
    if (free) freeQuestions++;
    const partial = requests.length === 2;
    const answer = partial ? partialAnswer : answerWithLinks;
    const receipt = { conversationId: conversation.id, branchId: "root", messageId: input.requestId,
      revision: ++conversation.revision, contextOmitted: 0 };
    const message = {
      id: input.requestId, content: input.history.prompt, role: "user", createdAt: time, attempts: [{
        id: input.requestId, model: chatModel, persona: "general", thinkingSelection: input.thinking,
        state: partial ? "interrupted" : "done", answer, thinking: "", errorCode: partial ? "PROVIDER_STREAM_INTERRUPTED" : null,
        createdAt: time, updatedAt: time, upstreamAcceptedAt: time, retryOf: null, contextOmitted: 0,
      }],
    };
    if (partial) {
      holdRead = persistPartial.promise.then(() => { messages.push(message); });
    } else {
      messages.push(message);
    }
    return route.fulfill({ contentType: "text/event-stream", body: [
      { type: "meta", requestId: input.requestId, modelId: chatModel.id, externalId: chatModel.externalId, thinking: input.thinking, history: receipt },
      { type: "delta", channel: "answer", text: answer },
      partial ? { type: "error", error: "PROVIDER_STREAM_INTERRUPTED", requestId: input.requestId } : { type: "done", reason: "stop" },
    ].map(event => "data: " + JSON.stringify(event) + "\n\n").join("") });
  });

  const draft = page.getByRole("textbox", { name: "消息", exact: true });
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  const streaming = page.getByText("正在发送…", { exact: true });
  const reading = page.getByText("正在读取对话…", { exact: true });
  await page.goto(origin);
  await draft.fill("限流拒绝后保留输入");
  await send.click();
  await streaming.waitFor({ timeout: 1500 });
  assert.equal(await draft.inputValue(), "");
  await page.getByRole("article", { name: "你的消息", exact: true }).getByText("限流拒绝后保留输入", { exact: true })
    .waitFor({ timeout: 1500 });
  await createStarted.promise;
  assert.equal(conversationCreated, false);
  assert.equal(requests.length, 0);
  finishCreate.resolve();
  rejectAdmission.resolve();
  await page.getByRole("alert").getByText("聊天发送频率过高。请约 7 秒后重试。").waitFor();
  await streaming.waitFor({ state: "hidden" });
  assert.equal(await reading.count(), 0);
  assert.equal(await draft.inputValue(), "");
  await draft.fill("随后新输入");
  await page.getByRole("button", { name: "恢复草稿", exact: true }).click();
  assert.equal(await draft.inputValue(), "限流拒绝后保留输入\n\n随后新输入");
  assert.equal(await page.getByRole("button", { name: "重试同一请求" }).count(), 0);
  assert.equal(requests.length, 1);
  admitRead.resolve();

  await draft.fill("收到部分有效正文后断流");
  await send.click();
  await page.getByText(partialAnswer, { exact: true }).waitFor();
  await page.getByText("正在确认回复是否已保存。", { exact: true }).waitFor();
  assert.equal(await streaming.count(), 0);
  assert.equal(await reading.count(), 0);
  assert.equal(await send.isDisabled(), true);
  assert.equal(releaseReadRequested, true);
  persistPartial.resolve();
  await page.getByText("正在确认回复是否已保存。", { exact: true }).waitFor({ state: "hidden" });
  await page.getByText(partialAnswer, { exact: true }).waitFor();

  await draft.fill("网络断开后重试同一请求");
  await send.click();
  await page.getByRole("button", { name: "重试同一请求" }).click();
  await page.getByText("原请求仅保存一次", { exact: true }).waitFor();
  await page.getByRole("button", { name: "重试同一请求" }).waitFor({ state: "hidden" });
  assert.equal(requests[2], requests[3]);
  assert.equal(messages.filter(item => item.content === "网络断开后重试同一请求").length, 1);
  assert.equal(await draft.inputValue(), "");
  const direct = page.getByRole("link", { name: "原始页面", exact: true });
  assert.equal(await direct.getAttribute("href"), "https://example.com/ds-original");
  assert.equal(await direct.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await page.getByRole("link", { name: "参考文章", exact: true }).getAttribute("href"), "https://example.com/ds-reference");
  assert.equal(await page.getByRole("link", { name: "拒绝执行" }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "也拒绝" }).count(), 0);
  await page.context().route("https://example.com/ds-original", route => route.fulfill({ body: "Original source fixture" }));
  const opened = page.waitForEvent("popup");
  await direct.click();
  const external = await opened;
  await external.waitForLoadState("domcontentloaded");
  assert.equal(external.url(), "https://example.com/ds-original");
  await external.close();
  await page.getByRole("table").getByRole("cell", { name: "42" }).waitFor();
  const code = page.getByRole("region", { name: "消息记录" }).locator(".md-code-block pre").first();
  assert.equal(await code.getByRole("link").count(), 0);
  assert.equal(await code.evaluate(element => element.scrollWidth > element.clientWidth &&
    document.documentElement.scrollWidth === document.documentElement.clientWidth), true);
  await page.locator(".md-math-inline math").waitFor();
  await page.locator(".md-math-block math").waitFor();
  await page.locator(".language-typescript .token.keyword").getByText("const", { exact: true }).waitFor();
  const diagram = page.getByRole("img", { name: "Mermaid 图表", exact: true });
  await diagram.waitFor();
  assert.ok(await diagram.evaluate(async element => { await element.decode(); return element.naturalWidth > 0; }));
  const diagramTabs = page.getByRole("group", { name: "Mermaid 显示方式" });
  await diagramTabs.getByRole("button", { name: "代码", exact: true }).click();
  await page.getByRole("region", { name: "消息记录" }).getByText("flowchart LR", { exact: false }).waitFor();
  await diagramTabs.getByRole("button", { name: "图表", exact: true }).click();
  await diagram.waitFor();

  free = true;
  await page.reload();
  await page.getByText("免费用量说明", { exact: true }).click();
  await page.getByText(/本月已用 4 \/ 5 条消息.*1,000 \/ 1,000,000 Token/u).waitFor();
  const freePickerTrigger = page.getByRole("button", { name: /^模型，/ });
  await freePickerTrigger.click();
  const freePickerDialog = page.getByRole("dialog", { name: "选择模型" });
  await freePickerDialog.getByText("可用免费额度", { exact: true }).first().waitFor();
  await page.keyboard.press("Escape");
  await freePickerDialog.waitFor({ state: "hidden" });
  const committed = page.waitForRequest(request => request.url().endsWith("/api/chat") && request.method() === "POST");
  await draft.fill("本月第五条消息");
  await send.click();
  const input = (await committed).postDataJSON();
  assert.equal(input.modelId, chatModel.id);
  assert.equal(input.thinking.choice, "low");
  await page.getByText("本月免费额度已用完。", { exact: true }).waitFor();
  await draft.fill("本月第六条消息");
  assert.equal(await send.isDisabled(), true);
  assert.equal(requests.length, 5);
});

test("Task 15 browser renders only reported web actions and restores attempt citations", { timeout: 90_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  const flash = model("deepseek-flash", "DeepSeek Flash 模拟", "deepseek", {
    recommended: true, sortOrder: 1, webCapability: {
      status: "supported", protocol: "deepseek-chat-completions", modes: ["search", "read", "search_and_read"],
    },
    fileCapability: { status: "supported", formats: ["txt"], maxBytes: 8192 },
  });
  const other = model("deepseek-other", "仅文本模拟", "deepseek", {
    recommended: true, sortOrder: 2, webCapability: {
      status: "unsupported", protocol: "deepseek-chat-completions", modes: [],
    },
  });
  const gemini = model("gemini-3.1-flash-lite", "Gemini URL Context 模拟", "google", {
    recommended: true, sortOrder: 3, webCapability: {
      status: "supported", protocol: "gemini-stream-generate-content", modes: ["read"],
    },
  });
  state.catalog = [flash, other, gemini];
  const time = "2026-11-22T12:00:00.000Z";
  const conversation = {
    id: "fixture-task15", title: "Task 15 合成会话", roleKey: "general", revision: 1, activeBranchId: "root",
    pinned: false, archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time,
  };
  const branches = [
    { id: "root", parentBranchId: null, forkMessageId: null, createdAt: time },
    { id: "other", parentBranchId: "root", forkMessageId: "no-search", createdAt: time },
    { id: "gemini", parentBranchId: "root", forkMessageId: "gemini-read", createdAt: time },
  ];
  const fence = String.fromCharCode(96).repeat(3);
  const answer = "中。连续中文句子。武汉😊今天下雨。😊🚀🚲。e\u0301。👩‍💻。\n\n" +
    "[Markdown 链接](javascript:alert(1))\n\n" + fence + "text\n不可放标记的代码\n" + fence;
  const sourceUrl = index => "https://task15-source.example.test/" + index;
  function source(text, index, overrides = {}) {
    const at = answer.indexOf(text);
    assert.ok(at >= 0);
    const start = Array.from(answer.slice(0, at)).length;
    return {
      url: sourceUrl(index), title: "模拟来源 " + index, publishedAt: null,
      range: { start, end: start + [...text].length }, ...overrides,
    };
  }
  const title = "<img src=x onerror=alert(1)>";
  const sources = [
    source("中", 1),
    source("连续中文句子。", 2),
    source("武汉😊今天下雨", 3, { title, publishedAt: "2026-11-22" }),
    source("武汉😊今天下雨", 4),
    source("😊🚀🚲", 5),
    source("e\u0301", 6),
    source("👩‍💻", 7),
    source("Markdown 链接", 8, { url: sourceUrl(8) + "/" + "x".repeat(1024) }),
    source("不可放标记的代码", 9),
    source("👩", 10),
    { url: sourceUrl(11), title: "位置异常的安全来源", publishedAt: null, range: { start: 60000, end: 70000 } },
    source("中", 12, { url: "javascript:alert(1)" }),
    source("中", 13, { url: "https://user:password@task15-source.example.test" }),
  ];
  const search = { id: "search-call", tool: "search", action: "search", state: "running", error: null };
  const fetch = { id: "read-call", tool: "read", action: "read_link", state: "failed", error: "FETCH_FAILED" };
  const checking = { ...search, id: "verification-call", purpose: "verification" };
  const evidence = {
    calls: [{ ...search, state: "completed" }, { ...fetch, state: "completed", error: null }, { ...checking, state: "completed" }],
    sources, usage: { search: 2, fetch: 1, imageSearch: null },
    complete: true, anomalies: ["citation_range_invalid", "citation_url_invalid"],
  };
  const noEvidence = {
    calls: [], sources: [], usage: { search: 0, fetch: 0, imageSearch: null }, complete: true, anomalies: [],
  };
  const baseAttempt = {
    id: "fixture-web-attempt", model: flash, persona: "general",
    thinkingSelection: { choice: "default", version: flash.thinkingCapability.version },
    state: "done", answer: "普通模拟回复", thinking: "", errorCode: null, retryOf: null,
    createdAt: time, updatedAt: time, upstreamAcceptedAt: time, contextOmitted: 0,
    webMode: "search", web: noEvidence,
  };
  const messages = {
    root: [],
    other: [{
      id: "no-search", role: "user", content: "允许联网但模型没有搜索", createdAt: time, attemptCursor: null, attempts: [baseAttempt],
    }],
    gemini: [{
      id: "gemini-read", role: "user", content: "读取 Gemini 合成网页", createdAt: time, attemptCursor: null,
      attempts: [{
        ...baseAttempt, id: "gemini-attempt", model: gemini, webMode: "read", answer: "Gemini 合成读取结果。",
        web: {
          calls: [{ ...fetch, id: "gemini-read-call", state: "completed", error: null }],
          sources: [{ url: sourceUrl(14), title: "Gemini 网页", publishedAt: null, range: null }],
          usage: { search: null, fetch: 1, imageSearch: null, toolInputTokens: 22 },
          complete: true, anomalies: [], billing: { category: "gemini_url_context", status: "included_in_tokens" },
        },
      }],
    }],
  };
  let startTool;
  let completeTool;
  let startVerification;
  let finishAnswer;
  const inputs = [];
  const unavailablePrompt = "核实缺少可靠来源的合成消息";
  const unavailableMessageId = "empty-search";
  state.chatStream = (response, input) => {
    inputs.push(input);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    function emit(event) { response.write("data: " + JSON.stringify(event) + "\n\n"); }
    const retryingSearch = input.history.mode === "retry" && input.history.messageId === unavailableMessageId;
    const unavailable = retryingSearch || input.history.prompt === unavailablePrompt;
    const history = {
      conversationId: conversation.id, branchId: "root",
      messageId: unavailable ? unavailableMessageId : input.searchEnabled ? "weather-message" : "automatic-link",
      revision: ++conversation.revision, contextOmitted: 0,
    };
    const webMode = input.searchEnabled ? "search_and_read" : "read";
    emit({
      type: "meta", requestId: input.requestId, modelId: input.modelId, externalId: flash.externalId,
      thinking: input.thinking, webMode, history,
    });
    if (unavailable) {
      const text = "这次没有足够资料可供核实。";
      const call = { ...search, state: "failed", error: retryingSearch ? "WEB_STANDALONE_TIMEOUT" : "WEB_STANDALONE_EMPTY" };
      const web = { ...noEvidence, platform: true, calls: [call], complete: false,
        outcome: retryingSearch ? "timeout" : "no_results", anomalies: [call.error] };
      emit({ type: "web_tool", call });
      emit({ type: "web", evidence: web });
      emit({ type: "delta", channel: "answer", text });
      const attempt = { ...baseAttempt, id: input.requestId, webMode, answer: text, web };
      if (retryingSearch) messages.root.find(message => message.id === unavailableMessageId).attempts.push(attempt);
      else messages.root.push({ id: unavailableMessageId, role: "user", content: unavailablePrompt, createdAt: time,
        attemptCursor: null, attempts: [attempt] });
      emit({ type: "done", reason: "stop" });
      response.end();
      return;
    }
    if (!input.searchEnabled) {
      const text = "关闭搜索时沿用已核实的合成链接。[1] [8]";
      const web = { mode: "read", calls: [], usage: { search: 0, fetch: 0, imageSearch: 0 }, complete: true,
        anomalies: [], sources: [{ url: "https://example.com/report", title: "自动读取报告", publishedAt: null, range: null }] };
      emit({ type: "delta", channel: "answer", text });
      emit({ type: "web", evidence: web });
      messages.root.push({
        id: history.messageId, role: "user", content: input.history.prompt, createdAt: time, attemptCursor: null,
        attempts: [{ ...baseAttempt, id: input.requestId, webMode, answer: text, web }],
      });
      emit({ type: "done", reason: "stop" });
      response.end();
      return;
    }
    const split = answer.indexOf("今天");
    emit({ type: "delta", channel: "answer", text: answer.slice(0, split) });
    startTool = () => emit({ type: "web_tool", call: search });
    completeTool = () => {
      emit({ type: "web_tool", call: { ...search, state: "completed" } });
      emit({ type: "web_tool", call: search });
      emit({ type: "web_tool", call: { ...fetch, state: "running", error: null } });
    };
    startVerification = () => {
      emit({ type: "web_tool", call: { ...fetch, state: "completed", error: null } });
      emit({ type: "web_tool", call: checking });
    };
    finishAnswer = () => {
      emit({ type: "web_tool", call: { ...checking, state: "completed" } });
      emit({ type: "delta", channel: "answer", text: answer.slice(split) });
      messages.root.push({
        id: history.messageId, role: "user", content: input.history.prompt, createdAt: time, attemptCursor: null,
        attempts: [{ ...baseAttempt, id: input.requestId, webMode, answer, web: evidence }],
      });
      emit({ type: "web", evidence });
      emit({ type: "done", reason: "stop" });
      response.end();
    };
  };

  async function open(width, colorScheme) {
    const context = await browser.newContext({
      viewport: { width, height: 820 }, colorScheme, isMobile: width <= 390, hasTouch: width <= 390,
    });
    t.after(() => context.close());
    await context.route("https://task15-source.example.test/**", route => route.fulfill({
      contentType: "text/html; charset=utf-8", body: "<p>合成网页</p>",
    }));
    await context.route("**/api/chat/files?*", route => route.fulfill({ json: { files: [] } }));
    await context.route("**/api/history**", route => {
      const request = route.request();
      const url = new URL(request.url());
      assert.equal(request.headers()["x-ds-account-context"], session.accountContext);
      if (url.pathname === "/api/history") {
        const searchResults = url.searchParams.has("q") ?
          [{ ...conversation, messageId: "weather-message", branchId: "root", excerpt: messages.root[0].content }] :
          [conversation];
        return route.fulfill({ json: { items: searchResults, nextCursor: null, recoveryDays: 30 } });
      }
      if (request.method() === "PATCH") {
        const data = request.postDataJSON();
        assert.equal(data.revision, conversation.revision);
        assert.equal(data.action, "selectBranch");
        conversation.activeBranchId = data.branchId;
        conversation.revision++;
        return route.fulfill({ json: { conversation } });
      }
      const branchId = url.searchParams.get("branchId") ?? conversation.activeBranchId;
      return route.fulfill({ json: { conversation, branches, branchId, messages: messages[branchId], nextCursor: null } });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    page.setDefaultTimeout(8000);
    await page.goto(origin + "/#chat=" + conversation.id);
    const actions = page.getByRole("group", { name: "发送操作", exact: true });
    const mode = actions.getByRole("button", { name: "智能搜索", exact: true });
    await mode.waitFor();
    const upload = actions.getByRole("button", { name: "添加文件", exact: true });
    const send = actions.getByRole("button", { name: "发送消息", exact: true });
    const modelSelector = page.getByRole("button", { name: /^模型，/u });
    const [modelRect, searchRect, uploadRect, sendRect, rowRect] = await Promise.all(
      [modelSelector.boundingBox(), mode.boundingBox(), upload.boundingBox(), send.boundingBox(),
        page.locator(".composer-function-row").boundingBox()]);
    const geometry = JSON.stringify({ width, modelRect, searchRect, uploadRect, sendRect });
    assert.ok(searchRect.x + searchRect.width <= uploadRect.x && uploadRect.x + uploadRect.width <= sendRect.x, geometry);
    if (width <= 1050) {
      assert.ok(modelRect.y + modelRect.height <= searchRect.y, geometry);
      assert.ok(Math.abs(modelRect.x - searchRect.x) <= 1, geometry);
      assert.ok(Math.abs(modelRect.x + modelRect.width - sendRect.x - sendRect.width) <= 1, geometry);
    } else {
      assert.ok(modelRect.x + modelRect.width <= searchRect.x, geometry);
      assert.ok(Math.abs(modelRect.y - sendRect.y) <= 8, geometry);
    }
    assert.ok(await modelSelector.locator(".chat-option-value").evaluate(el => el.clientWidth >= el.scrollWidth), geometry);
    assert.ok(modelRect.x - rowRect.x <= 16 && rowRect.x + rowRect.width - (sendRect.x + sendRect.width) <= 16, geometry);
    assert.ok(Math.abs(searchRect.y - sendRect.y) <= 8 && Math.abs(uploadRect.y - sendRect.y) <= 8, geometry);
    assert.ok(sendRect.x + sendRect.width <= width);
    assert.equal(await actions.getByRole("button", { name: "刷新模型列表" }).count(), 0);
    assert.equal(await mode.getAttribute("aria-pressed"), "true");
    return { page, mode, context };
  }

  const desktop = await open(1280, "light");
  const { page, mode } = desktop;
  const task35Evidence = process.env.DS_TASK35_UI_EVIDENCE_DIR;
  if (task35Evidence) await mkdir(task35Evidence, { recursive: true });
  assert.equal(await mode.getAttribute("aria-pressed"), "true");
  const prompt = "武汉天气来源 https://example.com/weather";
  const draft = page.getByRole("textbox", { name: "消息", exact: true });
  await draft.fill(prompt);
  await draft.dispatchEvent("compositionstart", { data: "武" });
  await draft.evaluate(element => element.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", isComposing: true, bubbles: true, cancelable: true,
  })));
  assert.equal(inputs.length, 0);
  await draft.dispatchEvent("compositionend", { data: "武汉" });
  await draft.press("Enter");
  await page.getByText(/连续中文句子。武汉😊/).waitFor();
  assert.equal(await page.getByText(/正在搜索/).count(), 0);
  assert.equal(await page.getByRole("link", { name: /^查看来源/ }).count(), 0);
  assert.equal(inputs[0].searchEnabled, true);
  assert.equal(inputs[0].webMode, undefined);
  assert.equal(inputs[0].history.prompt, prompt);
  startTool();
  await page.getByRole("status").filter({ hasText: "正在搜索" }).waitFor();
  if (task35Evidence) await page.screenshot({ path: join(task35Evidence, "searching-1280-light.png") });
  assert.equal(await page.getByText("已完成", { exact: true }).count(), 0);
  completeTool();
  await page.getByRole("status").filter({ hasText: "正在搜索" }).waitFor({ state: "hidden" });
  await page.getByRole("status").filter({ hasText: "正在查看来源…" }).waitFor();
  assert.equal(await page.getByText("正在补充核实…", { exact: true }).count(), 0);
  startVerification();
  await page.getByRole("status").filter({ hasText: "正在补充核实…" }).waitFor();
  assert.equal(await page.getByText("正在查看来源…", { exact: true }).count(), 0);
  if (task35Evidence) await page.screenshot({ path: join(task35Evidence, "verifying-1280-light.png") });
  assert.equal(await page.getByRole("link", { name: /^查看来源/ }).count(), 0);
  finishAnswer();
  await page.getByRole("link", { name: "查看来源 3", exact: true }).waitFor();
  assert.equal(await page.getByText("正在补充核实…", { exact: true }).count(), 0);
  assert.equal(await page.getByText("联网详情", { exact: true }).count(), 0);
  assert.equal(await page.getByText(/正在搜索|项工具操作/u).count(), 0);

  async function verifySources(current, width, checkPopup) {
    const reply = current.getByRole("article", { name: "DeepSeek Flash 模拟 的回复" });
    const marker = reply.getByRole("link", { name: "查看来源 3", exact: true });
    assert.equal(await reply.getByRole("link", { name: /^查看来源/ }).count(), 8);
    assert.equal(await marker.evaluate(element => element.previousSibling.textContent), "武汉😊今天下雨。");
    assert.equal(await marker.evaluate(element => element.nextElementSibling.getAttribute("aria-label")), "查看来源 4");
    assert.equal(await marker.getAttribute("href"), sourceUrl(3));
    assert.equal(await reply.getByRole("link", { name: "查看来源 8", exact: true }).count(), 1);
    assert.equal(await reply.getByRole("link", { name: "查看来源 9", exact: true }).count(), 0);
    if (checkPopup) {
      await marker.hover();
      const preview = current.locator('a[data-source-number="3"]').filter({ hasText: title });
      await preview.waitFor();
      assert.equal(await preview.getAttribute("href"), sourceUrl(3));
      await marker.press("Escape");
      await preview.waitFor({ state: "hidden" });
    }
    const trigger = reply.getByRole("button", { name: "来源（11）", exact: true });
    await trigger.press("Enter");
    const panel = reply.getByRole("dialog", { name: "来源", exact: true });
    const anchor = panel.locator('a[data-source-number="3"]');
    await anchor.waitFor();
    assert.ok(await panel.getByRole("button", { name: "关闭来源", exact: true }).evaluate(node => node === document.activeElement));
    const sourceList = panel.getByRole("list", { name: "引用来源", exact: true });
    await current.keyboard.press("Tab");
    assert.ok(await sourceList.getByRole("link").first().evaluate(node => node === document.activeElement));
    if (width <= 390) {
      for (let index = 1; index < 11; index++) await current.keyboard.press("Tab");
      assert.ok(await sourceList.getByRole("link").last().evaluate(node => node === document.activeElement));
      assert.ok(await sourceList.evaluate(node => node.scrollTop > 0));
      await sourceList.evaluate(node => { node.scrollTop = 0; });
    }
    if (width >= 1024) {
      const [composer, drawer] = await Promise.all([current.locator(".composer").boundingBox(), panel.boundingBox()]);
      assert.ok(composer.x + composer.width <= drawer.x + 1, "Desktop sources leave the full composer visible");
    }
    assert.match(await anchor.innerText(), /task15-source\.example\.test/u);
    assert.ok((await anchor.innerText()).includes(title));
    assert.ok(!(await anchor.innerText()).includes(sourceUrl(3)));
    assert.equal(await anchor.getAttribute("href"), sourceUrl(3));
    assert.equal(await anchor.getAttribute("rel"), "noopener noreferrer");
    assert.equal(await reply.locator("img, [href^='javascript:']").count(), 0);
    assert.equal(await reply.locator('time[datetime="2026-11-22"]').textContent(), "2026年11月22日");
    assert.deepEqual(await reply.locator("q").allTextContents(), [
      "中", "连续中文句子。", "武汉😊今天下雨", "武汉😊今天下雨", "😊🚀🚲", "e\u0301", "👩‍💻", "Markdown 链接", "不可放标记的代码", "👩",
    ]);
    assert.equal(await reply.getByText("引用位置不可用", { exact: true }).count(), 0);
    assert.equal(await reply.getByText("部分工具或引用数据无法校验。").count(), 0);
    assert.equal(await reply.locator("pre code").textContent(), "不可放标记的代码");
    assert.deepEqual(await current.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [width, width]);
    const evidence = task35Evidence ?? process.env.DS_PLATFORM_UI_EVIDENCE_DIR;
    if (evidence) {
      assert.ok(isAbsolute(evidence));
      await mkdir(evidence, { recursive: true });
      const theme = await current.locator("html").getAttribute("data-theme");
      await current.screenshot({ path: join(evidence, "sources-" + width + "-" + theme + ".png") });
    }
    await current.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.ok(await trigger.evaluate(node => node === document.activeElement));
    if (checkPopup) {
      const popupReady = current.waitForEvent("popup");
      await marker.click();
      const popup = await popupReady;
      popup.setDefaultTimeout(8000);
      await popup.getByText("合成网页", { exact: true }).waitFor();
      assert.equal(popup.url(), sourceUrl(3));
      assert.equal(await popup.evaluate(() => window.opener), null);
      await popup.close();
    }
  }

  await verifySources(page, 1280, true);
  await page.reload();
  await page.getByRole("link", { name: "查看来源 3", exact: true }).waitFor();
  await verifySources(page, 1280, false);

  for (const [width, theme] of [[1280, "dark"], [390, "light"]]) {
    const { page: comparison } = await open(width, theme);
    await comparison.getByRole("link", { name: "查看来源 3", exact: true }).waitFor();
    await verifySources(comparison, width, false);
  }

  for (const width of [700, 390, 320]) {
    const { page: separate } = await open(width, "dark");
    await separate.getByRole("link", { name: "查看来源 3", exact: true }).waitFor();
    assert.equal(await separate.locator("html").getAttribute("data-theme"), "dark");
    await verifySources(separate, width, false);
    const openSidebar = separate.getByRole("button", { name: "打开侧边栏" });
    await openSidebar.click();
    const side = separate.getByRole("complementary", { name: "对话侧边栏" });
    await side.getByRole("link", { name: "设置", exact: true }).click();
    await separate.getByRole("radio", { name: "浅色", exact: true }).press("Space");
    await separate.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await separate.goBack();
    await openSidebar.click();
    const query = side.getByRole("searchbox", { name: "搜索会话与消息" });
    await query.fill("武汉");
    await side.getByRole("button", { name: new RegExp(prompt) }).press("Enter");
    await separate.locator("[data-chat-message='weather-message'][data-highlighted]").waitFor();
    await separate.getByRole("link", { name: "查看来源 3", exact: true }).waitFor();
  }

  const branch = page.getByLabel("对话分支", { exact: true });
  await branch.selectOption("other");
  await page.getByText("普通模拟回复", { exact: true }).waitFor();
  assert.equal(await page.getByText("联网详情", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: /^查看来源/ }).count(), 0);
  await branch.selectOption("root");
  await page.getByRole("link", { name: "查看来源 3", exact: true }).waitFor();
  assert.equal(await mode.getAttribute("aria-pressed"), "true");
  await mode.click();
  const modelPicker = page.getByRole("button", { name: /^模型，/ });
  await modelPicker.click();
  await chooseDialogModel(page.getByRole("dialog", { name: "选择模型" }), "仅文本模拟");
  assert.equal(await mode.count(), 0);
  await modelPicker.click();
  await chooseDialogModel(page.getByRole("dialog", { name: "选择模型" }), "DeepSeek Flash 模拟");
  assert.equal(await mode.getAttribute("aria-pressed"), "false");

  await mode.click();
  await modelPicker.click();
  await chooseDialogModel(page.getByRole("dialog", { name: "选择模型" }), "Gemini URL Context 模拟");
  assert.equal(await mode.count(), 0);
  const urlToggle = page.getByRole("button", { name: "读取链接", exact: true });
  assert.equal(await urlToggle.getAttribute("aria-pressed"), "false");
  await urlToggle.click();
  assert.equal(await urlToggle.getAttribute("aria-pressed"), "true");
  await branch.selectOption("gemini");
  const geminiReply = page.getByRole("article", { name: "Gemini URL Context 模拟 的回复" });
  await geminiReply.getByRole("button", { name: "来源（1）", exact: true }).click();
  assert.equal(await geminiReply.getByRole("link", { name: /Gemini 网页/ }).getAttribute("href"), sourceUrl(14));
  assert.equal(await geminiReply.getByText("引用位置不可用", { exact: true }).count(), 0);
  assert.equal(await geminiReply.getByRole("link", { name: /^查看来源/ }).count(), 0);
  await page.keyboard.press("Escape");
  assert.equal(inputs.length, 1);

  await branch.selectOption("root");
  await modelPicker.click();
  await chooseDialogModel(page.getByRole("dialog", { name: "选择模型" }), "DeepSeek Flash 模拟");
  assert.equal(await mode.getAttribute("aria-pressed"), "true");
  await mode.click();
  assert.equal(await mode.getAttribute("aria-pressed"), "false");
  await draft.fill("请读取 https://example.com/report");
  await page.getByRole("button", { name: "发送消息" }).click();
  await page.getByText("关闭搜索时沿用已核实的合成链接。", { exact: false }).waitFor();
  assert.equal(inputs[1].searchEnabled, false);
  assert.equal(inputs[1].webMode, undefined);
  const automatic = page.locator("[data-chat-message=automatic-link]");
  assert.equal(await automatic.getByRole("link", { name: "查看来源 1", exact: true }).getAttribute("href"), "https://example.com/report");
  assert.equal(await automatic.getByRole("link", { name: "查看来源 8", exact: true }).count(), 0);
  assert.equal(await automatic.getByText(/正在(搜索|查看来源|补充核实)/u).count(), 0);
  await automatic.getByRole("button", { name: "来源（1）", exact: true }).click();
  assert.equal(await automatic.getByRole("link", { name: /自动读取报告/u }).getAttribute("href"), "https://example.com/report");
  await page.keyboard.press("Escape");

  await mode.click();
  await draft.fill(unavailablePrompt);
  await page.getByRole("button", { name: "发送消息" }).click();
  const failed = page.locator("[data-chat-message=" + unavailableMessageId + "]");
  await failed.getByRole("status").filter({ hasText: "未找到可核实的网页来源。" }).waitFor();
  assert.equal(await failed.getByRole("button", { name: /^来源/ }).count(), 0);
  assert.equal(await failed.getByText("WEB_STANDALONE_EMPTY", { exact: false }).count(), 0);
  assert.equal(await failed.getByText("正在搜索…", { exact: true }).count(), 0);
  if (task35Evidence) await page.screenshot({ path: join(task35Evidence, "no-results-1280-light.png") });
  await failed.getByRole("button", { name: "重试回复", exact: true }).press("Enter");
  await failed.getByRole("status").filter({ hasText: "获取网页来源超时。" }).waitFor();
  assert.equal(inputs[3].history.mode, "retry");
  assert.equal(inputs[3].history.messageId, unavailableMessageId);
  await page.reload();
  await failed.getByRole("status").filter({ hasText: "获取网页来源超时。" }).waitFor();
  assert.equal(await failed.getByText("WEB_STANDALONE_TIMEOUT", { exact: false }).count(), 0);
  const { page: mobileFailure } = await open(390, "dark");
  const mobileRetry = mobileFailure.locator("[data-chat-message=" + unavailableMessageId + "]")
    .getByRole("button", { name: "重试回复", exact: true });
  await mobileRetry.scrollIntoViewIfNeeded();
  assert.equal(await mobileRetry.isEnabled(), true);
  assert.deepEqual(await mobileFailure.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [390, 390]);
  if (task35Evidence) await mobileFailure.screenshot({ path: join(task35Evidence, "timeout-390-dark.png") });
});

test("Task 35 ordinary search keeps opt-out across tabs and lets users complete a missing topic", { timeout: 45_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.canAdmin = false;
  const flash = model("deepseek-flash", "DeepSeek Flash", "deepseek", { recommended: true,
    webCapability: { status: "supported", protocol: "deepseek-chat-completions", modes: ["search", "read", "search_and_read"], platform: true },
  });
  const time = new Date().toISOString();
  const conversation = { id: "task35-ordinary", title: "普通用户搜索", roleKey: "general", activeBranchId: "root", revision: 1,
    pinned: false, archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time };
  const messages = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await context.route("**/api/chat/models", route => route.fulfill({ json: {
    models: [flash], usage: { mode: "free", freeModelId: flash.id, thinking: "off" }, platformToolsSponsored: true,
  } }));
  await context.route("**/api/history**", route => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/history"
    ? { items: [conversation], nextCursor: null, recoveryDays: 30 }
    : { conversation, branches: [{ id: "root", parentBranchId: null, createdAt: time }], branchId: "root", messages, nextCursor: null } }));

  const unclear = "你就不能搜一下吗";
  const publicQuestion = "查一下 DeepSeek 最近的版本更新";
  const url = "https://api-docs.deepseek.com/updates";
  state.chatStream = (response, input) => {
    const { history: { prompt }, requestId, modelId, searchEnabled, thinking } = input;
    if (searchEnabled && prompt === unclear) return json(response, { error: "WEB_SEARCH_QUERY_REQUIRED" }, 400);
    const searching = searchEnabled && prompt === publicQuestion;
    const answer = searching ? "可查阅官方更新。[1]" : "你想了解什么？";
    const web = searching ? { mode: "search", platform: true,
      calls: [{ id: "ordinary-search-call", tool: "search", action: "search", state: "completed", error: null }],
      sources: [{ url, title: "合成官方更新", publishedAt: null, range: null }], usage: { search: 1, fetch: 0, imageSearch: 0 },
      complete: true, anomalies: [] } : undefined;
    const webMode = searching ? "search" : "off";
    const history = { conversationId: conversation.id, branchId: "root", messageId: requestId,
      revision: ++conversation.revision, contextOmitted: 0 };
    messages.push({ id: requestId, role: "user", content: prompt, createdAt: time, attempts: [{
      id: requestId, model: flash, persona: "general", thinkingSelection: thinking, state: "done", answer, thinking: "", webMode, web,
      createdAt: time, updatedAt: time, upstreamAcceptedAt: time, contextOmitted: 0,
    }] });
    const events = [{ type: "meta", requestId, modelId, externalId: flash.externalId, thinking, history, webMode },
      { type: "delta", channel: "answer", text: answer }, ...(web ? [{ type: "web", evidence: web }] : []), { type: "done", reason: "stop" }];
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
  };

  const primary = await context.newPage();
  const second = await context.newPage();
  const search = page => page.getByRole("button", { name: "智能搜索", exact: true });
  const draft = second.getByRole("textbox", { name: "消息", exact: true });
  const submit = second.getByRole("button", { name: "发送消息", exact: true });
  await Promise.all([primary, second].map(async page => {
    page.setDefaultTimeout(6500);
    await page.goto(origin + "/#chat=" + conversation.id);
    await search(page).and(page.locator('[aria-pressed="true"]')).waitFor();
    assert.equal(await page.getByRole("button", { name: "管理员真实工具自测" }).count(), 0);
  }));
  await search(primary).press("Space");
  const disabledSearch = search(second).and(second.locator('[aria-pressed="false"]'));
  await disabledSearch.waitFor();
  await second.reload();
  await disabledSearch.waitFor();
  async function send(message) {
    await draft.fill(message);
    const posted = second.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/chat");
    await submit.click();
    return (await posted).postDataJSON();
  }
  assert.equal((await send("请帮我搜一下")).searchEnabled, false);
  await second.getByText("你想了解什么？", { exact: true }).waitFor();
  assert.equal(await second.getByText(/正在(搜索|查看来源|补充核实)/u).count(), 0);

  await search(primary).press("Space");
  await search(second).and(second.locator('[aria-pressed="true"]')).waitFor();
  assert.equal((await send(unclear)).searchEnabled, true);
  await second.getByRole("alert").filter({ hasText: "这次想查什么？请补充人物、事件或产品。" }).waitFor();
  const incomplete = second.getByRole("article", { name: "未发送的消息", exact: true });
  const completeTopic = incomplete.getByRole("button", { name: "补充搜索主题", exact: true });
  if (process.env.DS_TASK35_UI_EVIDENCE_DIR) {
    await mkdir(process.env.DS_TASK35_UI_EVIDENCE_DIR, { recursive: true });
    await second.screenshot({ path: join(process.env.DS_TASK35_UI_EVIDENCE_DIR, "clarification-1280-light.png") });
  }
  await completeTopic.press("Enter");
  await draft.and(second.locator(":focus")).waitFor();
  assert.equal(await draft.inputValue(), unclear);
  assert.equal((await send(publicQuestion)).searchEnabled, true);
  await second.getByRole("link", { name: "查看来源 1", exact: true }).waitFor();
  assert.equal(await second.getByRole("link", { name: "查看来源 1", exact: true }).getAttribute("href"), url);

  let dispatchesAfterQuote = 0;
  await second.route("**/api/chat", route => {
    if (route.request().headers()["x-ds-chat-quote"] !== "1") {
      dispatchesAfterQuote++;
      return route.continue();
    }
    if (route.request().postDataJSON().history.prompt === unclear) {
      return route.fulfill({ status: 400, json: { error: "WEB_SEARCH_QUERY_REQUIRED" } });
    }
    return route.fulfill({ json: { quoteId: "ordinary-search-quote", currency: "CNY", expiresAt: Date.now() + 60_000,
      estimatedAmount: null, maximumAmount: "0.001", lines: [{ maximumUnits: "256", priceVersion: "public-version-1", fxVersion: null,
        meter: { service: "chat_completions", model: flash.id, meter: "output", unit: "token" } }] } });
  });
  await second.getByRole("checkbox", { name: "发送和使用语音前查看参考报价" }).check();
  const quotedPrompt = "今天的科技新闻";
  assert.equal((await send(quotedPrompt)).searchEnabled, true);
  const quote = second.getByRole("dialog", { name: "本次参考报价", exact: true });
  await quote.waitFor();
  await search(primary).press("Space");
  await second.waitForFunction(() => document.querySelector(".chat-search-toggle")?.getAttribute("aria-pressed") === "false");
  await quote.getByRole("button", { name: "继续", exact: true }).press("Enter");
  await second.getByRole("alert").filter({ hasText: "智能搜索刚刚关闭。可以重新发送当前消息。" }).waitFor();
  assert.equal(await draft.inputValue(), quotedPrompt);

  await search(primary).press("Space");
  await search(second).and(second.locator('[aria-pressed="true"]')).waitFor();
  assert.equal((await send(unclear)).searchEnabled, true);
  await second.getByRole("alert").filter({ hasText: "这次想查什么？请补充人物、事件或产品。" }).waitFor();
  assert.equal(await draft.inputValue(), unclear);
  assert.equal(await quote.count(), 0);
  assert.equal(dispatchesAfterQuote, 0);
});

test("Temporary Chat sends and retries in-memory turns and exits without restoring private text", { timeout: 45_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.catalog = largeCatalog();
  for (const [width, theme] of [[1280, "light"], [390, "dark"]]) await t.test(width + "px " + theme, async t => {
    const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme: theme });
    t.after(() => page.close());
    const unexpectedWrites = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (["/api/history", "/api/memory/chat", "/api/chat/files/library"].includes(path) && request.method() !== "GET") unexpectedWrites.push(path);
    });
    await page.route("**/api/chat/models", route => route.fulfill({ json: { models: state.catalog, temporaryChatAvailable: true } }));
    await page.goto(origin);
    const toggle = page.getByRole("button", { name: "临时聊天", exact: true });
    await toggle.click();
    await page.getByRole("heading", { name: "临时聊天", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/temporary");
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
    const send = page.getByRole("button", { name: "发送消息" });
    const field = page.getByLabel("消息", { exact: true });
    for (const [index, prompt] of ["请记住：这仅用于临时聊天。", "继续刚才的问题。"].entries()) {
      await field.fill(prompt);
      const request = page.waitForRequest(request => request.url() === origin + "/api/chat" && request.method() === "POST");
      await send.click();
      const body = (await request).postDataJSON();
      assert.equal(body.temporary, true);
      assert.equal(body.history, undefined);
      assert.equal(body.temporaryScopeId, undefined);
      assert.equal(body.turns.length, index * 2 + 1);
      assert.equal(body.turns.at(-1).content, prompt);
      await page.getByText("模拟回复首段与尾段", { exact: true }).nth(index).waitFor();
      await page.getByRole("button", { name: "停止生成", exact: true }).waitFor({ state: "hidden" });
    }
    const previous = state.chatInputs.at(-1);
    const retryRequest = page.waitForRequest(request => request.url() === origin + "/api/chat" && request.method() === "POST");
    await page.getByRole("button", { name: "重新生成", exact: true }).last().click();
    const retry = (await retryRequest).postDataJSON();
    assert.equal(retry.temporary, true);
    assert.equal(retry.retryOf, undefined);
    assert.equal(retry.history, undefined);
    assert.deepEqual(retry.turns, previous.turns);
    assert.notEqual(retry.requestId, previous.requestId);
    await page.getByRole("button", { name: "停止生成", exact: true }).waitFor({ state: "hidden" });
    await page.getByText("模拟回复首段与尾段", { exact: true }).nth(1).waitFor();
    assert.deepEqual(unexpectedWrites, []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await toggle.click();
    await page.getByRole("heading", { name: "今天有什么可以帮到你？" }).waitFor();
    assert.equal(await page.getByText("请记住：这仅用于临时聊天。", { exact: true }).count(), 0);
    await page.goto(origin + "/temporary");
    await page.getByRole("heading", { name: "临时聊天", exact: true }).waitFor();
    assert.equal(await page.getByText("模拟回复首段与尾段", { exact: true }).count(), 0);
  });
});

test("Task 15 browser manages synthetic attachments and restores their Attempt metadata", { timeout: 60_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  const flash = model("deepseek-flash", "文件分析模拟", "deepseek", {
    recommended: true, fileCapability: { status: "supported" },
  });
  state.catalog = [flash];
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const time = "2026-11-22T12:00:00.000Z";
  const name = "<文件名>" + "浏览器合成附件".repeat(12) + ".txt";
  const content = "合成文件内容";
  const rows = [{ id: "already-expired", name: "旧文件.txt", kind: "text", format: "txt", bytes: 15,
    status: "expired", expiresAt: 1, billingStatus: "not_separately_billed" }];
  let conversation;
  let chatMessage;
  let finishUpload;
  let uploadArrived;
  const waitForUpload = new Promise(resolve => { uploadArrived = resolve; });
  let callsToDelete = 0;
  let uploadCount = 0;
  let purgeAttempts = 0;
  let generationCount = 0;
  let firstUploadId;
  let uploaded;
  await page.route("**/api/chat/files**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    assert.equal(request.headers()["x-ds-account-context"], session.accountContext);
    assert.equal(url.searchParams.get("conversationId"), conversation.id);
    if (request.method() === "GET") return route.fulfill({ json: { files: rows } });
    if (request.method() === "DELETE") {
      assert.ok(url.pathname.endsWith("/" + uploaded.id));
      uploaded.status = ++callsToDelete === 1 ? "delete_pending" : "deleted";
      return route.fulfill({ status: callsToDelete === 1 ? 202 : 200, json: { file: uploaded } });
    }
    uploadCount++;
    const post = new Response(request.postDataBuffer(), { headers: { "Content-Type": request.headers()["content-type"] } });
    const form = await post.formData();
    const file = form.get("file");
    assert.equal(form.get("modelId"), flash.id);
    assert.match(form.get("id"), /^[a-f0-9-]{36}$/);
    assert.equal(file.name, name);
    assert.equal(await file.text(), content);
    if (uploadCount === 1) {
      firstUploadId = form.get("id");
      return route.abort("failed");
    }
    assert.equal(form.get("id"), firstUploadId);
    await new Promise(resolve => {
      finishUpload = resolve;
      uploadArrived();
    });
    uploaded = {
      id: form.get("id"), name, kind: "text", format: "txt", bytes: file.size, status: "ready",
      expiresAt: Math.floor(Date.now() / 1000) + 600, billingStatus: "not_separately_billed",
    };
    rows.push(uploaded);
    return route.fulfill({ json: { file: uploaded } });
  });
  await page.route("**/api/history**", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "POST") {
      const { id } = request.postDataJSON();
      conversation = { id, roleKey: "general", activeBranchId: "original", revision: 1, title: "文件合成聊天",
        pinned: false, archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time };
      return route.fulfill({ json: { conversation } });
    }
    if (url.pathname === "/api/history") {
      const view = url.searchParams.get("view") ?? "recent";
      const matches = conversation && (view === "deleted" ? conversation.deletedAt
        : !conversation.deletedAt && (view === "archived" ? conversation.archivedAt : !conversation.archivedAt));
      return route.fulfill({ json: { items: matches ? [conversation] : [], nextCursor: null, recoveryDays: 30 } });
    }
    if (request.method() === "PATCH") {
      const { action, revision } = request.postDataJSON();
      assert.equal(revision, conversation.revision);
      if (action === "purge" && ++purgeAttempts === 2) {
        conversation = undefined;
        return route.fulfill({ status: 204 });
      }
      if (action === "purge" || action === "restore") {
        assert.ok(conversation.deletedAt);
        return route.fulfill({ status: 409, json: { error: "FILE_DELETE_PENDING" } });
      }
      if (action === "archive") conversation.archivedAt = time;
      if (action === "delete") conversation.deletedAt = new Date().toISOString();
      conversation.revision++;
      return route.fulfill({ json: { conversation } });
    }
    const branches = [{ id: "original", parentBranchId: null, forkMessageId: null, createdAt: time }];
    const messages = chatMessage ? [chatMessage] : [];
    return route.fulfill({ json: { conversation, branches, branchId: "original", messages, nextCursor: null } });
  });
  await page.route("**/api/chat", route => {
    const input = route.request().postDataJSON();
    generationCount++;
    assert.deepEqual(input.attachmentIds, [uploaded.id]);
    assert.equal(input.history.conversationId, conversation.id);
    const answer = "已分析合成附件";
    const retry = input.history.mode === "retry";
    const history = { conversationId: conversation.id, branchId: "original", messageId: retry ? chatMessage.id : input.requestId,
      revision: ++conversation.revision, contextOmitted: 0 };
    const files = [{ ...uploaded }];
    const attempt = { id: input.requestId, model: flash, persona: "general", state: "done", answer, thinking: "",
      thinkingSelection: input.thinking, errorCode: null, retryOf: input.retryOf ?? null, contextOmitted: 0,
      createdAt: time, updatedAt: time, upstreamAcceptedAt: time, files };
    if (retry) chatMessage.attempts.push(attempt);
    else chatMessage = { id: input.requestId, role: "user", content: input.history.prompt,
      createdAt: time, attemptCursor: null, attempts: [attempt] };
    const events = [
      { type: "meta", requestId: input.requestId, modelId: flash.id, externalId: flash.externalId, thinking: input.thinking, history, files },
      { type: "delta", channel: "answer", text: answer },
      { type: "done", reason: "stop" },
    ];
    return route.fulfill({ contentType: "text/event-stream", body: events.map(item => "data: " + JSON.stringify(item) + "\n\n").join("") });
  });

  await page.goto(origin);
  const attachButton = page.getByRole("button", { name: "添加文件" });
  await attachButton.tap();
  const phoneAttachmentMenu = page.getByRole("group", { name: "附件菜单", exact: true });
  assert.equal(await phoneAttachmentMenu.getByText("每条消息最多 3 个附件", { exact: false }).count(), 0);
  await phoneAttachmentMenu.getByRole("button", { name: "选择文件", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await phoneAttachmentMenu.waitFor({ state: "hidden" });
  await attachButton.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await page.getByRole("tooltip").filter({ hasText: /4 MiB/ }).waitFor();
  const picker = page.locator('input[type="file"]');
  await picker.setInputFiles({ name: "too-large.txt", mimeType: "text/plain", buffer: Buffer.alloc(4 * 1024 * 1024 + 1) });
  await page.getByText(/每个文件最多 4 MiB/).waitFor();
  assert.equal(uploadCount, 0);
  const preview = page.getByRole("dialog", { name: "附件预览", exact: true });
  const dropped = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["预览后取消，不上传"], "拖放预览.txt", { type: "text/plain" }));
    return data;
  });
  const composer = page.locator(".composer");
  await composer.dispatchEvent("dragenter", { dataTransfer: dropped });
  await page.getByText("松开以预览附件", { exact: true }).waitFor();
  await composer.dispatchEvent("drop", { dataTransfer: dropped });
  await preview.getByText("预览后取消，不上传", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  assert.equal(uploadCount, 0);
  await dropped.dispose();
  const png = await page.evaluateHandle(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 4;
    canvas.height = 2;
    canvas.getContext("2d").fillRect(0, 0, 4, 2);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    const data = new DataTransfer();
    data.items.add(new File([blob], "预览像素.png", { type: "image/png" }));
    return data;
  });
  await composer.dispatchEvent("drop", { dataTransfer: png });
  const thumbnail = preview.getByRole("img", { name: "预览像素.png的图片预览" });
  await thumbnail.waitFor();
  assert.deepEqual(await thumbnail.evaluate(node => [node.width, node.height]), [4, 2]);
  await preview.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(uploadCount, 0);
  await png.dispose();
  await picker.setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(content) });
  await preview.getByText(content, { exact: true }).waitFor();
  assert.equal(uploadCount, 0);
  await preview.getByRole("button", { name: "开始上传", exact: true }).click();
  await page.getByRole("button", { name: "重试本次上传", exact: true }).click();
  await page.getByRole("progressbar", { name: "上传进度 " + name }).waitFor();
  await waitForUpload;
  finishUpload();
  const selected = page.getByRole("list", { name: "本次使用的附件" });
  await selected.getByText(name, { exact: true }).waitFor();
  assert.equal(await selected.locator("img").count(), 0);
  await page.getByText("管理附件（2）", { exact: true }).click();
  await page.getByText(/已过期/).waitFor();
  assert.equal(await page.getByRole("button", { name: "使用附件 旧文件.txt" }).count(), 0);
  const originalExpiry = uploaded.expiresAt;
  uploaded.expiresAt = 1;
  await page.getByRole("button", { name: "刷新附件", exact: true }).click();
  await selected.getByText(/已过期 · 请移除/).waitFor();
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("请分析附件");
  await page.getByRole("button", { name: "发送消息" }).click();
  await page.getByRole("alert").getByText(/选定附件已不可用/).waitFor();
  assert.equal(generationCount, 0);
  await selected.getByRole("button", { name: "移除本次附件 " + name, exact: true }).click();
  uploaded.expiresAt = originalExpiry;
  await page.getByRole("button", { name: "刷新附件", exact: true }).click();
  await page.getByRole("button", { name: "使用附件 " + name, exact: true }).click();
  await page.getByRole("button", { name: "发送消息" }).click();
  await page.getByText("已分析合成附件", { exact: true }).waitFor();
  await selected.waitFor({ state: "hidden" });
  const used = page.getByRole("list", { name: "本次回复使用的附件" });
  assert.match(await used.innerText(), /浏览器合成附件/);
  await page.reload();
  await used.waitFor();
  await page.getByText("管理附件（2）", { exact: true }).waitFor();
  const retry = page.getByRole("button", { name: "重新生成", exact: true });
  await retry.click();
  await page.getByText("此前的回复尝试（1）", { exact: true }).waitFor();
  await page.getByRole("button", { name: "发送消息" }).waitFor();
  assert.equal(generationCount, 2);
  await page.getByText("管理附件（2）", { exact: true }).click();
  await page.getByRole("button", { name: "删除附件 " + name, exact: true }).click();
  await page.getByRole("dialog", { name: "删除附件？" }).getByRole("button", { name: "删除", exact: true }).click();
  await page.getByText(/等待删除供应商副本/).waitFor();
  await page.getByRole("button", { name: "重试删除 " + name, exact: true }).click();
  await page.getByRole("dialog", { name: "删除附件？" }).getByRole("button", { name: "删除", exact: true }).click();
  await page.getByText("附件已删除。", { exact: true }).waitFor();
  await used.waitFor();
  assert.equal(callsToDelete, 2);
  await retry.click();
  const confirmation = page.getByRole("dialog", { name: "仅使用文本重新生成？" });
  await confirmation.getByText("原回复的附件当前无法全部使用。").waitFor();
  await confirmation.getByRole("button", { name: "取消", exact: true }).click();
  await confirmation.waitFor({ state: "hidden" });
  assert.equal(generationCount, 2);
  assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [390, 390]);

  await page.getByRole("button", { name: "打开侧边栏" }).click();
  const side = page.getByRole("complementary", { name: "对话侧边栏" });
  async function action(name, scope = side) {
    const summary = scope.getByLabel("文件合成聊天的对话操作", { exact: true });
    if (await summary.getAttribute("aria-expanded") !== "true") await summary.click();
    await summary.locator("..").getByRole("button", { name, exact: true }).click();
  }
  await action("归档");
  await page.getByText(/已归档的对话可查看及导出/).waitFor();
  assert.equal(await page.getByRole("button", { name: "添加文件" }).isDisabled(), true);
  const archived = await openHistoryManagement(page);
  await archived.getByRole("button", { name: "文件合成聊天", exact: true }).click();
  await page.getByText(/已归档的对话可查看及导出/).waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("chat"), conversation.id);
  const management = await openHistoryManagement(page);
  await action("删除", management);
  await page.getByRole("dialog", { name: "删除" }).getByRole("button", { name: "删除", exact: true }).click();
  await management.getByRole("button", { name: "已删除", exact: true }).click();
  await action("永久删除", management);
  const purge = page.getByRole("dialog", { name: "永久删除", exact: true });
  await purge.getByText(/已存入资料空间的文件仍可在资料空间管理/).waitFor();
  await purge.getByRole("button", { name: "永久删除", exact: true }).click();
  await management.getByText(/处理期间无法恢复对话/).waitFor();
  await action("恢复", management);
  await management.getByText(/处理期间无法恢复对话/).waitFor();
  await action("永久删除", management);
  await purge.getByRole("button", { name: "永久删除", exact: true }).click();
  await management.getByText("永久删除成功。", { exact: true }).waitFor();
  assert.equal(purgeAttempts, 2);
});

test("Task 15 browser stages shared JPEG, PNG, WebP and GIF through picker and drag-and-drop", { timeout: 60_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  const chunkBytes = 1024 * 1024;
  const formats = ["png", "jpg", "jpeg", "webp", "gif"];
  const capability = { status: "supported", platform: true, inputMode: "text-only", imageAnalysis: "unavailable",
    formats, maxBytesByFormat: Object.fromEntries(formats.map(format => [format, 64 * chunkBytes])), chunkBytes };
  state.catalog = [
    model("deepseek-v4-pro", "DeepSeek 图片暂存模拟", "deepseek", { recommended: true, fileCapability: capability }),
    model("gemini-3.1-flash-lite", "Gemini 图片暂存模拟", "google", { fileCapability: capability }),
    model("gpt-6-luna", "OpenAI 图片暂存模拟", "openai", { fileCapability: capability }),
  ];
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
  page.setDefaultTimeout(8_000);
  const examples = imageAttachments();
  const uploads = new Map();
  const files = [];
  const received = [];
  const time = new Date().toISOString();
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  let conversation;
  await page.route("**/api/history**", route => {
    const request = route.request();
    if (request.method() === "POST") {
      const { id } = request.postDataJSON();
      conversation = { id, activeBranchId: "root", revision: 1, roleKey: "general", title: "合成图片", pinned: false,
        archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time };
      return route.fulfill({ json: { conversation } });
    }
    return new URL(request.url()).pathname === "/api/history"
      ? route.fulfill({ json: { items: conversation ? [conversation] : [], nextCursor: null, recoveryDays: 30 } })
      : route.fulfill({ json: { conversation, branchId: "root", messages: [], nextCursor: null,
        branches: [{ id: "root", parentBranchId: null, forkMessageId: null, createdAt: time }] } });
  });
  await page.route("**/api/chat/files?**", route => route.fulfill({ json: { files } }));
  await page.route("**/api/chat/files/uploads**", route => {
    const request = route.request();
    const url = new URL(request.url());
    assert.equal(url.searchParams.get("conversationId"), conversation.id);
    const [, id, operation] = url.pathname.slice("/api/chat/files/uploads".length).split("/");
    if (!id) {
      const { id, modelId, name, bytes } = request.postDataJSON();
      const example = examples.find(file => file.name === name);
      assert.equal(bytes, example.buffer.length);
      const upload = { id, bytes, receivedBytes: 0, nextChunk: 0, chunkBytes, state: "uploading", expiresAt };
      uploads.set(id, { upload, example });
      received.push({ modelId, name });
      return route.fulfill({ status: 201, json: { upload } });
    }
    const { upload, example } = uploads.get(id);
    if (operation === "chunks") {
      assert.equal(request.method(), "PUT");
      assert.equal(request.headers()["x-ds-chunk-sha256"], createHash("sha256").update(example.buffer).digest("base64url"));
      assert.deepEqual(request.postDataBuffer(), example.buffer);
      upload.nextChunk = 1;
      upload.receivedBytes = upload.bytes;
      return route.fulfill({ json: { upload } });
    }
    assert.equal(operation, "commit");
    upload.state = "complete";
    const file = { id, name: example.name, kind: "image", format: example.format, bytes: upload.bytes,
      status: "ready", expiresAt, billingStatus: "not_billable" };
    files.push(file);
    return route.fulfill({ json: { upload, file } });
  });
  await page.goto(origin);
  const picker = page.getByLabel("选择分析文件", { exact: true });
  const dialog = page.getByRole("dialog", { name: "附件预览", exact: true });
  const composer = page.locator(".composer");
  for (const [index, example] of examples.entries()) {
    const choice = state.catalog[index % state.catalog.length];
    await page.getByRole("button", { name: /^模型，/u }).click();
    await chooseDialogModel(page.getByRole("dialog", { name: "选择模型" }), choice.name);
    assert.ok((await picker.getAttribute("accept")).split(",").includes(example.mimeType));
    if (index % 2 === 0) await picker.setInputFiles({ name: example.name, mimeType: example.mimeType, buffer: example.buffer });
    else {
      const transfer = await page.evaluateHandle(({ name, mimeType, base64 }) => {
        const sample = new Uint8Array(Array.from(atob(base64), character => character.charCodeAt(0)));
        const data = new DataTransfer();
        data.items.add(new File([sample], name, { type: mimeType }));
        return data;
      }, { name: example.name, mimeType: example.mimeType, base64: example.base64 });
      await composer.dispatchEvent("dragenter", { dataTransfer: transfer });
      await page.getByText("松开以预览附件", { exact: true }).waitFor();
      await composer.dispatchEvent("drop", { dataTransfer: transfer });
      await transfer.dispose();
    }
    const thumbnail = dialog.getByRole("img", { name: example.name + "的图片预览", exact: true });
    await thumbnail.waitFor();
    assert.deepEqual(await thumbnail.evaluate(canvas => [canvas.width, canvas.height]), example.size);
    assert.equal(received.length, index);
    await dialog.getByRole("button", { name: "开始上传", exact: true }).click();
    const selected = page.getByRole("list", { name: "本次使用的附件", exact: true });
    await selected.getByText(example.name, { exact: true }).waitFor();
    assert.deepEqual(received[index], { modelId: choice.id, name: example.name });
    await selected.getByRole("button", { name: "移除本次附件 " + example.name, exact: true }).click();
  }
  assert.equal(files.length, examples.length);
});

test("Task 15 live admin composer opt-in and platform-sponsored trial preserve the existing chat flow", { timeout: 55_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, timezoneId: "Asia/Hong_Kong" });
  page.setDefaultTimeout(8_000);
  const header = "x-ds-admin-tool-self-test";
  const time = new Date().toISOString();
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  const conversation = { id: "fd4c1e68-43f7-45bf-a071-874321fba111", activeBranchId: "root",
    revision: 1, roleKey: "general", title: "工具自测", pinned: false, archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time };
  const sample = { name: "synthetic-self-test.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n% synthetic fixture\n%%EOF") };
  const standard = model("deepseek-flash", "DeepSeek 自测模型", "deepseek", { recommended: true });
  const paidModel = { ...standard, fileCapability: { status: "supported", formats: ["pdf"], platform: true,
    inputMode: "text-only", maxBytesByFormat: { pdf: 4 * 1024 * 1024 }, chunkBytes: 1024 * 1024 },
    webCapability: { status: "supported", platform: true, protocol: "deepseek-chat-completions", modes: ["search", "read"] } };
  const alternateModel = model("gemini-3.1-flash-lite", "Gemini 共享工具模拟", "google", {
    fileCapability: paidModel.fileCapability,
    webCapability: { ...paidModel.webCapability, protocol: "gemini-stream-generate-content" },
  });
  const shown = [];
  const transports = [];
  const prefsReads = [];
  const sensitiveCalls = [];
  let upload;
  let isAdmin = true;
  let sponsoredUsage;
  const controls = page.getByRole("group", { name: "发送操作", exact: true });
  const toggle = page.getByRole("button", { name: "管理员真实工具自测", exact: true });
  const draft = page.getByRole("textbox", { name: "消息", exact: true });
  const modal = page.getByRole("dialog", { name: "附件预览", exact: true });
  await page.route("**/api/chat/models", route => {
    const request = route.request();
    const optedIn = request.headers()[header] === "1";
    prefsReads.push({ optedIn, account: request.headers()["x-ds-account-context"] });
    const models = sponsoredUsage?.mode === "legacy" ? [paidModel, alternateModel] : [sponsoredUsage || isAdmin && optedIn ? paidModel : standard];
    return route.fulfill({ json: { models,
      ...(isAdmin || sponsoredUsage ? { adminLiveToolsAvailable: true } : {}),
      ...(sponsoredUsage ? { platformToolsSponsored: true, usage: sponsoredUsage } : {}) } });
  });
  await page.route("**/api/history**", route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path === "/api/history" ? { items: [conversation], nextCursor: null, recoveryDays: 30 }
      : { conversation, branchId: "root", messages: shown, nextCursor: null,
        branches: [{ id: "root", parentBranchId: null, forkMessageId: null, createdAt: time }] } });
  });
  let files = [];
  await page.route("**/api/chat/files**", route => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;
    if (path === "/api/chat/files/library") return route.fulfill({ status: 404, json: { error: "LIBRARY_DISABLED" } });
    const optedIn = request.headers()[header] === "1";
    if (method === "GET") {
      transports.push({ method, path, optedIn });
      return route.fulfill({ json: { files } });
    }
    sensitiveCalls.push({ method, path, optedIn });
    if (method === "DELETE") {
      const file = { ...files[0], status: "deleted" };
      files = [];
      return route.fulfill({ json: { file } });
    }
    if (path === "/api/chat/files/uploads") {
      const requestBody = request.postDataJSON();
      upload = { id: requestBody.id, bytes: requestBody.bytes, receivedBytes: 0, nextChunk: 0,
        chunkBytes: 1024 * 1024, state: "uploading", expiresAt };
      return route.fulfill({ status: 201, json: { upload } });
    }
    if (method === "PUT") {
      assert.deepEqual(request.postDataBuffer(), sample.buffer);
      upload.receivedBytes = upload.bytes;
      upload.nextChunk = 1;
      return route.fulfill({ json: { upload } });
    }
    const file = { id: upload.id, name: sample.name, kind: "document", format: "pdf", bytes: upload.bytes, status: "ready", expiresAt,
      billingStatus: "usage_recorded" };
    files = [file];
    upload.state = "complete";
    return route.fulfill({ json: { upload, file } });
  });
  await page.route("**/api/chat", route => {
    const request = route.request();
    const input = request.postDataJSON();
    sensitiveCalls.push({ method: request.method(), path: new URL(request.url()).pathname, optedIn: request.headers()[header] === "1" });
    assert.equal(input.searchEnabled, true);
    assert.equal(input.timeZone, "Asia/Hong_Kong");
    if (sponsoredUsage?.mode === "free") {
      assert.equal(input.modelId, sponsoredUsage.freeModelId);
      assert.equal(input.thinking.choice, sponsoredUsage.thinking);
    }
    assert.deepEqual(input.attachmentIds, [upload.id]);
    const repeated = input.history.mode === "retry" ? shown.find(item => item.id === input.history.messageId) : undefined;
    if (input.history.mode === "retry") {
      assert.ok(repeated);
      assert.equal(input.modelId, alternateModel.id);
    } else {
      assert.ok(["合成工具自测问题", "沿用附件继续追问"].includes(input.history.prompt));
    }
    conversation.revision++;
    const history = { conversationId: conversation.id, branchId: "root", messageId: repeated?.id ?? input.requestId,
      revision: conversation.revision, contextOmitted: 0 };
    const activeModel = input.modelId === alternateModel.id ? alternateModel : paidModel;
    const answer = repeated ? "合成跨模型重试回复" : input.history.prompt === "沿用附件继续追问" ? "合成跨模型追问回复" : "合成自测回复";
    const webMode = input.history.prompt === "沿用附件继续追问" ? "off" : "search";
    const attempt = { id: input.requestId, state: "done", model: activeModel, persona: "general",
      thinkingSelection: input.thinking, answer, thinking: "", createdAt: time, files, webMode };
    if (repeated) repeated.attempts.push(attempt);
    else shown.push({ id: input.requestId, role: "user", content: input.history.prompt, createdAt: time, attempts: [attempt] });
    const events = [{ type: "meta", requestId: input.requestId, modelId: input.modelId, externalId: activeModel.externalId,
      thinking: input.thinking, history, files, webMode },
    { type: "delta", channel: "answer", text: answer }, { type: "done", reason: "stop" }];
    return route.fulfill({ headers: { "Content-Type": "text/event-stream" },
      body: events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") });
  });

  await page.goto(origin + "/#chat=" + conversation.id);
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-pressed"), "false");
  assert.equal(await controls.getByRole("button", { name: "智能搜索" }).count(), 0);
  assert.deepEqual(prefsReads.map(item => item.optedIn), [false]);
  await draft.fill("合成工具自测问题");
  await toggle.click();
  await controls.getByRole("button", { name: "智能搜索" }).waitFor();
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  assert.equal(await draft.inputValue(), "合成工具自测问题");
  assert.ok(prefsReads.at(-1)?.optedIn);
  assert.deepEqual(sensitiveCalls, [], "Turning on self-test makes discovery/list reads only");

  const picker = page.getByLabel("选择分析文件", { exact: true });
  await picker.setInputFiles(sample);
  await modal.getByRole("link", { name: "隐私说明", exact: true }).waitFor();
  assert.equal(await modal.getByText(/实际费用/u).count(), 0);
  assert.equal(sensitiveCalls.length, 0);
  await modal.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(sensitiveCalls.length, 0);
  await picker.setInputFiles(sample);
  await modal.getByRole("button", { name: "开始上传", exact: true }).click();
  await page.getByRole("list", { name: "本次使用的附件" }).getByText(sample.name, { exact: true }).waitFor();
  assert.deepEqual(sensitiveCalls.map(call => call.method), ["POST", "PUT", "POST"]);
  assert.ok(sensitiveCalls.every(call => call.optedIn));
  assert.ok(transports.some(call => call.method === "GET" && call.optedIn));

  const searchToggle = controls.getByRole("button", { name: "智能搜索" });
  if (await searchToggle.getAttribute("aria-pressed") !== "true") await searchToggle.click();
  assert.equal(sensitiveCalls.length, 3, "Selecting search alone does not call a paid tool");
  await controls.getByRole("button", { name: "发送消息" }).click();
  await page.getByText("合成自测回复", { exact: true }).waitFor();
  assert.deepEqual(sensitiveCalls.at(-1), { method: "POST", path: "/api/chat", optedIn: true });

  const summary = page.locator(".chat-attachments details > summary").filter({ hasText: "管理附件" });
  await summary.click();
  await page.getByRole("button", { name: "删除附件 " + sample.name, exact: true }).click();
  await page.getByRole("dialog", { name: "删除附件？" }).getByRole("button", { name: "删除", exact: true }).click();
  await page.getByText("附件已删除。", { exact: true }).waitFor();
  assert.equal(sensitiveCalls.at(-1).method, "DELETE");
  assert.equal(sensitiveCalls.at(-1).optedIn, true);

  await toggle.click();
  await controls.getByRole("button", { name: "智能搜索" }).waitFor({ state: "detached" });
  assert.equal(await toggle.getAttribute("aria-pressed"), "false");
  await toggle.click();
  await controls.getByRole("button", { name: "智能搜索" }).waitFor();
  const count = sensitiveCalls.length;
  isAdmin = false;
  state.canAdmin = false;
  state.session = { ...session, userId: "task11-other-user", accountContext: "ordinary-account-context" };
  const ordinaryCatalog = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat/models"
    && response.request().headers()["x-ds-account-context"] === "ordinary-account-context");
  await page.evaluate(() => {
    const channel = new BroadcastChannel("ds-session-changed");
    channel.postMessage("changed");
    channel.close();
  });
  await ordinaryCatalog;
  await toggle.waitFor({ state: "detached" });
  assert.ok(prefsReads.some(read => read.account === "ordinary-account-context" && !read.optedIn));
  assert.equal(sensitiveCalls.length, count);

  sponsoredUsage = { mode: "free", freeModelId: standard.id, thinking: "off" };
  await page.reload();
  await controls.getByRole("button", { name: "智能搜索" }).waitFor();
  assert.equal(await toggle.count(), 0);
  assert.equal(await page.getByText(/试用工具的费用|仍计入原有每月免费聊天额度/u).count(), 0);
  await picker.setInputFiles(sample);
  assert.equal(await modal.getByText(/此次工具试用由 DS 承担费用/u).count(), 0);
  assert.equal(sensitiveCalls.length, count);
  await modal.getByRole("button", { name: "开始上传", exact: true }).click();
  await page.getByRole("list", { name: "本次使用的附件" }).getByText(sample.name, { exact: true }).waitFor();
  assert.equal(await controls.getByRole("button", { name: "智能搜索" }).getAttribute("aria-pressed"), "true");
  await draft.fill("合成工具自测问题");
  await controls.getByRole("button", { name: "发送消息" }).click();
  await page.getByText("合成自测回复", { exact: true }).last().waitFor();
  assert.deepEqual(sensitiveCalls.slice(count).map(call => [call.method, call.optedIn]),
    [["POST", false], ["PUT", false], ["POST", false], ["POST", false]]);

  sponsoredUsage = { mode: "legacy" };
  await page.reload();
  await controls.getByRole("button", { name: "智能搜索" }).waitFor();
  assert.equal(await page.getByText(/回复仍按账户原有的模型权限和聊天额度处理/u).count(), 0);
  assert.equal(await toggle.count(), 0);
  assert.equal(sensitiveCalls.length, count + 4);
  const choose = async name => {
    await page.getByRole("button", { name: /^模型，/u }).click();
    await chooseDialogModel(page.getByRole("dialog", { name: "选择模型" }), name);
  };
  await page.getByText("管理附件（1）", { exact: true }).waitFor();
  await choose(alternateModel.name);
  await page.getByRole("button", { name: "重新生成", exact: true }).last().click();
  await page.getByText("合成跨模型重试回复", { exact: true }).waitFor();
  await page.getByRole("list", { name: "本次使用的附件" }).getByText(sample.name, { exact: true }).waitFor();
  if (await searchToggle.getAttribute("aria-pressed") !== "true") await searchToggle.click();
  await choose(paidModel.name);
  await draft.fill("沿用附件继续追问");
  await controls.getByRole("button", { name: "发送消息" }).click();
  await page.getByText("合成跨模型追问回复", { exact: true }).waitFor();
  assert.deepEqual(sensitiveCalls.slice(count + 4), [
    { method: "POST", path: "/api/chat", optedIn: false }, { method: "POST", path: "/api/chat", optedIn: false },
  ]);
});

test("Task 15 browser reconciles large attachment uploads, cancellation and model switches", { timeout: 60_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  const chunkBytes = 1024 * 1024;
  const documentBytes = Buffer.alloc(2 * chunkBytes + 10, "A");
  documentBytes.fill("B", chunkBytes, 2 * chunkBytes);
  documentBytes.fill("C", 2 * chunkBytes);
  const flash = model("deepseek-flash", "分块文件模拟", "deepseek", {
    recommended: true,
    fileCapability: { status: "supported", formats: ["txt"], maxBytesByFormat: { txt: 3 * chunkBytes }, chunkBytes },
  });
  const textOnly = model("deepseek-text-only", "常规文本模型", "deepseek");
  state.catalog = [flash, textOnly];
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(8_000);
  const time = "2026-11-22T12:00:00.000Z";
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  const uploads = new Map();
  const files = [];
  let conversation;
  let commits = 0;
  let canceledId;
  let hold;
  const holdArrived = new Promise(resolve => { hold = resolve; });
  const canceled = Promise.withResolvers();
  t.after(() => canceled.resolve());

  await page.route("**/api/history**", route => {
    const request = route.request();
    if (request.method() === "POST") {
      const { id } = request.postDataJSON();
      conversation = { id, roleKey: "general", activeBranchId: "original", revision: 1, title: "分块合成聊天",
        pinned: false, archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time };
      return route.fulfill({ json: { conversation } });
    }
    if (new URL(request.url()).pathname === "/api/history") {
      return route.fulfill({ json: { items: conversation ? [conversation] : [], nextCursor: null, recoveryDays: 30 } });
    }
    const branches = [{ id: "original", parentBranchId: null, forkMessageId: null, createdAt: time }];
    return route.fulfill({ json: { conversation, branches, branchId: "original", messages: [], nextCursor: null } });
  });
  await page.route("**/api/chat/files?**", route => route.fulfill({ json: { files } }));
  await page.route("**/api/chat/files/uploads**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    assert.equal(request.headers()["x-ds-account-context"], session.accountContext);
    assert.equal(url.searchParams.get("conversationId"), conversation.id);
    const [id, operation, part] = url.pathname.slice("/api/chat/files/uploads/".length).split("/");
    if (!id) {
      const { id, modelId, name, bytes } = request.postDataJSON();
      assert.equal(modelId, flash.id);
      assert.ok(!uploads.has(id), "resume must GET the original staged upload");
      const upload = { id, bytes, receivedBytes: 0, nextChunk: 0, chunkBytes, state: "uploading", expiresAt };
      uploads.set(id, { upload, name, parts: [] });
      return route.fulfill({ status: 201, json: { upload } });
    }
    const entry = uploads.get(id);
    const { upload } = entry;
    if (request.method() === "PUT") {
      const body = request.postDataBuffer();
      const index = Number(part);
      assert.equal(operation, "chunks");
      assert.equal(index, upload.nextChunk);
      assert.equal(request.headers()["content-type"], "application/octet-stream");
      assert.equal(request.headers()["x-ds-chunk-sha256"], createHash("sha256").update(body).digest("base64url"));
      if (entry.name === "取消上传.txt") {
        hold();
        await canceled.promise;
        return route.abort().catch(() => undefined);
      }
      assert.deepEqual(body, documentBytes.subarray(index * chunkBytes, (index + 1) * chunkBytes));
      entry.parts.push(index);
      upload.receivedBytes += body.length;
      upload.nextChunk++;
      if (index === 1) return route.abort();
      return route.fulfill({ json: { upload } });
    }
    if (request.method() === "DELETE") {
      canceledId = id;
      upload.state = "canceled";
      canceled.resolve();
      return route.fulfill({ json: { upload } });
    }
    if (operation === "commit") {
      assert.equal(request.method(), "POST");
      assert.equal(upload.receivedBytes, documentBytes.length);
      assert.deepEqual(entry.parts, [0, 1, 2]);
      commits++;
      upload.state = "processing";
      return route.fulfill({ status: 202, json: { upload } });
    }
    if (upload.state === "processing") {
      upload.state = "complete";
      files.push({ id, modelId: flash.id, name: entry.name, kind: "text", format: "txt", bytes: upload.bytes,
        status: "ready", expiresAt, billingStatus: "not_separately_billed" });
    }
    return route.fulfill({ json: { upload, file: files.find(file => file.id === id) } });
  });

  await page.goto(origin);
  const picker = page.getByRole("button", { name: "添加文件", exact: true });
  await picker.tap();
  await page.getByRole("group", { name: "附件菜单" }).getByRole("button", { name: "选择文件", exact: true }).waitFor();
  assert.match(await page.getByRole("tooltip", { includeHidden: true }).textContent(), /TXT · 3 MiB/u);
  await page.keyboard.press("Escape");
  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles({ name: "未知格式.pdf", mimeType: "application/pdf", buffer: Buffer.from("synthetic") });
  await page.getByText(/当前模型不支持该格式/).waitFor();
  await fileInput.setInputFiles({ name: "超限.txt", mimeType: "text/plain", buffer: Buffer.alloc(3 * chunkBytes + 1) });
  await page.getByText(/每个文件最多 3 MiB/).waitFor();
  assert.equal(uploads.size, 0);

  const dialog = page.getByRole("dialog", { name: "附件预览", exact: true });
  async function upload(name, buffer) {
    await fileInput.setInputFiles({ name, mimeType: "text/plain", buffer });
    await dialog.getByRole("button", { name: "开始上传", exact: true }).click();
  }
  await upload("续传合成.txt", documentBytes);
  await page.getByText(/上传中断/).waitFor();
  await page.getByRole("button", { name: "继续上传", exact: true }).click();
  await page.getByRole("button", { name: "检查处理状态", exact: true }).click();
  const selected = page.getByRole("list", { name: "本次使用的附件" });
  await selected.getByText("续传合成.txt", { exact: true }).waitFor();
  assert.equal(commits, 1);
  assert.equal(uploads.size, 1);

  const choose = async modelName => {
    await page.getByRole("button", { name: /^模型，/ }).click();
    await chooseDialogModel(page.getByRole("dialog", { name: "选择模型" }), modelName);
  };
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("继续前核对附件");
  await choose("常规文本模型");
  await selected.getByText(/当前模型无法使用此附件/).waitFor();
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  assert.ok(await send.isDisabled());
  await choose("分块文件模拟");
  assert.ok(await send.isEnabled());

  await upload("取消上传.txt", Buffer.from("合成取消"));
  await holdArrived;
  await page.getByRole("progressbar", { name: "上传进度 取消上传.txt" }).waitFor();
  await page.getByRole("button", { name: "取消上传", exact: true }).click();
  await page.getByText("已取消本次上传。", { exact: true }).waitFor();
  assert.equal(uploads.get(canceledId).name, "取消上传.txt");
  assert.equal(commits, 1);
  assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [390, 390]);
});

test("DS public sales catalog is visible while signed out and hides unavailable and internal details", { timeout: 30_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.session = { status: "signed_out" };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8_000);
  const start = Date.now();
  const version = "8f086736-e381-4308-aa20-031cb5c66f84";
  let priceReads = 0;
  await page.route("**/api/prices", route => {
    assert.equal(route.request().method(), "GET");
    assert.equal(route.request().headers()["x-ds-account-context"], undefined);
    if (++priceReads === 1) return route.fulfill({ status: 503, json: { error: "PRICE_CATALOG_UNAVAILABLE" } });
    const verified = { priceVersion: version, effectiveFrom: start, reviewedAt: start, validUntil: start + 60_000, fxVersion: null };
    return route.fulfill({ json: { verifiedAt: start, validUntil: start + 60_000, unavailableProviders: ["google"],
      rows: [
        { provider: "deepseek", model: "deepseek-flash", service: "chat_completions", meter: "cached_input", unit: "token",
          state: "published", units: "1000000", currency: "CNY", amount: "0.42", ...verified,
          samplePrivateMarker: "PRIVATE-PRICING-FIXTURE" },
        { provider: "deepseek", model: null, service: "standalone_ocr", meter: "pages", unit: "page",
          state: "unavailable", units: "1000", currency: "CNY" },
        { provider: "google", model: "gemini-test", service: "generate_content", meter: "cache_storage", unit: "token_hour",
          state: "unavailable", units: "1000000", currency: "CNY" },
        { provider: "google", model: "gemini-test", service: "generate_content", meter: "output", unit: "token",
          state: "published", units: "1000000", currency: "CNY", amount: "99.87", ...verified,
          effectiveFrom: start - 2_000, reviewedAt: start - 1_000, validUntil: start - 1 },
        { provider: "openai", model: "gpt-test", service: "responses", meter: "output", unit: "token",
          state: "published", units: "1000000", currency: "CNY", amount: "7/3", ...verified, fxVersion: "test-fx" },
        { provider: "openai", model: "gpt-test", service: "responses", meter: "reasoning", unit: "token",
          state: "included", units: "1000000", currency: "CNY", ...verified, fxVersion: "test-fx",
          billedInMeter: { provider: "openai", model: "gpt-test", service: "responses", meter: "output", unit: "token" },
          billedPriceVersion: "governing-test-version" },
      ] } });
  });

  await page.goto(origin + "/settings");
  await page.getByRole("tab", { name: "账户", exact: true }).click();
  const entry = page.getByRole("link", { name: "DS 价目表", exact: true });
  await entry.click();
  await page.getByRole("heading", { name: "DS 价目表", exact: true, level: 1 }).waitFor();
  await page.getByRole("alert").getByRole("button", { name: "重新加载" }).click();
  await page.getByRole("heading", { name: "DeepSeek Flash", exact: true }).waitFor();
  const flash = page.getByRole("table", { name: "DeepSeek Flash价目" });
  await flash.getByText("每 1,000,000 token", { exact: true }).waitFor();
  await flash.getByText("¥0.42", { exact: true }).click();
  await flash.getByText("生效时间", { exact: true }).waitFor();
  await flash.getByText(version, { exact: true }).waitFor();
  await flash.getByText("已核验", { exact: true }).waitFor();
  const tools = page.getByRole("table", { name: "DeepSeek 工具价目" });
  await tools.getByText("暂不可报价", { exact: true }).waitFor();
  assert.equal(await tools.getByText("¥0", { exact: true }).count(), 0);
  const expired = page.getByRole("table", { name: "Gemini · gemini-test价目" })
    .getByRole("row").filter({ has: page.getByRole("rowheader", { name: "输出", exact: true }) });
  await expired.getByText("暂不可报价").waitFor();
  assert.equal(await expired.getByText("¥99.87").count(), 0);
  const search = page.getByRole("searchbox", { name: "搜索价目表" });
  await search.fill("gemini 缓存存储");
  await page.getByText("每 1,000,000 token·小时", { exact: true }).waitFor();
  assert.equal(await page.getByRole("table").count(), 1);
  await search.fill("nothing-matches");
  await page.getByText("没有符合条件的计费项目。").waitFor();
  await page.getByRole("button", { name: "清除筛选" }).click();
  const provider = page.getByRole("button", { name: "供应商", exact: true });
  await provider.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  assert.equal(await provider.textContent(), "OpenAI");
  assert.equal(await provider.evaluate(node => node === document.activeElement), true);
  await page.getByRole("button", { name: "模型", exact: true }).click();
  await page.getByRole("option", { name: "gpt-test" }).click();
  await page.getByRole("button", { name: "业务类型", exact: true }).click();
  await page.getByRole("option", { name: "模型输入与输出" }).click();
  const openai = page.getByRole("table", { name: "OpenAI · gpt-test价目" });
  await openai.getByText("≈¥2.333333").click();
  await openai.getByText("7/3 元", { exact: true }).waitFor();
  await openai.getByText("test-fx", { exact: true }).first().waitFor();
  await openai.getByText("计入输出").click();
  await openai.getByText("governing-test-version").waitFor();
  assert.equal(await page.getByRole("table").count(), 1);
  const main = page.getByRole("main");
  assert.doesNotMatch(await main.innerText(), /PRIVATE-PRICING-FIXTURE|官方最高单价|供应商成本|毛利|×\s*2/u);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await main.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  }
});

test("Task 14 navigation keeps sidebar controls fixed and reads only the active account profile", { timeout: 90_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.catalog = largeCatalog();
  const conversations = Array.from({ length: 42 }, (_, index) => ({
    id: "synthetic-history-" + index, title: "侧栏历史 " + index + " 长标题".repeat(12), roleKey: "general",
    roleRef: "general", revision: 1, activeBranchId: "root", pinned: index === 0, archivedAt: null, deletedAt: null,
    createdAt: "2026-11-22T12:00:00.000Z", updatedAt: "2026-11-22T12:00:00.000Z",
  }));
  const capture = process.env.DS_TASK14_NAV_CAPTURE;
  if (capture) await (await import("node:fs/promises")).mkdir(capture, { recursive: true });

  for (const width of [320, 390, 768, 1280, 1920]) for (const theme of ["light", "dark"]) await t.test(width + "px " + theme, async () => {
    const mobile = width < 768;
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile, colorScheme: theme });
    page.setDefaultTimeout(6500);
    try {
      const queryStarted = Promise.withResolvers();
      const queryResponse = Promise.withResolvers();
      await page.route("**/api/history**", async route => {
        const query = new URL(route.request().url()).searchParams.get("q");
        if (query) {
          queryStarted.resolve(query);
          await queryResponse.promise;
        }
        await route.fulfill({ json: { items: query ? [conversations[1]] : conversations, nextCursor: null, recoveryDays: 30 } });
      });
      await page.goto(origin);
      await page.getByRole("button", { name: mobile ? "打开侧边栏" : "展开侧边栏" }).click();
      const aside = page.getByRole("complementary", { name: "对话侧边栏" });
      if (!mobile) await page.waitForFunction(() => document.querySelector(".sidebar").getBoundingClientRect().width === 261);
      const newChat = aside.locator(".sider-content").getByRole("button", { name: "开启新对话", exact: true });
      const settings = aside.getByRole("link", { name: "设置", exact: true });
      const history = aside.locator(".sider-list-wrap");
      const search = aside.getByRole("searchbox", { name: "搜索会话与消息" });
      await aside.getByRole("button", { name: conversations.at(-1).title, exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector(".sidebar").getBoundingClientRect().left === 0);
      const pinned = aside.getByRole("list", { name: "置顶对话", exact: true });
      const recent = aside.getByRole("list", { name: "最近对话", exact: true });
      await pinned.getByRole("button", { name: conversations[0].title, exact: true }).waitFor();
      assert.equal(await recent.getByRole("button", { name: conversations[0].title, exact: true }).count(), 0);
      assert.ok(await pinned.evaluate(node => parseFloat(getComputedStyle(node.parentElement).marginBottom) >= 10));
      assert.equal(await aside.getByText("新对话角色", { exact: true }).count(), 0);
      assert.equal(await aside.getByRole("link", { name: "管理后台", exact: true }).count(), 0);
      assert.equal(await aside.getByRole("button", { name: "角色管理", exact: true }).count(), 0);
      assert.equal(await aside.getByRole("button", { name: /^(归档|已删除)$/ }).count(), 0);
      await search.focus();
      assert.ok(await search.evaluate(input => {
        const scroller = input.closest(".sider-list-wrap");
        const control = input.getBoundingClientRect();
        const region = scroller.getBoundingClientRect();
        return control.left >= region.left && control.right <= region.right &&
          scroller.scrollWidth === scroller.clientWidth && Number.parseFloat(getComputedStyle(input).outlineOffset) <= 0;
      }));
      if (width === 1280 && theme === "light") {
        try {
          await recent.evaluate(node => { node.dataset.searchPersistence = "original"; });
          await search.fill("侧栏历史 1");
          assert.equal(await queryStarted.promise, "侧栏历史 1");
          assert.equal(await recent.getAttribute("data-search-persistence"), "original");
          assert.equal(await search.evaluate(node => document.activeElement === node), true);
        } finally { queryResponse.resolve(); }
        await aside.getByRole("list", { name: "历史结果", exact: true }).getByRole("button", { name: conversations[1].title, exact: true }).waitFor();
        assert.equal(await search.evaluate(node => document.activeElement === node), true);
        await search.fill("");
        await recent.getByRole("button", { name: conversations.at(-1).title, exact: true }).waitFor();
      }
      const positions = [await newChat.boundingBox(), await settings.boundingBox()];
      assert.ok(await history.evaluate(node => node.scrollHeight > node.clientHeight));
      const scrollTop = await history.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
      assert.ok(scrollTop > 200);
      assert.deepEqual([await newChat.boundingBox(), await settings.boundingBox()], positions);
      assert.equal(await aside.evaluate(node => getComputedStyle(node).transitionDuration.split(",")[0].trim()), "0.2s");
      if (capture) await page.screenshot({ path: join(capture, "sidebar-" + width + "-" + theme + ".png") });
      if (mobile) {
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "打开侧边栏" }).waitFor();
      } else {
        const expandedBackground = await aside.evaluate(node => getComputedStyle(node).backgroundColor);
        await aside.getByRole("button", { name: "收起侧边栏" }).click();
        const expanded = page.getByRole("button", { name: "展开侧边栏" });
        await expanded.waitFor();
        await page.waitForFunction(() => document.querySelector(".sidebar").getBoundingClientRect().width === 84);
        assert.notEqual(await aside.evaluate(node => getComputedStyle(node).backgroundColor), expandedBackground);
        assert.equal(await aside.getByRole("searchbox").count(), 0);
        assert.equal(await newChat.count(), 0);
        assert.equal(await aside.locator(".sider-rail").getByRole("button", { name: "开启新对话", exact: true }).count(), 1);
        if (capture) await page.screenshot({ path: join(capture, "rail-" + width + "-" + theme + ".png") });
        await expanded.click();
        await page.waitForFunction(() => document.querySelector(".sidebar").getBoundingClientRect().width === 261);
      }
      if (mobile) await page.getByRole("button", { name: "打开侧边栏" }).click();
      assert.equal(await history.evaluate(node => node.scrollTop), scrollTop);
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.ok(await aside.evaluate(node => Number.parseFloat(getComputedStyle(node).transitionDuration) < 0.001));
      const preserveDraft = width === 1280 && theme === "light";
      if (preserveDraft) await page.locator("#draft").fill("这段草稿在设置关闭后应保留。");
      await settings.press("Enter");
      const settingsDialog = page.getByRole("dialog", { name: "设置", exact: true });
      const dialogBounds = await settingsDialog.boundingBox();
      assert.ok(dialogBounds && dialogBounds.x >= 0 && dialogBounds.x + dialogBounds.width <= width);
      if (mobile) assert.ok(dialogBounds.y + dialogBounds.height >= 843);
      else assert.equal(Math.round(dialogBounds.width), Math.min(760, width - 32));
      await settingsDialog.getByRole("tab", { name: "账户", exact: true }).click();
      for (const label of ["账户", "管理后台", "用量记录"]) await settingsDialog.getByRole("link", { name: label, exact: true }).waitFor();
      const walletLink = settingsDialog.getByRole("link", { name: "余额", exact: true });
      await walletLink.waitFor();
      assert.equal(await walletLink.getAttribute("href"), "/wallet");
      await settingsDialog.getByRole("tab", { name: "数据管理", exact: true }).click();
      for (const label of ["聊天管理", "资料空间", "用户记忆"]) await settingsDialog.getByRole("link", { name: label, exact: true }).waitFor();
      if (capture) await page.screenshot({ path: join(capture, "settings-data-" + width + "-" + theme + ".png") });
      await settingsDialog.getByRole("tab", { name: "通用设置", exact: true }).click();
      const themeSelector = page.getByRole("radiogroup", { name: "主题", exact: true });
      assert.equal(await themeSelector.getByRole("radio", { name: "跟随系统", exact: true }).isChecked(), true);
      assert.equal(await themeSelector.getByRole("radio").count(), 3);
      if (width === 390 && theme === "dark") {
        await themeSelector.getByRole("radio", { name: "深色", exact: true }).press("Space");
        await page.emulateMedia({ colorScheme: "light" });
        await page.reload();
        assert.equal(await themeSelector.getByRole("radio", { name: "深色", exact: true }).isChecked(), true);
        assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
        await themeSelector.getByRole("radio", { name: "跟随系统", exact: true }).press("Space");
        await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
        await page.emulateMedia({ colorScheme: "dark" });
        await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
      }
      if (mobile) await page.waitForFunction(() => getComputedStyle(document.querySelector(".sidebar")).visibility === "hidden");
      if (capture) await page.screenshot({ path: join(capture, "settings-" + width + "-" + theme + ".png") });
      const closeSettings = async () => {
        await settingsDialog.getByRole("button", { name: "关闭", exact: true }).click();
        await settingsDialog.waitFor({ state: "hidden" });
        // Native dialog dismissal can focus the trigger before the route restores it on the next frame.
        await page.evaluate(() => new Promise(requestAnimationFrame));
        const returnTarget = mobile ? page.getByRole("button", { name: "打开侧边栏", exact: true }) : settings;
        await returnTarget.and(page.locator(":focus")).waitFor();
      };
      await closeSettings();
      if (preserveDraft) {
        assert.equal(await page.locator("#draft").inputValue(), "这段草稿在设置关闭后应保留。");
        await page.locator("#draft").fill("");
      }
      const persona = page.getByRole("button", { name: /^角色，/ });
      await persona.waitFor();
      assert.equal(await persona.count(), 1);
      const shortcut = page.getByRole("button", { name: "主题，跟随系统", exact: true });
      const [roleBounds, shortcutBounds, newChatBounds] = await Promise.all([
        persona.boundingBox(), shortcut.boundingBox(), page.getByRole("button", { name: "快速新建对话", exact: true }).boundingBox(),
      ]);
      assert.ok(roleBounds.x + roleBounds.width <= shortcutBounds.x && shortcutBounds.x + shortcutBounds.width <= newChatBounds.x);
      await shortcut.press("ArrowDown");
      const shortcutMenu = page.locator(".theme-shortcut-options");
      await shortcutMenu.locator("button:focus").waitFor();
      assert.equal(await shortcutMenu.getByRole("button", { name: "跟随系统", exact: true }).getAttribute("aria-pressed"), "true");
      await page.keyboard.press("Escape");
      await shortcutMenu.waitFor({ state: "hidden" });
      assert.equal(await shortcut.evaluate(node => document.activeElement === node), true);
      if (width === 1280 && theme === "light") {
        await shortcut.click();
        await shortcutMenu.getByRole("button", { name: "深色", exact: true }).click();
        await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
        await settings.click();
        assert.equal(await themeSelector.getByRole("radio", { name: "深色", exact: true }).isChecked(), true);
        await themeSelector.getByRole("radio", { name: "浅色", exact: true }).press("Space");
        await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
        await closeSettings();
        await page.getByRole("button", { name: "主题，浅色", exact: true }).waitFor();
        assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
      }
      await persona.press("ArrowDown");
      if (capture) await page.screenshot({ path: join(capture, "persona-" + width + "-" + theme + ".png") });
      await page.getByRole("button", { name: "角色管理", exact: true }).press("Enter");
      await page.getByRole("dialog", { name: "角色管理", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("dialog", { name: "角色管理", exact: true }).waitFor({ state: "hidden" });
      await persona.click();
      await page.getByRole("button", { name: "编程助手", exact: true }).click();
      await page.getByRole("button", { name: "角色，编程助手", exact: true }).waitFor();
      await page.getByRole("button", { name: "快速新建对话", exact: true }).click();
      await page.getByRole("button", { name: "角色，编程助手", exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, "");
      assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [width, width]);
    } finally { await page.close(); }
  });

  const page = await browser.newPage({ viewport: { width: 1280, height: 844 } });
  page.setDefaultTimeout(7000);
  t.after(() => page.close());
  let actor = { ...session, userId: "fixture-a", accountContext: "scope-a", ownershipAvailable: false };
  let sessionGate = Promise.withResolvers();
  const profileReads = [];
  await page.route("**/api/auth/session", async route => {
    await sessionGate.promise;
    return route.fulfill({ json: actor });
  });
  await page.route("**/api/auth/account", route => {
    const { context, operation } = route.request().postDataJSON();
    assert.equal(context, actor.accountContext);
    if (operation === "profile") {
      profileReads.push(context);
      return route.fulfill({ json: { username: "用户资料 " + context, revision: "r1", username_editable: true } });
    }
    return route.fulfill({ json: { email: "", mfa_method: "none", enrollment_enabled: false, email_sending_enabled: false, sessions: [] } });
  });
  await page.goto(origin + "/account", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "账户", exact: true }).waitFor();
  await page.locator(".account-skeleton").waitFor();
  assert.equal(await page.getByText(/用户资料 scope-/).count(), 0);
  if (capture) await page.screenshot({ path: join(capture, "slow-account-1280-light.png") });
  sessionGate.resolve();
  await page.getByText("账号名 用户资料 scope-a", { exact: true }).waitFor();
  await page.getByRole("link", { name: "返回聊天", exact: true }).click();
  await page.locator("aside").getByRole("link", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "账户", exact: true }).click();
  await page.getByRole("dialog", { name: "设置", exact: true }).getByRole("link", { name: "账户", exact: true }).click();
  await page.getByText("账号名 用户资料 scope-a", { exact: true }).waitFor();
  assert.deepEqual(profileReads, ["scope-a"]);
  actor = { ...actor, userId: "fixture-b", accountContext: "scope-b" };
  sessionGate = Promise.withResolvers();
  await page.evaluate(() => {
    const channel = new BroadcastChannel("ds-session-changed");
    channel.postMessage("changed");
    channel.close();
  });
  await page.locator(".account-skeleton").waitFor();
  assert.equal(await page.getByText("账号名 用户资料 scope-a", { exact: true }).count(), 0);
  sessionGate.resolve();
  await page.getByText("账号名 用户资料 scope-b", { exact: true }).waitFor();
  assert.deepEqual(profileReads, ["scope-a", "scope-b"]);

  await page.route("**/api/auth/account", route => {
    const { operation } = route.request().postDataJSON();
    assert.ok(["profile", "security"].includes(operation), "A restricted Preview must never submit Aeris security operations.");
    return route.fulfill({ status: 403, json: { error: "AERIS_ACCOUNT_PREVIEW_RESTRICTED" } });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  const security = page.getByRole("region", { name: "Aeris 账户资料与安全" });
  await security.getByText("当前预览使用合成身份。Aeris 账户资料读取和安全设置更改在此不可用。").waitFor();
  assert.equal(await security.getByLabel("当前密码").count(), 0);
  assert.equal(await security.getByRole("button", { name: "刷新资料" }).count(), 0);
  assert.equal(await page.getByText(/用户资料 scope-/).count(), 0);

  sessionGate = Promise.withResolvers();
  t.after(() => sessionGate.resolve());
  let adminChecks = 0;
  const modelLookup = Promise.withResolvers();
  await page.route("**/api/admin/session", route => {
    adminChecks++;
    return route.fulfill({ json: { role: "super_admin", context: "current-admin-scope" } });
  });
  await page.route("**/api/admin/models", route => {
    modelLookup.resolve(route.request().headers()["x-ds-admin-context"]);
    return route.fulfill({ json: { connections: [] } });
  });
  await page.goto(origin + "/admin", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "管理后台", exact: true }).waitFor();
  await page.getByRole("status").getByText("正在核验当前会话…", { exact: true }).waitFor();
  assert.equal(adminChecks, 0);
  assert.equal(await page.getByRole("button", { name: "模型接入", exact: true }).count(), 0);
  sessionGate.resolve();
  const modelTab = page.getByRole("button", { name: "模型接入", exact: true });
  await modelTab.click();
  assert.equal(await modelLookup.promise, "current-admin-scope");
  assert.equal(await modelTab.getAttribute("aria-pressed"), "true");
});

test("Task 15 ordinary local composer confirms extraction and reads the saved result outside free chat", { timeout: 45_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.canAdmin = false;
  const freeModel = model("deepseek-flash", "合成免费聊天模型", "deepseek", {
    recommended: true, fileCapability: { status: "unavailable" },
  });
  const localFiles = { formats: ["txt", "md", "csv", "xlsx"], inputMode: "text-only",
    maxBytes: 2 * 1024 * 1024, maxBytesByFormat: { txt: 65536, md: 65536, csv: 65536, xlsx: 2 * 1024 * 1024 } };
  const page = await browser.newPage({ viewport: { width: 1180, height: 850 } });
  page.setDefaultTimeout(9_000);
  const name = "本地海运附注.md";
  const original = "这份 Markdown 的原始文本。";
  const derived = "合成提取结果\n金额：<strong>6027</strong> & 明细";
  const time = new Date().toISOString();
  let conversation, file;
  let creates = 0, uploads = 0, reads = 0;
  let delayConversationDetail = true;
  const finishUpload = Promise.withResolvers();
  t.after(() => finishUpload.resolve());
  await page.route("**/api/chat/models", route => route.fulfill({ json: {
    models: [freeModel], usage: { mode: "free", freeModelId: freeModel.id, thinking: "off" }, localFiles,
  } }));
  await page.route("**/api/history**", route => {
    const request = route.request();
    if (request.method() === "POST") {
      creates++;
      const { id } = request.postDataJSON();
      conversation = { id, roleKey: "general", activeBranchId: "root", revision: 1, title: "普通账号文件提取",
        pinned: false, archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time };
      return route.fulfill({ json: { conversation } });
    }
    if (new URL(request.url()).pathname === "/api/history") {
      return route.fulfill({ json: { items: conversation ? [conversation] : [], nextCursor: null, recoveryDays: 30 } });
    }
    if (delayConversationDetail) return route.fulfill({ status: 503, json: { error: "HISTORY_UNAVAILABLE" } });
    return route.fulfill({ json: { conversation, branchId: "root", messages: [], nextCursor: null,
      branches: [{ id: "root", parentBranchId: null, forkMessageId: null, createdAt: time }] } });
  });
  await page.route("**/api/chat/files**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    assert.equal(url.searchParams.get("conversationId"), conversation.id);
    assert.equal(request.headers()["x-ds-account-context"], session.accountContext);
    if (url.pathname === "/api/chat/files" && request.method() === "GET") {
      return route.fulfill({ json: { files: file ? [file] : [] } });
    }
    if (url.pathname === "/api/chat/files/local" && request.method() === "POST") {
      uploads++;
      const payload = new Response(request.postDataBuffer(), { headers: { "Content-Type": request.headers()["content-type"] } });
      const form = await payload.formData();
      assert.deepEqual([...form.keys()].sort(), ["file", "id"]);
      assert.match(form.get("id"), /^[a-f0-9-]{36}$/u);
      assert.equal(form.get("file").name, name);
      assert.equal(await form.get("file").text(), original);
      file = { id: form.get("id"), name, bytes: form.get("file").size, kind: "text", format: "md",
        status: "ready", expiresAt: Math.floor(Date.now() / 1000) + 600, billingStatus: "not_billable", localTextAvailable: true };
      await finishUpload.promise;
      return route.fulfill({ json: { file } });
    }
    assert.equal(request.method(), "GET");
    assert.equal(url.pathname, "/api/chat/files/" + file.id + "/text");
    reads++;
    return route.fulfill({ json: { name, text: derived, truncated: true } });
  });

  await page.goto(origin);
  const picker = page.locator('input[type="file"][aria-label="选择分析文件"]');
  const preview = page.getByRole("dialog", { name: "附件预览", exact: true });
  const sample = { name, mimeType: "text/markdown", buffer: Buffer.from(original) };
  await picker.setInputFiles(sample);
  await preview.getByText(original, { exact: true }).waitFor();
  await preview.getByRole("button", { name: "提取文字", exact: true }).waitFor();
  await preview.getByRole("button", { name: "取消", exact: true }).click();
  await preview.waitFor({ state: "hidden" });
  assert.deepEqual([creates, uploads, reads], [0, 0, 0]);
  await picker.setInputFiles(sample);
  const uploadReceived = page.waitForRequest(request => request.method() === "POST"
    && new URL(request.url()).pathname === "/api/chat/files/local");
  await preview.getByRole("button", { name: "提取文字", exact: true }).click();
  await uploadReceived;
  const progress = page.getByRole("progressbar", { name: "上传进度 " + name });
  await progress.waitFor();
  finishUpload.resolve();
  await progress.waitFor({ state: "hidden" });
  delayConversationDetail = false;
  await page.getByRole("button", { name: "刷新对话", exact: true }).click();
  await page.getByText("文字已提取。请打开附件列表查看。", { exact: true }).waitFor();
  assert.deepEqual([creates, uploads, reads], [1, 1, 0]);
  assert.equal(await page.getByRole("list", { name: "本次使用的附件" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "使用附件 " + name, exact: true }).count(), 0);
  const readSavedText = async () => {
    const summary = page.getByText("管理附件（1）", { exact: true });
    if (!await summary.evaluate(node => node.parentElement.open)) await summary.click();
    await page.getByRole("button", { name: "查看提取文字 " + name, exact: true }).click();
    const reader = page.getByRole("dialog", { name: "提取的文字", exact: true });
    const text = reader.getByLabel("附件提取文字", { exact: true });
    await text.waitFor();
    assert.equal(await text.textContent(), derived);
    assert.equal(await text.locator("strong").count(), 0);
    await reader.getByText("只显示已提取的部分内容。", { exact: true }).waitFor();
    await reader.getByRole("button", { name: "关闭", exact: true }).click();
    await reader.waitFor({ state: "hidden" });
  };
  await readSavedText();
  await page.reload();
  await readSavedText();
  assert.deepEqual([creates, uploads, reads, state.chatInputs.length], [1, 1, 2, 0]);
});
test("Task 26 optional reference quote binds confirmation, cancellation, retry and priced usage", { timeout: 60_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.catalog = [model("deepseek-flash", "DeepSeek Flash", "deepseek")];
  const meter = { provider: "deepseek", model: "deepseek-flash", service: "chat_completions", meter: "output", unit: "token" };
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 });
    page.setDefaultTimeout(7000);
    const preflights = [];
    const dispatch = [];
    let unavailable = false;
    await page.route("**/api/chat", route => {
      const request = route.request();
      const headers = request.headers();
      const body = request.postDataJSON();
      if (headers["x-ds-chat-quote"] === "1") {
        assert.equal(body.modelId, "deepseek-flash");
        assert.equal(headers["x-ds-account-context"], session.accountContext);
        preflights.push(request.postData());
        return route.fulfill({ status: unavailable ? 409 : 200, json: unavailable ? { error: "PRICE_QUOTE_SCOPE_UNAVAILABLE" }
          : { quoteId: "public-quote-1", expiresAt: Date.now() + 60_000, estimatedAmount: null, maximumAmount: "7/8", currency: "CNY",
            lines: [{ meter, maximumUnits: "20000", priceVersion: "version-1", fxVersion: null }] } });
      }
      dispatch.push({ body: request.postData(), quote: headers["x-ds-quote-id"] });
      return route.continue();
    });
    await page.goto(origin);
    const optIn = page.getByRole("checkbox", { name: "发送和使用语音前查看参考报价" });
    assert.equal(await optIn.isChecked(), false);
    await optIn.check();
    const prompt = page.getByRole("textbox", { name: "消息", exact: true });
    const send = page.getByRole("button", { name: "发送消息" });
    const quoteDialog = page.getByRole("dialog", { name: "本次参考报价" });
    await prompt.fill("价格测试");
    await send.click();
    await quoteDialog.getByText("¥7/8", { exact: true }).waitFor();
    await quoteDialog.getByText("计费详情", { exact: true }).click();
    await quoteDialog.getByText("价格版本 version-1", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByText("已取消本次操作。").waitFor();
    assert.equal(await prompt.inputValue(), "价格测试");
    assert.equal(dispatch.length, 0);
    unavailable = true;
    await send.click();
    await page.getByText(/当前组合暂不可报价/u).waitFor();
    assert.equal(dispatch.length, 0);
    unavailable = false;
    await send.click();
    await quoteDialog.getByRole("button", { name: "继续", exact: true }).click();
    await page.getByText(/模拟回复首段与尾段/u).waitFor();
    assert.equal(preflights.length, 3);
    assert.deepEqual(dispatch, [{ body: preflights.at(-1), quote: "public-quote-1" }]);

    await page.route("**/api/account/usage*", route => {
      const calls = new URL(route.request().url()).searchParams.get("view") === "calls";
      assert.equal(route.request().headers()["x-ds-account-context"], session.accountContext);
      return route.fulfill({ json: { nextCursor: null, records: calls ? [{ id: "call-1", activity: "chat",
        createdAt: Date.now(), provider: "deepseek", model: "deepseek-flash", status: "completed",
        meters: [{ meter: "output", unit: "token", units: "2" }], billing: { state: "no_charge", chargedAmount: null },
        sale: { state: "calculated", estimated: null, maximum: "7/8", calculated: "0.000032",
          lines: [{ meter: "output", unit: "token", priceVersion: "version-1", fxVersion: null, billedPriceVersion: null,
            maximumUnits: "20000", measuredUnits: "2", calculated: "0.000032" }] } }] : [] } });
    });
    await page.goto(origin + "/usage");
    await page.getByRole("button", { name: "调用明细" }).click();
    await page.getByText("¥0.000032", { exact: true }).waitFor();
    await page.getByText("未扣款", { exact: true }).waitFor();
    await page.getByText("计量明细与价格版本").click();
    await page.getByText("价格版本 version-1").waitFor();
    assert.equal(await page.locator("main").evaluate(node => node.clientWidth >= node.scrollWidth), true);
    await page.close();
  }
});

test("Task 28 wallet authorization and optional quote preserve locked CNY rates", { timeout: 30_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  state.canAdmin = false;
  const flash = model("deepseek-flash", "DeepSeek Flash", "deepseek", { recommended: true });
  state.catalog = [flash];
  const page = await browser.newPage({ viewport: { width: 1280, height: 844 } });
  page.setDefaultTimeout(7_000);
  const dispatch = [];
  let pricedLines = false;
  let quotaAlmostUsed = false;
  let authorized = true;
  const month = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit" }).format(new Date());
  await page.route("**/api/chat/models", route => route.fulfill({ json: {
    models: [flash], usage: { mode: "free", freeModelId: flash.id, thinking: "low" }, walletCharging: true,
    freeQuota: { month, timeZone: "Asia/Hong_Kong", questions: quotaAlmostUsed ? 4 : 5, tokens: 1000, questionLimit: 5, tokenLimit: 1000000 },
  } }));
  let quotedBody;
  await page.route("**/api/chat", route => {
    const request = route.request();
    const headers = request.headers();
    assert.equal(headers["x-ds-wallet-charge"], "1");
    if (!authorized) return route.fulfill({ status: 403, json: { error: "WALLET_AUTHORIZATION_REQUIRED" } });
    if (headers["x-ds-chat-quote"] === "1") {
      quotedBody = request.postData();
      return route.fulfill({ json: {
        quoteId: "wallet-quote-1", currency: "CNY", payment: "wallet", expiresAt: Date.now() + 60_000,
        estimatedAmount: null, maximumAmount: "0.003334",
        lines: [{ meter: { provider: "deepseek", model: flash.id, service: "chat_completions", meter: "output", unit: "token" },
          maximumUnits: "2000", priceVersion: "lock-1", fxVersion: null,
          ...(pricedLines ? { unitPriceYuan: "1/600000", maximumAmount: "1/300" } : {}) }],
      } });
    }
    if (headers["x-ds-quote-id"]) assert.equal(request.postData(), quotedBody);
    dispatch.push({ quote: headers["x-ds-quote-id"], wallet: headers["x-ds-wallet-charge"] });
    return route.continue();
  });

  await page.goto(origin);
  const prompt = page.getByRole("textbox", { name: "消息", exact: true });
  const send = page.getByRole("button", { name: "发送消息" });
  const optIn = page.getByRole("checkbox", { name: "发送和使用语音前查看参考报价" });
  await optIn.check();
  await prompt.fill("继续聊天");
  await send.click();
  await page.getByText(/当前无法核实报价/u).waitFor();
  assert.equal(await prompt.inputValue(), "继续聊天");
  assert.deepEqual(dispatch, []);

  pricedLines = true;
  await send.click();
  const quoteDialog = page.getByRole("dialog", { name: "本次消费报价" });
  await quoteDialog.getByText("¥0.003334", { exact: true }).waitFor();
  const line = quoteDialog.getByText("价格版本 lock-1", { exact: true });
  assert.equal(await line.isVisible(), false);
  await quoteDialog.getByText("计费详情", { exact: true }).click();
  await line.waitFor();
  await quoteDialog.getByText(/单价 ¥1\/600000\/Token · 上限 ¥1\/300/u).waitFor();
  await quoteDialog.getByRole("button", { name: "继续", exact: true }).click();
  await page.getByText(/模拟回复首段与尾段/u).waitFor();
  assert.deepEqual(dispatch, [{ quote: "wallet-quote-1", wallet: "1" }]);

  quotaAlmostUsed = true;
  authorized = false;
  dispatch.length = 0;
  await page.goto(origin);
  assert.equal(await optIn.isChecked(), false);
  await prompt.fill("输入超过剩余免费用量");
  await send.click();
  const authorization = page.getByRole("dialog", { name: "需要钱包消费授权" });
  await authorization.getByRole("button", { name: "打开余额设置" }).waitFor();
  assert.deepEqual(dispatch, []);
  await authorization.getByRole("button", { name: "取消", exact: true }).click();

  authorized = true;
  await prompt.fill("授权后继续聊天");
  await send.click();
  await page.getByText(/模拟回复首段与尾段/u).waitFor();
  assert.deepEqual(dispatch, [{ quote: undefined, wallet: "1" }]);
  assert.equal(await quoteDialog.count(), 0);
});

test("GPT grant feedback keeps the selected model at narrow and desktop widths", async t => {
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless:true, executablePath:process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const { origin, state } = await startFixture(t);
  const expired = "本期 GPT 赠额已用完，请在下期赠额到账后再试。";
  const pending = "本期 GPT 赠额尚未到账或核验，请稍后再试。";
  for (const width of [390,1280]) {
    const page = await browser.newPage({viewport:{width,height:844},hasTouch:width===390,isMobile:width===390});
    page.setDefaultTimeout(6000);
    t.after(() => page.close());
    state.catalog = [model("gpt-5.4-mini","GPT-5.4 mini","openai",{
      recommended:true, family:"GPT", budgetNotice:"OPENAI_BUDGET_PERIOD_UNAVAILABLE",
      thinkingCapability:{...fixtureThinking("google"),protocol:"openai-responses"},
    })];
    const sent = [];
    state.chatStream = (response,input) => {
      sent.push(input.modelId);
      json(response,{error:"OPENAI_BUDGET_UNVERIFIED"},503);
    };
    await page.goto(origin);
    await page.getByText(expired,{exact:true}).first().waitFor();
    await page.getByRole("textbox",{name:"消息",exact:true}).fill("合成请求");
    await page.getByRole("button",{name:"发送消息"}).click();
    await page.getByText(pending,{exact:true}).first().waitFor();
    assert.equal(await page.getByText(expired,{exact:true}).count(),0);
    assert.deepEqual(sent,["gpt-5.4-mini"]);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if (process.env.GPT_CAPTURE) await page.screenshot({path:join(process.env.GPT_CAPTURE,"ds-"+width+".png")});
  }
});
