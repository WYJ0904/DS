import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { memoryBrowserApp, signInMemoryBrowser } from "./memory-browser-fixture.mjs";

const retrieval = "/api/history/retrieval";
const settled = "2025-06-09T08:00:00.000Z";
const oldAnswer = "会議記録：Azure PostgreSQL 项目已归档，資料は夕凪計画に保存した。";
const activeAnswer = "会議記録：Azure PostgreSQL 在青岚项目的交付文件。";
const noMatch = "没有找到相关记录。";

async function addEvidence(app, actor) {
  const branch = randomUUID();
  const message = randomUUID();
  const attempt = randomUUID();
  const archived = randomUUID();
  const archivedMessage = randomUUID();
  const reference = { sourceId: archivedMessage,
    source: { kind: "message", conversationId: archived, branchId: archived, messageId: archivedMessage,
      attemptId: null, historyRevision: 1, timestamp: settled, origin: "ds", status: "archived" } };
  await app.db.batch([
    app.db.prepare("INSERT INTO chat_history_branches(id,conversation_id,parent_branch_id,fork_message_id) VALUES(?,?,?,?)")
      .bind(branch, actor.conversation, actor.conversation, actor.message),
    app.db.prepare("UPDATE conversations SET title='青岚项目交付',active_branch_id=?,revision=revision+1 WHERE id=?")
      .bind(branch, actor.conversation),
    app.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content,created_at) VALUES(?,?,'user',?,?)")
      .bind(message, actor.conversation, "之前确认的交付内容是什么？", settled),
    app.db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)")
      .bind(branch, actor.conversation, message),
    app.db.prepare(`INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,
      persona,thinking_json,state,answer,created_at,updated_at)
      VALUES(?,?,?,?,?,'{"name":"隔离供应商"}','general','{"choice":"off"}','done',?,?,?)`)
      .bind(attempt, actor.conversation, branch, message, attempt, activeAnswer, settled, settled),
    app.db.prepare("INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position) VALUES(?,?,?,1)")
      .bind(branch, message, attempt),
    app.db.prepare(`INSERT INTO conversations(id,user_id,role_key,role_ref,title,created_at,updated_at,archived_at)
      VALUES(?,?,'writing','writing','夕凪計画',?,?,?)`).bind(archived, actor.userId, settled, settled, settled),
    app.db.prepare("INSERT INTO chat_history_branches(id,conversation_id,created_at) VALUES(?,?,?)").bind(archived, archived, settled),
    app.db.prepare("UPDATE conversations SET active_branch_id=? WHERE id=?").bind(archived, archived),
    app.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content,created_at) VALUES(?,?,'user',?,?)")
      .bind(archivedMessage, archived, oldAnswer, settled),
    app.db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)")
      .bind(archived, archived, archivedMessage),
    app.db.prepare(`INSERT INTO ds_history_retrieval_runs(attempt_id,user_id,mode,outcome,context_bytes)
      VALUES(?,?,'role','matched',320)`).bind(attempt, actor.userId),
    app.db.prepare(`INSERT INTO ds_history_retrieval_references(attempt_id,number,source_conversation_id,source_json,reason,bytes)
      VALUES(?,1,?,?,'phrase',190)`).bind(attempt, archived, JSON.stringify(reference)),
  ]);
  return { branch, message, attempt, archived, archivedMessage };
}

test("Task 21 desktop and mobile search real D1 and open precise sources with independent recall opt-in",
  { timeout: 180_000 }, async t => {
    const app = await memoryBrowserApp(t, { historyRetrieval: true });
    const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
    const browser = await chromium.launch({ executablePath: process.env.DS_TASK11_CHROMIUM, headless: true });
    t.after(() => browser.close());
    const artifacts = process.env.DS_TASK21_BROWSER_EVIDENCE_DIR;
    if (artifacts) {
      assert.ok(isAbsolute(artifacts));
      await mkdir(artifacts, { recursive: true });
    }

    for (const [label, width, isMobile] of [["desktop", 1280, false], ["mobile", 390, true]]) {
      const actor = await signInMemoryBrowser(browser, app, label, { width, height: 900 }, isMobile, 21);
      try {
        const records = await addEvidence(app, actor);
        const page = await actor.context.newPage();
        page.setDefaultTimeout(10_000);
        const errors = [];
        const generation = [];
        page.on("pageerror", failure => errors.push(failure.message));
        page.on("request", request => {
          if (new URL(request.url()).pathname === "/api/chat") generation.push(request.url());
        });
        await page.goto(app.origin + "/");
        await page.getByRole("button", { name: isMobile ? "打开侧边栏" : "展开侧边栏，查看历史", exact: true }).click();
        const sidebar = page.getByRole("region", { name: "对话历史", exact: true });
        await sidebar.getByRole("button", { name: "青岚项目交付", exact: true }).waitFor();
        await sidebar.getByRole("searchbox", { name: "搜索会话与消息", exact: true }).fill("PostgreSQL");
        const sourceResults = sidebar.getByRole("list", { name: "历史结果", exact: true });
        const scope = sidebar.getByLabel("搜索范围", { exact: true });
        const roles = sidebar.getByLabel("搜索角色", { exact: true });
        const active = sourceResults.getByRole("button", { name: /青岚项目交付.*PostgreSQL.*助手回复/u });
        const archive = sourceResults.getByRole("button", { name: /夕凪計画.*PostgreSQL.*已归档/u });
        const incomplete = sidebar.getByText("历史仍在建立索引，部分结果可能暂未显示。", { exact: true });
        const indexMore = sidebar.getByRole("button", { name: "继续建立索引", exact: true });
        await incomplete.waitFor();
        const advance = page.waitForResponse(response => new URL(response.url()).pathname === retrieval + "/index"
          && response.request().method() === "POST");
        await indexMore.click();
        assert.equal((await advance).status(), 200);
        await incomplete.waitFor({ state: "hidden" });
        await active.waitFor();
        assert.equal(await archive.count(), 0);
        assert.equal(await active.locator("time").getAttribute("datetime"), settled);
        assert.ok(await sidebar.evaluate(element => element.scrollWidth <= element.clientWidth));
        await scope.selectOption("archived");
        await archive.waitFor();
        assert.equal(await active.count(), 0);
        await scope.selectOption("all");
        await active.waitFor();
        await archive.waitFor();
        await roles.selectOption("writing");
        await archive.waitFor();
        assert.equal(await active.count(), 0);
        if (artifacts) await page.screenshot({ path: join(artifacts, label + "-history-search.png") });
        await roles.selectOption("general");
        await active.waitFor();
        assert.equal(await archive.count(), 0);
        await sidebar.getByRole("searchbox").fill("tenebrous-unknown771");
        await sidebar.getByText(noMatch, { exact: true }).waitFor();
        await sidebar.getByRole("searchbox").fill("PostgreSQL");
        await active.click();
        const anchored = page.locator("[data-chat-attempt='" + records.attempt + "'][data-highlighted]");
        await anchored.getByText(activeAnswer, { exact: true }).waitFor();
        assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("branch"), records.branch);
        assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("message"), records.message);
        await page.reload();
        await anchored.waitFor();
        const citation = anchored.getByRole("link", { name: "[H1] 原始消息 · 夕凪計画", exact: true });
        await citation.click();
        const original = page.locator("[data-chat-message='" + records.archivedMessage + "'][data-highlighted]");
        await original.getByText(oldAnswer, { exact: true }).waitFor();
        assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("chat"), records.archived);

        await page.goto(app.origin + "/settings/history");
        const configuration = page.getByRole("region", { name: "历史自动召回", exact: true });
        const recallScope = configuration.getByLabel("自动召回范围", { exact: true });
        const recallRole = configuration.getByLabel("角色", { exact: true });
        const save = configuration.getByRole("button", { name: "保存设置", exact: true });
        await recallScope.waitFor();
        assert.equal(await recallScope.inputValue(), "off");
        await recallScope.selectOption("role");
        await save.click();
        await configuration.getByText("历史召回设置已保存。", { exact: true }).waitFor();
        await recallRole.selectOption("writing");
        await recallScope.and(page.locator("select:enabled")).waitFor();
        assert.equal(await recallScope.inputValue(), "off");
        await recallRole.selectOption("general");
        await recallScope.locator('option[value="role"]:checked').waitFor({ state: "attached" });
        if (artifacts) await configuration.screenshot({ path: join(artifacts, label + "-history-settings.png") });
        await recallScope.selectOption("off");
        await save.click();
        await configuration.getByText("历史召回设置已保存。", { exact: true }).waitFor();
        await page.reload();
        await recallScope.waitFor();
        assert.equal(await recallScope.inputValue(), "off");

        const index = configuration.getByRole("region", { name: "历史索引", exact: true });
        const indexedRows = (owner = true) => app.db.prepare(
          `SELECT count(*) AS n FROM ds_history_index_documents WHERE user_id${owner ? "=" : "<>"}?`,
        ).bind(actor.userId).first("n");
        const search = () => actor.context.request.get(app.origin + retrieval + "?q=PostgreSQL&scope=all", { headers: actor.headers });
        const others = await indexedRows(false);
        assert.ok(await indexedRows() > 0);
        await index.getByRole("button", { name: "清除历史索引", exact: true }).click();
        await index.getByRole("status").filter({ hasText: "历史索引已清除。" }).waitFor();
        assert.equal(await indexedRows(), 0);
        assert.equal(await indexedRows(false), others);
        assert.equal(await app.db.prepare("SELECT content FROM chat_messages WHERE id=?").bind(records.archivedMessage).first("content"), oldAnswer);
        assert.deepEqual((await (await search()).json()).items, []);
        assert.equal(await indexedRows(), 0);
        await index.getByRole("button", { name: "重建历史索引", exact: true }).click();
        await index.getByRole("status").filter({ hasText: "历史索引已重建。" }).waitFor();
        assert.ok((await (await search()).json()).items.some(item => item.source.messageId === records.archivedMessage));
        assert.equal(await indexedRows(false), others);
        assert.equal(await recallScope.inputValue(), "off");
        if (artifacts) await index.screenshot({ path: join(artifacts, label + "-history-index-actions.png") });
        assert.deepEqual(generation, []);
        assert.deepEqual(errors, []);
      } finally {
        await actor.context.close();
      }
    }
    assert.deepEqual(app.modelCalls, []);
    assert.deepEqual(app.httpErrors, []);
  });
