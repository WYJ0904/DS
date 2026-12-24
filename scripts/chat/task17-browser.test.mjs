import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { buildWorker, randomToken, startPages } from "../auth/harness.mjs";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";

const navigation = { waitUntil: "domcontentloaded" };
const compiled = fileURLToPath(new URL("../../dist", import.meta.url));
const hostedOrigin = "https://preview-13.example.invalid";
const fixtureKey = "task17-synthetic-supplier-only";
const fixtureModel = "deepseek-task17-browser-fixture";
const historyProof = "合成续聊 · 已核对所选分支与平台指令边界";
const rootPrompt = "请保留这条中文消息 😊";
const primaryAnswer = "选中的历史回复";
const alternateAnswer = "另一条可继续的历史回复";
const laterPrompt = "Task17 浏览器选定分支后续聊";

function storedZip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [path, content] of entries) {
    const name = Buffer.from(path);
    const bytes = Buffer.from(JSON.stringify(content));
    const header = Buffer.alloc(30);
    const index = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    index.writeUInt32LE(0x02014b50);
    index.writeUInt16LE(20, 4);
    header.copy(index, 6, 4, 30);
    index.writeUInt32LE(offset, 42);
    local.push(header, name, bytes);
    central.push(index, name);
    offset += header.length + name.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.reduce((sum, part) => sum + part.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

function exportFile(tag) {
  const stamp = "2026-10-03T12:00:00.000Z";
  const updated = "2026-10-03T12:04:00.000Z";
  const title = "合成 DeepSeek 分支 " + tag;
  const otherTitle = "合成 DeepSeek 第二会话 " + tag;
  const omittedTitle = "合成 DeepSeek 未勾选 " + tag;
  const message = (id, parent_id, role, fragments, time = updated) => ({ id, parent_id, role, fragments, inserted_at: time,
    status: "FINISHED", thinking_enabled: role === "ASSISTANT", search_enabled: false, accumulated_token_usage: null });
  const question = message(1, null, "USER", [{ type: "REQUEST", content: rootPrompt }, {
    type: "FILE", files: [{ id: randomUUID(), file_name: "缺失.txt", file_size: 14, token_usage: null, inserted_at: stamp,
      export_path: null, is_image: false, width: null, height: null }],
  }], stamp);
  const answer = message(2, 1, "ASSISTANT", [{ type: "THINK", content: "历史思考内容", elapsed_secs: null },
    { type: "RESPONSE", content: primaryAnswer }], stamp);
  const alternate = message(3, 1, "ASSISTANT", [{ type: "RESPONSE", content: alternateAnswer }]);
  const sessions = [title, otherTitle, omittedTitle].map((name, index) => ({
    id: randomUUID(), title: name, inserted_at: stamp, updated_at: updated, pinned: false, current_message_id: 2,
    messages: index === 0 ? [alternate, question, answer] : [message(1, null, "USER", [{ type: "REQUEST", content: name }], stamp),
      message(2, 1, "ASSISTANT", [{ type: "RESPONSE", content: "隔离合成历史" }])],
  }));
  const path = item => `chat_sessions/${item.id}.json`;
  const entries = [
    ["manifest.json", { export_format_version: 3 }],
    ["chat_session_index.json", sessions.map(item => ({ id: item.id, title: item.title, inserted_at: stamp, updated_at: updated,
      pinned: false, message_count: item.messages.length, export_path: path(item) }))],
    ...sessions.map(item => [path(item), item]),
  ];
  return { title, otherTitle, omittedTitle, file: { name: `deepseek_data-browser-${tag}.zip`, mimeType: "application/zip", buffer: storedZip(entries) } };
}

async function localFixture(t) {
  const cleanup = [];
  t.after(async () => { for (const stop of cleanup.reverse()) await stop(); });
  const folder = await temporaryDirectory(t);
  await cp(projectConfig, join(folder, "wrangler.jsonc"));
  const [worker, statePath, identity] = await Promise.all([buildWorker(folder), migratedState(folder), startProvider(cleanup)]);
  await cp(compiled, join(folder, "dist"), { recursive: true, filter: source => source !== join(compiled, "_worker.js") });
  await rename(worker, join(worker, "..", "application.js"));
  await writeFile(worker, `
    import application from "./application.js";
    const real = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url ?? input);
      if (url.protocol === "http:" && url.hostname === "127.0.0.1") return real(input, init);
      if (url.href !== "https://api.deepseek.com/chat/completions" ||
        new Headers(init?.headers).get("Authorization") !== "Bearer ${fixtureKey}") return new Response(null, { status: 502 });
      const body = JSON.parse(init.body);
      const content = body.messages.filter(item => item.role !== "system").map(item => item.content);
      const system = JSON.stringify(body.messages.filter(item => item.role === "system"));
      if (body.model !== ${JSON.stringify(fixtureModel)} ||
        JSON.stringify(content) !== ${JSON.stringify(JSON.stringify([rootPrompt, alternateAnswer, laterPrompt]))} ||
        system.includes(${JSON.stringify(rootPrompt)}) || system.includes(${JSON.stringify(alternateAnswer)})) {
        return new Response(null, { status: 422 });
      }
      const event = (delta, reason) => "data: " + JSON.stringify({ id: "task17-local-fixture", choices: [{ delta, finish_reason: reason }] }) + "\\n\\n";
      return new Response(event({content:${JSON.stringify(historyProof)}}, null) + event({}, "stop") + "data: [DONE]\\n\\n",
        { headers: { "content-type": "text/event-stream" } });
    };
    export default application;
  `);
  const db = action => withLocalDatabase({ statePath }, action);
  const master = randomToken();
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", "deepseek", 1])));
  const credential = Buffer.concat([cipher.update(fixtureKey), cipher.final(), cipher.getAuthTag()]);
  await db(database => database.batch([
    database.prepare(`INSERT INTO ds_model_connections
      (provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
      VALUES('deepseek','Task17 fixture','enabled',?,?,1,1,1,?,unixepoch())`)
      .bind(credential.toString("base64url"), nonce.toString("base64url"), randomUUID()),
    database.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)
      VALUES(?,'deepseek',?,'Task17 合成模型','all',0,?,?)`).bind(randomUUID(), fixtureModel, randomToken(), randomUUID()),
  ]));
  const importKey = randomToken();
  const origin = await startPages(cleanup, folder, statePath, "local", base => ({
    ...identity.bindings(base), DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true",
    DS_HISTORY_IMPORT_ENABLED: "true", DS_HISTORY_IMPORT_KEY: importKey,
    DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }),
  }));
  identity.register(origin);
  return {
    origin,
    async login(page, name, qualify) {
      await page.goto(origin + "/account", navigation);
      const form = page.locator("form.account-form");
      await form.getByLabel("Aeris 账号名").fill(name);
      await form.getByLabel("密码", { exact: true }).fill(fixturePassword);
      await form.getByRole("button", { name: "登录", exact: true }).click();
      await page.getByText("已通过 Aeris 登录", { exact: true }).waitFor();
      if (!qualify) return;
      const account = await (await page.request.get(origin + "/api/auth/session")).json();
      await db(database => database.batch([
        database.prepare("UPDATE users SET status='active',verified_email=?,email_verified_at=? WHERE id=?")
          .bind(name + "@example.test", new Date().toISOString(), account.userId),
        database.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
          .bind(account.userId, eligibilityTerms.version),
      ]));
      const headers = { Origin: origin, "X-DS-CSRF": "1", "X-DS-Account-Context": account.accountContext };
      const { context } = await (await page.request.get(origin + "/api/account/eligibility", { headers })).json();
      assert.equal((await page.request.post(origin + "/api/account/eligibility", { headers, data: { context } })).status(), 200);
    },
  };
}

async function hostedFixture(origin) {
  assert.equal(new URL(origin).origin, hostedOrigin, "Use the isolated Task 17 Pages origin.");
  const passphrase = process.env.DS_TASK17_BROWSER_PASSPHRASE;
  assert.ok(passphrase, "Set DS_TASK17_BROWSER_PASSPHRASE to the synthetic acceptance credential.");
  const blocked = await fetch(origin + "/api/history/imports", { redirect: "manual" });
  assert.ok(blocked.status >= 300, "The Hosted import route must reject a signed-out request.");
  return {
    origin,
    async login(page) {
      await page.goto(origin + "/__task17/login", navigation);
      await page.getByLabel("验收口令").fill(passphrase);
      await page.getByRole("button", { name: "进入验收", exact: true }).click();
      await page.waitForURL(origin + "/");
    },
  };
}

function assertProgress(dialog, label) {
  return dialog.getByRole("progressbar", { name: label, exact: true }).waitFor();
}

test("compiled Pages reopens confirmed import checkpoints in Chromium and opens original history branches", { timeout: 240_000 }, async t => {
  const playwright = process.env.DS_TASK11_PLAYWRIGHT;
  assert.ok(playwright && isAbsolute(playwright), "Set DS_TASK11_PLAYWRIGHT to the absolute playwright-core index.mjs path.");
  const { chromium } = await import(pathToFileURL(playwright).href);
  const hosted = process.env.DS_TASK17_BROWSER_URL;
  const fixture = hosted ? await hostedFixture(hosted) : await localFixture(t);
  const output = process.env.DS_TASK17_BROWSER_EVIDENCE;
  if (output) await mkdir(output, { recursive: true });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 844 }, colorScheme: "light", reducedMotion: "reduce" });
    const page = await context.newPage();
    page.setDefaultTimeout(18_000);
    const mark = label => t.diagnostic("PASS " + label);
    const screen = async name => { if (output) await page.screenshot({ path: join(output, name + ".png") }); };
    const management = () => page.goto(fixture.origin + "/settings/history", navigation);
    const enter = () => page.getByRole("button", { name: "从 DeepSeek 导入", exact: true });
    const dialog = page.getByRole("dialog");
    const chooseFile = async file => {
      await dialog.getByRole("button", { name: "选择文件", exact: true }).and(dialog.locator("button:enabled")).waitFor();
      await dialog.locator('input[type="file"]').setInputFiles(file);
      await dialog.getByRole("button", { name: "上传并预览", exact: true }).click();
    };
    const { title, otherTitle, omittedTitle, file } = exportFile(randomUUID().slice(0, 8));
    await fixture.login(page, "task17-browser-owner", true);
    await page.goto(fixture.origin + "/settings", navigation);
    await page.getByRole("tab", { name: "数据管理", exact: true }).click();
    await page.getByRole("link", { name: "聊天管理", exact: true }).click();
    for (const [index, width] of [320, 390, 768, 1280, 1920].entries()) {
      const scheme = index % 2 ? "dark" : "light";
      await page.setViewportSize({ width, height: 820 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await enter().click();
      await dialog.getByRole("button", { name: "选择文件", exact: true }).waitFor();
      const geometry = await dialog.evaluate(node => {
        const box = node.getBoundingClientRect();
        return { left: box.left, right: box.right, bottom: box.bottom, width: document.documentElement.scrollWidth,
          theme: document.documentElement.dataset.theme };
      });
      assert.ok(geometry.left >= 0 && geometry.right <= width && geometry.bottom <= 820);
      assert.equal(geometry.width, width);
      assert.equal(geometry.theme, scheme);
      await screen(`picker-${width}-${scheme}`);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await enter().evaluate(node => node === document.activeElement), true);
    }
    mark("management entry, focus return, light/dark and viewport layout at 320/390/768/1280/1920 px");

    await page.setViewportSize({ width: 390, height: 844 });
    const scanReady = Promise.withResolvers();
    const continueScan = Promise.withResolvers();
    t.after(continueScan.resolve);
    await page.route("**/api/history/imports/*/scan", async route => {
      scanReady.resolve();
      await continueScan.promise;
      await route.continue();
    }, { times: 1 });
    let generationCalls = 0;
    page.on("request", request => { if (new URL(request.url()).pathname === "/api/chat" && request.method() === "POST") generationCalls++; });
    await enter().click();
    await dialog.getByText(/ZIP 上限 .* · 单会话 JSON 上限 8 MiB/u).waitFor();
    if (!hosted) await dialog.getByText("当前环境仅保存新导入附件的元数据。", { exact: true }).waitFor();
    await chooseFile(file);
    await assertProgress(dialog, "检查导出文件");
    await scanReady.promise;
    await screen("mobile-390-scanning");
    continueScan.resolve();
    await dialog.getByRole("heading", { name: "确认导入" }).waitFor();
    const stat = (name, expected) => dialog.locator("dl > div").filter({ has: page.getByText(name, { exact: true }) })
      .locator("dd").filter({ hasText: new RegExp(`^${expected}$`, "u") }).waitFor();
    await stat("会话", 3);
    await stat("消息", 7);
    await stat("含分支", 1);
    await stat("缺失附件", 1);
    await stat("预计可恢复原件", 0);
    await stat("预计无法恢复原件", 1);
    assert.equal(generationCalls, 0);
    await screen("mobile-390-preview");
    await dialog.getByRole("checkbox", { name: omittedTitle, exact: true }).uncheck();

    const secondReady = Promise.withResolvers();
    const disconnect = Promise.withResolvers();
    const interruption = Promise.withResolvers();
    t.after(disconnect.resolve);
    let steps = 0;
    const stepPattern = "**/api/history/imports/*/step";
    await page.route(stepPattern, async route => {
      if (++steps !== 2) { await route.continue(); return; }
      secondReady.resolve();
      await disconnect.promise;
      try {
        await route.abort("connectionreset");
        interruption.resolve();
      } catch (error) {
        interruption.reject(error);
      }
    });
    await dialog.getByRole("button", { name: "确认导入 2 个会话" }).click();
    await assertProgress(dialog, "导入对话");
    await dialog.getByRole("status").filter({ hasText: "1 / 2 个会话" }).waitFor();
    await secondReady.promise;
    await screen("mobile-390-checkpoint");
    disconnect.resolve();
    await interruption.promise;
    await dialog.getByRole("alert").filter({ hasText: "连接中断" }).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.unroute(stepPattern);
    const catalogResponse = page.waitForResponse(response => response.url() === fixture.origin + "/api/history/imports" &&
      response.request().method() === "GET");
    await page.reload(navigation);
    const catalog = await catalogResponse;
    assert.equal(catalog.status(), 200, "Authenticated import catalog reload failed");
    const { jobs } = await catalog.json();
    const checkpoint = jobs.find(job => job.name === file.name);
    assert.ok(checkpoint, "The reload response must contain the exact owned import job");
    assert.deepEqual([checkpoint.phase, checkpoint.importedCount, checkpoint.selectedCount], ["importing", 1, 2]);
    await enter().click();
    await dialog.getByRole("region", { name: "待处理的导入作业" }).getByRole("button", { name: `打开 ${file.name} 作业`, exact: true }).click();
    await dialog.getByRole("status").filter({ hasText: "1 / 2 个会话" }).waitFor();
    await dialog.getByRole("button", { name: "继续处理", exact: true }).click();
    await dialog.getByRole("heading", { name: "导入结果", exact: true }).waitFor();
    await stat("成功", 2);
    await stat("降级导入", 1);
    await stat("已恢复原件", 0);
    await stat("未恢复原件", 1);
    assert.equal(await dialog.getByRole("button", { name: `查看 ${omittedTitle}`, exact: true }).count(), 0);
    assert.equal(generationCalls, 0);
    mark("real preview and selection, no generation, process interruption with a persisted 1/2 checkpoint and resume after refresh");

    await page.setViewportSize({ width: 1280, height: 844 });
    await dialog.getByRole("button", { name: `查看 ${title}`, exact: true }).click();
    await page.getByText(primaryAnswer, { exact: true }).waitFor();
    await page.getByText("原件未包含在导出中", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: "下载原件 缺失.txt", exact: true }).count(), 0);
    await page.getByText("思考内容", { exact: true }).click();
    await page.getByText("历史思考内容", { exact: true }).waitFor();
    await page.getByRole("button", { name: "展开侧边栏" }).click();
    const aside = page.getByRole("complementary", { name: "对话侧边栏" });
    await aside.getByRole("button", { name: otherTitle, exact: true }).waitFor();
    assert.equal(await aside.getByRole("button", { name: omittedTitle, exact: true }).count(), 0);
    const branches = page.getByLabel("对话分支", { exact: true });
    const options = await branches.locator("option").evaluateAll(nodes => nodes.map(node => node.value));
    assert.equal(options.length, 2);
    const current = await branches.inputValue();
    await branches.selectOption(options.find(value => value !== current));
    await page.getByText(alternateAnswer, { exact: true }).waitFor();
    assert.equal(await page.getByText(primaryAnswer, { exact: true }).count(), 0);
    await screen("desktop-1280-native-branch");
    if (!hosted) {
      await page.getByRole("textbox", { name: "消息", exact: true }).fill(laterPrompt);
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      await page.getByText(historyProof, { exact: true }).waitFor();
      assert.equal(generationCalls, 1);
      mark("native continuation on selected imported branch passed the isolated supplier's role/context assertion");
    }
    mark("native history jump, sidebar consistency, both original branches, folded historical reasoning and truthful missing-file state");

    await management();
    await enter().click();
    await chooseFile({ name: "deepseek_data-invalid.json", mimeType: "application/json", buffer: Buffer.from("{") });
    await dialog.getByRole("alert").filter({ hasText: "文件损坏或不符合 DeepSeek 官方导出结构" }).waitFor();
    await dialog.getByRole("button", { name: "取消作业", exact: true }).click();
    await dialog.getByRole("button", { name: "确认取消", exact: true }).click();
    await dialog.getByRole("heading", { name: "已取消", exact: true }).waitFor();
    await dialog.getByRole("button", { name: "选择其他文件", exact: true }).click();
    await chooseFile(file);
    await dialog.getByRole("heading", { name: "确认导入", exact: true }).waitFor();
    await stat("可跳过", 2);
    await dialog.getByRole("button", { name: "取消作业", exact: true }).click();
    await dialog.getByRole("button", { name: "确认取消", exact: true }).click();
    await dialog.getByRole("heading", { name: "已取消", exact: true }).waitFor();
    mark("malformed input feedback, cancellation, replacement chooser and duplicate preview without writes");

    if (!hosted) {
      const peer = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
      await fixture.login(peer, "task17-browser-peer");
      await peer.goto(fixture.origin + "/settings/history", navigation);
      await peer.getByRole("button", { name: "从 DeepSeek 导入", exact: true }).click();
      await peer.getByRole("dialog").getByRole("button", { name: "选择文件", exact: true }).waitFor();
      assert.equal(await peer.getByText(file.name, { exact: true }).count(), 0);
      mark("peer account with a separate real session cannot see import filenames or jobs");
    }
  } finally {
    await browser.close();
  }
});
