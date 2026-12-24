import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { fixturePdf, proDocumentFixtures } from "../chat/task14-documents-fixture.mjs";
import { imageAttachments } from "../chat/task15-image-fixtures.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import "../db/task27-wallet-browser.test.mjs";
import "../billing/task27-linked-usage-browser.test.mjs";
import "../chat/task31-data-controls-browser.test.mjs";

const dist = process.env.DS_BROWSER_DIST ?? fileURLToPath(new URL("../../dist", import.meta.url));
const time = "2026-11-23T01:00:00.000Z";
const context = "task16-isolated-browser";
const consentVersion = "2026-11-23-v2";
const conversation = {
  id: "00000000-0000-4000-8000-000000000016", title: "语音验收对话", roleKey: "general", roleRef: "general",
  revision: 1, activeBranchId: "root", pinned: false, archivedAt: null, deletedAt: null, createdAt: time, updatedAt: time,
};
const model = {
  id: "fixture-voice-model", name: "隔离模型", externalId: "fixture-voice-model", provider: "deepseek", availability: "ready",
  category: "everyday", family: "隔离模型", recommended: true, sortOrder: 0,
};
const answer = "这是用于语音界面验收的无敏感内容。";
const permissionError = "NotAllowedError";
const closeDelay = 50;
const mime = { ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png" };

function wav() {
  const sampleRate = 16000;
  const length = sampleRate * 5 * 2;
  const file = Buffer.alloc(44 + length);
  file.write("RIFF", 0);
  file.writeUInt32LE(file.length - 8, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(sampleRate, 24);
  file.writeUInt32LE(sampleRate * 2, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write("data", 36);
  file.writeUInt32LE(length, 40);
  return file;
}

const stored = (id, content) => ({
  id: "message-" + id, role: "user", content: "测试问题 " + id, createdAt: time, attempts: [{
    id: "attempt-" + id, state: "done", persona: "general", answer: content, thinking: "",
    thinkingSelection: { choice: "default" }, model, createdAt: time,
  }],
});

function json(response, body, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
}

async function fixture(t, { preview = true, enabled = true, production = false, consentAccepted = false,
  height = 844, width = 1280, microphone = false, signedOut = false, commerce = false, colorScheme = "light" } = {}) {
  const state = { capability: 0, synthesis: [], transcriptions: [], aborted: 0, chats: 0, mode: "success", transcriptionMode: "success",
    enabled, consentAccepted, consentReads: 0, consentWrites: [], voiceRequestIds: [], usageRequests: [],
    usageFirst: [], usageNext: [], usageError: false, quotes: [], chatRequests: [], chatMessages: [], walletAuthorized: true, freeChat: false };
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, "http://127.0.0.1").pathname;
      if (path === "/api/auth/session") {
        if (signedOut) return json(response, { status: "signed_out" });
        return json(response, { status: "authenticated", userId: "voice-browser-staff", accountContext: context,
          expiresAt: Math.floor(Date.now() / 1000) + 1200 });
      }
      if (path === "/api/auth/account") return json(response, { error: "PREVIEW_IDENTITY_UNAVAILABLE" }, 403);
      if (path === "/api/account/wallet") {
        assert.equal(request.headers["x-ds-account-context"], context);
        assert.equal(request.headers["x-ds-csrf"], "1");
        return json(response, {
          currency: "CNY", entitlement: "wallet", records: [], nextCursor: null,
          summary: { balanceMicros: "0", availableMicros: "0", reservedMicros: "0", frozenMicros: "0", fundingMicros: "0", usageMicros: "0" },
          sources: { paidMicros: "0", giftMicros: "0", paidReservedMicros: "0", giftReservedMicros: "0", paidAvailableMicros: "0", giftAvailableMicros: "0" },
        });
      }
      if (path === "/api/account/usage") {
        assert.equal(signedOut, false);
        assert.equal(request.headers["x-ds-account-context"], context);
        assert.equal(request.headers["x-ds-csrf"], "1");
        const cursor = new URL(request.url, "http://127.0.0.1").searchParams.get("cursor");
        state.usageRequests.push(cursor);
        if (cursor !== null) assert.equal(cursor, "next");
        if (state.usageError) return json(response, { error: "USAGE_RECEIPTS_UNAVAILABLE" }, 503);
        return json(response, { records: cursor ? state.usageNext : state.usageFirst,
          nextCursor: !cursor && state.usageNext.length ? "next" : null });
      }
      if (path === "/api/roles") return json(response, { roles: [], defaultRoleRef: null, nextCursor: null });
      if (path === "/api/history") return json(response, { items: [conversation], nextCursor: null, recoveryDays: 30 });
      if (path === "/api/history/" + conversation.id) return json(response, {
        conversation, branchId: "root", branches: [{ id: "root", parentBranchId: null, forkMessageId: null, createdAt: time }],
        messages: [stored("short", answer), stored("long", "🫧".repeat(1501)), ...state.chatMessages], nextCursor: null, newerCursor: null,
      });
      if (path === "/api/chat/models") return json(response, { models: [model], ...(commerce ? { walletCharging: true } : {}) });
      if (path === "/api/chat/files") return json(response, { items: [], nextCursor: null });
      if (commerce && (path === "/api/account/quote" || path === "/api/chat")) {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const wallet = path === "/api/account/quote" ? input.payment === "wallet"
          : !state.freeChat && request.headers["x-ds-wallet-charge"] === "1";
        if (wallet && !state.walletAuthorized) return json(response, { error: "WALLET_AUTHORIZATION_REQUIRED" }, 403);
        if (path === "/api/account/quote" || request.headers["x-ds-chat-quote"] === "1") {
          const quote = { quoteId: "quote-" + state.quotes.length, currency: "CNY", expiresAt: Date.now() + 60_000,
            estimatedAmount: "0.000078", maximumAmount: "0.00105",
            ...(wallet ? { payment: "wallet", paymentSource: "wallet" } : { paymentSource: "platform" }),
            lines: [{ meter: { service: "deepseek", model: null, meter: "uncached_input", unit: "token" },
              maximumUnits: "160", priceVersion: "fixture-price-version", fxVersion: null,
              ...(wallet ? { unitPriceYuan: "0.0000009", maximumAmount: "0.000144" } : {}) }] };
          if (wallet && input.history?.prompt === "今日新闻") Object.assign(quote, {
            toolPayments: true, operationMaximumAmount: "0.00115", remainingBudgetYuan: null,
            toolQuotes: [{ operations: ["search"], maximumAmount: "0.0001", lines: [{
              meter: { service: "fixture-search", model: null, meter: "successful_requests", unit: "request" }, maximumUnits: "1",
              priceVersion: "fixture-tool-price", fxVersion: null, unitPriceYuan: "0.0001", maximumAmount: "0.0001",
            }] }],
          });
          state.quotes.push({ input, quote });
          return json(response, quote);
        }
        const quoteId = request.headers["x-ds-quote-id"];
        if (quoteId) assert.deepEqual(input, state.quotes.find(entry => entry.quote.quoteId === quoteId)?.input);
        state.chatRequests.push({ input, wallet, quoteId });
        const message = stored(input.requestId, answer);
        message.content = input.history.prompt;
        message.attempts[0].id = input.requestId;
        state.chatMessages.push(message);
        return json(response, { duplicate: true, history: { conversationId: conversation.id, branchId: "root", messageId: message.id } });
      }
      if (path === "/api/chat") {
        state.chats++;
        return json(response, { error: "NO_CHAT_IN_VOICE_FIXTURE" }, 403);
      }
      if (path === "/api/voice") {
        state.capability++;
        assert.equal(request.headers["x-ds-account-context"], context);
        assert.equal(request.headers["x-ds-csrf"], "1");
        if (!state.enabled) return json(response, { error: "VOICE_DISABLED" }, 404);
        return json(response, production ? {
          enabled: true, mode: "production", consentVersion, consentAccepted: state.consentAccepted,
          ...(commerce ? { walletCharge: true } : {}),
        } : { enabled: true, mode: "synthetic" });
      }
      if (path === "/api/voice/consent") {
        if (!production) return json(response, { error: "VOICE_DISABLED" }, 404);
        assert.equal(request.headers["x-ds-account-context"], context);
        assert.equal(request.headers["x-ds-csrf"], "1");
        if (request.method === "GET") {
          state.consentReads++;
          return json(response, { version: consentVersion, accepted: state.consentAccepted });
        }
        assert.equal(request.method, "POST");
        assert.equal(request.headers["content-type"], "application/json");
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        assert.equal(data.version, consentVersion);
        assert.equal(typeof data.accepted, "boolean");
        state.consentWrites.push(data);
        if (state.consentWriteFailure) return json(response, { error: "VOICE_UNAVAILABLE" }, 503);
        state.consentAccepted = data.accepted;
        return json(response, { version: consentVersion, accepted: state.consentAccepted });
      }
      if (path === "/api/voice/synthesize" || path === "/api/voice/transcribe") {
        assert.equal(request.method, "POST");
        assert.equal(request.headers["x-ds-account-context"], context);
        assert.equal(request.headers["x-ds-csrf"], "1");
        if (production) {
          const requestId = request.headers["x-ds-voice-request-id"];
          assert.match(requestId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
          assert.equal(request.headers["x-ds-voice-consent"], consentVersion);
          assert.ok(!state.voiceRequestIds.includes(requestId));
          state.voiceRequestIds.push(requestId);
          if (!state.consentAccepted) return json(response, { error: "VOICE_CONSENT_REQUIRED" }, 409);
          if (commerce) {
            const quote = state.quotes.find(entry => entry.quote.quoteId === request.headers["x-ds-quote-id"]);
            assert.equal(quote?.input.requestId, requestId);
            assert.equal(request.headers["x-ds-wallet-charge"], "1");
          }
        } else {
          assert.equal(request.headers["x-ds-voice-request-id"], undefined);
          assert.equal(request.headers["x-ds-voice-consent"], undefined);
        }
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const data = Buffer.concat(chunks);
        if (path === "/api/voice/transcribe") {
          assert.equal(request.headers["content-type"], "audio/wav");
          assert.equal(data.toString("ascii", 0, 4), "RIFF");
          assert.equal(data.toString("ascii", 8, 12), "WAVE");
          assert.equal(data.readUInt32LE(24), 16000);
          state.transcriptions.push(data);
          return state.transcriptionMode === "error" ? json(response, { error: "VOICE_UNAVAILABLE" }, 503)
            : json(response, { text: "测试语音转写" });
        }
        assert.equal(request.headers["content-type"], "application/json");
        state.synthesis.push(JSON.parse(data.toString("utf8")));
        if (state.mode === "error") return json(response, { error: "VOICE_UNAVAILABLE" }, 503);
        if (state.mode === "hold") {
          response.on("close", () => { if (!response.writableEnded) state.aborted++; });
          return;
        }
        const file = wav();
        response.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": file.length });
        response.flushHeaders();
        response.write(file.subarray(0, 44));
        const pending = setTimeout(() => response.end(file.subarray(44)), closeDelay);
        response.on("close", () => clearTimeout(pending));
        return;
      }
      if (path.startsWith("/api/")) return json(response, { error: "NOT_FOUND" }, 404);
      if (["/", "/settings", "/account", "/usage", "/wallet", "/library", "/privacy", "/privacy/2026-11-23", "/privacy/" + consentVersion,
        "/privacy/2026-11-24", "/privacy/2026-11-24-v2", "/privacy/2026-11-25", "/privacy/2026-11-26",
        "/privacy/2026-11-27", "/privacy/2026-11-28", "/privacy/2026-11-28-v2", "/privacy/2026-11-28-v3", "/privacy/2026-12-01", "/privacy/2026-12-02",
        "/privacy/2026-12-03", "/privacy/2026-12-05", "/privacy/2026-12-10"].includes(path)) {
        const index = (await readFile(join(dist, "index.html"), "utf8")).replace("</head>",
          (preview ? '<meta name="ds-task16-preview" content="synthetic">' : "") + "</head>");
        response.writeHead(200, {
          "Content-Type": "text/html",
          "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; media-src 'self' blob:; img-src 'self' blob:",
        }).end(index);
        return;
      }
      const file = resolve(dist, "." + path);
      if (!file.startsWith(dist)) return response.writeHead(404).end();
      const body = await readFile(file);
      response.writeHead(200, { "Content-Type": mime[extname(file)] ?? "application/octet-stream" }).end(body);
    } catch (error) {
      state.failure = error;
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => {
    server.close(done);
    server.closeAllConnections();
  }));
  const modulePath = process.env.DS_TASK11_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK11_CHROMIUM;
  assert.ok(modulePath && isAbsolute(modulePath) && executablePath && isAbsolute(executablePath));
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const browser = await chromium.launch({ headless: true, executablePath,
    args: microphone ? ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] : [] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height }, colorScheme, isMobile: width < 480, hasTouch: width < 480 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const origin = "http://127.0.0.1:" + server.address().port;
  return { state, page, origin, errors };
}

const button = (parent, name) => parent.getByRole("button", { name, exact: true });
const reply = (page, index = 0) => page.getByRole("article", { name: "隔离模型 的回复", exact: true }).nth(index);
const draft = (page) => page.getByRole("textbox", { name: "消息", exact: true });
const voiceNotice = (page) => page.getByRole("dialog", { name: "语音隐私告知", exact: true });

async function openVoiceNotice(page, trigger) {
  await trigger.click();
  const notice = voiceNotice(page);
  await notice.waitFor();
  return notice;
}

async function enableVoice(page, trigger) {
  const notice = await openVoiceNotice(page, trigger);
  await button(notice, "同意并启用").click();
  await notice.waitFor({ state: "hidden" });
}

async function until(condition) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (condition()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.ok(condition(), "Timed out waiting for browser request state");
}

test("Task 35 foreground authorization and optional quote use DS dialogs", { timeout: 60000 }, async (t) => {
  for (const [width, colorScheme] of [[1280, "light"], [1280, "dark"], [390, "light"], [390, "dark"]]) await t.test(`${width} ${colorScheme}`, async subtest => {
    const testVoiceInput = width === 1280 && colorScheme === "light";
    const { page, state, origin, errors } = await fixture(subtest, { preview: false, production: true,
      consentAccepted: true, commerce: true, microphone: testVoiceInput, width, colorScheme });
    page.setDefaultTimeout(8000);
    const nativeDialogs = [];
    page.on("dialog", async dialog => {
      nativeDialogs.push(dialog.type());
      await dialog.dismiss();
    });
    await page.goto(origin + "/#chat=" + conversation.id);
    await reply(page).getByText(answer).waitFor();
    const quoteSetting = page.getByRole("checkbox", { name: "发送和使用语音前查看参考报价" });
    assert.equal(await quoteSetting.isChecked(), false);
    const send = button(page, "发送消息");
    const paidDialog = page.getByRole("dialog", { name: "本次消费报价" });

    await draft(page).fill("今日新闻");
    await send.click();
    await until(() => state.chatRequests.length === 1);
    assert.equal(state.chatRequests[0].wallet, true);
    assert.equal(state.quotes.length, 0);
    assert.equal(await paidDialog.count(), 0);

    state.walletAuthorized = false;
    state.freeChat = true;
    await draft(page).fill("免费额度仍可用");
    await send.click();
    await until(() => state.chatRequests.length === 2);
    assert.equal(state.chatRequests[1].wallet, false);
    assert.equal(state.quotes.length, 0);

    await quoteSetting.check();
    await draft(page).fill("免费参考报价");
    await send.click();
    const freeDialog = page.getByRole("dialog", { name: "本次参考报价" });
    await freeDialog.waitFor();
    assert.equal(await freeDialog.getByText("免费额度或平台承担", { exact: true }).isVisible(), true);
    await button(freeDialog, "取消").click();
    await quoteSetting.uncheck();

    state.freeChat = false;
    await draft(page).fill("需要授权");
    await send.click();
    const authorization = page.getByRole("dialog", { name: "需要钱包消费授权" });
    await authorization.waitFor();
    assert.equal(state.chatRequests.length, 2);
    assert.equal(await button(authorization, "打开余额设置").isVisible(), true);
    await button(authorization, "取消").click();

    state.walletAuthorized = true;
    await quoteSetting.check();
    await draft(page).fill("今日新闻");
    await send.click();
    await paidDialog.waitFor();
    assert.equal(await paidDialog.getByText("费用上限", { exact: true }).isVisible(), true);
    assert.equal(await paidDialog.getByText("¥0.00115", { exact: true }).isVisible(), true);
    assert.equal(await paidDialog.getByText("DS 钱包", { exact: true }).isVisible(), true);
    assert.equal(await paidDialog.getByText(/fixture-price-version/u).isVisible(), false);
    assert.equal(await button(paidDialog, "取消").evaluate(element => document.activeElement === element), true);
    const bounds = await paidDialog.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
    const evidence = process.env.DS_TASK35_P0_BROWSER_EVIDENCE_DIR;
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await page.screenshot({ path: join(evidence, `task35-p0-quote-${width}-${colorScheme}.png`) });
    }
    await paidDialog.getByText("计费详情", { exact: true }).click();
    await paidDialog.getByText(/fixture-price-version/u).waitFor();
    assert.equal(await paidDialog.getByText("模型费用上限 ¥0.00105", { exact: true }).isVisible(), true);
    await page.keyboard.press("Escape");
    await paidDialog.waitFor({ state: "hidden" });
    assert.equal(await draft(page).inputValue(), "今日新闻");
    assert.equal(state.chatRequests.length, 2);

    await send.click();
    await button(paidDialog, "继续").click();
    await until(() => state.chatRequests.length === 3);
    assert.equal(state.chatRequests[2].quoteId, state.quotes.at(-1).quote.quoteId);
    assert.equal(state.chatRequests[2].input.history.prompt, "今日新闻");

    await button(reply(page), "重新生成").click();
    await paidDialog.waitFor();
    assert.equal(state.quotes.at(-1).input.history.mode, "retry");
    await button(paidDialog, "取消").click();

    const priorMessage = page.getByRole("article", { name: "你的消息" }).first();
    await button(priorMessage, "编辑我的消息").click();
    await page.getByRole("textbox", { name: "编辑消息" }).fill("编辑后的今日新闻");
    await button(page, "发送到新分支").click();
    await paidDialog.waitFor();
    assert.equal(state.quotes.at(-1).input.history.mode, "edit");
    await button(paidDialog, "取消").click();
    assert.equal(await page.getByRole("textbox", { name: "编辑消息" }).inputValue(), "编辑后的今日新闻");

    await quoteSetting.uncheck();
    await button(reply(page), "朗读回复").click();
    await until(() => state.synthesis.length === 1);
    assert.equal(state.quotes.at(-1).input.activity, "voice_tts");
    assert.equal(await paidDialog.count(), 0);
    if (testVoiceInput) {
      await button(page, "语音输入").click();
      const stop = button(page, "停止录音");
      await stop.waitFor();
      await page.waitForTimeout(1250);
      await stop.click();
      await until(() => state.transcriptions.length === 1);
      assert.equal(state.quotes.at(-1).input.activity, "voice_asr");
      assert.equal(await paidDialog.count(), 0);
    }
    assert.deepEqual(nativeDialogs, []);
    assert.deepEqual(errors, []);
    assert.equal(state.failure, undefined);
  });
});

test("Task 16 server denial leaves voice closed regardless of preview metadata", { timeout: 35000 }, async (t) => {
  for (const preview of [false, true]) await t.test(preview ? "preview-shaped" : "production-shaped", async (subtest) => {
    const { page, state, origin, errors } = await fixture(subtest, { preview, enabled: false });
    await page.goto(origin + "/#chat=" + conversation.id);
    await reply(page).getByText(answer).waitFor();
    await until(() => state.capability === 1);
    assert.equal(await button(page, "朗读回复").count(), 0);
    assert.equal(await button(page, "语音输入").count(), 0);
    assert.equal(state.capability, 1);
    assert.equal(state.synthesis.length + state.transcriptions.length, 0);
    assert.deepEqual(errors, []);
    assert.equal(state.failure, undefined);
  });
});

test("Task 16 production voice needs durable current consent and an explicit separate media action", { timeout: 45000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t, { preview: false, production: true, microphone: true });
  await page.addInitScript(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.voicePermissionRequests = 0;
    navigator.mediaDevices.getUserMedia = (...args) => {
      window.voicePermissionRequests++;
      return capture(...args);
    };
  });
  await page.goto(origin + "/#chat=" + conversation.id);
  assert.equal(await page.locator('meta[name="ds-task16-preview"]').count(), 0);
  const notice = await openVoiceNotice(page, button(page, "语音输入"));
  await notice.getByText("版本 " + consentVersion, { exact: true }).waitFor();
  assert.equal(await notice.getByRole("link", { name: "隐私政策", exact: true }).getAttribute("href"),
    "/privacy/" + consentVersion);
  await notice.getByText(/将该段录音发送至 DeepSeek/u).waitFor();
  await button(notice, "取消").click();
  assert.equal(state.consentWrites.length + state.voiceRequestIds.length, 0);
  assert.equal(await page.evaluate(() => window.voicePermissionRequests), 0);

  const short = reply(page);
  await enableVoice(page, button(short, "朗读回复"));
  assert.deepEqual(state.consentWrites, [{ version: consentVersion, accepted: true }]);
  assert.equal(state.voiceRequestIds.length, 0);
  assert.equal(await page.evaluate(() => window.voicePermissionRequests), 0);
  await button(short, "朗读回复").click();
  const playManually = button(short, "播放朗读");
  const pause = button(short, "暂停朗读");
  await playManually.or(pause).waitFor();
  if (await playManually.isVisible()) await playManually.click();
  await pause.click();
  await button(short, "继续朗读").click();
  await pause.waitFor();
  assert.equal(state.synthesis.length, 1);

  state.transcriptionMode = "error";
  await button(page, "语音输入").click();
  await button(page, "停止录音").waitFor();
  await page.waitForTimeout(300);
  await button(page, "停止录音").click();
  await page.getByText("本次转写未完成，请重新录音。", { exact: true }).waitFor();
  assert.equal(await button(page, "重试转写").count(), 0);
  assert.equal(state.transcriptions.length, 1);
  assert.equal(state.voiceRequestIds.length, 2);
  assert.equal(state.chats, 0);
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 16 Settings can withdraw existing production consent with voice capability off", { timeout: 35000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t, {
    preview: false, enabled: false, production: true, consentAccepted: true,
  });
  await page.goto(origin + "/settings");
  const revoke = button(page, "撤回语音同意");
  await revoke.waitFor();
  assert.equal(state.capability, 1);
  assert.equal(state.consentReads, 1);
  state.consentWriteFailure = true;
  await revoke.click();
  await page.getByText("未能确认撤回语音同意，请重试。", { exact: true }).waitFor();
  assert.equal(state.consentAccepted, true);
  assert.equal(await page.getByText("已撤回语音同意。", { exact: true }).count(), 0);
  state.consentWriteFailure = false;
  await revoke.click();
  await page.getByText("已撤回语音同意。", { exact: true }).waitFor();
  assert.equal(state.consentAccepted, false);
  assert.deepEqual(state.consentWrites, [
    { version: consentVersion, accepted: false },
    { version: consentVersion, accepted: false },
  ]);
  assert.equal(state.voiceRequestIds.length, 0);

  state.enabled = true;
  await page.goto(origin + "/#chat=" + conversation.id);
  await openVoiceNotice(page, button(reply(page), "朗读回复"));
  assert.equal(state.voiceRequestIds.length, 0, "Prior consent cannot authorize a post-revocation request.");
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 16 first-use notice requires active acceptance before any media and withdrawal restores the gate", { timeout: 35000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t, { microphone: true });
  await page.addInitScript(() => {
    const openMicrophone = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.testMicrophone = { calls: 0, tracks: [] };
    navigator.mediaDevices.getUserMedia = async (options) => {
      window.testMicrophone.calls++;
      const stream = await openMicrophone(options);
      window.testMicrophone.tracks.push(...stream.getTracks());
      return stream;
    };
  });
  await page.goto(origin + "/#chat=" + conversation.id);
  const mic = button(page, "语音输入");
  await draft(page).fill("保留同意前的草稿");

  async function verifyNoMedia(calls) {
    assert.equal(await page.evaluate(() => window.testMicrophone.calls), calls);
    assert.equal(state.transcriptions.length + state.synthesis.length + state.chats, 0);
    assert.equal(await page.locator("audio[src]").count(), 0);
  }

  const notice = await openVoiceNotice(page, mic);
  const policy = notice.getByRole("link", { name: "隐私政策", exact: true });
  assert.equal(await policy.getAttribute("href"), "/privacy/2026-11-23");
  assert.equal(await policy.getAttribute("target"), "_blank");
  await verifyNoMedia(0);
  const [openedPolicy] = await Promise.all([page.waitForEvent("popup"), policy.click()]);
  await openedPolicy.waitForURL(origin + "/privacy/2026-11-23");
  await openedPolicy.getByRole("heading", { name: "隐私政策", exact: true, level: 1 }).waitFor();
  await openedPolicy.close();
  await notice.waitFor();
  await button(notice, "取消").click();
  await notice.waitFor({ state: "hidden" });
  assert.ok(await mic.evaluate(element => element === document.activeElement));
  await verifyNoMedia(0);
  assert.equal(await draft(page).inputValue(), "保留同意前的草稿");

  await openVoiceNotice(page, button(reply(page), "朗读回复"));
  await verifyNoMedia(0);
  await page.keyboard.press("Escape");
  await notice.waitFor({ state: "hidden" });
  await verifyNoMedia(0);

  await enableVoice(page, mic);
  await verifyNoMedia(0);
  await mic.click();
  await button(page, "停止录音").waitFor();
  await verifyNoMedia(1);

  await page.getByRole("link", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const withdraw = button(settings, "撤回语音同意");
  await withdraw.waitFor();
  await page.waitForFunction(() => window.testMicrophone.tracks.length > 0 &&
    window.testMicrophone.tracks.every(track => track.readyState === "ended"));
  await settings.getByRole("tab", { name: "数据管理", exact: true }).click();
  const settingsPolicy = settings.getByRole("link", { name: "隐私政策", exact: true });
  assert.equal(await settingsPolicy.getAttribute("href"), "/privacy");
  await settings.getByRole("tab", { name: "通用设置", exact: true }).click();
  await withdraw.click();
  await settings.getByText("已撤回语音同意。", { exact: true }).waitFor();
  await withdraw.waitFor({ state: "hidden" });
  await verifyNoMedia(1);
  await button(settings, "关闭").click();
  await settings.waitFor({ state: "hidden" });
  assert.equal(await draft(page).inputValue(), "保留同意前的草稿");
  await openVoiceNotice(page, mic);
  await verifyNoMedia(1);
  await button(notice, "取消").click();

  await enableVoice(page, mic);
  await page.reload();
  await openVoiceNotice(page, mic);
  await verifyNoMedia(0);
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 16 current and versioned privacy policy routes are public", { timeout: 35000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t, { preview: false, signedOut: true });
  const versions = [
    ["/privacy", /版本为 2026-12-10，/u, true],
    ["/privacy/2026-12-10", /版本为 2026-12-10，/u, true],
    ["/privacy/2026-12-05", /版本为 2026-12-05。/u, true],
    ["/privacy/2026-12-03", /版本为 2026-12-03。/u, true],
    ["/privacy/2026-12-02", /版本为 2026-12-02。/u, true],
    ["/privacy/2026-12-01", /版本为 2026-12-01。/u, true],
    ["/privacy/2026-11-28-v3", /发布版本为 2026-11-28-v3。/u, true],
    ["/privacy/2026-11-28-v2", /发布版本为 2026-11-28-v2。/u, true],
    ["/privacy/2026-11-28", /发布版本为 2026-11-28。/u, true],
    ["/privacy/2026-11-27", /发布版本为 2026-11-27。/u, true],
    ["/privacy/2026-11-26", /发布版本为 2026-11-26。/u, true],
    ["/privacy/2026-11-25", /发布版本为 2026-11-25。/u, true],
    ["/privacy/2026-11-24-v2", /发布版本为 2026-11-24-v2。/u, true],
    ["/privacy/2026-11-24", /发布版本为 2026-11-24。/u, true],
    ["/privacy/" + consentVersion, /发布版本为 2026-11-23-v2。/u, false],
    ["/privacy/2026-11-23", /正式站语音目前处于关闭状态/u, false],
  ];
  for (const [path, policyDate, hasOpenAiSection] of versions) {
    const response = await page.goto(origin + path);
    assert.equal(response?.status(), 200);
    await page.getByRole("heading", { name: "隐私政策", exact: true, level: 1 }).waitFor();
    const body = page.getByRole("article", { name: "DS 隐私政策正文" });
    const canonical = path === "/privacy";
    const commercial = canonical || path === "/privacy/2026-12-10";
    const personalBilling = commercial || path === "/privacy/2026-12-05";
    const supplierNotice = personalBilling || path === "/privacy/2026-12-03";
    const task31Policy = supplierNotice || path === "/privacy/2026-12-02";
    const newVersion = task31Policy || path === "/privacy/2026-12-01";
    await body.getByRole("heading", { name: newVersion ? "语音" : "AI 语音功能与第三方数据处理", exact: true }).waitFor();
    if (newVersion) {
      await body.getByText(policyDate).waitFor();
      await body.getByRole("heading", { name: "文件和资料空间", exact: true }).waitFor();
      await body.getByText(/删除聊天后，资料空间中的文件仍可管理。/u).waitFor();
      await body.getByText(personalBilling ? /实际到账记录/u : /当前阶段的使用不扣 DS 余额，后续不会追扣。/u).waitFor();
      if (commercial) {
        await body.getByText(/随服务协议 ds-terms-2026-12-v2 生效/u).waitFor();
        await body.getByRole("heading", { name: "记忆与上下文", exact: true }).waitFor();
        await body.getByText(/总预算内直接从钱包结算/u).waitFor();
      }
      if (supplierNotice) await body.getByText(/部分供应商可能使用这些内容训练、评估或改进服务/u).waitFor();
      if (task31Policy) {
        await body.getByText(/登录后可在设置的数据管理中进入相应的数据查看、导出和删除功能。/u).waitFor();
        await body.getByRole("link", { name: "OpenAI API 数据控制", exact: true }).waitFor();
        await body.getByRole("link", { name: "查看固定版本 " + consentVersion, exact: true }).waitFor();
      }
      assert.doesNotMatch(await body.innerText(), /官方最高单价|供应商成本|毛利|×\s*2/u);
      continue;
    }
    const balanceTrial = path === "/privacy/2026-11-28-v3";
    const sponsored = balanceTrial || path === "/privacy/2026-11-28-v2";
    const publicScope = sponsored || path === "/privacy/2026-11-28";
    const unified = publicScope || path === "/privacy/2026-11-27";
    const version = body.getByRole("link", { name: canonical ? "查看固定版本 2026-11-23" : "查看当前隐私政策", exact: true });
    assert.equal(await version.getAttribute("href"), canonical ? "/privacy/2026-11-23" : "/privacy");
    if (canonical) {
      assert.equal(await body.getByRole("link", { name: "查看固定版本 " + consentVersion, exact: true }).getAttribute("href"),
        "/privacy/" + consentVersion);
    }
    await body.getByText(policyDate).waitFor();
    assert.doesNotMatch(await body.innerText(), /官方最高单价|供应商成本|毛利|×\s*2/u);
    if (unified || ["/privacy/2026-11-26", "/privacy/2026-11-25", "/privacy/2026-11-24-v2"].includes(path)) {
      await body.getByText(/独立付费任务及完整价目表暂未开放。/u).waitFor();
      await body.getByText(/按 DS 价目表说明对应模型、计费项目及价格，并取得授权。/u).waitFor();
    }
    assert.equal(await body.getByRole("heading", { name: "统一工具服务", exact: true }).count(), unified ? 1 : 0);
    if (unified) {
      await body.getByText(/即使您选择 OpenAI（GPT）或 Google Gemini/u).waitFor();
      await body.getByText(/独立搜索和网页读取接口不接收私人记忆、完整对话、密码、访问令牌或内部网络地址/u).waitFor();
      if (publicScope) {
        if (sponsored) {
          await body.getByText(/试用工具的费用由 DS 承担，不扣您的余额，也不会在以后补扣/u).waitFor();
          await body.getByText(/使用工具生成回复仍按账户原有的聊天额度和模型权限处理/u).waitFor();
          if (balanceTrial) await body.getByText(/核验平台在供应商处的实际可用余额和服务并发，不另设单次或每日金额上限/u).waitFor();
        } else await body.getByText(/面向普通账户的收费工具仍待启用/u).waitFor();
        assert.equal(await body.getByRole("link", { name: "DS 价目表", exact: true }).getAttribute("href"), "/pricing");
      } else {
        await body.getByText(/统一工具面向普通账户的付费功能及完整价目表暂未开放/u).waitFor();
      }
      assert.equal(await body.getByRole("link", { name: "DeepSeek 开放平台服务协议", exact: true }).getAttribute("href"),
        "https://cdn.deepseek.com/policies/zh-CN/deepseek-open-platform-terms-of-service.html");
    }
    assert.equal(await body.getByRole("heading", { name: "使用 OpenAI 文本模型" }).count(), hasOpenAiSection ? 1 : 0);
    assert.equal(await body.getByRole("heading", { name: "角色专属记忆", exact: true }).count(),
      unified || ["/privacy/2026-11-26", "/privacy/2026-11-25"].includes(path) ? 1 : 0);
    assert.equal(new URL(page.url()).pathname, path);
    assert.equal(await button(page, "语音输入").count(), 0);
  }
  assert.equal(state.capability + state.transcriptions.length + state.synthesis.length, 0);
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 31 public privacy policy and archive work in desktop and mobile themes", { timeout: 45000 }, async t => {
  const evidence = process.env.DS_PLATFORM_UI_EVIDENCE_DIR;
  if (evidence) await mkdir(evidence, { recursive: true });
  for (const width of [1280, 390]) for (const colorScheme of ["light", "dark"]) await t.test(width + "-" + colorScheme, async t => {
    const { page, origin, errors } = await fixture(t, { preview: false, signedOut: true, width });
    await page.emulateMedia({ colorScheme });
    await page.goto(origin + "/privacy");
    const policy = page.getByRole("article", { name: "DS 隐私政策正文" });
    await policy.getByText(/版本为 2026-12-10，/u).waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), colorScheme);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    if (evidence) await page.screenshot({ path: join(evidence, "task31-privacy-" + width + "-" + colorScheme + ".jpg"),
      type: "jpeg", quality: 80, animations: "disabled" });
    await policy.getByRole("link", { name: "查看固定版本 2026-12-01", exact: true }).click();
    await policy.getByText(/版本为 2026-12-01。/u).waitFor();
    await policy.getByRole("link", { name: "查看当前隐私政策", exact: true }).click();
    await policy.getByText(/版本为 2026-12-10，/u).waitFor();
    assert.deepEqual(errors, []);
  });
});

test("Task 15 account usage displays distinct tool and chat meters with no live deductions", { timeout: 20000 }, async t => {
  const { page, state, origin, errors } = await fixture(t, { width: 390 });
  const createdAt = Date.parse(time);
  state.usageFirst = [
    { id: "search-receipt", activity: "search", provider: "deepseek", model: null, createdAt, status: "completed",
      meters: [{ meter: "successful_requests", unit: "request", units: "1" }],
      billing: { state: "synthetic_settlement", chargedAmount: null, privateMarker: "nonpublic-billing-marker" } },
    { id: "generation-receipt", activity: "chat", provider: "openai", model: "synthetic-model-name-with-long-enough-text-to-wrap",
      createdAt, status: "completed", meters: [{ meter: "input", unit: "token", units: "9007199254740993" },
        { meter: "output", unit: "token", units: "12" }], billing: { state: "payment_disabled", chargedAmount: null } },
  ];
  state.usageNext = [{ id: "ocr-receipt", activity: "ocr", provider: "deepseek", model: null, createdAt, status: "unconfirmed",
    meters: [], billing: { state: "unconfirmed", chargedAmount: null } }];
  state.usageError = true;
  await page.goto(origin + "/settings");
  await page.getByRole("tab", { name: "账户", exact: true }).click();
  await page.getByRole("link", { name: "用量记录", exact: true }).click();
  await page.getByRole("heading", { name: "用量记录", exact: true, level: 1 }).waitFor();
  const usage = page.getByRole("region", { name: "工具与聊天用量" });
  await usage.getByRole("alert", { name: "" }).waitFor();
  state.usageError = false;
  await button(usage, "重试加载").click();
  await usage.getByRole("heading", { name: "聊天生成", exact: true }).waitFor();
  await usage.getByRole("heading", { name: "联网搜索", exact: true }).waitFor();
  assert.equal(await usage.getByText(/模拟结算|未扣款|正式结算未开放/u).count(), 0);
  await usage.getByText("9,007,199,254,740,993 Token", { exact: true }).waitFor();
  assert.doesNotMatch(await usage.innerText(), /nonpublic-billing-marker|官方最高单价|供应商成本|毛利|×\s*2/u);
  await button(usage, "加载更多").click();
  await usage.getByRole("heading", { name: "文字识别", exact: true }).waitFor();
  await usage.getByText(/结果待核实/u).waitFor();
  assert.deepEqual(state.usageRequests, [null, null, "next"]);
  assert.equal(await usage.getByRole("listitem").count(), 3);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await usage.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  }
  assert.equal(await page.getByRole("link", { name: "返回设置", exact: true }).getAttribute("href"), "/settings");
  assert.equal(state.failure, undefined);
  assert.deepEqual(errors, []);
});

test("Task 15 signed-out account usage does not issue a receipt request", { timeout: 15000 }, async t => {
  const { page, state, origin } = await fixture(t, { signedOut: true });
  await page.goto(origin + "/usage");
  const login = page.getByRole("link", { name: "登录后查看用量记录", exact: true });
  assert.equal(await login.getAttribute("href"), "/account");
  assert.equal(state.usageRequests.length, 0);
  assert.equal(state.failure, undefined);
});

test("Settings opens the wallet and keeps payments closed", { timeout: 30_000 }, async t => {
  for (const signedOut of [true, false]) await t.test(signedOut ? "signed out" : "signed in", async t => {
    const { page, state, origin, errors } = await fixture(t, { signedOut, width: signedOut ? 390 : 1280 });
    await page.goto(origin + "/settings");
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("tab", { name: "账户", exact: true }).click();
    await settings.getByRole("link", { name: "用量记录", exact: true }).waitFor();
    await settings.getByRole("link", { name: "余额", exact: true }).click();
    await page.getByRole("heading", { name: "余额", level: 1, exact: true }).waitFor();
    if (signedOut) await page.getByRole("link", { name: "登录后查看钱包余额" }).waitFor();
    else await page.getByText("付费消费暂未开放。", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: /充值|支付/u }).count(), 0);
    assert.equal(state.failure, undefined);
    assert.deepEqual(errors, []);
  });
});

test("Official recording and playback indicators respond to motion preferences", { timeout: 65_000 }, async t => {
  for (const width of [1280, 390]) for (const colorScheme of ["light", "dark"]) await t.test(width + "-" + colorScheme, async t => {
    const { page, state, origin, errors } = await fixture(t, { width, microphone: true });
    const evidence = process.env.DS_PLATFORM_UI_EVIDENCE_DIR;
    if (evidence) await mkdir(evidence, { recursive: true });
    await page.emulateMedia({ colorScheme, reducedMotion: "no-preference" });
    await page.goto(origin + "/#chat=" + conversation.id);
    const mic = button(page, "语音输入");
    await enableVoice(page, mic);
    await mic.click();
    const recording = button(page, "停止录音").locator('[data-voice-motion="recording"]');
    await recording.waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), colorScheme);
    const halo = recording.locator("span").first();
    assert.notEqual(await halo.evaluate(element => getComputedStyle(element).animationName), "none");
    const spectrum = page.locator('#chat-composer [data-voice-spectrum]');
    if (width === 390) {
      await spectrum.waitFor();
      await page.waitForFunction(() => Boolean(document.querySelector("[data-voice-spectrum] > span")?.style.transform));
    } else assert.equal(await spectrum.count(), 0);
    if (evidence) await page.screenshot({ path: join(evidence, "voice-recording-" + width + "-" + colorScheme + ".png") });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await spectrum.waitFor({ state: "hidden" });
    assert.ok(await halo.evaluate(element => getComputedStyle(element).animationDuration.split(",")
      .every(duration => Number.parseFloat(duration) < 0.001)));
    await button(page, "取消录音").click();
    await recording.waitFor({ state: "hidden" });
    assert.equal(state.transcriptions.length, 0);

    const short = reply(page);
    await button(short, "朗读回复").click();
    const play = button(short, "播放朗读");
    const pause = button(short, "暂停朗读");
    await play.or(pause).waitFor();
    if (await play.isVisible()) await play.click();
    const bars = pause.locator('[data-voice-motion="playing"]');
    await bars.waitFor();
    assert.equal(await bars.locator("animate").count(), 0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await bars.locator("animate").first().waitFor({ state: "attached" });
    assert.equal(await bars.locator("animate").count(), 8);
    if (evidence) await page.screenshot({ path: join(evidence, "voice-playing-" + width + "-" + colorScheme + ".png") });
    await button(short, "停止朗读").click();
    await bars.waitFor({ state: "hidden" });
    assert.equal(state.synthesis.length, 1);
    assert.equal(state.chats, 0);
    assert.equal(state.failure, undefined);
    assert.deepEqual(errors, []);
  });
});

test("Task 16 actual WAV playback handles autoplay denial, resume, speed, voice and route cleanup", { timeout: 40000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t, { width: 390 });
  await page.addInitScript(({ name }) => {
    const play = HTMLMediaElement.prototype.play;
    let denied = false;
    HTMLMediaElement.prototype.play = function (...args) {
      if (!denied && this.src.startsWith("blob:")) {
        denied = true;
        return Promise.reject(new DOMException("Synthetic mobile autoplay denial", name));
      }
      return play.apply(this, args);
    };
    const revoke = URL.revokeObjectURL;
    window.revokedAudio = [];
    URL.revokeObjectURL = (url) => {
      window.revokedAudio.push(url);
      revoke.call(URL, url);
    };
  }, { name: permissionError });
  await page.goto(origin + "/#chat=" + conversation.id);
  const short = reply(page);
  await enableVoice(page, button(short, "朗读回复"));
  await button(short, "朗读回复").click();
  await short.getByText("音频已就绪，请点按播放。").waitFor();
  assert.equal(await page.locator("audio").evaluate(audio => audio.paused), true);
  await button(short, "播放朗读").click();
  await button(short, "暂停朗读").waitFor();
  await page.waitForFunction(() => document.querySelector("audio")?.currentTime > 0);
  const audioUrl = await page.locator("audio").getAttribute("src");
  assert.ok(audioUrl.startsWith("blob:"));
  assert.deepEqual(state.synthesis, [{ text: answer, voice: "stella" }]);
  await button(short, "暂停朗读").click();
  assert.equal(await page.locator("audio").evaluate(audio => audio.paused), true);
  await short.getByRole("combobox", { name: "朗读语速" }).selectOption("1.5");
  await button(short, "继续朗读").click();
  await button(short, "暂停朗读").waitFor();
  assert.equal(await page.locator("audio").evaluate(audio => audio.playbackRate), 1.5);
  assert.equal(state.synthesis.length, 1, "Pause, rate change and resume reuse the existing response.");

  await short.getByRole("combobox", { name: "朗读音色" }).selectOption("tide");
  assert.equal(await page.locator("audio").getAttribute("src"), null);
  assert.equal(state.synthesis.length, 1, "Selecting a voice waits for an explicit playback request.");
  assert.ok(await page.evaluate(url => window.revokedAudio.includes(url), audioUrl));
  await button(short, "朗读回复").click();
  await button(short, "暂停朗读").waitFor();
  const tideUrl = await page.locator("audio").getAttribute("src");
  assert.deepEqual(state.synthesis.at(-1), { text: answer, voice: "tide" });
  await page.locator("audio").evaluate((audio) => { audio.currentTime = audio.duration - 0.05; });
  await button(short, "再次朗读").click();
  await button(short, "暂停朗读").waitFor();
  assert.equal(state.synthesis.length, 2, "Finished audio can replay while its in-memory source is present.");

  const long = reply(page, 1);
  await button(long, "朗读回复").click();
  await button(long, "暂停朗读").waitFor();
  await page.locator("audio").evaluate(audio => { audio.currentTime = audio.duration - 0.05; });
  await until(() => state.synthesis.length >= 4);
  assert.ok([...state.synthesis[2].text].length <= 1200);
  assert.ok(state.synthesis[3].text.length > 0, "Playback requests a second audio segment.");
  assert.ok(await page.evaluate(url => window.revokedAudio.includes(url), tideUrl));
  await button(short, "朗读回复").click();
  await button(short, "暂停朗读").waitFor();
  const unmountUrl = await page.locator("audio").getAttribute("src");

  await button(page, "打开侧边栏").click();
  await page.getByRole("link", { name: "资料空间", exact: true }).click();
  await page.waitForURL(origin + "/library");
  await page.locator("audio").waitFor({ state: "detached" });
  assert.ok(await page.evaluate(url => window.revokedAudio.includes(url), unmountUrl));
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 16 synthesis failure, explicit cancellation and conversation changes release the request", { timeout: 35000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t);
  state.mode = "error";
  await page.goto(origin + "/#chat=" + conversation.id);
  const short = reply(page);
  await enableVoice(page, button(short, "朗读回复"));
  await button(short, "朗读回复").click();
  await short.getByText("暂时无法朗读，请检查网络或重试。").waitFor();
  state.mode = "hold";
  await button(short, "重试朗读").click();
  await until(() => state.synthesis.length === 2);
  await button(short, "取消朗读").click();
  await until(() => state.aborted === 1);
  assert.equal(await page.locator("audio").getAttribute("src"), null);
  await button(short, "朗读回复").click();
  await until(() => state.synthesis.length === 3);
  await button(page, "快速新建对话").click();
  await until(() => state.aborted === 2);
  assert.equal(await page.locator("audio").count(), 0);
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 16 idle playback releases cached audio after its in-memory lifetime", { timeout: 35000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t);
  await page.addInitScript(() => {
    const setTimer = window.setTimeout;
    window.setTimeout = (handler, timeout, ...args) =>
      setTimer.call(window, handler, timeout === 120000 ? 100 : timeout, ...args);
    const revoke = URL.revokeObjectURL;
    window.revokedAudio = [];
    URL.revokeObjectURL = (url) => {
      window.revokedAudio.push(url);
      revoke.call(URL, url);
    };
  });
  await page.goto(origin + "/#chat=" + conversation.id);
  const short = reply(page);
  await enableVoice(page, button(short, "朗读回复"));
  await button(short, "朗读回复").click();
  await button(short, "暂停朗读").waitFor();
  const src = await page.locator("audio").getAttribute("src");
  await button(short, "暂停朗读").click();
  await button(short, "朗读回复").waitFor();
  assert.equal(await page.locator("audio").getAttribute("src"), null);
  assert.ok(await page.evaluate(url => window.revokedAudio.includes(url), src));
  assert.equal(state.synthesis.length, 1);
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 16 Chromium microphone collects locally until stop and inserts a draft that can be edited", { timeout: 35000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t, { microphone: true });
  await page.goto(origin + "/#chat=" + conversation.id);
  await draft(page).fill("已输入的文字");
  await enableVoice(page, button(page, "语音输入"));
  await button(page, "语音输入").click();
  await button(page, "停止录音").waitFor();
  assert.equal(state.transcriptions.length, 0);
  await page.waitForTimeout(250);
  assert.equal(state.transcriptions.length, 0);
  await button(page, "停止录音").click();
  await page.waitForFunction(() => document.querySelector("#draft")?.value.includes("测试语音转写"));
  const text = await draft(page).inputValue();
  assert.match(text, /已输入的文字/u);
  assert.equal(await draft(page).isEditable(), true);
  assert.equal(state.transcriptions.length, 1);
  assert.equal(state.chats, 0);
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 38 Chrome splits a 121-second recording and more than 10,000 billed characters", { timeout: 45_000 }, async t => {
  const { page, state, origin, errors } = await fixture(t, { microphone: true });
  const longAnswer = "synthetic voice text ".repeat(680).trim();
  state.chatMessages.push(stored("capacity", longAnswer));
  await page.addInitScript(() => {
    OfflineAudioContext.prototype.decodeAudioData = async () =>
      new AudioBuffer({ numberOfChannels: 1, length: 121 * 16_000, sampleRate: 16_000 });
  });
  await page.goto(origin + "/#chat=" + conversation.id);
  await enableVoice(page, button(page, "语音输入"));
  await button(page, "语音输入").click();
  await button(page, "停止录音").waitFor();
  await page.waitForTimeout(250);
  await button(page, "停止录音").click();
  await page.waitForFunction(() => document.querySelector("#draft")?.value.includes("测试语音转写 测试语音转写"));
  assert.deepEqual(state.transcriptions.map(segment => segment.readUInt32LE(40) / (16_000 * 2)), [120, 1]);

  const long = reply(page, 2);
  await button(long, "朗读回复").click();
  while (state.synthesis.map(part => part.text).join(" ").length < longAnswer.length) {
    await button(long, "暂停朗读").waitFor();
    const count = state.synthesis.length;
    await page.locator("audio").evaluate(audio => { audio.currentTime = audio.duration - 0.05; });
    await until(() => state.synthesis.length > count);
  }
  assert.ok(state.synthesis.length >= 2);
  assert.ok(state.synthesis.every(part => [...part.text].length <= 10_000));
  assert.equal(state.synthesis.map(part => part.text).join(" ").replace(/\s+/gu, ""), longAnswer.replace(/\s+/gu, ""));
  assert.equal(state.chats, 0);
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 16 microphone permission denial leaves the existing draft and generates no audio request", { timeout: 35000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t);
  await page.addInitScript(({ name }) => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Synthetic permission denial", name));
  }, { name: permissionError });
  await page.goto(origin + "/#chat=" + conversation.id);
  await draft(page).fill("保留的草稿");
  await enableVoice(page, button(page, "语音输入"));
  await button(page, "语音输入").click();
  await page.getByText(/麦克风权限/u).waitFor();
  assert.equal(await draft(page).inputValue(), "保留的草稿");
  assert.equal(state.transcriptions.length, 0);
  assert.equal(state.chats, 0);
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});

test("Task 16 microphone cancellation keeps audio local and transient transcription failure allows one explicit retry", { timeout: 35000 }, async (t) => {
  const { page, state, origin, errors } = await fixture(t, { microphone: true });
  state.transcriptionMode = "error";
  await page.goto(origin + "/#chat=" + conversation.id);
  await draft(page).fill("待保留的文字");
  await enableVoice(page, button(page, "语音输入"));
  await button(page, "语音输入").click();
  await button(page, "停止录音").waitFor();
  await button(page, "取消录音").click();
  assert.equal(state.transcriptions.length, 0);
  assert.equal(await draft(page).inputValue(), "待保留的文字");

  await button(page, "语音输入").click();
  await button(page, "停止录音").waitFor();
  await page.waitForTimeout(250);
  await button(page, "停止录音").click();
  await button(page, "重试转写").waitFor();
  assert.equal(state.transcriptions.length, 1);
  assert.equal(await draft(page).inputValue(), "待保留的文字");
  state.transcriptionMode = "success";
  await button(page, "重试转写").click();
  await page.waitForFunction(() => document.querySelector("#draft")?.value.includes("测试语音转写"));
  assert.equal(state.transcriptions.length, 2);
  assert.ok(state.transcriptions[1].equals(state.transcriptions[0]), "An explicit retry reuses the bounded in-memory WAV.");
  assert.equal(state.chats, 0);
  assert.deepEqual(errors, []);
  assert.equal(state.failure, undefined);
});
test("Library desktop and mobile support cards, filters, previews and bulk file actions", { timeout: 45_000 }, async t => {
  const { page, origin, errors } = await fixture(t, { width: 1440, height: 900 });
  const base = "/api/chat/files/library";
  const files = new Map();
  const pending = new Map();
  const attached = [];
  let newConversation;
  const binary = Buffer.from("Library browser verification marker", "utf8");
  const uploads = [
    ["检索记录.txt", "text/plain", binary],
    ["交付说明.pdf", "application/pdf", fixturePdf()],
    ...proDocumentFixtures().filter(item => item.format !== "pdf")
      .map(item => [({ docx: "会议纪要.docx", xlsx: "项目数据.xlsx", pptx: "复盘演示.pptx" })[item.format], item.mimeType, item.buffer]),
    ["配色样张.png", "image/png", imageAttachments()[0].buffer],
    ["访谈录音.wav", "audio/wav", wav()],
    ["推广片段.mp4", "video/mp4", await readFile(new URL("../chat/fixtures/task15-video/frames-audio.mp4", import.meta.url))],
  ];
  const originals = new Map(uploads.map(([name, , buffer]) => [name, buffer]));
  let autoSave = true;
  let capacityBytes = 512_000_000;
  await page.route("**" + base + "**", async route => {
    const request = route.request();
    assert.equal(request.headers()["x-ds-account-context"], context);
    assert.equal(request.headers()["x-ds-csrf"], "1");
    const url = new URL(request.url());
    const method = request.method();
    const [, id, part] = url.pathname.slice(base.length).split("/");
    if (!id && method === "POST") {
      const file = request.postDataJSON();
      pending.set(file.id, file);
      return route.fulfill({ status: 201, json: { upload: { id: file.id, bytes: file.bytes, parts: [], ready: false } } });
    }
    if (!id && method === "GET") {
      const query = url.searchParams.get("q") ?? "";
      return route.fulfill({ json: { files: [...files.values()].reverse().filter(file => file.name.includes(query)), capacityBytes,
        usedBytes: [...files.values()].reduce((total, file) => total + file.bytes, 0), expiringAt: null, saveChatFiles: autoSave, next: null } });
    }
    if (id === "settings" && method === "POST") {
      autoSave = request.postDataJSON().saveChatFiles;
      return route.fulfill({ json: { saveChatFiles: autoSave } });
    }
    if (part === "chunks") {
      assert.deepEqual(request.postDataBuffer(), originals.get(pending.get(id).name));
      return route.fulfill({ status: 204 });
    }
    if (part === "commit") {
      const { id: fileId, name, bytes } = pending.get(id);
      const file = { id: fileId, name, bytes, savedAt: Math.floor(Date.now() / 1000) };
      files.set(id, file);
      return route.fulfill({ json: { file } });
    }
    if (part === "attach") {
      const input = request.postDataJSON();
      assert.equal(input.conversationId, newConversation.id);
      const file = files.get(id);
      const format = file.name.split(".").at(-1);
      const attachedFile = { id: input.attachmentId, name: file.name, format, kind: format === "pdf" ? "document" : "text",
        bytes: file.bytes, expiresAt: null, status: "ready", billingStatus: "not_billable" };
      attached.push(attachedFile);
      return route.fulfill({ json: { file: attachedFile } });
    }
    if (part === "download") {
      assert.ok(files.has(id));
      return route.fulfill({ body: originals.get(files.get(id).name), contentType: "application/octet-stream" });
    }
    if (method === "DELETE") {
      files.delete(id);
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404 });
  });

  await page.route("**/api/chat/models", route => route.fulfill({ json: { models: [{ ...model,
    fileCapability: { status: "supported", platform: true, formats: ["pdf", "txt", "docx", "xlsx"], maxBytes: 1024 * 1024 },
  }] } }));
  await page.route(/\/api\/history(?:\/[^?]+)?(?:\?|$)/u, route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/history" && request.method() === "POST") {
      const { id } = request.postDataJSON();
      newConversation = { ...conversation, id, title: "新对话", activeBranchId: id };
      return route.fulfill({ json: { conversation: newConversation } });
    }
    if (newConversation && url.pathname === "/api/history/" + newConversation.id) {
      return route.fulfill({ json: { conversation: newConversation, branchId: newConversation.id,
        branches: [{ id: newConversation.id, parentBranchId: null, forkMessageId: null, createdAt: time }],
        messages: [], nextCursor: null, newerCursor: null } });
    }
    return route.fallback();
  });
  await page.route(/\/api\/chat\/files\?/u, route => route.fulfill({ json: { files: attached } }));

  const screenshotDirectory = process.env.DS_LIBRARY_SCREEN_DIR;
  async function screen(name) {
    if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, name + ".png") });
  }
  const settingsButton = button(page, "资料空间设置");
  const filters = page.getByRole("group", { name: "文件类型", exact: true });
  const grid = page.getByRole("list", { name: "资料文件", exact: true });
  await page.goto(origin + "/library");
  await page.getByRole("heading", { name: "资料空间", exact: true }).waitFor();
  await page.getByText("这里还没有文件。", { exact: true }).waitFor();
  const chooseFile = page.waitForEvent("filechooser");
  await button(page, "上传文件").click();
  await (await chooseFile).setFiles(uploads.map(([name, mimeType, buffer]) => ({ name, mimeType, buffer })));
  await page.getByText("检索记录.txt", { exact: true }).waitFor();
  assert.equal(await grid.getByRole("listitem").count(), uploads.length);
  await page.waitForFunction(() => [...document.querySelectorAll(".library-file-art img")].some(image => image.complete && image.naturalWidth > 0));
  assert.equal(await page.evaluate(() => document.querySelector(".library-catalog").clientWidth > 800), true);
  await screen("library-desktop-light");

  await button(page, "列表视图").click();
  assert.equal(await grid.getAttribute("data-view"), "list");
  await button(filters, "PDF").click();
  await button(page, "预览 交付说明.pdf").waitFor();
  assert.equal(await grid.getByRole("listitem").count(), 1);
  await button(page, "筛选文件类型").click();
  await button(page.locator(".library-menu[data-open]"), "图片").click();
  await button(page, "预览 配色样张.png").waitFor();
  assert.equal(await grid.getByRole("listitem").count(), 1);
  await button(filters, "全部文件").click();

  const search = page.getByRole("searchbox", { name: "搜索资料文件" });
  await search.fill("missing");
  await page.getByText("没有找到匹配的文件。", { exact: true }).waitFor();
  await search.fill("检索记录");
  await button(page, "预览 检索记录.txt").click();
  const preview = page.getByRole("dialog", { name: "检索记录.txt", exact: true });
  await preview.getByText(binary.toString("utf8"), { exact: true }).waitFor();
  const singleDownload = page.waitForEvent("download");
  await button(preview, "下载原件").click();
  const single = await singleDownload;
  assert.equal(single.suggestedFilename(), "检索记录.txt");
  assert.deepEqual(await readFile(await single.path()), binary);
  await button(preview, "关闭").click();
  await search.clear();
  await button(page, "预览 会议纪要.docx").waitFor();

  await button(page, "网格视图").click();
  await page.getByRole("checkbox", { name: "选择 检索记录.txt" }).check();
  await page.getByRole("checkbox", { name: "选择 会议纪要.docx" }).check();
  const toolbar = page.getByRole("toolbar", { name: "已选择的文件操作" });
  await toolbar.getByText("已选 2 项", { exact: true }).waitFor();
  await screen("library-desktop-selection");
  const multiDownload = page.waitForEvent("download");
  await button(toolbar, "下载").click();
  const archive = await multiDownload;
  assert.equal(archive.suggestedFilename(), "DS 资料空间.zip");
  const archiveBytes = await readFile(await archive.path());
  assert.equal(archiveBytes.readUInt32LE(0), 0x04034b50);
  assert.ok(archiveBytes.includes(Buffer.from("会议纪要.docx")));
  assert.ok(archiveBytes.includes(binary));
  await button(toolbar, "清除选择").click();

  await settingsButton.click();
  let settings = page.getByRole("dialog", { name: "资料空间设置", exact: true });
  const autoSaveToggle = settings.getByRole("switch", { name: "自动保存聊天上传" });
  assert.equal(await autoSaveToggle.isChecked(), true);
  await settings.getByLabel("资料空间用量").waitFor();
  await screen("library-storage");
  await autoSaveToggle.click();
  await until(() => autoSave === false);
  await button(settings, "关闭").click();
  capacityBytes = null;
  await page.evaluate(() => localStorage.setItem("ds-theme-preference", "dark"));
  await page.reload();
  await button(page, "预览 推广片段.mp4").waitFor();
  assert.equal(await page.locator(".workspace").getAttribute("data-theme"), "dark");
  await screen("library-desktop-dark");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await button(page, "预览 推广片段.mp4").waitFor();
  assert.equal(await page.evaluate(() => {
    const panel = document.querySelector(".library-workspace");
    return panel.scrollWidth <= panel.clientWidth && document.documentElement.scrollWidth <= 390;
  }), true);
  await screen("library-mobile-dark");
  await page.evaluate(() => localStorage.setItem("ds-theme-preference", "light"));
  await page.reload();
  await button(page, "预览 推广片段.mp4").waitFor();
  await screen("library-mobile-light");

  await settingsButton.click();
  settings = page.getByRole("dialog", { name: "资料空间设置", exact: true });
  await settings.getByText(/^已使用 /u).waitFor();
  assert.equal(await settings.getByLabel("资料空间用量").count(), 0);
  assert.equal(await settings.getByRole("switch", { name: "自动保存聊天上传" }).isChecked(), false);
  await button(settings, "关闭").click();
  const more = button(page, "更多操作 检索记录.txt");
  await more.click();
  await button(page, "删除").click();
  const remove = page.getByRole("dialog", { name: "删除文件？", exact: true });
  await button(remove, "删除文件").click();
  await button(page, "预览 检索记录.txt").waitFor({ state: "detached" });
  assert.equal(files.size, uploads.length - 1);
  await page.getByRole("checkbox", { name: "选择 会议纪要.docx" }).check();
  await page.getByRole("checkbox", { name: "选择 交付说明.pdf" }).check();
  await button(toolbar, "开始聊天").click();
  await page.waitForURL(url => url.origin === origin && url.pathname === "/");
  await until(() => attached.length === 2);
  assert.deepEqual(attached.map(file => file.name).sort(), ["交付说明.pdf", "会议纪要.docx"].sort());
  const attachmentList = page.getByRole("list", { name: "本次使用的附件" });
  await attachmentList.getByText("会议纪要.docx", { exact: true }).waitFor();
  await attachmentList.getByText("交付说明.pdf", { exact: true }).waitFor();
  await button(page, "添加文件").click();
  await button(page, "从资料空间选用").click();
  const pickerDialog = page.getByRole("dialog", { name: "从资料空间选用", exact: true });
  await button(pickerDialog, "项目数据.xlsx").click();
  await button(pickerDialog, "添加到聊天").click();
  await attachmentList.getByText("项目数据.xlsx", { exact: true }).waitFor();


  assert.deepEqual(errors, []);
});
