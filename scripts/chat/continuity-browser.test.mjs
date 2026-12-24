// Run on the built frontend with in-process API fixtures. No origin is contacted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sessionChangeChannel } from "../../src/account-api.ts";

const { chromium, firefox, webkit } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
const compiled = fileURLToPath(new URL("../../dist", import.meta.url));
const evidence = process.env.DS_UI_EVIDENCE;
const origin = "https://ds.invalid";
const text = "最近有点累。我们能聊一会儿吗？";
const lines = "想拍几张照片。\n也想在咖啡店读一会儿书。\n最好少走台阶。\n如果下雨怎么办？\n我只有半天时间。";
const stamp = new Date().toISOString();
const title = "从码头走到山顶，哪条路线适合带相机？";
const conversation = { id: randomUUID(), title, roleKey: "general", roleRef: "general", revision: 2,
  activeBranchId: randomUUID(), pinned: false, archivedAt: null, deletedAt: null, createdAt: stamp, updatedAt: stamp };
const model = { id: randomUUID(), name: "DeepSeek V4 Flash", provider: "deepseek", externalId: "deepseek-flash",
  category: "everyday", family: null, version: "V4", recommended: true, sortOrder: 1, availability: "ready",
  thinkingCapability: { version: "test", protocol: "deepseek-chat-completions", status: "supported",
    levels: ["low", "high"], canDisable: true, defaultBehavior: "off", budget: null },
  webCapability: { status: "supported", modes: ["search"], platform: true } };
const detail = { conversation, branchId: conversation.activeBranchId, branches: [{ id: conversation.activeBranchId,
  parentBranchId: null, forkMessageId: null, createdAt: stamp }], nextCursor: null, conversationMemoryAvailable: true,
  messages: [{ id: randomUUID(), role: "user", content: title, createdAt: stamp, attemptCursor: null,
    attempts: [{ id: randomUUID(), model, persona: "general", roleRef: "general", state: "done",
      thinkingSelection: { choice: "off", version: "test" }, thinking: "", errorCode: null, retryOf: null,
      createdAt: stamp, updatedAt: stamp, upstreamAcceptedAt: stamp, contextOmitted: 0,
      answer: "我会选 **沿海步道**。带着相机慢慢走，遇到喜欢的光线就停一会儿。\n\n"
        + "## 两条走法的区别\n\n沿海步道约四十五分钟。一早能拍到旧码头的倒影和靠岸的船只。\n\n"
        + "林荫小路约三十分钟，坡度稍缓。午后，半山亭附近的树影会很好看。\n\n"
        + "## 如果下雨\n\n从码头出发，先去展览馆，再沿骑楼走到书店。雨停了，可以去码头旁边拍拍水面的倒影。\n\n"
        + "出发前给电池充好电。至于相机，我会只带一支轻便的定焦镜头。" }] }] };

function catalog(questions = 5) {
  const timeZone = "Asia/Hong_Kong";
  return { models: [model, { ...model, id: randomUUID(), name: "DeepSeek Pro", externalId: "deepseek-pro" }],
    usage: { mode: "free", freeModelId: model.id, thinking: "off" },
    freeQuota: { month: new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", timeZone }).format(new Date()),
      timeZone, questions, questionLimit: 5, tokens: 500, tokenLimit: 1000000 },
    localFiles: { formats: ["text/plain"] }, walletCharging: true, directCharging: true, temporaryChatAvailable: true };
}

const guest = { status: "signed_out" };
function user() {
  return { status: "authenticated", userId: randomUUID(), accountContext: randomUUID(),
    expiresAt: Math.floor(Date.now() / 1000) + 3600, admissionRequired: false, aerisOrigin: "https://aeris.invalid" };
}

async function setup(browser, { width = 390, height = 844, colorScheme = "light", reducedMotion = "no-preference",
  session = guest, models = catalog(), video } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1,
    hasTouch: width < 768, isMobile: width < 768 && browser.browserType() !== firefox, colorScheme, reducedMotion,
    locale: "zh-CN", timezoneId: "Asia/Hong_Kong", serviceWorkers: "block",
    recordVideo: video ? { dir: evidence, size: { width, height } } : undefined });
  const responses = { "/api/auth/account": { username: "test", username_editable: false, revision: "1" },
    "/api/chat/files": { files: [] }, "/api/auth/session": session, "/api/admin/session": { role: "user" },
    "/api/roles": { roles: [], defaultRoleRef: null, nextCursor: null }, "/api/voice": { enabled: true, mode: "synthetic" },
    "/api/chat/models": models, "/api/history": { items: [conversation], nextCursor: null, recoveryDays: 30 },
    ["/api/history/" + conversation.id]: detail };
  const errors = [];
  const requests = [];
  await context.route("**/*", route => {
    const request = route.request();
    const { origin: site, pathname } = new URL(request.url());
    if (site !== origin) return route.abort();
    if (pathname.startsWith("/api/")) {
      requests.push(request);
      if (pathname === "/api/auth/account" && request.postDataJSON().operation !== "profile") {
        return route.fulfill({ json: { email: "", mfa_method: "none", enrollment_enabled: false,
          email_sending_enabled: false, sessions: [] } });
      }
      const json = responses[pathname === "/api/auth/session/activity" ? "/api/auth/session" : pathname];
      if (json) return route.fulfill({ json });
      return route.fulfill({ status: 404, json: {} });
    }
    if (request.resourceType() === "document") return route.fulfill({ path: join(compiled, "index.html") });
    if (!/^\/(assets|brand)\/[\w.-]+$/u.test(pathname)) return route.abort();
    return route.fulfill({ path: join(compiled, pathname) });
  });
  await context.routeWebSocket("**/*", socket => socket.close());
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  const draft = page.locator("#draft");
  const button = name => page.getByRole("button", { name, exact: typeof name === "string" });
  const login = page.getByRole("link", { name: "登录后使用聊天" });
  async function go(saved = false) {
    const url = origin + (saved ? "/#chat=" + conversation.id : "/");
    if (page.url() === url) await page.reload();
    else await page.goto(url);
    if (saved) await page.getByRole("heading", { name: title }).waitFor();
    if (responses["/api/auth/session"] === guest) await login.waitFor();
    else await button(/^模型，DeepSeek/).waitFor();
  }
  async function close() {
    await context.close();
    assert.deepEqual(errors, []);
  }
  return { context, page, draft, login, button, go, close, responses, requests };
}

async function capture(browser, phase) {
  const results = {};
  const shot = async (page, id) => {
    await page.waitForTimeout(320);
    await page.screenshot({ path: join(evidence, id + "-" + phase + ".png") });
  };
  const { page, draft, login, button, go, close } = await setup(browser, { reducedMotion: "reduce" });
  await go();
  await draft.fill(text);
  await login.tap();
  await page.getByRole("link", { name: "返回聊天" }).tap();
  await login.waitFor();
  await shot(page, "D01");
  results.D01 = { characters: (await draft.inputValue()).length };
  await draft.fill(text);
  await button(/^角色，/).tap();
  await button("写作助手").tap();
  await button("快速新建对话").tap();
  await shot(page, "D02");
  results.D02 = { characters: (await draft.inputValue()).length, undo: await button("撤销新建").count() };
  await button("打开侧边栏").tap();
  await page.waitForTimeout(300);
  results.D04 = { focus: await page.evaluate(() => document.activeElement.ariaLabel || document.activeElement.tagName) };
  await page.keyboard.press("Tab");
  await page.keyboard.press("Escape");
  await shot(page, "D04");
  results.D04.open = await page.locator("#sidebar[data-open]").count();
  await close();
  const chat = await setup(browser, { width: 360, height: 800, session: user(), colorScheme: "dark" });
  await chat.go(true);
  await shot(chat.page, "D03");
  results.D03 = await chat.page.locator(".chat-option-value").evaluate(el => ({
    label: el.innerText, width: el.clientWidth, needed: el.scrollWidth,
    billing: document.querySelector(".chat-composer-help").innerText }));
  await chat.draft.fill(lines);
  await chat.page.setViewportSize({ width: 360, height: 465 });
  await shot(chat.page, "D05");
  results.D05 = await chat.page.locator(".live-chat-scroll").boundingBox();
  await chat.close();
  console.log(phase, results);
  await writeFile(join(evidence, "D-" + phase + ".json"), JSON.stringify(results, null, 2));
}

async function record(browser) {
  const { page, draft, login, button, go, close, responses } = await setup(browser, { video: true });
  const video = page.video();
  const pause = () => page.waitForTimeout(800);
  try {
    await go();
    await draft.tap();
    for (const part of ["最近有点累。", "我们能聊一会儿吗？"]) {
      await page.keyboard.insertText(part);
      await pause();
    }
    await login.tap();
    await pause();
    await page.getByRole("link", { name: "返回聊天" }).tap();
    await pause();
    await button(/^角色，/).tap();
    await pause();
    await button("写作助手").tap();
    await pause();
    await button("快速新建对话").tap();
    await pause();
    await button("撤销新建").tap();
    await pause();
    await button("打开侧边栏").tap();
    await pause();
    await page.keyboard.press("Tab");
    await pause();
    await page.keyboard.press("Escape");
    await pause();
    await draft.fill("");
    responses["/api/auth/session"] = user();
    await page.emulateMedia({ colorScheme: "dark" });
    await page.reload();
    await buttonReady(page);
    await go(true);
    await buttonReady(page);
    await pause();
    await page.locator(modelButton).tap();
    await pause();
    await button("高").tap();
    await pause();
    await page.keyboard.press("Escape");
    await pause();
    await page.locator(".ds-quote-choice").tap();
    await pause();
    await draft.fill(lines);
    await pause();
    await page.setViewportSize({ width: 360, height: 465 });
    await pause();
    await pause();
    await page.setViewportSize({ width: 390, height: 844 });
    await pause();
  } finally { await close(); }
  await rename(await video.path(), join(evidence, "D-after.webm"));
}

const modelButton = "button.model-picker-trigger";
const buttonReady = page => page.locator(".ds-quote-choice").waitFor();
if (evidence) {
  await mkdir(evidence, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    await capture(browser, process.env.DS_UI_BASELINE ? "before" : "after");
    if (!process.env.DS_UI_BASELINE) await record(browser);
  } finally {
    await browser.close();
  }
}

const engines = { chrome: chromium, msedge: chromium, firefox, webkit };
const focusIs = (page, selector) => page.waitForFunction(css => document.activeElement?.matches(css), selector);
const paidStatus = "本次按用量付费";

async function draftDuringSessionCheck(browser, width, session) {
  const { page, draft, login, close, requests } = await setup(browser, { width, session });
  const checked = Promise.withResolvers();
  try {
    await page.route("**/api/auth/session", async route => {
      await checked.promise;
      await route.fallback();
    });
    const branch = width === 1440 && session === guest ? "#chat=one&branch=first" : "";
    await page.goto(origin + "/" + branch, { waitUntil: "domcontentloaded" });
    await draft.fill(text);
    assert.equal(await draft.inputValue(), text);
    checked.resolve();
    if (session === guest) {
      await login.waitFor();
      assert.equal(await draft.inputValue(), text);
      await login.click();
      await page.getByRole("link", { name: "返回聊天" }).waitFor();
      await page.goBack();
      await login.waitFor();
      assert.equal(await draft.inputValue(), text);
      if (branch) {
        await page.evaluate(() => { location.hash = "chat=one&branch=second"; });
        await page.waitForFunction(() => document.querySelector("#draft")?.value === "");
      }
    } else {
      await buttonReady(page);
      assert.equal(await draft.inputValue(), "");
    }
    assert.equal(requests.some(request => request.postData()?.includes(text)), false);
    assert.equal(await page.evaluate(value => JSON.stringify([localStorage, sessionStorage, history.state]).includes(value), text), false);
  } finally {
    checked.resolve();
    await close();
  }
}

async function guestDrafts(browser, width) {
  const { page, go, draft, login, button, close, requests } = await setup(browser, { width, height: width === 390 ? 844 : 900 });
  const act = target => width === 390 ? target.tap() : target.click();
  try {
    await go();
    for (const sentence of [text, "今天散步时看见一棵树。".repeat(100), lines, "拼音输入的中文"]) {
      for (const back of [true, false]) {
        if (sentence === "拼音输入的中文") {
          await draft.fill("");
          await draft.dispatchEvent("compositionstart");
          await page.keyboard.insertText(sentence);
          await draft.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true, keyCode: 229 });
          await draft.dispatchEvent("compositionend", { data: sentence });
        } else await draft.fill(sentence);
        assert.equal(await draft.inputValue(), sentence);
        await act(login);
        const link = page.getByRole("link", { name: "返回聊天" });
        await link.waitFor();
        if (back) await page.goBack();
        else await act(link);
        await login.waitFor();
        assert.equal(await draft.inputValue(), sentence);
        assert.equal(await button("发送消息").isDisabled(), true);
      }
    }
    if (width === 390) await act(button("打开侧边栏"));
    await act(page.getByRole("link", { name: "资料空间" }));
    await page.getByRole("heading", { name: "资料空间" }).waitFor();
    await page.goBack();
    assert.equal(await draft.inputValue(), "拼音输入的中文");
    assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state])
      .includes("拼音输入的中文")), false);
    assert.equal(requests.some(request => request.postData()?.includes("拼音输入的中文")), false);
    assert.equal(await page.evaluate(() => {
      const leave = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(leave);
      return leave.defaultPrevented;
    }), true);
    await act(login);
    if (width === 390) await act(button("打开侧边栏"));
    await confirmAction(page, () => act(button("开启新对话")), false);
    if (width === 390) await page.keyboard.press("Escape");
    await act(page.getByRole("link", { name: "返回聊天" }));
    assert.equal(await draft.inputValue(), "拼音输入的中文");
    await page.evaluate(() => { location.hash = "chat=one&branch=first"; });
    await page.waitForFunction(() => document.querySelector("#draft")?.value === "");
    await draft.fill("仅属于第一个分支");
    await act(login);
    await page.goBack();
    await login.waitFor();
    assert.equal(await draft.inputValue(), "仅属于第一个分支");
    await page.evaluate(() => { location.hash = "chat=one&branch=second"; });
    await page.waitForFunction(() => document.querySelector("#draft")?.value === "");
    await draft.fill("仅属于第二个分支");
    await page.evaluate(() => { location.hash = ""; });
    await page.waitForFunction(() => document.querySelector("#draft")?.value === "");
    await draft.fill(text);
    await act(login);
    if (width === 390) await act(button("打开侧边栏"));
    await confirmAction(page, () => act(button("开启新对话")), true);
    assert.equal(await draft.inputValue(), "");
    assert.equal(await button("撤销新建").count(), 0);
    await draft.fill(text);
    await act(button(/^角色，/));
    await act(button("写作助手"));
    assert.equal(await draft.inputValue(), text);
    const create = button("快速新建对话");
    const undo = button("撤销新建");
    await draft.evaluate(field => field.setSelectionRange(3, 7, "backward"));
    await act(create);
    assert.equal(await draft.inputValue(), "");
    if (width === 390) await act(undo);
    else await undo.press("Enter");
    await focusIs(page, "#draft");
    assert.deepEqual(await draft.evaluate(field => [field.value, field.selectionStart, field.selectionEnd]), [text, 3, 7]);
    assert.equal(await undo.count(), 0);
    await act(create);
    await draft.fill("新写的文字");
    assert.equal(await undo.count(), 0);
    await draft.fill("");
    assert.equal(await undo.count(), 0);
    await act(create);
    assert.equal(await undo.count(), 0);
    await draft.fill(text);
    await page.clock.install();
    await act(create);
    await undo.waitFor();
    await page.clock.fastForward(13000);
    await undo.waitFor({ state: "hidden" });
    assert.equal(await draft.inputValue(), "");
    assert.equal(requests.some(request => request.url() === origin + "/api/chat"), false);
  } finally { await close(); }
}

async function drawers(browser, reducedMotion) {
  const { page, go, button, close } = await setup(browser, { session: user(), reducedMotion });
  const trigger = button("打开侧边栏");
  const opened = page.locator("#sidebar[data-open]");
  try {
    await go();
    for (let i = 0; i < 10; i++) {
      if (i % 3 === 0) await trigger.tap();
      else if (i % 3 === 1) await trigger.click();
      else await trigger.press("Enter");
      await focusIs(page, "#sidebar .sider-top button");
      assert.equal(await page.locator("main").evaluate(el => el.inert), true);
      if (i === 1) {
        const menu = button(/的对话操作$/);
        await menu.click();
        await page.locator(".history-options[data-open]").waitFor();
        await page.keyboard.press("Escape");
        await page.locator(".history-options[data-open]").waitFor({ state: "hidden" });
        assert.equal(await opened.count(), 1);
      } else if (i === 2) {
        await page.evaluate(() => document.activeElement.blur());
        assert.equal(await page.evaluate(() => document.activeElement.tagName), "BODY");
      } else if (i % 2 === 0) {
        await page.keyboard.press("Tab");
        await focusIs(page, ".new-chat-btn");
      }
      await page.keyboard.press("Escape");
      await focusIs(page, ".mobile-header button");
      assert.equal(await opened.count(), 0);
      assert.equal(await page.locator("main").evaluate(el => el.inert), false);
    }
    await trigger.tap();
    await focusIs(page, "#sidebar .sider-top button");
    await page.touchscreen.tap(372, 82);
    await focusIs(page, ".mobile-header button");
    assert.equal(await opened.count(), 0);
    assert.equal(await page.locator(".compact-menu[data-open]").count(), 0);
  } finally { await close(); }
}

async function layouts(browser, colorScheme, reducedMotion) {
  const { page, go, button, draft, close } = await setup(browser, { session: user(), colorScheme, reducedMotion });
  try {
    await go(true);
    await buttonReady(page);
    await draft.fill(lines);
    for (const width of [320, 360, 390, 412, 768, 1280, 1440, 1920]) {
      for (const height of width === 360 ? [800, 465, 800] : [width >= 1280 ? 900 : 844]) {
        await page.setViewportSize({ width, height });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const size = await page.evaluate(() => {
          const input = document.querySelector("#draft");
          const totals = document.querySelector(".chat-billing");
          const modelName = document.querySelector(".chat-option-value");
          const controls = document.querySelectorAll(".model-picker-trigger, .chat-search-toggle, .send-button, .chat-billing, .ds-quote-choice, #draft");
          const boxes = Array.from(controls, el => el.getBoundingClientRect());
          return { modelName: modelName.innerText, tier: document.querySelector(".chat-option-tier").innerText,
            clipped: modelName.scrollWidth > modelName.clientWidth, fee: totals.innerText, theme: document.documentElement.dataset.theme,
            documentWidth: document.documentElement.scrollWidth,
            within: boxes.every(box => box.left >= 0 && box.right <= innerWidth + 0.5 && box.top >= 0 && box.bottom <= innerHeight + 0.5),
            count: boxes.length, caret: input.scrollHeight - input.scrollTop - input.clientHeight,
            messages: document.querySelector(".live-chat-scroll").clientHeight };
        });
        const tag = width + "×" + height + " " + JSON.stringify(size);
        assert.equal(size.theme, colorScheme, tag);
        assert.equal(size.clipped, false, tag);
        assert.equal(size.modelName, model.name, tag);
        assert.equal(size.tier, "思考关闭", tag);
        assert.ok(size.fee.includes(paidStatus) && size.fee.includes("本月免费额度已用完"), tag);
        assert.equal(size.count, 6, tag);
        assert.equal(size.within, true, tag);
        assert.ok(size.documentWidth <= width, tag);
        if (height === 465) {
          assert.ok(size.messages >= 140, tag);
          assert.ok(size.caret <= 1, tag);
          assert.equal(await button("发送消息").isEnabled(), true);
          assert.equal(await draft.inputValue(), lines);
        }
      }
    }
    await page.setViewportSize({ width: 360, height: 800 });
    await draft.fill(lines);
    const pane = page.locator(".live-chat-scroll");
    await pane.evaluate(el => { el.scrollTop = 24; });
    await page.locator(".chat-latest").waitFor();
    const top = await pane.evaluate(el => el.scrollTop);
    await page.setViewportSize({ width: 360, height: 465 });
    await page.locator(".main[data-short-chat]").waitFor();
    await page.setViewportSize({ width: 360, height: 800 });
    await page.locator(".main:not([data-short-chat])").waitFor();
    assert.equal(await pane.evaluate(el => el.scrollTop), top);
  } finally { await close(); }
}

if (!process.env.DS_UI_BASELINE) {
  for (const channel of (process.env.DS_UI_BROWSERS || "chrome,msedge,firefox,webkit").split(",")) {
    test(channel, async t => {
      const engine = engines[channel];
      const browser = await engine.launch(engine === chromium ? { channel } : {});
      t.after(() => browser.close());
      t.diagnostic(channel + " " + browser.version());
      for (const width of [390, 1440]) {
        await t.test("draft during session check, guest " + width, () => draftDuringSessionCheck(browser, width, guest));
        await t.test("draft during session check, authenticated " + width, () => draftDuringSessionCheck(browser, width, user()));
        await t.test("guest drafts, IME events and one-shot undo " + width, () => guestDrafts(browser, width));
      }
      await t.test("login, account change, logout and offline recovery", () => identities(browser));
      await t.test("original branch, temporary boundary and saved messages", () => signedDrafts(browser));
      await t.test("quota, thinking tiers, quote and availability", () => prices(browser));
      await t.test("Tide history, role scope, tables, copy and action geometry", () => tideReading(browser));
      await t.test("Tide partial index and complete empty search", () => tideSearch(browser));
      await t.test("Tide registration policy loading and retry", () => tideSignup(browser));
      await t.test("Tide route resources fail visibly and can reload", () => routeRecovery(browser));
      await t.test("Tide mobile return focus and guest controls", () => tideFocus(browser));
      for (const motion of ["no-preference", "reduce"]) {
        await t.test("drawer ×10 " + motion, () => drawers(browser, motion));
        for (const theme of ["light", "dark"]) {
          await t.test("8 widths, fee and caret " + motion + " " + theme, () => layouts(browser, theme, motion));
        }
      }
    });
  }
}

async function identities(browser) {
  const { context, page, draft, go, login, button, close, responses, requests } = await setup(browser);
  const back = page.getByRole("link", { name: "返回聊天" });
  const first = user();
  const other = user();
  try {
    await go();
    await draft.fill(text);
    await login.tap();
    await page.locator('input[name="username"]').fill("isolated_account");
    await page.locator('input[name="secret"]').fill("local-fixture-only");
    responses["/api/auth/login"] = { stage: "authenticated" };
    responses["/api/auth/session"] = first;
    await page.locator('.account-form button[type="submit"]').click();
    await button("退出 DS").waitFor();
    await back.tap();
    await buttonReady(page);
    assert.equal(await draft.inputValue(), "");
    assert.equal(requests.some(request => request.postData()?.includes(text)), false);
    await draft.fill("只属于第一个身份");
    await context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    await context.setOffline(false);
    await page.waitForFunction(() => navigator.onLine);
    assert.equal(await draft.inputValue(), "只属于第一个身份");
    await button("快速新建对话").tap();
    await button("撤销新建").waitFor();
    for (const next of [other, first, { ...first, accountContext: randomUUID() }]) {
      responses["/api/auth/session"] = next;
      const request = page.waitForRequest(r => r.url() === origin + "/api/chat/models"
        && r.headers()["x-ds-account-context"] === next.accountContext);
      await page.evaluate(channel => {
        const messages = new BroadcastChannel(channel);
        messages.postMessage("changed");
        messages.close();
      }, sessionChangeChannel);
      await request;
      await buttonReady(page);
      assert.equal(await draft.inputValue(), "");
      assert.equal(await button("撤销新建").count(), 0);
      await draft.fill("切换账户前的内容");
    }
    await page.goto(origin + "/account");
    await button("退出 DS").waitFor();
    responses["/api/auth/logout"] = {};
    responses["/api/auth/session"] = guest;
    await button("退出 DS").click();
    await page.locator('input[name="username"]').waitFor();
    await back.click();
    await login.waitFor();
    assert.equal(await draft.inputValue(), "");
    assert.equal(await button("撤销新建").count(), 0);
  } finally { await close(); }
}

async function confirmAction(page, action, accept) {
  const dialog = page.waitForEvent("dialog");
  const click = action();
  const prompt = await dialog;
  assert.equal(prompt.type(), "confirm");
  assert.match(prompt.message(), /草稿/u);
  if (accept) await prompt.accept();
  else await prompt.dismiss();
  await click;
}

async function signedDrafts(browser) {
  const { page, draft, go, button, close, responses, requests } = await setup(browser, { session: user() });
  const create = button("快速新建对话");
  const undo = button("撤销新建");
  const toggle = button("临时聊天");
  try {
    await go(true);
    await buttonReady(page);
    await draft.fill(lines);
    await draft.evaluate(el => el.setSelectionRange(9, 9));
    await create.tap();
    await undo.tap();
    await focusIs(page, "#draft");
    assert.equal(await draft.inputValue(), lines);
    assert.equal(await draft.evaluate(el => el.selectionStart), 9);
    assert.ok(page.url().includes("branch=" + conversation.activeBranchId));
    assert.equal(await undo.count(), 0);
    await create.tap();
    await toggle.tap();
    await page.locator('.temporary-chat-toggle[aria-pressed="true"]').waitFor();
    assert.equal(await draft.inputValue(), "");
    assert.equal(await undo.count(), 0);
    await draft.fill("临时聊天中的文字");
    await confirmAction(page, () => create.tap(), false);
    assert.equal(await draft.inputValue(), "临时聊天中的文字");
    await confirmAction(page, () => toggle.tap(), false);
    assert.equal(await draft.inputValue(), "临时聊天中的文字");
    await confirmAction(page, () => create.tap(), true);
    await buttonReady(page);
    assert.equal(await draft.inputValue(), "");
    assert.equal(await undo.count(), 0);
    await go(true);
    await buttonReady(page);
    await draft.fill("前一个分支的文字");
    // A pending sidebar list can finish while Undo is checking the original branch.
    const undoStarted = Promise.withResolvers();
    await page.context().route("**/api/history?*", async route => {
      await undoStarted.promise;
      await route.fulfill({ json: responses["/api/history"] });
    }, { times: 1 });
    await page.context().route(origin + "/api/history/" + conversation.id + "**", async route => {
      undoStarted.resolve();
      await page.locator(".history-entry").first().waitFor({ state: "attached" });
      await route.fulfill({ json: responses["/api/history/" + conversation.id] });
    }, { times: 1 });
    await create.tap();
    responses["/api/history/" + conversation.id] = { ...detail, branchId: randomUUID() };
    await undo.tap();
    await page.getByRole("heading", { name: title }).waitFor();
    await page.getByText("原对话或分支已变更，无法恢复草稿。").waitFor();
    assert.equal(await draft.inputValue(), "");
    responses["/api/history/" + conversation.id] = detail;
    await go(true);
    await buttonReady(page);
    assert.equal(requests.some(request => request.url() === origin + "/api/chat"), false);
    await page.route(origin + "/api/chat", route => {
      const { requestId, thinking, history } = route.request().postDataJSON();
      const messageId = randomUUID();
      const received = { ...detail.messages[0], id: messageId, content: history.prompt,
        attempts: [{ ...detail.messages[0].attempts[0], id: requestId, answer: "已收到这条合成消息" }] };
      responses["/api/history/" + conversation.id] = { ...detail, messages: [...detail.messages, received] };
      const events = [
        { type: "meta", requestId, modelId: model.id, externalId: model.externalId, thinking,
          history: { conversationId: conversation.id, branchId: conversation.activeBranchId, messageId } },
        { type: "delta", channel: "answer", text: "已收到这条合成消息" },
        { type: "done", reason: "stop" },
      ];
      return route.fulfill({ contentType: "text/event-stream", body: events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") });
    });
    await draft.fill("已发送的合成文字");
    await button("发送消息").tap();
    await page.getByText("已收到这条合成消息").waitFor();
    await create.tap();
    assert.equal(await draft.inputValue(), "");
    assert.equal(await undo.count(), 0);
  } finally { await close(); }
}

async function prices(browser) {
  const { page, draft, go, button, close, responses } = await setup(browser, { session: user(), models: catalog(2), width: 360 });
  const billing = page.locator(".chat-billing");
  const trigger = page.locator(modelButton);
  const calls = [];
  try {
    await go(true);
    await buttonReady(page);
    assert.equal(await billing.innerText(), "本次使用免费额度");
    await trigger.tap();
    await button("高").tap();
    assert.equal(await page.locator(".thinking-picker-head small span").innerText(), "付费");
    assert.match(await page.locator(".model-picker-payment").innerText(), /仅关闭思考可用免费额度/u);
    await page.keyboard.press("Escape");
    await page.locator(".model-picker[open]").waitFor({ state: "hidden" });
    assert.match(await trigger.innerText(), /思考高/u);
    assert.ok((await billing.innerText()).includes(paidStatus));
    assert.doesNotMatch(await billing.innerText(), /已用完/u);
    const quote = page.locator(".ds-quote-choice");
    await quote.tap({ position: { x: 90, y: 12 } });
    assert.equal(await quote.locator("input").isChecked(), true);
    await page.route(origin + "/api/chat", route => {
      const request = route.request();
      calls.push([request.headers()["x-ds-chat-quote"], request.headers()["x-ds-wallet-charge"],
        request.postDataJSON().modelId, request.postDataJSON().thinking.choice]);
      return route.fulfill({ json: { quoteId: "local-fixture", payment: "wallet", currency: "CNY",
        expiresAt: Date.now() + 60000, estimatedAmount: null, maximumAmount: "1",
        lines: [{ priceVersion: "fixture", fxVersion: null, meter: { meter: "output", unit: "token", service: "chat", model: null },
          maximumUnits: "1", unitPriceYuan: "1", maximumAmount: "1" }] } });
    });
    await draft.fill("验证报价前不会发送");
    await button("发送消息").tap();
    await page.getByRole("dialog", { name: "本次消费报价" }).waitFor();
    await button("取消").tap();
    assert.deepEqual(calls, [["1", "1", model.id, "high"]]);
    assert.equal(await draft.inputValue(), "验证报价前不会发送");
    responses["/api/chat/models"] = { ...catalog(0), usage: { mode: "unavailable" } };
    await go(true);
    await draft.fill(text);
    assert.equal(await button("发送消息").isDisabled(), true);
    assert.equal(await billing.count(), 0);
    responses["/api/chat/models"] = { ...catalog(), walletCharging: undefined, directCharging: undefined };
    await go(true);
    await page.getByText("本月免费额度已用完。", { exact: true }).waitFor();
    await draft.fill(text);
    assert.equal(await button("发送消息").isDisabled(), true);
    assert.equal(await billing.count(), 0);
  } finally { await close(); }
}

async function tideReading(browser) {
  const { page, go, button, close, responses, draft } = await setup(browser, { session: user(), width: 1440, height: 900 });
  try {
    await go();
    await page.getByRole("region", { name: "接着聊" }).waitFor();
    // Each trusted first click starts a cookie renewal. A forced reload before
    // its response can abort that request in WebKit, unrelated to panel storage.
    async function toggleThenReload(label) {
      const renewal = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/session/activity");
      await button(label).click();
      const response = await renewal;
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
      await go();
    }
    await toggleThenReload("展开侧边栏，查看历史");
    await button("收起侧边栏").waitFor();
    await toggleThenReload("收起侧边栏");
    await button("展开侧边栏，查看历史").waitFor();
    await button(/^角色，/).click();
    await button("写作助手").click();
    await page.getByRole("heading", { name: "想把哪段文字写得更好？" }).waitFor();
    await draft.fill(text);
    assert.equal(await page.locator(".recent-chats").count(), 0);
    await draft.fill("");
    await button(/^角色，/).click();
    await button("编程助手").click();
    await page.getByRole("heading", { name: "遇到了什么编程问题？" }).waitFor();
    await button("临时聊天").click();
    await page.waitForURL("**/temporary");
    assert.equal(await page.locator(".role-scene, .recent-chats, .history-entry").count(), 0);
    const history = structuredClone(detail);
    history.messages[0].attempts[0].answer = ["## 天气", "山路".repeat(160), "## 装备", "相机".repeat(180),
      "## 返程", "| 路线 | 步行时间 | 途中补给 | 适合拍摄 | 雨天替代 |", "|---|---:|---|---|---|",
      "| 海边 | 45 | 水 | Photograph123456789012345 | 展览馆 |", "", "```js", "const ok = true;", "```"].join("\n\n")
      .replaceAll("|\n\n|", "|\n|");
    responses["/api/history/" + conversation.id] = history;
    await go(true);
    const outline = page.getByRole("navigation", { name: "回答目录" });
    await outline.getByRole("button", { name: "装备" }).click();
    await button("收起目录").click();
    assert.equal(await outline.count(), 0);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.locator(".table-hint").waitFor();
    assert.equal(await page.locator(".md-table-scroll th").count(), 5);
    assert(await page.locator(".md-table-scroll").evaluate(box => {
      box.scrollLeft = box.scrollWidth;
      return box.scrollLeft > 0 && box.querySelector("td:last-child").getBoundingClientRect().right <= box.getBoundingClientRect().right + 1;
    }));
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }));
    const copy = button(/复制 js 代码/);
    await copy.click();
    await page.getByText("复制失败，可手动选择", { exact: true }).waitFor();
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async value => { window.written = value; } }, configurable: true,
    }));
    await copy.click();
    await button("已复制代码").waitFor();
    assert.equal((await page.evaluate(() => window.written)).trim(), "const ok = true;");
    const actions = await page.locator(".chat-reply-actions .msg-icon-action").evaluateAll(nodes =>
      nodes.map(node => node.getBoundingClientRect().toJSON()));
    assert(actions.length >= 2 && actions.every(r => r.width >= 44 && r.height >= 44));
    for (const [i, rect] of actions.entries()) for (const other of actions.slice(i + 1)) {
      assert(rect.right <= other.left || rect.left >= other.right || rect.bottom <= other.top || rect.top >= other.bottom);
    }
  } finally { await close(); }
}

async function tideFocus(browser) {
  const { page, go, login, button, close } = await setup(browser);
  try {
    await go();
    assert((await login.boundingBox()).height >= 44);
    for (const action of ["escape", "close", "back"]) {
      await button("打开侧边栏").tap();
      await page.locator("aside").getByRole("link", { name: "设置" }).tap();
      const dialog = page.getByRole("dialog", { name: "设置", exact: true });
      await dialog.waitFor();
      if (action === "back") await page.goBack();
      else if (action === "escape") await page.keyboard.press("Escape");
      else await dialog.getByRole("button", { name: "关闭", exact: true }).tap();
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "打开侧边栏");
    }
    await page.goto(origin + "/library");
    await page.getByRole("link", { name: "返回聊天" }).click();
    await login.waitFor();
    assert.equal(await page.locator(".recent-chats").count(), 0);
  } finally { await close(); }
}

async function tideSignup(browser) {
  for (const admission of [undefined, { version: "fixture" }]) {
    const { page, close, button } = await setup(browser, { width: 360, height: 800 });
    try {
      let attempt = 0;
      const policy = Promise.withResolvers();
      await page.route("**/api/auth/policies", async route => {
        if (!attempt++) {
          await policy.promise;
          return route.fulfill({ status: 503, json: { error: "AUTH_UNAVAILABLE" } });
        }
        return route.fulfill({ json: { documents: [], versions: {}, admission } });
      });
      await page.goto(origin + "/account");
      await button("注册").tap();
      await page.getByText("正在确认注册要求…").waitFor();
      const form = page.locator("form.account-form").filter({ has: page.locator('[name="username"]') });
      await form.locator('[name="username"]').fill("sample");
      assert.equal(await form.locator("[type=submit]").count(), 0);
      policy.resolve();
      await button("重新读取要求").tap();
      await form.locator("[type=submit]").waitFor();
      assert.equal(await form.locator('[name="username"]').inputValue(), "sample");
      assert.equal(await form.locator('[name="email"]').count(), admission ? 1 : 0);
      assert.equal(await form.locator("input:checked").count(), 0);
    } finally { await close(); }
  }
}

async function tideSearch(browser) {
  const { page, close, go, responses, requests, button } = await setup(browser, { session: user(), width: 1280 });
  responses["/api/history"].historyRetrievalAvailable = true;
  let complete = false;
  await page.route("**/api/history/retrieval?*", route => route.fulfill({ json: { items: [], index: { complete } } }));
  try {
    await go();
    await button("展开侧边栏，查看历史").click();
    await page.locator(".history-entry").first().waitFor();
    const search = page.locator(".history-search");
    await search.fill("日落");
    await button("继续建立索引").waitFor();
    assert.equal(await page.getByText("没有找到相关记录。", { exact: true }).count(), 0);
    assert(!requests.some(r => r.url().includes("/retrieval/index")));
    complete = true;
    await search.fill("日出");
    await page.getByText("没有找到相关记录。", { exact: true }).waitFor();
    assert.equal(await button("继续建立索引").count(), 0);
  } finally { await close(); }
}

async function routeRecovery(browser) {
  const { page, close, responses } = await setup(browser, { width: 390 });
  responses["/api/prices"] = { verifiedAt: null, validUntil: null, unavailableProviders: [], rows: [] };
  const chunk = /\/assets\/DsPriceCatalog-[\w-]+\.js$/u;
  try {
    await page.route(chunk, route => route.abort("internetdisconnected"));
    await page.goto(origin + "/pricing");
    await page.getByRole("alert").filter({ hasText: "页面资源未能载入" }).waitFor();
    await page.getByRole("link", { name: "返回设置" }).waitFor();
    await page.unroute(chunk);
    await page.getByRole("button", { name: "重新载入页面" }).click();
    await page.getByRole("search", { name: "筛选价目表" }).waitFor();
    assert.equal(await page.getByText("页面资源未能载入", { exact: false }).count(), 0);
  } finally { await close(); }
}
