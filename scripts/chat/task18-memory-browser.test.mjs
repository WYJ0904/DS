import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { exerciseCommands, exerciseManagement, noOverflow } from "./task18-memory-browser-flow.mjs";
import { memoryBrowserApp, signInMemoryBrowser } from "./memory-browser-fixture.mjs";


test("Task 18 desktop and mobile Chromium manage real isolated D1 memory and run composer commands without suppliers",
  { timeout: 120_000 }, async t => {
    const app = await memoryBrowserApp(t);
    const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
    t.after(() => browser.close());
    for (const [label, viewport, mobile] of [["desktop", { width: 1280, height: 900 }, false],
      ["mobile", { width: 390, height: 844 }, true]]) {
      const actor = await signInMemoryBrowser(browser, app, label, viewport, mobile);
      const page = await actor.context.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error));
      await exerciseManagement(page, app, actor, label);
      await exerciseCommands(page, app, actor);
      await page.goto(app.origin + "/privacy");
      const policy = page.getByRole("article", { name: "DS 隐私政策正文", exact: true });
      await policy.getByRole("heading", { name: "记忆与上下文", exact: true }).waitFor();
      const memoryDisclosure = policy.getByText(/^个性化设置可管理长期画像、角色记忆、会话记忆、历史召回/u);
      await memoryDisclosure.filter({ hasText: /撤回共享会取消相应授权/u }).waitFor();
      await memoryDisclosure.filter({ hasText: /删除记忆会清理在线记忆内容/u }).waitFor();
      await noOverflow(page);
      await page.goto(app.origin + "/privacy/2026-11-24");
      await page.getByRole("heading", { name: "隐私政策", exact: true, level: 1 }).waitFor();
      await policy.getByText(/发布版本为 2026-11-24。/u).waitFor();
      assert.equal(await policy.getByRole("heading", { name: "记忆与上下文", exact: true }).count(), 0);
      assert.deepEqual(errors, []);
      await actor.context.close();
    }
    assert.deepEqual(app.modelCalls, []);
    assert.deepEqual(app.httpErrors, []);
  });

test("Task 36 memory scope navigation, search feedback and editing work with isolated D1 in both themes",
  { timeout: 120_000 }, async t => {
    const app = await memoryBrowserApp(t, { roleMemory: true, intelligentMemory: true });
    const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
    t.after(() => browser.close());
    const evidenceDir = process.env.DS_TASK36_BROWSER_EVIDENCE_DIR;
    const baseline = process.env.DS_TASK36_UI_BASELINE === "1";
    if (evidenceDir) {
      assert.ok(isAbsolute(evidenceDir));
      await mkdir(evidenceDir, { recursive: true });
    }
    for (const [device, viewport, touch] of [["desktop", { width: 1280, height: 900 }, false],
      ["mobile", { width: 390, height: 844 }, true]]) {
      const actor = await signInMemoryBrowser(browser, app, device + "-scopes", viewport, touch, 36);
      try {
        const page = await actor.context.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(error.name));
        const profileText = "我喜欢大家叫我阿榆";
        const roleText = "我们约好星期三整理纸质笔记";
        const profile = await actor.context.request.post(app.origin + "/api/memory/chat", {
          headers: actor.headers, data: { text: "记住" + profileText + "。", scope: "profile",
            roleRef: "general", conversationId: actor.conversation, branchId: actor.conversation },
        });
        assert.equal((await profile.json()).status, "created");
        const role = await actor.context.request.post(app.origin + "/api/roles/general/memory", {
          headers: actor.headers, data: { content: roleText, category: "agreement" },
        });
        assert.equal(role.status(), 201, await role.text());
        const row = text => page.getByRole("article", { name: text, exact: true });
        for (const theme of ["light", "dark"]) {
          await page.emulateMedia({ colorScheme: theme });
          await page.goto(app.origin + "/memory");
          await row(profileText).waitFor();
          await page.locator('.workspace[data-theme="' + theme + '"]').waitFor();
          await row(profileText).getByRole("link", { name: "查看来源对话", exact: true }).waitFor();
          await page.getByRole("heading", { name: "智能记忆", exact: true }).waitFor();
          await noOverflow(page);
          const screenshot = async scope => {
            if (evidenceDir && (device === "desktop" ? theme === "light" : theme === "dark")) {
              await page.screenshot({ path: join(evidenceDir,
                [baseline ? "before" : "after", device, theme, scope].join("-") + ".png"), fullPage: true, animations: "disabled" });
            }
          };
          await screenshot("profile");
          if (baseline) await page.goto(app.origin + "/role-memory");
          else {
            await row(profileText).getByText(/^来源角色/u).waitFor();
            assert.equal(await row(roleText).count(), 0);
            const scope = page.getByRole("navigation", { name: "记忆范围" });
            const link = scope.getByRole("link", { name: "角色专属记忆", exact: true });
            if (touch) {
              assert.ok((await link.boundingBox()).height >= 44);
              await link.tap();
            } else {
              await link.focus();
              await page.keyboard.press("Enter");
            }
          }
          await row(roleText).waitFor();
          await noOverflow(page);
          await screenshot("role");
          if (!baseline) {
            assert.equal(await row(profileText).count(), 0);
            assert.equal(await page.getByRole("navigation", { name: "记忆范围" })
              .getByRole("link", { name: "角色专属记忆", exact: true }).getAttribute("aria-current"), "page");
          }
        }
        if (!baseline) {
          const search = page.getByRole("searchbox", { name: "搜索记忆", exact: true });
          await search.fill("没有这条记录");
          await page.getByRole("status").getByText("没有匹配的记忆。").waitFor();
          await page.getByRole("button", { name: "清除筛选", exact: true }).click();
          await row(roleText).waitFor();
          await row(roleText).getByRole("button", { name: "记忆操作" }).click();
          await row(roleText).getByRole("button", { name: "编辑", exact: true }).click();
          const editor = page.getByRole("form", { name: "编辑记忆", exact: true });
          const content = editor.getByRole("textbox", { name: "记忆内容", exact: true });
          const corrected = "我们约好星期五整理纸质笔记";
          await content.fill(corrected);
          const memoryEntry = "**/api/roles/general/memory/*";
          await page.route(memoryEntry, route => route.fulfill({ status: 503, json: { error: "MEMORY_UNAVAILABLE" } }));
          const save = editor.getByRole("button", { name: "保存记忆", exact: true });
          await save.click();
          await editor.getByRole("alert").getByText(/暂时无法管理/u).waitFor();
          assert.equal(await content.inputValue(), corrected);
          await page.unroute(memoryEntry);
          await save.click();
          await page.getByText("已更新记忆。", { exact: true }).waitFor();
          await row(corrected).waitFor();
          const saved = await actor.context.request.get(app.origin + "/api/roles/general/memory", { headers: actor.headers });
          assert.equal(saved.status(), 200);
          assert.deepEqual((await saved.json()).memories.map(memory => memory.content), [corrected]);

          const profileList = "**/api/memory";
          await page.route(profileList, route => route.fulfill({ status: 503, json: { error: "MEMORY_UNAVAILABLE" } }));
          await page.goto(app.origin + "/memory");
          await page.getByRole("alert").getByText(/暂时无法管理/u).waitFor();
          assert.equal(await page.locator(".memory-settings").getAttribute("aria-busy"), "false");
          await page.unroute(profileList);
          await page.getByRole("button", { name: "重新读取记忆", exact: true }).click();
          await row(profileText).waitFor();
        }
        assert.deepEqual(errors, []);
      } finally {
        await actor.context.close();
      }
    }
    assert.deepEqual(app.modelCalls, []);
    assert.deepEqual(app.httpErrors, []);
  });
