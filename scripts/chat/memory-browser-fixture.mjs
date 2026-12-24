import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";
import { eligibilityTerms } from "../../server/contracts/ds-eligibility.ts";
import { fixturePassword, startProvider } from "../auth/native-provider.mjs";
import { projectMigrations } from "../db/local.mjs";
import { migrationNames } from "../db/migrations.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dist = process.env.DS_BROWSER_DIST ?? join(root, "dist");
const mime = { ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".svg": "image/svg+xml" };
const pagePaths = new Set(["/", "/settings", "/settings/history", "/memory", "/role-memory", "/wallet", "/usage", "/privacy", "/privacy/2026-11-24", "/privacy/2026-11-24-v2"]);
const fixtureTime = "2026-11-24T13:00:00.000Z";

export async function memoryBrowserApp(t, { roleMemory = false, conversationMemory = false, historyRetrieval = false, intelligentMemory = false,
  contextCompression = false, platformUsageOnly = false, walletCharging = false, walletAutomaticCharging = false, rechargeTest = false,
  rechargeCandidate = false, throughMigration, extraBindings, providerResponse } = {}) {
  const cleanup = [];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); });
  const identity = await startProvider(cleanup);
  const { outputFiles } = await build({
    stdin: { loader: "ts", resolveDir: root, contents: [
      'import {onRequest} from "./functions/api/[[path]].ts";',
      "export default {fetch(request,env,ctx) {return onRequest({request,env,waitUntil:ctx.waitUntil.bind(ctx)});}}",
    ].join("\n") },
    platform: "neutral", format: "esm", mainFields: ["module", "main"], bundle: true, write: false,
  });
  const index = await readFile(join(dist, "index.html"));
  const modelCalls = [];
  const httpErrors = [];
  let worker;
  let origin;
  const server = createServer(async (incoming, outgoing) => {
    const url = new URL(incoming.url, origin);
    try {
      if (pagePaths.has(url.pathname) || ((rechargeTest || rechargeCandidate) && url.pathname === "/admin")) {
        return outgoing.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(index);
      }
      if (url.pathname.startsWith("/api/")) {
        const parts = [];
        for await (const part of incoming) parts.push(part);
        const response = await worker.dispatchFetch(url.href, {
          method: incoming.method, headers: incoming.headers, redirect: "manual",
          body: parts.length ? Buffer.concat(parts) : undefined,
        });
        response.headers.forEach((value, name) => { if (name !== "set-cookie") outgoing.setHeader(name, value); });
        const cookies = response.headers.getSetCookie();
        if (cookies.length) outgoing.setHeader("Set-Cookie", cookies);
        outgoing.writeHead(response.status).end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      if ((/^\/(?:assets|brand)\/[a-zA-Z0-9._/-]+$/u.test(url.pathname)
        || (rechargeTest && /^\/ds-recharge-test\/[a-z_-]+\.png$/u.test(url.pathname))) && !url.pathname.includes("..")) {
        const bytes = await readFile(join(dist, url.pathname)).catch(() => null);
        if (bytes) return outgoing.writeHead(200, { "Content-Type": mime[extname(url.pathname)] ?? "application/octet-stream" }).end(bytes);
      }
      outgoing.writeHead(404).end();
    } catch (error) {
      httpErrors.push(error);
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  origin = "http://127.0.0.1:" + server.address().port;
  identity.register(origin);
  const native = identity.bindings(origin);
  const issuerEndpoint = native.AERIS_ISSUER + "/api/internal/ds-identity/v1";
  worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
    ...(rechargeCandidate ? { r2Buckets: { DS_CHAT_FILE_STAGING: randomUUID() } } : {}),
    bindings: { ...native, DS_ENV: "local", DS_ELIGIBILITY_ENABLED: "true", DS_CHAT_HISTORY_ENABLED: "true",
      DS_USER_MEMORY_ENABLED: "true", ...(roleMemory ? { DS_ROLE_MEMORY_ENABLED: "true" } : {}),
      ...(conversationMemory ? { DS_CONVERSATION_MEMORY_ENABLED: "true" } : {}),
      ...(historyRetrieval ? { DS_HISTORY_RETRIEVAL_ENABLED: "true" } : {}),
      ...(intelligentMemory ? { DS_INTELLIGENT_MEMORY_ENABLED: "true" } : {}),
      ...(contextCompression ? { DS_CONTEXT_COMPRESSION_ENABLED: "true" } : {}),
      ...(rechargeTest ? { DS_TASK29_RECHARGE_TEST: "true" } : {}),
      ...(rechargeCandidate ? { DS_TASK29_RECHARGE_CANDIDATE: "true" } : {}),
      ...(platformUsageOnly ? { DS_PLATFORM_USAGE_ONLY: "true", DS_CHAT_FREE_MODEL_ID: "deepseek-flash" } : {}),
      ...(walletCharging ? { DS_WALLET_CHARGING_ENABLED: "true" } : {}),
      ...(walletAutomaticCharging ? { DS_WALLET_AUTOMATIC_CHARGING_ENABLED: "true" } : {}), ...extraBindings },
    outboundService: async request => {
      if (request.url === issuerEndpoint) return fetch(request.url, { method: "POST",
        headers: new Headers(request.headers), body: await request.text(), redirect: "manual" });
      modelCalls.push(request.url);
      return providerResponse ? providerResponse(request) : new Response(null, { status: 503 });
    },
  }));
  cleanup.push(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  await db.prepare("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, "
    + "applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)").run();
  const names = await migrationNames(projectMigrations);
  if (throughMigration && !names.includes(throughMigration)) throw Error("Unknown browser fixture migration " + throughMigration);
  for (const name of throughMigration ? names.slice(0, names.indexOf(throughMigration) + 1) : names) {
    const sql = unstable_splitSqlQuery(await readFile(join(projectMigrations, name), "utf8"));
    await db.batch([...sql.map(statement => db.prepare(statement)), db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name)]);
  }
  const rechargeBucket = rechargeCandidate ? await worker.getR2Bucket("DS_CHAT_FILE_STAGING") : undefined;
  return { origin, db, modelCalls, httpErrors, rechargeBucket };
}

export async function signInMemoryBrowser(browser, app, label, viewport, mobile, task = 18, { preserveUserStatus = false } = {}) {
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile,
    colorScheme: mobile ? "dark" : "light" });
  const { origin, db } = app;
  const csrf = { "X-DS-CSRF": "1", Origin: origin };
  const username = "task" + task + "-browser-" + label;
  const login = await context.request.post(origin + "/api/auth/login",
    { headers: csrf, data: { username, secret: fixturePassword } });
  assert.equal(login.status(), 200, await login.text());
  const session = await context.request.get(origin + "/api/auth/session", { headers: csrf });
  const { userId, accountContext, status } = await session.json();
  assert.equal(status, "authenticated");
  assert.equal(typeof accountContext, "string");
  const conversation = randomUUID();
  const message = randomUUID();
  const original = "验收原始对话应保留";
  await db.batch([
    db.prepare("UPDATE users SET " + (preserveUserStatus ? "" : "status='active',") + "verified_email=?,email_verified_at=? WHERE id=?")
      .bind(username + "@example.test", fixtureTime, userId),
    db.prepare("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)")
      .bind(userId, eligibilityTerms.version),
  ]);
  const headers = { ...csrf, "X-DS-Account-Context": accountContext };
  const pending = await context.request.get(origin + "/api/account/eligibility", { headers });
  assert.equal(pending.status(), 200);
  const activation = await context.request.post(origin + "/api/account/eligibility",
    { headers, data: { context: (await pending.json()).context } });
  assert.equal((await activation.json()).status, "READY");
  const created = await context.request.post(origin + "/api/history", { headers, data: { id: conversation, roleKey: "general" } });
  assert.equal(created.status(), 200, await created.text());
  await db.batch([
    db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user',?)").bind(message, conversation, original),
    db.prepare("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1)")
      .bind(conversation, conversation, message),
  ]);
  return { context, userId, conversation, message, original, headers };
}
