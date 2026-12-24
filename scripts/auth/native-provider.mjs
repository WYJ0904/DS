import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { now, randomToken } from "./harness.mjs";

export const fixturePassword = "Synthetic-DS-Task05-Password!";

export async function startProvider(cleanup, intercept, { rollingGrants = false } = {}) {
  const secret = randomToken();
  const clientId = "ds-local-native-fixture";
  const grants = new Map();
  const flows = new Map();
  const accounts = new Map();
  const cases = new Map();
  const seen = new Set();
  const operations = [];
  let issuer;
  let origin;

  async function handle(request, response) {
    const reply = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(body));
    };
    if (request.method !== "POST" || request.url !== "/api/internal/ds-identity/v1") return reply(404, { error: "not_found" });
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const nonce = request.headers["x-ds-nonce"];
    const stamp = request.headers["x-ds-time"];
    const signature = createHmac("sha256", secret).update(["ds-native-v1", issuer, origin, clientId, stamp, nonce, body].join("\n"))
      .digest("base64url");
    if (request.headers["x-ds-client"] !== clientId || request.headers["x-ds-proof"] !== signature
      || request.headers.cookie || Math.abs(now() - Number(stamp)) > 30 || seen.has(nonce)) {
      return reply(401, { error: "invalid_client" });
    }
    seen.add(nonce);
    const { op, input, grant, binding, grant_version: grantVersion } = JSON.parse(body);
    operations.push(op);
    const previous = grants.get(grant);
    const intercepted = await intercept?.({ op, input, binding, actor: previous?.active ? previous.claims : null, issuer, clientId });
    if (intercepted) return reply(intercepted.status, intercepted.data);
    if (op === "introspect" || op === "renew") {
      if (!previous?.active || previous.claims.exp <= now()) return reply(200, { active: false });
      if (op === "renew") {
        const claims = previous.claims;
        if (claims.grant_version !== 2) {
          if (grantVersion !== 2 || !cases.get(claims.sub)?.upgrade) return reply(404, { error: "not_found" });
          claims.grant_version = 2;
          claims.source_exp = claims.iat + 7 * 86400;
        }
        const issuedAt = now();
        const expiry = Math.min(issuedAt + 13 * 3600, claims.source_exp);
        if (claims.exp <= issuedAt + 45_000 && expiry > claims.exp) {
          claims.iat = issuedAt;
          claims.exp = expiry;
        }
      }
      return reply(200, { active: true, ...previous.claims, ...previous.introspection });
    }
    if (op === "revoke") {
      if (previous) previous.active = false;
      return reply(200, { revoked: true });
    }
    if (op === "policies") return reply(200, { versions: { terms: "fixture" }, documents: [] });
    if (op === "register") return reply(201, { stage: "signin_required" });
    if (op === "recovery_start") {
      flows.set(binding, input.username);
      return reply(200, { stage: "recovery_finish" });
    }
    if (op === "recovery_finish" && flows.has(binding) && input.code === "fixture-code") {
      flows.delete(binding);
      return reply(200, { stage: "signin_required" });
    }
    if (op === "profile" && previous?.active) {
      return reply(200, { username: accounts.get(previous.claims.sub) ?? previous.claims.sub, revision: "fixture", username_editable: true });
    }
    if (op === "security" && previous?.active) {
      const security = cases.get(previous.claims.sub)?.security;
      if (security) return reply(200, security);
    }
    if (op !== "login" && op !== "login_verify") return reply(400, { error: "invalid_request" });
    const subject = op === "login" ? input.username : flows.get(binding);
    const options = cases.get(subject) ?? {};
    if (typeof subject !== "string" || input.secret !== (options.secret ?? fixturePassword) && input.code !== "fixture-code") {
      return reply(403, { error: "invalid_credentials" });
    }
    if (op === "login" && options.mfa) {
      flows.set(binding, subject);
      return reply(200, { stage: "login_verify", method: "totp" });
    }
    if (op === "login_verify") flows.delete(binding);
    await options.before?.();
    if (options.redirect) {
      response.writeHead(307, { Location: issuer + "/unexpected" });
      return response.end();
    }
    if (options.status) return reply(options.status, { error: "operation_unavailable" });
    const id = randomToken();
    const issuedAt = now();
    const rolling = grantVersion === 2 && (options.rolling || rollingGrants);
    const claims = {
      iss: issuer, aud: clientId, sub: subject, grant_id: id, iat: issuedAt,
      exp: issuedAt + (rolling ? 13 * 3600 : 3600),
      ...(rolling ? { grant_version: 2, source_exp: issuedAt + 7 * 86400 } : {}),
      ...options.claims,
    };
    grants.set(id, { active: true, claims, introspection: options.introspection });
    return reply(200, { stage: "authenticated", claims });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => res.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  issuer = "http://127.0.0.1:" + server.address().port;
  cleanup.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return {
    operations,
    bindings(dsOrigin) {
      return { DS_AERIS_SSO_ENABLED: "true", DS_AUTH_ORIGIN: dsOrigin, AERIS_ISSUER: issuer, AERIS_CLIENT_ID: clientId, AERIS_CLIENT_SECRET: secret };
    },
    register(value) { origin = value; },
    configure(subject, options) { cases.set(subject, options); },
    rename(subject, name) { accounts.set(subject, name); },
    ageGrant(subject, expiresAt) {
      for (const grant of grants.values()) if (grant.claims.sub === subject) grant.claims.exp = expiresAt;
    },
    revokeSubject(subject) {
      for (const grant of grants.values()) if (grant.claims.sub === subject) grant.active = false;
    },
    activeGrantCount(subject) { return [...grants.values()].filter(grant => grant.claims.sub === subject && grant.active).length; },
  };
}
