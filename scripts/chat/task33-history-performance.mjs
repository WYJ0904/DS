import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { memoryBrowserApp, signInMemoryBrowser } from './memory-browser-fixture.mjs';

const output = process.env.DS_TASK33_BROWSER_EVIDENCE_DIR ?? '.wrangler/task33-readiness';
const label = process.env.DS_TASK33_LABEL ?? 'current';
const turns = Number(process.env.DS_TASK33_TURNS ?? 256);
const otherConversations = Number(process.env.DS_TASK33_OTHER_CONVERSATIONS ?? 144);
assert.ok(Number.isInteger(turns) && turns >= 16 && turns <= 1000);
assert.ok(Number.isInteger(otherConversations) && otherConversations >= 1 && otherConversations <= 1000);
const titles = ['合成满载验收主会话', '合成切换目标会话'];
const viewportCases = [
  { label: 'desktop-light', width: 1280, height: 960, mobile: false },
  { label: 'mobile-dark', width: 390, height: 844, mobile: true },
];

function countNodes(page) {
  return page.locator('[data-chat-message]').count();
}

async function seed(app, actor) {
  await app.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').bind(titles[0], actor.conversation).run();
  const positions = Array.from({ length: turns - 1 }, (_, i) => i + 2);
  for (let start = 0; start < positions.length; start += 20) {
    await app.db.batch(positions.slice(start, start + 20).flatMap(position => {
      const message = randomUUID();
      const reply = randomUUID();
      const answer = '这是合成的模型回复，用于检验长会话分页和浏览器交互。'.repeat(18) +
        '\n\n- 有序阅读\n- 切换会话\n\n> 回看内容' +
        '\n\n' + '合成数据用于性能比较，不含真实用户消息。'.repeat(10);
      return [
        app.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user',?)")
          .bind(message, actor.conversation, '合成用户消息 ' + position),
        app.db.prepare('INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,?)')
          .bind(actor.conversation, actor.conversation, message, position),
        app.db.prepare("INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,persona,thinking_json,state,answer) VALUES(?,?,?,?,?,'{\"name\":\"隔离模型\"}','general','{\"choice\":\"off\"}','done',?)")
          .bind(reply, actor.conversation, actor.conversation, message, reply, answer),
        app.db.prepare('INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position) VALUES(?,?,?,1)')
          .bind(actor.conversation, message, reply),
      ];
    }));
  }
  const ids = Array.from({ length: otherConversations }, () => randomUUID());
  for (let start = 0; start < ids.length; start += 24) {
    await app.db.batch(ids.slice(start, start + 24).flatMap((id, index) => {
      const title = start === 0 && index === 0 ? titles[1] : '合成短会话 ' + (start + index);
      return [
        app.db.prepare("INSERT INTO conversations(id,user_id,title,role_key,updated_at,pinned) VALUES(?,?,?,'general',strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'),?)")
          .bind(id, actor.userId, title, title === titles[1] ? 1 : 0),
        app.db.prepare('INSERT INTO chat_history_branches(id,conversation_id) VALUES(?,?)').bind(id, id),
        app.db.prepare('UPDATE conversations SET active_branch_id = ? WHERE id = ?').bind(id, id),
      ];
    }));
  }
  return ids[0];
}

async function frames(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function side(page, mobile) {
  const drawer = page.getByRole('complementary', { name: '对话侧边栏' });
  if (mobile && !(await drawer.isVisible())) await page.getByRole('button', { name: '打开侧边栏' }).click();
  return drawer;
}

async function cdpMetrics(cdp) {
  return Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
}

async function measureInput(page, cdp) {
  const textbox = page.getByRole('textbox', { name: '消息', exact: true });
  await textbox.fill('');
  await textbox.focus();
  await frames(page);
  await page.evaluate(() => { window.dsReadinessInput = []; });
  const before = await cdpMetrics(cdp);
  await textbox.pressSequentially('browserperformanceinputuserflow', { delay: 30 });
  await frames(page);
  const after = await cdpMetrics(cdp);
  const samples = await page.evaluate(() => window.dsReadinessInput);
  const sorted = samples.slice().sort((a, b) => a - b);
  return {
    keys: samples.length,
    p50FrameMs: sorted[Math.ceil(sorted.length * 0.50) - 1],
    p95FrameMs: sorted[Math.ceil(sorted.length * 0.95) - 1],
    maxFrameMs: sorted.at(-1),
    scriptMs: Math.round((after.ScriptDuration - before.ScriptDuration) * 1000),
    taskMs: Math.round((after.TaskDuration - before.TaskDuration) * 1000),
    heapUsedMiB: Number((after.JSHeapUsedSize / 1048576).toFixed(2)),
    nodes: after.Nodes,
  };
}

test('Task 33A browser readings with isolated compiled Pages and local synthetic D1', { timeout: 720_000 }, async t => {
  await mkdir(output, { recursive: true });
  const app = await memoryBrowserApp(t, { platformUsageOnly: true });
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const report = { browser: browser.version(), cpuThrottling: 4, fixture: 'compiled frontend and isolated synthetic D1', turns, otherConversations, devices: [] };
  for (const entry of viewportCases) {
    const actor = await signInMemoryBrowser(browser, app, entry.label, { width: entry.width, height: entry.height }, entry.mobile, 33);
    const otherId = await seed(app, actor);
    const page = await actor.context.newPage();
    page.setDefaultTimeout(17000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const archiveResponses = [];
    page.on('response', async response => {
      const url = new URL(response.url());
      if (url.pathname !== '/api/history' || url.searchParams.get('view') !== 'archived') return;
      const data = await response.json().catch(() => null);
      archiveResponses.push({ status: response.status(), ownerEntry: data?.items?.some(item => item.id === otherId) ?? null });
    });
    await page.addInitScript(() => {
      window.dsReadinessInput = [];
      addEventListener('input', event => {
        if (event.target instanceof HTMLTextAreaElement) {
          const stamp = event.timeStamp;
          requestAnimationFrame(() => window.dsReadinessInput.push(Math.round(performance.now() - stamp)));
        }
      }, true);
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.goto(app.origin + '/#chat=' + actor.conversation);
    await page.getByText('合成用户消息 ' + turns, { exact: true }).waitFor();
    const before = { turns: await countNodes(page), input: [] };
    for (let round = 0; round < 3; round++) before.input.push(await measureInput(page, cdp));
    assert.equal(before.turns, 16);

    const beforeLoad = await cdpMetrics(cdp);
    const loadStart = Date.now();
    for (let pageIndex = 1; pageIndex < Math.ceil(turns / 16); pageIndex++) {
      await page.getByRole('button', { name: '加载更早消息' }).click();
      await page.waitForFunction(count => document.querySelectorAll('[data-chat-message]').length === count, Math.min(turns, (pageIndex + 1) * 16));
    }
    await frames(page);
    const afterLoad = await cdpMetrics(cdp);
    const loaded = {
      heapUsedMiB: Number((afterLoad.JSHeapUsedSize / 1048576).toFixed(2)),
      domNodes: afterLoad.Nodes,
      turns: await countNodes(page),
      loadOlderPagesMs: Date.now() - loadStart,
      loadScriptMs: Math.round((afterLoad.ScriptDuration - beforeLoad.ScriptDuration) * 1000),
      loadMainThreadMs: Math.round((afterLoad.TaskDuration - beforeLoad.TaskDuration) * 1000),
      input: [],
    };
    assert.equal(loaded.turns, turns);
    for (let round = 0; round < 3; round++) loaded.input.push(await measureInput(page, cdp));
    const drawer = await side(page, entry.mobile);
    while (await drawer.getByRole('button', { name: '更多对话' }).count()) {
      const count = await drawer.locator('.history-row').count();
      await drawer.getByRole('button', { name: '更多对话' }).click();
      await page.waitForFunction(previous => document.querySelectorAll('.sider-list-wrap .history-row').length > previous, count);
    }
    loaded.sidebarRows = await drawer.locator('.history-row').count();
    assert.equal(loaded.sidebarRows, otherConversations + 1);
    assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [entry.width, entry.width]);
    await page.screenshot({ path: join(output, label + '-' + entry.label + '-loaded.png'), animations: 'disabled' });

    const startSettings = Date.now();
    await drawer.getByRole('link', { name: '设置', exact: true }).click();
    const setting = page.getByRole('dialog', { name: '设置', exact: true });
    await setting.waitFor();
    loaded.openSettingsMs = Date.now() - startSettings;
    await page.screenshot({ path: join(output, label + '-' + entry.label + '-settings.png'), animations: 'disabled' });
    await setting.getByRole('button', { name: '关闭', exact: true }).click();
    await side(page, entry.mobile);
    const startSwitch = Date.now();
    await drawer.getByRole('button', { name: titles[1], exact: true }).click();
    await page.waitForFunction(id => location.hash.includes(id) && document.querySelectorAll('[data-chat-message]').length === 0, otherId);
    await page.getByText('正在读取对话…', { exact: true }).waitFor({ state: 'hidden' });
    loaded.switchConversationMs = Date.now() - startSwitch;
    const reading = { ...entry, before, loaded, archiveRoundTrip: false };
    report.devices.push(reading);
    const reportPath = join(output, label + '-performance.json');
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
    await side(page, entry.mobile);
    await drawer.getByLabel(titles[1] + '的对话操作').click();
    await drawer.getByRole('button', { name: '归档', exact: true }).click();
    await drawer.getByText('归档成功。', { exact: true }).waitFor();
    await drawer.getByRole('button', { name: titles[1], exact: true }).waitFor({ state: 'hidden' });
    await drawer.getByRole('link', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '数据管理', exact: true }).click();
    await page.getByRole('link', { name: '聊天管理', exact: true }).click();
    const management = page.getByRole('region', { name: '归档与已删除' });
    try {
      await page.waitForURL(url => url.pathname === '/settings/history');
      await management.getByRole('button', { name: titles[1], exact: true }).waitFor();
    } catch (error) {
      const archive = await app.db.prepare('SELECT archived_at FROM conversations WHERE id=?').bind(otherId).first();
      console.log(JSON.stringify({ device: entry.label, path: new URL(page.url()).pathname, archived: Boolean(archive?.archived_at),
        archiveResponses, errors: errors.length, runtimeErrors: app.httpErrors.length }));
      await page.screenshot({ path: join(output, label + '-' + entry.label + '-archive-failure.png'), animations: 'disabled' });
      throw error;
    }
    await page.screenshot({ path: join(output, label + '-' + entry.label + '-archived.png'), animations: 'disabled' });
    await management.getByLabel(titles[1] + '的对话操作').click();
    await management.getByRole('button', { name: '取消归档', exact: true }).click();
    await management.getByText('取消归档成功。', { exact: true }).waitFor();
    await management.getByRole('button', { name: titles[1], exact: true }).waitFor({ state: 'hidden' });
    const row = await app.db.prepare('SELECT archived_at FROM conversations WHERE id = ?').bind(otherId).first();
    assert.equal(row?.archived_at, null);
    assert.deepEqual(errors, []);
    reading.archiveRoundTrip = true;
    await actor.context.close();
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  }
  assert.deepEqual(app.httpErrors, []);
  console.log(JSON.stringify(report));
});

test('Task 33A loads older reply attempts in order after changing conversations', { timeout: 120_000 }, async t => {
  const app = await memoryBrowserApp(t);
  const { chromium } = await import(pathToFileURL(process.env.DS_TASK11_PLAYWRIGHT).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DS_TASK11_CHROMIUM });
  t.after(() => browser.close());
  const actor = await signInMemoryBrowser(browser, app, 'attempts', { width: 1280, height: 960 }, false, 33);
  const second = randomUUID();
  const secondMessage = randomUUID();
  const create = await actor.context.request.post(app.origin + '/api/history', {
    headers: actor.headers, data: { id: second, roleKey: 'general' },
  });
  assert.equal(create.status(), 200, await create.text());
  await app.db.batch([
    app.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').bind('尝试分页甲', actor.conversation),
    app.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').bind('尝试分页乙', second),
    app.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user',?)")
      .bind(secondMessage, second, '尝试分页乙的原消息'),
    app.db.prepare('INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)')
      .bind(second, second, secondMessage),
  ]);
  for (const [conversation, message, title] of [[actor.conversation, actor.message, '甲'], [second, secondMessage, '乙']]) {
    await app.db.batch(Array.from({ length: 10 }, (_, index) => {
      const id = randomUUID();
      const position = index + 1;
      return [
        app.db.prepare("INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,persona,thinking_json,state,answer) VALUES(?,?,?,?,?,'{\"name\":\"隔离模型\"}','general','{\"choice\":\"off\"}','done',?)")
          .bind(id, conversation, conversation, message, id, title + ' 的回复 ' + position),
        app.db.prepare('INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position) VALUES(?,?,?,?)')
          .bind(conversation, message, id, position),
      ];
    }).flat());
  }
  const page = await actor.context.newPage();
  await page.goto(app.origin + '/#chat=' + actor.conversation);
  await page.getByText('甲 的回复 10', { exact: true }).waitFor();
  await page.getByRole('button', { name: '尝试分页乙', exact: true }).click();
  await page.getByText('乙 的回复 10', { exact: true }).waitFor();
  await page.getByText('此前的回复尝试', { exact: true }).click();
  await page.getByRole('button', { name: '加载更早的尝试', exact: true }).click();
  await page.getByText('乙 的回复 1', { exact: true }).waitFor();
  const earlier = page.locator('.chat-earlier-reply');
  assert.equal(await earlier.count(), 9);
  for (let i = 0; i < 9; i++) {
    assert.equal(await earlier.nth(i).getByText('乙 的回复 ' + (i + 1), { exact: true }).count(), 1);
  }
  assert.equal(await page.getByText('甲 的回复 1', { exact: true }).count(), 0);
  await actor.context.close();
  assert.deepEqual(app.httpErrors, []);
});
