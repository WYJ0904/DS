import { AsyncLocalStorage } from "node:async_hooks";
import { timingSafeEqual } from "node:crypto";

const origin = "https://preview-16.example.invalid";
const issuer = "https://preview-02.example.invalid";
const client = "ds-task14-synthetic";
const subject = "task14-synthetic-browser-owner";
const loginPath = "/__task14/access";
const modesPath = "/__task14/modes";
const cookie = "__Host-ds-session";
const opaque = /^[A-Za-z0-9_-]{43}$/u;
const requestIdentity = new AsyncLocalStorage();
const encoder = new TextEncoder();
const lifetime = 2 * 60 * 60;
const rateWindow = 5 * 60;

export const syntheticIssuer = issuer;
export const syntheticClient = client;

const nowSeconds = () => Math.floor(Date.now() / 1000);

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function randomToken() {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function digest(value) {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

function equalOpaque(actual, expected) {
  return typeof actual === "string" && typeof expected === "string" && opaque.test(actual) && opaque.test(expected)
    && timingSafeEqual(encoder.encode(actual), encoder.encode(expected));
}

function readSessionCookie(request) {
  const matching = request.headers.get("Cookie")?.split(";").map(part => part.trim()).filter(part => part.startsWith(cookie + "="));
  const token = matching?.length === 1 ? matching[0].slice(cookie.length + 1) : undefined;
  return opaque.test(token ?? "") ? token : null;
}

function protectedHeaders(extra) {
  return new Headers({
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
    ...extra,
  });
}

function location(path, authCookie) {
  const headers = protectedHeaders({ Location: path });
  if (authCookie) headers.append("Set-Cookie", authCookie);
  return new Response(null, { status: 303, headers });
}

function page(title, body, status = 200, extra) {
  return new Response('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<title>" + title + "</title><style>" +
    ':root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}body{margin:0}main{max-width:32rem;margin:12vh auto;padding:1.5rem}' +
    'h1{font-size:1.5rem;margin:0 0 1rem}form{display:grid;gap:.65rem}input,button{font:inherit;border:1px solid GrayText;border-radius:8px;padding:.55rem .7rem;box-sizing:border-box}' +
    'input{width:100%}button{justify-self:start;cursor:pointer}[role=alert]{color:light-dark(#97231b,#ffaaa4)}a{color:LinkText}</style>' +
    "</head><body><main><h1>" + title + "</h1>" + body + "</main></body></html>", {
    status,
    headers: protectedHeaders({
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      ...extra,
    }),
  });
}

function signIn(message, status, retry) {
  return page("DS 隔离验收登录",
    '<p>仅限获准的测试人员。通过后将建立有效期两小时的隔离超级管理员会话。</p>' +
    (message ? '<p role="alert">' + message + "</p>" : "") +
    '<form action="' + loginPath + '" method="post" autocomplete="off">' +
    '<label for="tester-passphrase">验收口令</label>' +
    '<input id="tester-passphrase" name="passphrase" type="password" maxlength="43" minlength="43" autocomplete="current-password" required autofocus>' +
    '<button type="submit">进入验收</button></form>' +
    '<p>当前使用合成供应商。真实供应商模式关闭。</p>', status, retry ? { "Retry-After": String(retry) } : undefined);
}

function modes() {
  return page("隔离验收模式",
    '<p><strong>合成供应商模式 · 当前启用</strong><br>使用独立 D1 和测试账号。聊天、文件和联网交互通过服务端运行，回复及来源用于演练。</p>' +
    '<p><strong>受控真实供应商模式 · 关闭</strong><br>等待独立测试凭据、费用预算及硬停止条件获准。当前环境不外发供应商请求。</p>' +
    '<h2>支持的演练</h2><ul>' +
    '<li>普通问答：试问「你是谁？」或「计算 18 + 7」。</li>' +
    '<li>上下文：输入「记住测试代号：蓝桥」，再问「刚才的代号是什么？」。</li>' +
    '<li>角色：切换自定义角色后输入「用当前角色打个招呼」。</li>' +
    '<li>联网：开启智能搜索并询问公开示例资料。关闭搜索后也可输入「读取 https://example.com/」。来源和内容均用于演练。</li>' +
    '<li>文件：上传一份测试文档后询问附件内容。可以核对原生文件关联或 Pro 收到的解析文本。</li>' +
    '<li>状态：关闭智能搜索，输入「演示慢速回复」再点击停止生成，或输入「演示生成失败」查看部分回复和重试入口。</li>' +
    '</ul><p>隔离预览仅支持这几个场景。超出范围会明确提示，不会代替真实模型回答。</p>' +
    '<p><a href="/admin">管理后台</a>　<a href="/">返回聊天</a></p>');
}

async function payload(request) {
  const statedLength = request.headers.get("Content-Length");
  const length = statedLength === null ? null : Number(statedLength);
  if (request.headers.get("Origin") !== origin || request.headers.get("Sec-Fetch-Site") !== "same-origin" ||
    !/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers.get("Content-Type") ?? "") ||
    (length !== null && (!Number.isInteger(length) || length < 1 || length > 160)) || !request.body) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(160);
  let count = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (count + value.length > bytes.length) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, count);
    count += value.length;
  }
  if (count === 0 || (length !== null && count !== length)) return null;
  const entries = [...new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, count)))];
  return entries.length === 1 && entries[0][0] === "passphrase" ? entries[0][1] : null;
}

async function markAttempt(db, request, salt) {
  const now = nowSeconds();
  const bucket = Math.floor(now / rateWindow);
  const clientKey = await digest("ds-task14-ip-v1\n" + salt + "\n" + (request.headers.get("CF-Connecting-IP") ?? "unknown"));
  const attempts = await db.batch([
    db.prepare("DELETE FROM task14_preview_login_audit WHERE id IN (" +
      "SELECT id FROM task14_preview_login_audit WHERE bucket<? ORDER BY bucket LIMIT 180)").bind(bucket - 1),
    db.prepare("INSERT INTO task14_preview_login_audit (id,bucket,client_key) SELECT ?1,?2,?3 " +
      "WHERE (SELECT count(*) FROM task14_preview_login_audit WHERE bucket=?2)<100 " +
      "AND (SELECT count(*) FROM task14_preview_login_audit WHERE bucket=?2 AND client_key=?3)<5")
      .bind(crypto.randomUUID(), bucket, clientKey),
  ]);
  return attempts[1].meta.changes === 1 ? null : (bucket + 1) * rateWindow - now;
}

async function establish(request, env, userId) {
  const passphrase = await payload(request);
  if (passphrase === null) return signIn("表单无效，请从预览入口重试。", 403);
  const wait = await markAttempt(env.DB, request, env.DS_TASK14_BROWSER_SALT);
  if (wait !== null) return signIn("尝试次数已达上限，请稍后再试。", 429, wait);
  const proof = await digest("ds-task14-passphrase-v1\n" + env.DS_TASK14_BROWSER_SALT + "\n" + passphrase);
  if (!opaque.test(passphrase) || !equalOpaque(proof, env.DS_TASK14_BROWSER_PROOF)) {
    return signIn("口令无效。", 401);
  }

  const issued = nowSeconds();
  const token = randomToken();
  const current = env.DB.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) " +
    "SELECT ?1,u.id,i.issuer,i.subject,?2,?3,?4 FROM users u JOIN aeris_identities i ON i.user_id=u.id " +
    "JOIN ds_access_roles r ON r.user_id=u.id AND r.role='super_admin' " +
    "WHERE u.id=?5 AND u.status='active' AND i.issuer=?6 AND i.subject=?7")
    .bind(await digest(token), randomToken(), issued, issued + lifetime, userId, issuer, subject);
  const results = await env.DB.batch([
    env.DB.prepare("DELETE FROM ds_sessions WHERE token_digest IN (" +
      "SELECT token_digest FROM ds_sessions WHERE user_id=? AND expires_at<=? ORDER BY expires_at LIMIT 100)").bind(userId, issued),
    current,
  ]);
  if (results[1].meta.changes !== 1) return signIn("隔离会话暂不可用。", 503);
  return location("/", cookie + "=" + token + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + lifetime);
}

async function browserSession(request, db, userId) {
  const token = readSessionCookie(request);
  if (!token) return false;
  return Boolean(await db.prepare("SELECT 1 FROM ds_sessions s JOIN users u ON u.id=s.user_id " +
    "WHERE s.token_digest=? AND s.user_id=? AND s.issuer=? AND s.subject=? " +
    "AND s.revoked_at IS NULL AND s.expires_at>? AND u.status='active'")
    .bind(await digest(token), userId, issuer, subject, nowSeconds()).first());
}

export async function browserGrant(grant, includeRevoked = false) {
  const ready = requestIdentity.getStore();
  if (!ready || !opaque.test(grant ?? "")) return null;
  const claims = await ready.db.prepare("SELECT subject AS sub,grant_id,created_at AS iat,expires_at AS exp,revoked_at AS revoked " +
    "FROM ds_sessions WHERE grant_id=? AND user_id=? AND issuer=? AND subject=? AND expires_at>?")
    .bind(grant, ready.userId, issuer, subject, nowSeconds()).first();
  return claims && (includeRevoked || claims.revoked === null)
    ? { sub: claims.sub, grant_id: claims.grant_id, iat: claims.iat, exp: claims.exp } : null;
}

export async function authorizePreview(request, env, context, application) {
  const url = new URL(request.url);
  if (url.origin !== origin || env.DS_ENV !== "preview" || env.DS_AUTH_ORIGIN !== origin || env.AERIS_ISSUER !== issuer ||
    env.AERIS_CLIENT_ID !== client || !env.DB || ![env.DS_TASK14_BROWSER_MARKER, env.DS_TASK14_BROWSER_SALT, env.DS_TASK14_BROWSER_PROOF]
      .every(piece => opaque.test(piece ?? "")) || url.pathname.startsWith("/api/ds-account-merge")) {
    return new Response(null, { status: 404, headers: protectedHeaders() });
  }

  let installation;
  try {
    installation = await env.DB.prepare("SELECT fixture_marker AS marker,browser_user_id AS userId " +
      "FROM task14_preview_installation WHERE id=1 AND origin=?").bind(origin).first();
  } catch {
    return new Response(null, { status: 404, headers: protectedHeaders() });
  }
  if (!installation || !equalOpaque(installation.marker, env.DS_TASK14_BROWSER_MARKER)) {
    return new Response(null, { status: 404, headers: protectedHeaders() });
  }
  const { userId } = installation;
  if (url.pathname === loginPath) {
    if (url.search) return new Response(null, { status: 404, headers: protectedHeaders() });
    if (request.method === "POST") return establish(request, env, userId);
    if (request.method === "GET") return await browserSession(request, env.DB, userId) ? location("/") : signIn();
    return new Response(null, { status: 405, headers: protectedHeaders({ Allow: "GET, POST" }) });
  }
  const authenticated = await browserSession(request, env.DB, userId);
  if (url.pathname === modesPath) return request.method === "GET" && authenticated ? modes() : location(loginPath);
  if (url.pathname.startsWith("/__task14/")) return new Response(null, { status: 404, headers: protectedHeaders() });
  const automation = equalOpaque(request.headers.get("X-DS-Task14-Access"), env.DS_TASK14_ACCESS);
  if (!authenticated && !automation) {
    if (request.method === "GET" && (request.headers.get("Accept") ?? "").includes("text/html") && !url.pathname.startsWith("/api/")) {
      return location(loginPath);
    }
    return Response.json({ error: "PREVIEW_AUTHENTICATION_REQUIRED" }, { status: 401, headers: protectedHeaders() });
  }

  const response = await requestIdentity.run({ db: env.DB, userId }, () => application.fetch(request, env, context));
  const headers = new Headers(response.headers);
  for (const [key, value] of protectedHeaders()) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
