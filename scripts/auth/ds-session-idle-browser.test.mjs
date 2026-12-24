import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";
import { buildWorker, now, sessionCookie, sha256, startPages } from "./harness.mjs";
import { fixturePassword, startProvider } from "./native-provider.mjs";

const idleSeconds = 43_200;
const sessionPath = "/api/auth/session";
const activityPath = "/api/auth/session/activity";
const isResponse = (path) => (response) => new URL(response.url()).pathname === path;
const accountStatus = (page, label) => page.locator(".account-panel").getByText(label, { exact: true });

async function readSessionAfter(page, origin, phase, trigger, path = sessionPath) {
  const marker = "x-ds-session-test-receipt";
  const captured = Promise.withResolvers();
  await page.route(origin + path, async route => {
    // Capture the real Pages body while it is still available and tag only
    // this response so a concurrent status check cannot satisfy the waiter.
    try {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, headers: { ...response.headers(), [marker]: phase } });
      captured.resolve({ body, headers: response.headersArray() });
    } catch (error) {
      captured.reject(new Error(`Could not capture the ${phase} session response`, { cause: error }));
      await route.abort().catch(() => undefined);
    }
  }, { times: 1 });
  const [response, { body, headers }] = await Promise.all([
    page.waitForResponse(reply => isResponse(path)(reply) && reply.headers()[marker] === phase),
    captured.promise,
    trigger(),
  ]);
  assert.equal(response.status(), 200, `${phase} session check HTTP status`);
  assert.equal(body?.status, "authenticated", `${phase} session check account status`);
  return { response, body, headers };
}

async function signIn(page, username) {
  const form = page.locator("form.account-form:has(input[name=secret])").first();
  await form.locator("input[name=username]").fill(username);
  await form.locator("input[name=secret]").fill(fixturePassword);
  const login = page.waitForResponse(isResponse("/api/auth/login"));
  await form.getByRole("button", { name: "登录", exact: true }).click();
  const response = await login;
  assert.equal(response.status(), 200);
  await form.waitFor({ state: "detached" });
  await accountStatus(page, "已通过 Aeris 登录").waitFor();
}

async function observeActivityReceipt(browser, page, origin, trigger) {
  const cdp = await browser.newCDPSession(page);
  const receipt = Promise.withResolvers();
  const sent = new Map();
  cdp.on("Network.requestWillBeSent", event => {
    if (event.request.url === origin + activityPath && event.request.method === "POST") {
      sent.set(event.requestId, event.wallTime - event.timestamp);
    }
  });
  cdp.on("Network.responseReceived", event => {
    const wallOffset = sent.get(event.requestId);
    if (wallOffset !== undefined) receipt.resolve(event.timestamp + wallOffset);
  });
  let timeout;
  try {
    await cdp.send("Network.enable");
    const renewal = await trigger();
    const missingReceipt = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Chromium did not report receipt of the session renewal")), 8_000);
    });
    return { ...renewal, receivedAt: await Promise.race([receipt.promise, missingReceipt]) };
  } finally {
    clearTimeout(timeout);
    await cdp.detach();
  }
}

async function assertOrderedCookieWrites(browser, original, origin) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let intercepted = false;
  await original.route("**" + activityPath, async route => {
    if (!intercepted) {
      intercepted = true;
      started.resolve();
      await release.promise;
    }
    await route.continue();
  });
  const previous = (await browser.cookies(origin)).find(cookie => cookie.name === sessionCookie);
  const renewal = original.waitForResponse(isResponse(activityPath));
  await original.keyboard.press("Tab");
  await started.promise;
  const second = await browser.newPage();
  try {
    await second.goto(origin + "/account");
    await accountStatus(second, "已通过 Aeris 登录").waitFor();
    await second.getByRole("button", { name: "切换账户", exact: true }).click();
    const loginRequests = [];
    second.on("request", request => {
      if (new URL(request.url()).pathname === "/api/auth/login") loginRequests.push(request);
    });
    const signingIn = signIn(second, "session-idle-switch");
    await second.getByRole("button", { name: "正在处理…", exact: true }).waitFor();
    const locks = await second.evaluate(() => navigator.locks.query());
    assert.ok(locks.held.some(lock => lock.name === "ds-session-cookie"));
    assert.ok(locks.pending.some(lock => lock.name === "ds-session-cookie"));
    assert.equal(loginRequests.length, 0);

    release.resolve();
    assert.equal((await renewal).status(), 200);
    await signingIn;
    assert.equal(loginRequests.length, 1);
    const current = (await browser.cookies(origin)).find(cookie => cookie.name === sessionCookie);
    assert.notEqual(current?.value, previous?.value);
    await original.bringToFront();
    const reread = original.waitForResponse(isResponse(sessionPath));
    await original.reload();
    assert.equal((await reread).status(), 200);
    await accountStatus(original, "已通过 Aeris 登录").waitFor();
    assert.equal((await browser.cookies(origin)).find(cookie => cookie.name === sessionCookie)?.value, current?.value);
  } finally {
    release.resolve();
    await second.close();
  }
}

test("DS preserves persistent sessions and renews them only from real browser interaction", { timeout: 180_000 }, async t => {
  const playwrightPath = process.env.DS_TASK11_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK11_CHROMIUM;
  assert.ok(playwrightPath && isAbsolute(playwrightPath), "Set DS_TASK11_PLAYWRIGHT to the Playwright index.mjs");
  assert.ok(executablePath && isAbsolute(executablePath), "Set DS_TASK11_CHROMIUM to a Chromium executable");
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  const cleanup = [];
  t.after(async () => {
    for (const stop of cleanup.reverse()) await stop();
  });
  const directory = await temporaryDirectory(t);
  await cp(projectConfig, join(directory, "wrangler.jsonc"));
  const [, statePath, provider] = await Promise.all([
    buildWorker(directory), migratedState(directory), startProvider(cleanup, undefined, { rollingGrants: true }),
  ]);
  await cp(new URL("../../dist", import.meta.url), join(directory, "dist"), { recursive: true });
  const origin = await startPages(cleanup, directory, statePath, "local", (url) => ({
    ...provider.bindings(url), DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true",
    DS_USER_MEMORY_ENABLED: "true",
  }));
  provider.register(origin);
  const appDb = (action) => withLocalDatabase({ statePath }, action);

  for (const [name, viewport, isMobile] of [
    ["desktop", { width: 1280, height: 900 }, false],
    ["mobile", { width: 390, height: 844 }, true],
  ]) {
    await t.test(name, async t => {
      const username = "session-idle-" + name;
      const profile = join(directory, name);
      const options = { executablePath, headless: true, viewport, isMobile, hasTouch: isMobile };
      let browser = await chromium.launchPersistentContext(profile, options);
      t.after(() => browser.close());
      let page = browser.pages()[0];
      const errors = [];
      const activityRequests = [];
      const generations = [];
      function observe(page) {
        page.on("pageerror", error => errors.push(error.message));
        page.on("request", request => {
          const path = new URL(request.url()).pathname;
          if (path === activityPath) activityRequests.push(request);
          if (path === "/api/chat" && request.method() === "POST") generations.push(request);
        });
      }
      observe(page);
      await page.goto(origin + "/account");
      await signIn(page, username);
      const cookie = (await browser.cookies(origin)).find(cookie => cookie.name === sessionCookie);
      assert.ok(cookie?.expires > now());
      assert.equal(cookie.httpOnly, true);
      assert.equal(cookie.secure, true);
      assert.equal(cookie.sameSite, "Lax");
      assert.equal(cookie.path, "/");
      const tokenDigest = sha256(cookie.value);
      const sessionRow = () => appDb(db => db.prepare("SELECT last_activity_at,expires_at,grant_expires_at FROM ds_sessions WHERE token_digest=?")
        .bind(tokenDigest).first());
      const setActivity = (seconds) => appDb(db => db.prepare("UPDATE ds_sessions SET created_at=?,last_activity_at=?,expires_at=min(grant_expires_at,?) WHERE token_digest=?")
        .bind(seconds, seconds, seconds + idleSeconds, tokenDigest).run());
      const seededActivity = now() - idleSeconds + 180;
      await setActivity(seededActivity);
      const requestCountAtLogin = activityRequests.length;

      const afterRefresh = page.waitForResponse(isResponse(sessionPath));
      await page.reload();
      assert.equal((await (await afterRefresh).json()).expiresAt, seededActivity + idleSeconds);
      await accountStatus(page, "已通过 Aeris 登录").waitFor();

      await browser.close();
      browser = await chromium.launchPersistentContext(profile, options);
      page = browser.pages()[0];
      observe(page);
      await page.clock.install();
      const afterReopen = page.waitForResponse(isResponse(sessionPath));
      await page.goto(origin + "/account");
      const resumed = await (await afterReopen).json();
      assert.equal(resumed.expiresAt, seededActivity + idleSeconds);
      await accountStatus(page, "已通过 Aeris 登录").waitFor();
      assert.equal((await browser.cookies(origin)).find(cookie => cookie.name === sessionCookie)?.value, cookie.value);

      // Advance the browser clock only at explicit test steps. An emulated
      // visibility change reads the session immediately, before the periodic poll.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      const { body: visibilityBody } = await readSessionAfter(page, origin, "visibility", () => page.evaluate(() => {
        for (const event of ["click", "keydown", "beforeinput", "touchstart", "wheel", "visibilitychange"]) {
          document.dispatchEvent(new Event(event, { bubbles: true }));
        }
      }));
      assert.equal(visibilityBody.expiresAt, seededActivity + idleSeconds, "visibility check did not extend the deadline");
      const { body: pollBody } = await readSessionAfter(page, origin, "scheduled", () => page.clock.fastForward(61_000));
      assert.equal(pollBody.expiresAt, seededActivity + idleSeconds, "periodic check did not extend the deadline");
      assert.equal(activityRequests.length, requestCountAtLogin);
      assert.equal((await sessionRow()).last_activity_at, seededActivity);

      await appDb(db => db.batch([
        db.prepare("UPDATE users SET verified_email=?,email_verified_at=? WHERE id=?")
          .bind(username + "@example.test", new Date().toISOString(), resumed.userId),
        db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
          .bind(resumed.userId, eligibilityTerms.version),
      ]));
      const accountHeaders = { Origin: origin, "X-DS-CSRF": "1", "X-DS-Account-Context": resumed.accountContext };
      const eligibilityUrl = origin + "/api/account/eligibility";
      const eligibility = await browser.request.get(eligibilityUrl, { headers: accountHeaders });
      assert.equal(eligibility.status(), 200);
      const claim = await browser.request.post(eligibilityUrl, { headers: accountHeaders, data: {
        context: (await eligibility.json()).context,
      } });
      assert.equal((await claim.json()).status, "READY");

      const signedInChat = page.waitForResponse(isResponse("/api/chat/models"));
      await page.goto(origin);
      await signedInChat;
      const draft = page.locator("#draft");
      await draft.waitFor();
      // The clock is still paused, so all trusted events before the next
      // explicit advance share one renewal window.
      const { response: renewal, body: renewed, headers: renewalHeaders, renewalStartedAt, receivedAt } =
        await observeActivityReceipt(browser, page, origin, async () => {
          const renewalStartedAt = now();
          const captured = await readSessionAfter(page, origin, "activity", async () => {
            if (isMobile) await draft.tap();
            else {
              await draft.focus();
              await page.keyboard.press("a");
            }
          }, activityPath);
          return { ...captured, renewalStartedAt };
        });
      assert.equal(renewal.status(), 200);
      assert.equal(renewal.request().method(), "POST");
      assert.equal(renewal.request().postData(), null);
      assert.equal(renewal.request().headers()["x-ds-csrf"], "1");
      assert.equal(renewal.request().headers()["x-ds-account-context"], resumed.accountContext);
      assert.ok(renewed.expiresAt > resumed.expiresAt);
      const updated = await sessionRow();
      assert.equal(renewed.expiresAt, Math.min(updated.last_activity_at + idleSeconds, updated.grant_expires_at));
      assert.equal(renewed.expiresAt, updated.expires_at);
      const sessionHeaders = renewalHeaders.filter(header => header.name.toLowerCase() === "set-cookie"
        && header.value.startsWith(sessionCookie + "="));
      assert.equal(sessionHeaders.length, 1, "renewal has one session cookie header");
      const rawSession = sessionHeaders[0].value;
      const absoluteExpiry = Date.parse(/; Expires=([^;]+)/iu.exec(rawSession)?.[1]) / 1000;
      const maxAge = Number(/; Max-Age=(\d+)(?:;|$)/iu.exec(rawSession)?.[1]);
      assert.equal(absoluteExpiry, renewed.expiresAt, "cookie Expires agrees with the API and D1");
      assert.ok(Number.isInteger(maxAge) && maxAge > 0 && maxAge <= idleSeconds, "cookie Max-Age is within the idle lifetime");
      const issuedAt = absoluteExpiry - maxAge;
      assert.ok(issuedAt >= renewalStartedAt && issuedAt <= Math.floor(receivedAt), "cookie was issued during the renewal");
      assert.ok(updated.last_activity_at >= renewalStartedAt && updated.last_activity_at <= issuedAt, "D1 recorded the trusted interaction");
      const renewedCookies = (await browser.cookies(origin)).filter(cookie => cookie.name === sessionCookie);
      assert.equal(renewedCookies.length, 1, "Chromium retained one renewed cookie");
      // Chromium applies Max-Age to the real response receipt clock.
      const renewedBrowserExpiry = renewedCookies[0].expires;
      assert.ok(Math.abs(renewedBrowserExpiry - (receivedAt + maxAge)) <= 2, "Chromium applied Max-Age at response receipt");

      const nextActivity = page.waitForResponse(isResponse(activityPath));
      await setActivity(seededActivity);
      await page.keyboard.type("still chatting");
      assert.match(await draft.inputValue(), /still chatting/);
      await draft.fill("记住我喜欢蓝色。");
      const sent = page.waitForResponse(isResponse("/api/memory/chat"));
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      const receipt = await sent;
      assert.equal(receipt.status(), 200);
      assert.equal((await receipt.json()).status, "created");
      await page.getByText("已添加记忆。", { exact: true }).waitFor();
      await page.clock.fastForward(5_100);
      assert.equal((await nextActivity).status(), 200);
      assert.equal(activityRequests.length, requestCountAtLogin + 2);
      assert.ok((await sessionRow()).last_activity_at >= now() - 5);
      assert.equal(await draft.inputValue(), "");
      assert.deepEqual(generations, []);

      await setActivity(now() - idleSeconds);
      const expired = page.waitForResponse(isResponse(sessionPath));
      await page.goto(origin + "/account");
      assert.equal((await expired).status(), 401);
      await accountStatus(page, "会话已失效").waitFor();
      assert.equal(activityRequests.length, requestCountAtLogin + 2);
      await page.clock.resume();
      await signIn(page, username);
      assert.notEqual((await browser.cookies(origin)).find(cookie => cookie.name === sessionCookie)?.value, cookie.value);
      if (!isMobile) await assertOrderedCookieWrites(browser, page, origin);
      assert.deepEqual(errors, []);
    });
  }
});
