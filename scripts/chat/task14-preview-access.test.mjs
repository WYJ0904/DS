import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { authorizePreview, browserGrant, syntheticClient, syntheticIssuer } from "./task14-preview-access.mjs";

const origin = "https://preview-16.example.invalid";
const form = origin + "/__task14/access";
const user = randomUUID();
const subject = "task14-synthetic-browser-owner";
const token = () => randomBytes(32).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("base64url");

test("isolated browser gate issues a bounded, revocable DS session and holds every request behind the installed marker", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default {fetch(){return new Response(null)}}",
    d1Databases: { DB: randomUUID() } }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  const statements = await Promise.all([
    "../../migrations/0001_initial.sql", "../../migrations/0003_aeris_sso.sql", "./task14-preview-schema.sql",
  ].map(path => readFile(new URL(path, import.meta.url), "utf8")));
  for (const sql of statements) {
    await db.batch(sql.split(";").map(statement => statement.trim()).filter(Boolean).map(statement => db.prepare(statement)));
  }
  await db.prepare("CREATE TABLE ds_access_roles (user_id TEXT PRIMARY KEY REFERENCES users(id), role TEXT NOT NULL)").run();
  const passphrase = token();
  const salt = token();
  const marker = token();
  const environment = { DB: db, DS_ENV: "preview", DS_AUTH_ORIGIN: origin, AERIS_ISSUER: syntheticIssuer,
    AERIS_CLIENT_ID: syntheticClient, DS_TASK14_BROWSER_MARKER: marker, DS_TASK14_BROWSER_SALT: salt,
    DS_TASK14_BROWSER_PROOF: digest("ds-task14-passphrase-v1\n" + salt + "\n" + passphrase),
    DS_TASK14_ACCESS: token() };
  let claimId;
  let requests = 0;
  const application = { async fetch() {
    requests++;
    return Response.json({ claims: await browserGrant(claimId) });
  } };
  const run = (request, override = environment) => authorizePreview(request, override, {}, application);
  const login = (value, originHeader = origin, ip = "203.0.113.4") => new Request(form, {
    method: "POST", body: new URLSearchParams({ passphrase: value }),
    headers: { Origin: originHeader, "Sec-Fetch-Site": "same-origin", "CF-Connecting-IP": ip },
  });
  const browser = (path, headers) => new Request(origin + path, { headers });
  const auth = () => ({ "X-DS-Task14-Access": environment.DS_TASK14_ACCESS });
  assert.equal((await run(browser("/", auth()))).status, 404);
  await db.batch([
    db.prepare("INSERT INTO users(id,status) VALUES (?,'active')").bind(user),
    db.prepare("INSERT INTO aeris_identities (issuer,subject,user_id) VALUES (?,?,?)").bind(syntheticIssuer, subject, user),
    db.prepare("INSERT INTO ds_access_roles (user_id,role) VALUES (?,'super_admin')").bind(user),
    db.prepare("INSERT INTO task14_preview_installation (id,origin,fixture_marker,browser_user_id) VALUES (1,?,?,?)")
      .bind(origin, marker, user),
  ]);
  const staleMarker = { ...environment, DS_TASK14_BROWSER_MARKER: token() };
  assert.equal((await run(browser("/", auth()), staleMarker)).status, 404);
  assert.equal((await run(browser("/", auth()), { ...environment, DS_ENV: "production" })).status, 404);
  assert.equal((await run(new Request("https://preview-04.example.invalid/", { headers: auth() }))).status, 404);
  assert.equal((await run(browser("/api/history"))).status, 401);
  const anonymous = await run(browser("/admin", { Accept: "text/html" }));
  assert.equal(anonymous.status, 303);
  assert.equal(anonymous.headers.get("Location"), "/__task14/access");
  const loginHtml = await run(new Request(form));
  assert.equal(loginHtml.status, 200);
  assert.equal(loginHtml.headers.get("Referrer-Policy"), "same-origin");
  assert.ok(!(await loginHtml.text()).includes(passphrase));
  const crossOrigin = await run(login(passphrase, "https://example.invalid"));
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers.has("Set-Cookie"), false);
  const oversized = await run(login("A".repeat(256)));
  assert.equal(oversized.status, 403);
  assert.equal(requests, 0);

  for (let attempt = 0; attempt < 4; attempt++) {
    const rejected = await run(login(token()));
    assert.equal(rejected.status, 401);
    assert.equal(rejected.headers.has("Set-Cookie"), false);
  }
  const signed = await run(login(passphrase));
  assert.equal(signed.status, 303);
  const cookie = signed.headers.get("Set-Cookie");
  const session = cookie.split(";", 1)[0];
  assert.match(cookie, /^__Host-ds-session=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=7200$/u);
  const receivedToken = session.slice("__Host-ds-session=".length);
  const saved = await db.prepare("SELECT token_digest,grant_id,created_at,expires_at FROM ds_sessions").first();
  assert.equal(saved.token_digest, digest(receivedToken));
  assert.notEqual(saved.token_digest, receivedToken);
  assert.equal(saved.expires_at - saved.created_at, 7200);
  claimId = saved.grant_id;

  const limited = await run(login(passphrase));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0);
  const authorized = await run(browser("/api/history", { Cookie: session }));
  assert.equal(authorized.status, 200);
  assert.equal(authorized.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await authorized.json()).claims.sub, subject);
  assert.equal(requests, 1);
  await db.prepare("UPDATE ds_sessions SET revoked_at=unixepoch() WHERE token_digest=?").bind(saved.token_digest).run();
  const revoked = await run(browser("/api/history", { Cookie: session }));
  assert.equal(revoked.status, 401);
  assert.equal(requests, 1);
});
