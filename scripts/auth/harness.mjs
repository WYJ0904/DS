import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const wrangler = fileURLToPath(new URL("./bin/wrangler.js", import.meta.resolve("wrangler/package.json")));
const repo = fileURLToPath(new URL("../../", import.meta.url));
export const loginCookie = "__Host-ds-login";
export const sessionCookie = "__Host-ds-session";
export const randomToken = () => randomBytes(32).toString("base64url");
export const sha256 = (value) => createHash("sha256").update(value).digest("base64url");
export const now = () => Math.floor(Date.now() / 1000);

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function stopServer(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

export async function buildWorker(directory) {
  const assets = join(directory, "dist");
  await mkdir(assets);
  await cp(join(repo, "public", "_routes.json"), join(assets, "_routes.json"));
  const output = join(assets, "_worker.js");
  await execute(process.execPath, [wrangler, "pages", "functions", "build", "--outdir", output], { cwd: repo });
  return join(output, "index.js");
}

async function launchPages(directory, statePath, stage, makeBindings, previousPort) {
  let reservation = createServer();
  let port = await listen(reservation);
  if (port === previousPort) {
    const replacement = createServer();
    try {
      port = await listen(replacement);
    } finally {
      await stopServer(reservation);
    }
    reservation = replacement;
  }
  const origin = "http://127.0.0.1:" + port;
  const bindings = { DS_ENV: stage, ...makeBindings(origin) };
  await stopServer(reservation);
  const args = Object.entries(bindings).flatMap(([name, value]) => ["--binding", name + "=" + value]);
  const child = spawn(process.execPath, [
    wrangler, "pages", "dev", "dist", "--local", "--ip", "127.0.0.1", "--port", String(port),
    "--inspector-port", "0", "--show-interactive-dev-session=false", "--persist-to", statePath, ...args,
  ], {
    cwd: directory,
    env: { ...process.env, CI: "true" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let output = "";
  const addOutput = (chunk) => { output = (output + chunk.toString()).slice(-12000); };
  child.stdout.on("data", addOutput);
  child.stderr.on("data", addOutput);
  let launchError;
  child.on("error", (error) => { launchError = error; });
  const stopped = new Promise((resolve) => child.once("close", resolve));
  async function stop() {
    if (child.exitCode !== null || !child.pid || child.signalCode) return;
    if (process.platform === "win32") {
      // Stop only the process tree started by this fixture.
      await execute("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 });
    } else {
      child.kill("SIGTERM");
      const exited = await Promise.race([stopped.then(() => true), setTimeout(2500, false, { ref: false })]);
      if (!exited) child.kill("SIGKILL");
    }
    await stopped;
  }

  const started = performance.now();
  const deadline = started + 18_000;
  let lastStatus;
  while (performance.now() < deadline) {
    if (launchError || child.exitCode !== null || child.signalCode) break;
    try {
      const remaining = Math.max(1, Math.floor(deadline - performance.now()));
      const response = await fetch(origin + "/api/health", {
        signal: AbortSignal.timeout(Math.min(600, remaining)), redirect: "manual",
      });
      lastStatus = response.status;
      const health = await response.json();
      const ready = (response.status === 200 && health.status === "ok" && health.stage === stage && health.release === "p0")
        || (stage === "disabled" && response.status === 503 && health.error === "ENVIRONMENT_DISABLED");
      if (ready && child.exitCode === null && !child.signalCode) {
        return { origin, stop };
      }
    } catch { /* The test server is still starting. */ }
    await setTimeout(150);
  }
  const retryable = !launchError && child.exitCode === null && !child.signalCode
    && output.includes("Starting local server");
  const state = JSON.stringify({ elapsedMs: Math.round(performance.now() - started),
    exit: child.exitCode, signal: child.signalCode, lastStatus });
  await stop();
  const diagnostic = bindings.AERIS_CLIENT_SECRET
    ? output.replaceAll(bindings.AERIS_CLIENT_SECRET, "[fixture secret]")
    : output;
  return { port, retryable, diagnostic: state + "\n" + diagnostic, launchError };
}

export async function startPages(cleanup, directory, statePath, stage, makeBindings = () => ({})) {
  const diagnostics = [];
  let previousPort;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await launchPages(directory, statePath, stage, makeBindings, previousPort);
    if (result.origin) {
      cleanup.push(result.stop);
      return result.origin;
    }
    diagnostics.push(result.diagnostic);
    previousPort = result.port;
    if (!result.retryable || attempt === 1) {
      throw new Error("Local Pages instance did not start\n" + diagnostics.join("\n"), { cause: result.launchError });
    }
  }
}

export function cookies(response) {
  return response.headers.getSetCookie().map((line) => line.split(";")[0]);
}

export function valueOf(cookie) {
  return cookie.slice(cookie.indexOf("=") + 1);
}

export function request(origin, path, { method = "GET", cookie = [], headers = {}, body } = {}) {
  const target = new URL(path, origin);
  assert.equal(target.origin, origin, "DS fixture requests must stay on the selected local origin");
  return fetch(target, {
    method, body, redirect: "manual", signal: AbortSignal.timeout(8000),
    headers: {
      ...(method === "POST" ? { Origin: origin, "X-DS-CSRF": "1" } : {}),
      ...(cookie.length ? { Cookie: cookie.join("; ") } : {}),
      ...headers,
    },
  });
}
