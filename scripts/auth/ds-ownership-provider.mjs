import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { now, randomToken } from "./harness.mjs";
import { startProvider } from "./native-provider.mjs";

const runProcess = promisify(execFile);
const providerPath = "/api/internal/ds-identity/v1";
export const actorPassword = "Synthetic-DS-Owner-Password-07!";
export const targetPassword = "Synthetic-Aeris-Source-Password-07!";
export const newPassword = "Synthetic-Aeris-Changed-Password-07!";

async function listen(cleanup, handler) {
  const server = createServer((req, res) => void handler(req, res).catch(error => {
    console.error(error.message);
    res.destroy();
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return "http://127.0.0.1:" + server.address().port;
}

function controls() {
  let paused;
  let unavailable = false;
  let lostResponse;
  return {
    pause(op) {
      assert.equal(paused, undefined);
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      paused = { op, entered, resume };
      return { entered: entered.promise, release: resume.resolve };
    },
    setUnavailable(value) { unavailable = value; },
    loseResponse(op) { lostResponse = op; },
    after(op) {
      if (lostResponse !== op) return false;
      lostResponse = undefined;
      return true;
    },
    async before(op) {
      if (paused?.op === op) {
        const gate = paused;
        paused = undefined;
        gate.entered.resolve();
        await gate.resume.promise;
      }
      return unavailable;
    },
  };
}

async function simulatedProvider(cleanup, reviewIntercept) {
  const gate = controls();
  const profiles = new Map();
  const challenges = new Map();
  const proofs = new Map();
  const lookup = username => profiles.get(username);
  const send = (status, data) => ({ status, data });
  const denied = () => send(403, { error: "ownership_denied" });
  const server = await startProvider(cleanup, async ({ op, input, binding, actor, issuer, clientId }) => {
    if (await gate.before(op)) return send(503, { error: "operation_unavailable" });
    if (op === "merge_preview_accounts") {
      if (!actor) return send(401, { error: "session_invalid" });
      const fields = subject => {
        const profile = lookup(subject);
        return { subject, username: profile.username, registeredAt: "2026-01-01T00:00:00.000Z",
          role: profile.role ?? "user", securityEmailVerified: Boolean(profile.email),
          membership: { state: "VERIFIED", label: "Synthetic membership", expiresAt: null, entitlements: [] } };
      };
      return send(200, { actor: fields(actor.sub), sources: input.refs.flatMap(proofId => {
        const record = proofs.get(proofId);
        const target = record && lookup(record.sub);
        return record?.actor_grant === actor.grant_id && record.exp > now()
          && record.security_version === target?.version && !target.banned ? [{ proofId, ...fields(target.username) }] : [];
      }) });
    }
    if (!op.startsWith("ownership_")) return undefined;
    if (!actor) return send(401, { error: "session_invalid" });
    const review = await reviewIntercept?.({ op, input, binding, actor, issuer, clientId });
    if (review) return review;
    if (op === "ownership_status") {
      if (input.refs.length > 8) return send(400, { error: "invalid_request" });
      return send(200, { active: input.refs.filter(id => {
        const record = proofs.get(id);
        return record?.actor_grant === actor.grant_id && record.exp > now()
          && record.security_version === lookup(record.sub)?.version && !lookup(record.sub)?.banned;
      }) });
    }
    let target;
    if (op === "ownership_start") {
      target = lookup(input.username);
      if (!target || input.secret !== target.password || target.username === actor.sub
        || target.banned || target.hold) return denied();
      if (target.mfa) {
        const expiresAt = now() + 300;
        challenges.set(binding, { grant: actor.grant_id, target, version: target.version, expiresAt });
        return send(200, { stage: "mfa_required", method: "totp", expires_at: expiresAt });
      }
    } else {
      const challenge = challenges.get(binding);
      if (!challenge || challenge.grant !== actor.grant_id || challenge.expiresAt <= now()
        || challenge.version !== challenge.target.version || challenge.target.banned) {
        return send(409, { error: "ownership_challenge_closed" });
      }
      if (input.code !== "712367") return send(400, { error: "ownership_mfa_failed" });
      challenges.delete(binding);
      target = challenge.target;
    }
    const iat = now();
    const id = randomToken();
    const proof = {
      iss: issuer, aud: clientId, actor_sub: actor.sub, actor_grant: actor.grant_id,
      purpose: "ds_account_ownership_v1", binding, sub: target.username, proof_id: id, label: target.username,
      contact_matches: target.email === input.contact, method: target.mfa ? "totp" : "none",
      session_version: target.version, security_version: target.version, iat, exp: Math.min(actor.exp, iat + 600),
    };
    proofs.set(id, proof);
    return send(200, { stage: "verified", proof });
  });
  return {
    ...server, ...gate, real: false,
    async participant(username, { password, email }) {
      profiles.set(username, { username, password, email, mfa: false, version: 1 });
      server.configure(username, {
        secret: password,
        security: { email: email ?? "", email_verified_at: "", mfa_method: "none", sessions: [] },
      });
      return username;
    },
    async setMfa(id) { lookup(id).mfa = true; },
    async setRole(id, role) { lookup(id).role = role; },
    async code(_id, offset = 0) { return offset === 0 ? "712367" : "000000"; },
    async expireMfa() {
      for (const attempt of challenges.values()) attempt.expiresAt = now() - 1;
    },
    async ban(id) { lookup(id).banned = true; lookup(id).version++; },
    async changePassword(id) { lookup(id).version++; lookup(id).password = newPassword; },
    async recover(id) { lookup(id).version++; lookup(id).hold = true; lookup(id).password = newPassword; },
  };
}

async function realProvider(cleanup, root, folder, mergeSandbox) {
  assert.ok(isAbsolute(root), "DS_TASK07_AERIS_WORKTREE must be an absolute local worktree path");
  const require = createRequire(join(root, "package.json"));
  const { Miniflare } = await import(pathToFileURL(require.resolve("miniflare")).href);
  const wrangler = join(require.resolve("wrangler/package.json"), "..", "bin", "wrangler.js");
  const output = join(folder, "aeris-functions");
  await runProcess(process.execPath, [wrangler, "pages", "functions", "build", "functions",
    "--outdir", output], { cwd: root });
  const config = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"));
  const cryptoLib = await import(pathToFileURL(join(root, "functions/_lib/task27-crypto.mjs")).href);
  const passwordLib = await import(pathToFileURL(join(root, "functions/_lib/task12-crypto.mjs")).href);
  const { registerAccount } = await import(pathToFileURL(join(root, "functions/_lib/task12-service.mjs")).href);
  const { POLICY_VERSIONS: policies } = await import(pathToFileURL(join(root, "functions/_lib/task27-policy.mjs")).href);
  const gate = controls();
  const secret = randomToken();
  const clientId = "ds-task07-integration";
  const seeds = new Map();
  let worker;
  let db;
  const issuer = await listen(cleanup, async (req, res) => {
    const { method, url } = req;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const op = url === providerPath && body.length ? JSON.parse(body.toString()).op : "";
    if (await gate.before(op)) {
      res.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"operation_unavailable"}');
      return;
    }
    const response = await worker.dispatchFetch(issuer + url, {
      method, headers: req.headers, body: method === "POST" ? body : undefined,
    });
    if (gate.after(op)) {
      await response.body?.cancel();
      res.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"operation_unavailable"}');
      return;
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  const values = {
    ...config.env.preview.vars, WYJ_ENVIRONMENT: "development", WORKERS_AI_ENABLED: "false",
    TASK12_CLOUD_ACCOUNTS_ENABLED: "true", TASK13_CLOUD_READS_ENABLED: "true", TASK16_CLOUD_READS_ENABLED: "true",
    EMAIL_SENDING_ENABLED: "false", TASK27_SECURITY_ENABLED: "true",
    WYJ_TASK12_PASSWORD_PEPPER: randomToken(), WYJ_TASK27_CHALLENGE_SECRET: randomToken(), WYJ_TASK27_TOTP_KEY: randomToken(),
    AERIS_DS_SSO_ENABLED: "true", AERIS_DS_SSO_CLIENT_ID: clientId,
    AERIS_DS_SSO_CLIENT_SECRET: secret, AERIS_DS_NATIVE_SEAL_KEY: randomToken(),
    AERIS_DS_SSO_ISSUER: issuer, AERIS_DS_OWNERSHIP_ENABLED: "true", AERIS_DS_OWNERSHIP_REVIEW_ENABLED: "true",
    ...(mergeSandbox ? { AERIS_DS_MERGE_SANDBOX: mergeSandbox, AERIS_DS_MERGE_PREVIEW_ENABLED: "true" } : {}),
  };
  const query = (sql, ...args) => db.prepare(sql).bind(...args);
  const timestamp = () => new Date().toISOString();

  async function call(path, data, session, headers = {}) {
    const response = await fetch(issuer + path, {
      method: data ? "POST" : "GET", body: data ? JSON.stringify(data) : undefined,
      headers: { Origin: issuer, "Content-Type": "application/json", ...(session ? { "X-Session-Token": session } : {}), ...headers },
      redirect: "manual", signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, data: await response.json() };
  }

  return {
    ...gate, real: true, issuer, call, policies,
    bindings(dsOrigin) {
      return { DS_AERIS_SSO_ENABLED: "true", DS_AUTH_ORIGIN: dsOrigin, AERIS_ISSUER: issuer, AERIS_CLIENT_ID: clientId,
        AERIS_CLIENT_SECRET: secret };
    },
    async register(origin) {
      worker = new Miniflare({
        modules: true, modulesRoot: output, scriptPath: join(output, "index.js"),
        compatibilityDate: config.compatibility_date, d1Databases: ["WYJ_DB"], r2Buckets: ["WYJ_STORAGE"],
        bindings: { ...values, AERIS_DS_SSO_ORIGIN: origin },
        serviceBindings: { ASSETS: () => new Response("fixture asset", { status: 404 }) },
      });
      cleanup.push(() => worker.dispose());
      db = await worker.getD1Database("WYJ_DB");
      const migrations = join(root, "cloudflare/migrations");
      for (const file of (await readdir(migrations)).filter(file => /^\d{4}_.+\.sql$/.test(file)).sort()) {
        const sql = await readFile(join(migrations, file), "utf8");
        await db.exec(sql.replace(/^[ \t]*--[^\r\n]*$/gm, "").replace(/\r?\n/g, " "));
      }
      if (mergeSandbox) await query("INSERT INTO aeris_ds_merge_sandbox VALUES(?)", mergeSandbox).run();
    },
    query,
    async setRole(id, role) {
      if (role === "admin") {
        await query(`INSERT INTO task18_admin_roles(user_id,role,granted_by_user_id,granted_by_username,granted_at,updated_at)
          VALUES (?,'admin',?,'Task08 synthetic grantor',?,?)`, id, id, timestamp(), timestamp()).run();
      } else {
        await query("UPDATE task12_users SET role=? WHERE id=?", role, id).run();
      }
    },
    async participant(username, { email, password }) {
      const { id } = await registerAccount(db, username, password, {
        passwordPepper: values.WYJ_TASK12_PASSWORD_PEPPER,
        registrationConsent: { terms_accepted: true, policy_versions: policies },
      });
      assert.ok(id, "Task12 registration created the expected synthetic account");
      if (email) await query("UPDATE task27_security SET verified_email=?, email_verified_at=? WHERE user_id=?",
        email, timestamp(), id).run();
      return id;
    },
    async financeFixture(actor, target, marker) {
      for (const account of [actor, target]) {
        await query("INSERT INTO task13_user_entitlement_overrides(user_id,entitlement_code,allowed,updated_at) VALUES(?,'finance_access',1,?)",
          account.subject, timestamp()).run();
      }
      const id = "source-finance-task07";
      await query(`INSERT INTO task16_finance_transactions(id,user_id,direction,amount_minor,note,occurred_at_ms,source_kind,created_at,updated_at)
        VALUES(?,?,'expense',123,?,?,'manual',?,?)`, id, target.subject, marker, Date.now(), timestamp(), timestamp()).run();
      const read = () => query("SELECT * FROM task16_finance_transactions WHERE id=?", id).first();
      const before = await read();
      const login = account => call("/api/login", { username: account.username, secret: account.password });
      const own = await login(target);
      const other = await login(actor);
      assert.equal(own.status, 200);
      assert.equal(other.status, 200);
      return { async verify() {
        const path = "/api/finance/transactions";
        const authorized = await call(path, null, own.data.session);
        assert.equal(authorized.status, 200, JSON.stringify(authorized.data));
        assert.ok(JSON.stringify(authorized.data).includes(marker));
        const unauthorized = await call(path + "?userId=" + encodeURIComponent(target.subject), null, other.data.session);
        assert.equal(unauthorized.status, 200, JSON.stringify(unauthorized.data));
        assert.deepEqual(unauthorized.data.transactions, []);
        assert.equal((await call(path, null, "invalid-fixture-session")).status, 401);
        assert.deepEqual(await read(), before);
      } };
    },
    async setMfa(id) {
      const seed = cryptoLib.base32(crypto.getRandomValues(new Uint8Array(20)));
      const sealed = await cryptoLib.encryptTotp(values, id, seed);
      seeds.set(id, seed);
      await query("UPDATE task27_security SET mfa_method='totp', totp_ciphertext=?, version=version+1 WHERE user_id=?", sealed, id).run();
    },
    async code(id, offset = 0) {
      return cryptoLib.totpAt(seeds.get(id), Math.floor(Date.now() / 30000) + offset);
    },
    async expireMfa(id) {
      await query("UPDATE task27_challenges SET expires_at=? WHERE user_id=? AND scope='ds_account_ownership_v1'",
        new Date(0).toISOString(), id).run();
    },
    async ban(id) {
      await query("UPDATE task12_users SET banned=1, session_version=session_version+1 WHERE id=?", id).run();
    },
    async changePassword(id, username, oldPassword) {
      const login = await call("/api/login", { username, secret: oldPassword });
      assert.equal(login.status, 200);
      assert.ok(login.data.session);
      const stepup = await call("/api/security/stepup", { password: oldPassword, scope: "password_change" }, login.data.session);
      assert.equal(stepup.status, 200);
      assert.ok(stepup.data.grant);
      const changed = await call("/api/account/secret", { new_secret: newPassword, confirm_secret: newPassword, grant: stepup.data.grant },
        login.data.session);
      assert.equal(changed.status, 200);
    },
    async recover(id) {
      const when = timestamp();
      const hash = await passwordLib.hashSecret(newPassword, values.WYJ_TASK12_PASSWORD_PEPPER);
      // A synthetic recovery completion uses the same transaction inputs as Task27
      // without dispatching a live recovery email.
      await db.batch([
        query("UPDATE task12_users SET password_hash=?, session_version=session_version+1 WHERE id=?", hash, id),
        query("UPDATE task27_security SET password_changed_at=?, version=version+1 WHERE user_id=?", when, id),
        query("INSERT INTO task27_events(id,user_id,actor_user_id,event_type,created_at) VALUES(?,?,?,'password_recovered',?)",
          crypto.randomUUID(), id, id, when),
      ]);
    },
  };
}

export function startOwnershipProvider(cleanup, folder, reviewIntercept, mergeSandbox) {
  const aeris = process.env.DS_TASK07_AERIS_WORKTREE;
  if (mergeSandbox && !aeris) throw new Error("The Task 09 test requires the real Aeris worktree");
  return aeris && !reviewIntercept ? realProvider(cleanup, aeris, folder, mergeSandbox) : simulatedProvider(cleanup, reviewIntercept);
}
