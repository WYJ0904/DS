import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { openLocalDatabase, projectConfig, withLocalDatabase } from "../db/local.mjs";
import { migratedState, temporaryDirectory } from "../db/test-database.mjs";
import { buildWorker, cookies, randomToken, request, startPages } from "./harness.mjs";
import { actorPassword, startOwnershipProvider, targetPassword } from "./ds-ownership-provider.mjs";

export async function ownershipFixture(t, {
  browser = false, reviewIntercept, mergeSandbox, eligibilityEnabled = false, reuseDatabase = false, throughMigration,
} = {}) {
  const cleanup = [];
  t.after(async () => {
    // Run every cleanup even if one of the local test servers exited early.
    const errors = [];
    for (const dispose of cleanup.reverse()) {
      try { await dispose(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Ownership fixture cleanup failed");
  });
  const folder = await temporaryDirectory(t);
  await cp(projectConfig, join(folder, "wrangler.jsonc"));
  const [worker, statePath, provider] = await Promise.all([buildWorker(folder), migratedState(folder, throughMigration),
    startOwnershipProvider(cleanup, folder, reviewIntercept, mergeSandbox)]);
  if (browser) await cp(new URL("../../dist", import.meta.url), join(folder, "dist"), { recursive: true });

  await rename(worker, join(worker, "..", "application.js"));
  await writeFile(worker, `
    import application from "./application.js";
    export default {
      fetch(request, env, ctx) {
        const delivery = {
          fetch: (url, init) => url === "https://ds-email.internal/verification"
            ? fetch(env.FIXTURE_MAIL_URL, init) : new Response(null, { status: 404 }),
        };
        return application.fetch(request, { ...env, DS_EMAIL_DELIVERY: delivery }, ctx);
      },
    };
  `);
  const sent = [];
  const mail = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    sent.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(204).end();
  });
  mail.listen(0, "127.0.0.1");
  await once(mail, "listening");
  cleanup.push(() => new Promise(resolve => { mail.close(resolve); mail.closeAllConnections(); }));
  const origin = await startPages(cleanup, folder, statePath, "local", url => ({
    ...provider.bindings(url), DS_OWNERSHIP_ENABLED: "true", DS_MERGE_PREVIEW_ENABLED: "true", DS_EMAIL_HMAC_KEY: randomToken(),
    ...(mergeSandbox ? { DS_ACCOUNT_MERGE_SANDBOX: mergeSandbox } : {}),
    ...(eligibilityEnabled ? { DS_ELIGIBILITY_ENABLED: "true" } : {}),
    FIXTURE_MAIL_URL: "http://127.0.0.1:" + mail.address().port,
  }));
  await provider.register(origin);
  let appDb = action => withLocalDatabase({ statePath }, action);
  if (reuseDatabase) {
    // The routing Worker and the inspection proxy use the same fixture-local
    // database. Only the proxy is reused for this fixture's direct assertions.
    const { database, dispose } = await openLocalDatabase({ statePath });
    cleanup.push(dispose);
    appDb = async action => action(database);
  }
  if (mergeSandbox) await appDb(db => db.prepare("INSERT INTO ds_account_merge_sandbox VALUES(?)").bind(mergeSandbox).run());

  async function call(path, actor, input, headers = {}) {
    const hasBody = input !== undefined;
    const response = await request(origin, path, {
      method: hasBody ? "POST" : "GET", body: hasBody ? JSON.stringify(input) : undefined, cookie: actor?.cookie ?? [],
      headers: {
        "X-DS-CSRF": "1", ...(hasBody ? { "Content-Type": "application/json" } : {}), ...headers,
      },
    });
    const data = response.status === 204 ? null : await response.json();
    return { status: response.status, data, headers: response.headers, cookie: cookies(response) };
  }

  async function ownership(actor, action = "status", input, headers = {}) {
    const result = await call("/api/ds-ownership/" + action, actor, input, {
      ...(input ? { "X-DS-Ownership-Context": actor?.context ?? "" } : {}), ...headers,
    });
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(result.headers.get("access-control-allow-origin"), null);
    assert.equal(result.cookie.length, 0, "Ownership must never install or rotate a browser session");
    return result;
  }

  async function signIn(username, password, prior, mfaCode) {
    let response = await call("/api/auth/login", prior, { username, secret: password });
    if (mfaCode && response.data.stage === "login_verify") {
      response = await call("/api/auth/continue", { cookie: response.cookie }, {
        flow: response.data.flow, stage: "login_verify", code: await mfaCode(),
      });
    }
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal(response.data.stage, "authenticated");
    const actor = { cookie: response.cookie.slice(0, 1) };
    const status = await ownership(actor);
    assert.equal(status.status, 200, JSON.stringify(status.data));
    return { ...actor, context: status.data.context, userId: status.data.userId };
  }

  async function setEmail(actor, email) {
    await appDb(db => db.prepare("UPDATE users SET verified_email=?, email_verified_at=? WHERE id=?")
      .bind(email, new Date().toISOString(), actor.userId).run());
  }

  async function completeEmail(actor, address) {
    const status = await call("/api/ds-email/status", actor);
    assert.equal(status.status, 200);
    const headers = { "X-DS-Email-Context": status.data.context };
    const challenge = await call("/api/ds-email/request", actor, { email: address, challengeId: null }, headers);
    assert.equal(challenge.status, 200, JSON.stringify(challenge.data));
    assert.equal(sent.at(-1).email, address);
    const { code } = sent.at(-1);
    const verified = await call("/api/ds-email/confirm", actor, { challengeId: challenge.data.challenge.id, code }, headers);
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    return code;
  }

  async function makeParticipant(username, options = {}) {
    const { email, aerisEmail, mfa = false, login = true, password = actorPassword, mfaLogin = false } = options;
    const subject = await provider.participant(username, { password, email: aerisEmail });
    if (mfaLogin) await provider.setMfa(subject);
    const actor = login ? await signIn(username, password, undefined, mfaLogin ? () => provider.code(subject) : undefined) : {};
    if (email) await setEmail(actor, email);
    if (mfa) await provider.setMfa(subject);
    return { ...actor, username, subject, password };
  }

  async function pair(label, { mfa = false, address = label + "@example.test", verified = true, targetVerified = true } = {}) {
    return {
      address,
      actor: await makeParticipant("owner-" + label, { email: verified ? address : undefined }),
      target: await makeParticipant("source-" + label, { password: targetPassword, email: targetVerified ? address : undefined, mfa }),
    };
  }

  return { origin, provider, appDb, call, ownership, signIn, makeParticipant, completeEmail, pair };
}
