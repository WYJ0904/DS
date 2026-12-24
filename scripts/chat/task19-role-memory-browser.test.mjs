import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { memoryBrowserApp, signInMemoryBrowser } from "./memory-browser-fixture.mjs";
import { exerciseRoleMemory } from "./task19-role-memory-browser-flow.mjs";
import "./task37-role-browser.test.mjs";

test("Task 19 desktop and mobile Chromium manage isolated role memories with real D1 and no model dispatch",
  { timeout: 180_000 }, async t => {
    const app = await memoryBrowserApp(t, { roleMemory: true });
    const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
    t.after(() => browser.close());
    for (const [label, viewport, mobile] of [["desktop", { width: 1280, height: 900 }, false],
      ["mobile", { width: 390, height: 844 }, true]]) {
      const actor = await signInMemoryBrowser(browser, app, label, viewport, mobile, 19);
      try {
        const page = await actor.context.newPage();
        const errors = [];
        const generationRequests = [];
        page.on("pageerror", error => errors.push(error));
        page.on("request", request => {
          if (request.method() === "POST" && new URL(request.url()).pathname === "/api/chat") generationRequests.push(request.url());
        });
        await exerciseRoleMemory(page, app, actor);
        assert.deepEqual(errors, []);
        assert.deepEqual(generationRequests, []);
      } finally {
        await actor.context.close();
      }
    }
    assert.deepEqual(app.httpErrors, []);
    assert.deepEqual(app.modelCalls, []);
  });
