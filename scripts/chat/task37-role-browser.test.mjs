import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { randomToken } from "../auth/harness.mjs";
import { memoryBrowserApp, signInMemoryBrowser } from "./memory-browser-fixture.mjs";
import { noOverflow } from "./task18-memory-browser-flow.mjs";

const draft = {
  name: "书友", description: "喜欢听你闲聊的老朋友", personality: "温和，有幽默感",
  background: "", languageStyle: "口语化，简洁", behavior: "先听我说，需要时才给建议", greeting: "最近过得怎么样？",
};
const fixtureRole = { ...draft, name: "小满", description: "一个会认真听你说话的老朋友。", languageStyle: "自然，像平时聊天" };
const title = "我们以前的聊天";
const sourceText = "平时叫我南枝，说话自然一点，少给建议。";
const stamp = "2026-10-03T12:00:00.000Z";
const button = (owner, name) => owner.getByRole("button", { name, exact: typeof name === "string" });
const roleMenu = page => button(page, /^角色，/u);
const manager = page => page.locator("dialog.role-dialog[open]");
const closeManager = page => button(manager(page), "关闭角色管理").click();
const description = "像认识很久的朋友一样聊天，温柔一点，平时也能聊聊文学。";

function exportFile() {
  const message = (id, parent_id, role, type, content) => ({ id, parent_id, role, inserted_at: stamp,
    status: "FINISHED", thinking_enabled: false, search_enabled: false, accumulated_token_usage: 0,
    fragments: [{ type, content }] });
  const session = { id: randomUUID(), title, inserted_at: stamp, updated_at: stamp, pinned: false, current_message_id: 2,
    messages: [message(1, null, "USER", "REQUEST", sourceText), message(2, 1, "ASSISTANT", "RESPONSE", "好啊，南枝。")] };
  return { name: "deepseek-session.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(session)) };
}

async function checkLayout(page, surface) {
  await noOverflow(page);
  const geometry = await surface.evaluate(node => {
    const { top, right, bottom, left } = node.getBoundingClientRect();
    return { inside: top >= 0 && left >= 0 && right <= window.innerWidth + 1 && bottom <= window.innerHeight + 1,
      overflow: node.scrollWidth - node.clientWidth };
  });
  assert.deepEqual(geometry, { inside: true, overflow: 0 });
}

async function snapshot(page, label, view) {
  const directory = process.env.DS_TASK37_BROWSER_EVIDENCE_DIR;
  if (!directory) return;
  assert.ok(isAbsolute(directory));
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `after-${label}-${view}.png`), animations: "disabled" });
}

test("Task 37 isolated Chromium creates, edits and inherits roles from already imported DeepSeek chats",
  { timeout: 180_000 }, async t => {
    const master = randomToken();
    const modelId = randomUUID();
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(master, "base64url"), nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(["ds-provider-credential-v1", "deepseek", 1])));
    const credential = "task37-browser-fixture";
    const encrypted = Buffer.concat([cipher.update(credential), cipher.final(), cipher.getAuthTag()]);
    let pendingAnalysis;
    const app = await memoryBrowserApp(t, { roleMemory: true, historyRetrieval: true, intelligentMemory: true,
      extraBindings: { DS_HISTORY_IMPORT_ENABLED: "true", DS_HISTORY_IMPORT_KEY: randomToken(), DS_CHAT_FREE_ENABLED: "true",
        DS_CHAT_FREE_TIME_ZONE: "Asia/Hong_Kong", DS_CHAT_FREE_MODEL_ID: modelId,
        DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: master } }) },
      providerResponse: async request => {
        assert.equal(request.url, "https://api.deepseek.com/chat/completions");
        assert.equal(request.headers.get("Authorization"), "Bearer " + credential);
        const body = await request.json();
        assert.equal(body.model, "deepseek-flash");
        assert.equal(body.stream, false);
        const input = JSON.parse(body.messages[1].content);
        let output = draft;
        if (Array.isArray(input)) {
          const evidence = input.find(item => item.speaker === "user" && item.text.includes(sourceText));
          assert.ok(evidence, "History inheritance should pass the selected imported excerpt");
          output = { suggestions: [
            { kind: "roleField", field: "languageStyle", source: evidence.id, evidence: sourceText,
              content: "语气自然，少列建议", nature: "preference" },
            { kind: "roleMemory", source: evidence.id, evidence: sourceText, content: "称呼用户南枝", nature: "preference" },
            { kind: "profileMemory", source: evidence.id, evidence: sourceText, content: "喜欢简短建议", nature: "preference" },
          ] };
          if (pendingAnalysis) {
            const { dispatched, release } = pendingAnalysis;
            pendingAnalysis = undefined;
            dispatched.resolve();
            await release.promise;
          }
        } else if (input.description.includes("合成失败")) output = {};
        else assert.equal(input.description, description);
        return Response.json({ id: "task37-browser-result-" + app.modelCalls.length, model: "deepseek-flash",
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify(output) } }],
          usage: { prompt_tokens: 60, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 60, completion_tokens: 30, total_tokens: 90 } });
      },
    });
    await app.db.batch([
      app.db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,
        credential_revision,revision,operation_id,discovered_at) VALUES('deepseek','Task 37 fixture','enabled',?,?,1,1,1,?,unixepoch())`)
        .bind(encrypted.toString("base64url"), nonce.toString("base64url"), randomUUID()),
      app.db.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,
        input_token_limit,output_token_limit,context_window,chat_compatibility)
        VALUES(?,'deepseek','deepseek-flash','Flash','all',0,?,?,22000,4096,26000,'text_chat')`)
        .bind(modelId, randomToken(), randomUUID()),
    ]);
    const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
    t.after(() => browser.close());
    for (const [mobile, colorScheme] of [[false, "light"], [true, "dark"], [false, "dark"], [true, "light"]]) {
      const viewport = mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 };
      const label = (mobile ? "mobile" : "desktop") + "-" + colorScheme;
      const actor = await signInMemoryBrowser(browser, app, label, viewport, mobile, 37);
      const page = await actor.context.newPage();
      const pageErrors = [];
      const nativeDialogs = [];
      page.on("pageerror", error => pageErrors.push(error));
      page.on("dialog", dialog => { nativeDialogs.push(dialog.type()); void dialog.dismiss(); });
      await page.emulateMedia({ colorScheme });
      async function api(path, method = "GET", data, expected = 200) {
        const response = await actor.context.request.fetch(app.origin + path, { method, data, headers: actor.headers });
        const text = await response.text();
        assert.equal(response.status(), expected, text);
        return JSON.parse(text);
      }
      const seed = await api("/api/roles", "POST", { ...fixtureRole, requestId: randomUUID() }, 201);
      const roleId = seed.role.id;
      const rolePath = "/api/roles/" + roleId;
      const currentRequests = () => app.modelCalls.length;
      try {
        const initialCalls = currentRequests();
        await page.goto(app.origin);
        await roleMenu(page).waitFor();
        if (mobile) await roleMenu(page).tap();
        else await roleMenu(page).press("ArrowDown");
        const custom = page.getByRole("group", { name: "我的角色" });
        await button(custom, "小满").waitFor();
        assert.equal(await custom.evaluate(node => node.nextElementSibling?.getAttribute("aria-label")), "内置角色");
        assert.equal(await page.locator("html").getAttribute("data-theme"), colorScheme);
        await checkLayout(page, page.locator(".persona-options:popover-open"));
        await snapshot(page, label, "menu");
        if (!mobile) {
          assert.equal(await button(page, "新建角色").evaluate(node => node === document.activeElement), true);
          await page.keyboard.press("Enter");
        } else await button(page, "新建角色").tap();
        await manager(page).getByRole("heading", { name: "新建角色", exact: true }).waitFor();
        const intent = manager(page).getByRole("textbox", { name: "你想和怎样的角色聊天？" });
        await intent.waitFor();
        assert.equal(await manager(page).getByRole("textbox", { name: "角色名称" }).count(), 0);
        assert.equal(await button(manager(page), "生成角色草稿").isDisabled(), true);
        await checkLayout(page, manager(page));
        await snapshot(page, label, "create");
        assert.equal(currentRequests(), initialCalls);

        if ((mobile && colorScheme === "light") || (!mobile && colorScheme === "dark")) {
          await closeManager(page);
          assert.deepEqual(pageErrors, []);
          assert.deepEqual(nativeDialogs, []);
          continue;
        }

        await intent.fill(description);
        await button(manager(page), "生成角色草稿").click();
        await manager(page).getByRole("heading", { name: "角色草稿", exact: true }).waitFor({ timeout: 70_000 });
        assert.equal(await intent.inputValue(), description);
        assert.equal((await api("/api/roles")).roles.length, 1);
        assert.equal(currentRequests(), initialCalls + 1);
        assert.equal(await manager(page).getByRole("textbox", { name: "角色名称" }).inputValue(), draft.name);
        await snapshot(page, label, "draft");
        await button(manager(page), "重新生成").click();
        await page.waitForFunction(() => !document.querySelector(".role-dialog[aria-busy]"));
        assert.equal(currentRequests(), initialCalls + 2);
        await manager(page).getByRole("textbox", { name: "角色名称" }).fill("常见面的小书友");
        await manager(page).getByText("高级设定", { exact: true }).click();
        await manager(page).getByRole("textbox", { name: "语言风格" }).fill("自然、轻松");
        await button(manager(page), "保存角色").click();
        await manager(page).getByRole("heading", { name: "常见面的小书友", exact: true }).waitFor();
        const generated = (await api("/api/roles")).roles.find(role => role.name === "常见面的小书友");
        assert.ok(generated);

        const downloadPromise = page.waitForEvent("download");
        await button(manager(page), "导出角色 JSON").click();
        const download = await downloadPromise;
        assert.equal(download.suggestedFilename(), "ds-role.json");
        const exported = JSON.parse(await readFile(await download.path(), "utf8"));
        assert.deepEqual(exported, { ...draft, name: generated.name, languageStyle: "自然、轻松" });
        await button(manager(page), "返回").click();
        await button(manager(page), "导入角色").click();
        const portable = { ...exported, name: "旧格式导入的小书友" };
        await manager(page).getByRole("textbox", { name: "角色 JSON" }).fill(JSON.stringify(portable));
        await button(manager(page), "预览导入").click();
        await manager(page).getByRole("heading", { name: "导入预览" }).waitFor();
        await button(manager(page), "确认导入").click();
        await manager(page).getByRole("heading", { name: portable.name, exact: true }).waitFor();

        await closeManager(page);
        await roleMenu(page).click();
        await button(page, "新建角色").click();
        const fallback = "合成失败，请保留这句聊天偏好。";
        await intent.fill(fallback);
        await button(manager(page), "生成角色草稿").click();
        await manager(page).getByRole("alert").waitFor();
        assert.equal(await intent.inputValue(), fallback);
        await button(manager(page), "手工创建").click();
        await manager(page).getByRole("heading", { name: "手工填写角色设定" }).waitFor();
        assert.equal(await manager(page).getByRole("textbox", { name: "行为指导" }).inputValue(), fallback);
        await manager(page).getByRole("textbox", { name: "角色名称" }).fill("手工创建的朋友");
        await button(manager(page), "保存角色").click();
        await manager(page).getByRole("heading", { name: "手工创建的朋友", exact: true }).waitFor();
        assert.equal(currentRequests(), initialCalls + 3);

        await page.goto(app.origin + "/settings/history");
        await button(page, "从 DeepSeek 导入").click();
        const importDialog = page.locator(".history-import-dialog[open]");
        await button(importDialog, "选择文件").and(importDialog.locator("button:enabled")).waitFor();
        await importDialog.locator('input[type="file"]').setInputFiles(exportFile());
        await button(importDialog, "上传并预览").click();
        await button(importDialog, "确认导入 1 个会话").click();
        await importDialog.getByRole("heading", { name: "导入结果", exact: true }).waitFor();
        const imported = await app.db.prepare("SELECT conversation_id FROM ds_deepseek_source_sessions WHERE user_id=?")
          .bind(actor.userId).first("conversation_id");
        assert.ok(imported);
        assert.equal(currentRequests(), initialCalls + 3);
        await button(importDialog, "从历史继承").click();
        const selected = manager(page).getByRole("checkbox", { name: /^我们以前的聊天/u });
        await selected.waitFor();
        const consent = manager(page).getByRole("checkbox", { name: /^我同意发送/u });
        await selected.check();
        assert.equal(await button(manager(page), "生成继承建议").isDisabled(), true);
        await manager(page).getByLabel("继承到").selectOption(roleId);
        assert.equal(await consent.isChecked(), false);
        await snapshot(page, label, "inherit-scope");
        await consent.check();
        await button(manager(page), "生成继承建议").click();
        await manager(page).getByRole("heading", { name: "确认继承建议", exact: true }).waitFor({ timeout: 70_000 });
        assert.equal(currentRequests(), initialCalls + 4);
        assert.equal((await api(rolePath)).role.version, 1);
        assert.equal(await button(manager(page), "确认保存所选建议").isDisabled(), true);
        await checkLayout(page, manager(page));
        assert.equal(await button(manager(page), "确认保存所选建议").evaluate(node => {
          const { top, bottom } = node.getBoundingClientRect();
          const dialog = node.closest("dialog").getBoundingClientRect();
          return top >= dialog.top && bottom <= dialog.bottom;
        }), true, "The review save control should remain fully visible");
        await snapshot(page, label, "inherit-review");
        const style = manager(page).getByRole("group", { name: "角色设定", exact: true });
        await style.getByText(/查看来源/u).click();
        await style.getByText(sourceText, { exact: true }).waitFor();
        assert.match(await style.getByRole("link", { name: /打开原始对话/u }).getAttribute("href"), new RegExp(imported, "u"));
        await style.getByRole("checkbox", { name: /保留语言风格/u }).check();
        await style.getByRole("textbox", { name: "编辑语言风格" }).fill("随意一点，少列建议");
        const roleMemory = manager(page).getByRole("group", { name: "角色专属记忆", exact: true });
        await roleMemory.getByRole("checkbox", { name: /称呼用户南枝/u }).check();
        await button(manager(page), "确认保存所选建议").click();
        await manager(page).getByRole("heading", { name: "已保存", exact: true }).waitFor();
        assert.match((await api(rolePath)).role.languageStyle, /随意一点，少列建议/u);
        await button(manager(page), "返回选择").click();
        assert.equal(await manager(page).getByLabel("继承到").inputValue(), roleId);
        await consent.check();
        const replay = page.waitForResponse(response => new URL(response.url()).pathname === "/api/role-inheritance"
          && response.request().method() === "POST");
        await button(manager(page), "生成继承建议").click();
        const replayResponse = await replay;
        const duplicate = await replayResponse.json();
        assert.equal(replayResponse.status(), 200, JSON.stringify(duplicate));
        assert.equal(duplicate.run.status, "confirmed", JSON.stringify({ error: duplicate.run.error, roleId: duplicate.run.roleId }));
        await manager(page).getByRole("heading", { name: "已保存", exact: true }).waitFor();
        assert.equal(currentRequests(), initialCalls + 4);
        await button(manager(page), "用此角色开始聊天").click();
        await page.waitForURL(app.origin + "/");
        await button(page, "角色，小满").waitFor();

        await page.goto(app.origin + "/#chat=" + imported);
        await page.getByText(sourceText, { exact: true }).waitFor();
        await roleMenu(page).click();
        await page.getByText("选择其他角色会开启新对话，当前对话保留原角色。", { exact: true }).waitFor();
        await button(page.getByRole("group", { name: "我的角色" }), "小满").click();
        assert.equal(new URL(page.url()).hash, "");
        assert.equal((await api("/api/history/" + imported)).conversation.roleRef, "general");

        await button(page, "角色，小满").click();
        await button(page, "编辑当前角色").click();
        await manager(page).getByRole("textbox", { name: "人格设定" }).fill("认真倾听");
        await button(manager(page), "保存角色").click();
        await manager(page).getByRole("heading", { name: "小满", exact: true }).waitFor();
        await button(manager(page), "设定版本").click();
        await button(manager(page), /^第 1 版/u).click();
        await manager(page).getByText(fixtureRole.languageStyle, { exact: true }).waitFor();
        await closeManager(page);

        await button(page, "角色，小满").click();
        await button(page, "角色专属记忆").click();
        await manager(page).getByRole("heading", { name: "角色专属记忆", exact: true, level: 2 }).waitFor();
        await manager(page).getByText("称呼用户南枝", { exact: true }).waitFor();
        await closeManager(page);

        if (!mobile) {
          await button(page, "角色，小满").click();
          await button(page, "从历史继承").click();
          await manager(page).getByText("以往的继承记录", { exact: true }).click();
          await button(manager(page), /^我们以前的聊天.*已保存/u).click();
          await button(manager(page), "撤销本次继承").click();
          await button(manager(page), "确认撤销").click();
          await manager(page).getByRole("heading", { name: "已撤销", exact: true }).waitFor();
          assert.equal((await api(rolePath)).role.personality, "认真倾听");
          assert.equal((await api("/api/history/" + imported)).conversation.id, imported);
          assert.equal(await app.db.prepare("SELECT count(*) AS count FROM ds_role_memories WHERE user_id=? AND deleted_at IS NULL")
            .bind(actor.userId).first("count"), 0);
          await button(manager(page), "返回选择").click();
          await selected.check();
          await manager(page).getByLabel("继承到").selectOption("");
          await consent.check();
          const pending = { dispatched: Promise.withResolvers(), release: Promise.withResolvers() };
          pendingAnalysis = pending;
          try {
            await button(manager(page), "生成继承建议").click();
            await Promise.race([pending.dispatched.promise, manager(page).getByRole("alert").waitFor().then(async () => {
              assert.fail(await manager(page).getByRole("alert").first().innerText());
            })]);
            await button(manager(page), "取消分析").click();
            await manager(page).getByRole("heading", { name: "已取消", exact: true }).waitFor();
          } finally {
            pending.release.resolve();
          }
          assert.equal(currentRequests(), initialCalls + 5);
          assert.equal((await api("/api/roles")).roles.length, 4);
          await closeManager(page);
        }
        assert.deepEqual(pageErrors, []);
        assert.deepEqual(nativeDialogs, []);
      } finally {
        await actor.context.close();
      }
    }
    assert.deepEqual(app.httpErrors, []);
  });
