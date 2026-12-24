import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { buildWorker, randomToken, sha256 } from "../auth/harness.mjs";
import { projectMigrations } from "../db/local.mjs";
import { temporaryDirectory } from "../db/test-database.mjs";

const bundled = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents:
    "export { deepSeekVoiceAdapter } from './server/ds-voice/deepseek';\n"
    + "export { makeWav } from './server/ds-voice/wav';\n"
    + "export { voiceLimits } from './server/contracts/ds-voice';" },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { deepSeekVoiceAdapter, makeWav, voiceLimits } =
  await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64"));
const preview = "https://preview-19.example.invalid";
const issuer = "https://preview-03.example.invalid";
const client = "ds-task16-synthetic";
const tone = makeWav(new Uint8Array(320));
const jsonMime = "application/json";
const waveMime = "audio/wav";
const unavailable = { code: "VOICE_UNAVAILABLE" };

test("DeepSeek voice adapter uses official content types, allowlisted paths and bounded mock responses", async () => {
  const calls = [];
  const voice = deepSeekVoiceAdapter("synthetic-key", async (url, init) => {
    calls.push([url, init.method]);
    assert.equal(init.redirect, "manual");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic-key");
    if (url.endsWith("/asr")) {
      assert.equal(init.body.get("file").name, "speech.wav");
      assert.equal(init.body.get("file").type, waveMime);
      assert.deepEqual(new Uint8Array(await init.body.get("file").arrayBuffer()), tone);
      return Response.json({ request_id: "fixture", text: "转写模拟", duration_ms: 10 });
    }
    assert.equal(new Headers(init.headers).get("Content-Type"), jsonMime);
    assert.deepEqual(JSON.parse(init.body), { text: "测试", voice_id: "tide", format: "wav", filter_markdown: true });
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(tone.subarray(0, 7));
      controller.enqueue(tone.subarray(7));
      controller.close();
    } });
    return new Response(stream, { headers: { "Content-Type": waveMime } });
  });
  const signal = new AbortController().signal;
  assert.equal(await voice.transcribe(tone, signal), "转写模拟");
  assert.deepEqual(new Uint8Array(await new Response(await voice.synthesize("测试", "tide", signal)).arrayBuffer()), tone);
  assert.deepEqual(calls, [
    ["https://api.deepseek.com/v1/tools/asr", "POST"], ["https://api.deepseek.com/v1/tools/tts", "POST"],
  ]);

  const sampleCredential = "synthetic-transcription-credential";
  const credentialMetadata = deepSeekVoiceAdapter(sampleCredential, async () =>
    Response.json({ request_id: sampleCredential, text: "转写正文 " + sampleCredential, duration_ms: 10 }));
  assert.deepEqual(await credentialMetadata.transcribeWithReceipt(tone, signal), {
    text: "转写正文 [已移除凭据]", durationMs: 10, supplierRequestId: null,
  });

  const redirected = deepSeekVoiceAdapter("mock", async () => Response.redirect("https://example.test", 302));
  await assert.rejects(redirected.transcribe(tone, signal), unavailable);
  const longTranscript = deepSeekVoiceAdapter("mock", async () => Response.json({ text: "x".repeat(32 * 1024) }));
  assert.equal((await longTranscript.transcribe(tone, signal)).length, 32 * 1024);
  const oversizedTranscript = deepSeekVoiceAdapter("mock", async () => Response.json({ text: "x".repeat(voiceLimits.maxTextRequestBytes) }));
  await assert.rejects(oversizedTranscript.transcribe(tone, signal), unavailable);
  const wrongMime = deepSeekVoiceAdapter("mock", async () => new Response(tone));
  await assert.rejects(wrongMime.synthesize("hello", "stella", signal), unavailable);
  const truncated = deepSeekVoiceAdapter("mock", async () => new Response(tone.subarray(0, 51), { headers: { "Content-Type": waveMime } }));
  await assert.rejects(new Response(await truncated.synthesize("hello", "stella", signal)).arrayBuffer(), unavailable);
  const tooLarge = deepSeekVoiceAdapter("mock", async () => new Response(tone, { headers: {
    "Content-Type": waveMime, "Content-Length": String(voiceLimits.maxAudioResponseBytes + 1),
  } }));
  await assert.rejects(tooLarge.synthesize("hello", "stella", signal), unavailable);
  const first = tone.slice();
  new DataView(first.buffer).setUint32(4, 0xffffffff, true);
  const block = new Uint8Array(64 * 1024);
  let remaining = voiceLimits.maxAudioResponseBytes + 1;
  const wavFlood = new ReadableStream({
    start(controller) { controller.enqueue(first); remaining -= first.byteLength; },
    pull(controller) {
      if (!remaining) return controller.close();
      const chunk = block.subarray(0, remaining);
      remaining -= chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const oversizedStream = deepSeekVoiceAdapter("mock", async () => new Response(wavFlood, { headers: { "Content-Type": waveMime } }));
  const reader = (await oversizedStream.synthesize("hello", "stella", signal)).getReader();
  await assert.rejects(async () => { while (!(await reader.read()).done) { /* Bound memory while reading to the limit. */ } }, unavailable);
});

test("compiled Pages voice route is synthetic-only and bounds authenticated isolated Workerd usage", { timeout: 90_000 }, async t => {
  const directory = await temporaryDirectory(t);
  const worker = await buildWorker(directory);
  const application = join(dirname(worker), "application.js");
  await rename(worker, application);
  await writeFile(worker,
    'import app from "./application.js";\n'
      + 'export default {fetch(request,env,context) { const headers=new Headers(request.headers);\n'
      + ' const scenario=headers.get("X-Voice-Test-Scenario"); headers.delete("X-Voice-Test-Scenario");\n'
      + ' headers.set("Host",new URL(request.url).host); let overrides={};\n'
      + ' if (scenario==="production") overrides={DS_ENV:"production",DS_AUTH_ORIGIN:"https://ds.thewyj.uk"};\n'
      + ' if (scenario==="unrelated") overrides={DS_AUTH_ORIGIN:"https://preview-15.example.invalid"};\n'
      + ' if (scenario==="wrong-issuer") overrides={AERIS_ISSUER:"https://thewyj.uk"};\n'
      + ' if (scenario==="off") overrides={DS_TASK16_VOICE_PREVIEW_ENABLED:"false"};\n'
      + ' return app.fetch(new Request(request,{headers}),{...env,...overrides},context); }};\n');
  const actor = role => ({ userId: randomUUID(), subject: "synthetic-" + role, role, grant: randomToken(), token: randomToken() });
  const staff = actor("super_admin");
  const ordinary = actor("user");
  const users = [staff, ordinary];
  const now = Math.floor(Date.now() / 1000);
  let identityReads = 0;
  let unexpectedOutbound = 0;
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [worker, application].map(path => ({ type: "ESModule", path })),
    modulesRoot: dirname(worker),
    compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() },
    serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) },
    bindings: {
      DS_ENV: "preview", DS_AUTH_ORIGIN: preview, DS_AERIS_SSO_ENABLED: "true",
      DS_TASK16_VOICE_PREVIEW_ENABLED: "true", AERIS_CLIENT_ID: client, AERIS_ISSUER: issuer, AERIS_CLIENT_SECRET: randomToken(),
    },
    outboundService: async request => {
      if (request.url !== issuer + "/api/internal/ds-identity/v1" || request.method !== "POST") {
        unexpectedOutbound++;
        return new Response(null, { status: 502 });
      }
      assert.equal(request.headers.get("X-DS-Client"), client);
      identityReads++;
      const { op, grant } = await request.json();
      assert.equal(op, "introspect");
      const match = users.find(user => user.grant === grant);
      return Response.json(match
        ? { sub: match.subject, grant_id: grant, iat: now - 1, exp: now + 600, active: true, iss: issuer, aud: client }
        : { active: false });
    },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  const migrations = (await readdir(projectMigrations)).filter(name => /^\d{4}_.+\.sql$/u.test(name)).sort();
  for (const sql of [
    ...await Promise.all(migrations.map(name => readFile(join(projectMigrations, name), "utf8"))),
    await readFile(new URL("./task16-voice-preview-schema.sql", import.meta.url), "utf8"),
  ]) await db.exec(sql.replace(/^[ \t]*--[^\r\n]*$/gm, "").replace(/\r?\n/g, " "));
  await db.batch(users.flatMap(user => [
    db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(user.userId),
    db.prepare("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)").bind(issuer, user.subject, user.userId),
    db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(sha256(user.token), user.userId, issuer, user.subject, user.grant, now - 1, now + 600),
    db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,?)").bind(user.userId, user.role),
  ]));
  function call(path, { user = staff, body, type, scenario, origin = preview, headers = {} } = {}) {
    return mf.dispatchFetch(origin + "/api/voice" + path, { method: body === undefined ? "GET" : "POST", body, headers: {
      Origin: origin, "X-DS-CSRF": "1", ...(scenario ? { "X-Voice-Test-Scenario": scenario } : {}),
      ...(type ? { "Content-Type": type } : {}), ...(user ? {
        Cookie: "__Host-ds-session=" + user.token,
        "X-DS-Account-Context": sha256("ds-aeris-account-v1:" + sha256(user.token)),
      } : {}), ...headers,
    } });
  }
  async function outcome(response, status, data) {
    assert.equal(response.status, status, await response.clone().text());
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), data);
  }
  const synthesis = (text, voice = "stella", options = {}) => call("/synthesize", {
    body: JSON.stringify({ text, voice }), type: jsonMime, ...options,
  });
  const transcription = (wav, options = {}) => call("/transcribe", { body: wav, type: waveMime, ...options });
  for (const [scenario, origin] of [
    ["production", "https://ds.thewyj.uk"], ["unrelated", "https://preview-15.example.invalid"], ["off", preview], ["wrong-issuer", preview],
  ]) await outcome(await call("", { scenario, origin }), 404, { error: "VOICE_DISABLED" });
  assert.equal(identityReads, 0);
  await outcome(await call("", { user: null }), 401, { error: "AUTHENTICATION_REQUIRED" });
  await outcome(await call("", { user: ordinary }), 404, { error: "VOICE_DISABLED" });
  await outcome(await synthesis("wrong origin", "stella", { headers: { Origin: "https://preview-15.example.invalid" } }), 403, { error: "CSRF_REJECTED" });
  await outcome(await call("", { headers: { "X-DS-Account-Context": randomToken() } }), 409, { error: "ACCOUNT_CONTEXT_CHANGED" });
  await outcome(await call("", { headers: { "Sec-Fetch-Site": "cross-site" } }), 403, { error: "CSRF_REJECTED" });
  await outcome(await call(""), 200, { enabled: true, mode: "synthetic" });
  await outcome(await call("/transcribe"), 405, { error: "METHOD_NOT_ALLOWED" });
  await outcome(await call("/transcribe", { body: tone, type: "audio/ogg" }), 400, { error: "VOICE_INVALID_AUDIO" });
  const mismatch = tone.slice();
  new DataView(mismatch.buffer).setUint32(24, 44_100, true);
  await outcome(await transcription(mismatch), 400, { error: "VOICE_INVALID_AUDIO" });
  await outcome(await transcription(tone.subarray(0, 50)), 400, { error: "VOICE_INVALID_AUDIO" });
  const tooLong = makeWav(new Uint8Array(voiceLimits.sampleRate * voiceLimits.maxDurationSeconds * 2 + 2));
  await outcome(await transcription(tooLong), 413, { error: "VOICE_AUDIO_LIMIT" });
  await outcome(await transcription(new Uint8Array(voiceLimits.maxAudioBytes + 1)), 413, { error: "VOICE_AUDIO_LIMIT" });
  await outcome(await synthesis("", "stella"), 400, { error: "VOICE_INVALID_TEXT" });
  await outcome(await synthesis("sample", "never-a-voice"), 400, { error: "VOICE_INVALID_TEXT" });
  await outcome(await synthesis(String.fromCharCode(0xd800)), 400, { error: "VOICE_INVALID_TEXT" });
  await outcome(await synthesis("😀".repeat(voiceLimits.maxTextCharacters + 1)), 413, { error: "VOICE_TEXT_LIMIT" });
  assert.equal(await db.prepare("SELECT count(*) AS count FROM ds_voice_preview_usage").first("count"), 0);
  await outcome(await transcription(tone), 200, { text: "合成验收转写示例" });
  const sample = await synthesis("😀".repeat(voiceLimits.maxTextCharacters));
  assert.equal(sample.status, 200);
  assert.equal(sample.headers.get("Content-Type"), waveMime);
  assert.equal(sample.headers.get("Cache-Control"), "no-store");
  const wav = new Uint8Array(await sample.arrayBuffer());
  assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), "RIFF");
  const tide = await synthesis("test", "tide");
  assert.equal(tide.status, 200);
  assert.notDeepEqual(new Uint8Array(await tide.arrayBuffer()), wav);
  const day = Math.floor(now / 86_400);
  const installed = await db.prepare("SELECT day, requests FROM ds_voice_preview_usage").first();
  assert.deepEqual(installed, { day, requests: 3 });
  await db.prepare("INSERT INTO ds_voice_preview_usage VALUES(?,?,1)").bind(day - 2, randomToken()).run();
  await db.prepare("UPDATE ds_voice_preview_usage SET requests=19 WHERE day=?").bind(day).run();
  const verifyFinalSlot = async () => {
    const results = await Promise.all([synthesis("race one"), synthesis("race two")]);
    assert.deepEqual(results.map(response => response.status).sort(), [200, 429]);
    await results.find(response => response.ok).arrayBuffer();
    const limited = results.find(response => !response.ok);
    assert.ok(Number(limited.headers.get("Retry-After")) > 0);
    await outcome(limited, 429, { error: "VOICE_RATE_LIMIT" });
  };
  await verifyFinalSlot();
  assert.equal(await db.prepare("SELECT count(*) AS count FROM ds_voice_preview_usage WHERE day<?").bind(day - 1).first("count"), 0);
  await db.batch([
    db.prepare("UPDATE ds_voice_preview_usage SET requests=17 WHERE day=?").bind(day),
    ...[20, 20, 20, 20, 2].map(count => db.prepare("INSERT INTO ds_voice_preview_usage VALUES(?,?,?)").bind(day, randomToken(), count)),
  ]);
  await verifyFinalSlot();
  assert.equal(await db.prepare("SELECT sum(requests) AS count FROM ds_voice_preview_usage WHERE day=?").bind(day).first("count"), 100);
  assert.equal(await db.prepare("SELECT count(*) AS count FROM ds_generation_events").first("count"), 0);
  assert.equal(await db.prepare("SELECT count(*) AS count FROM chat_messages").first("count"), 0);
  assert.deepEqual((await db.prepare("PRAGMA table_info(ds_voice_preview_usage)").all()).results.map(row => row.name),
    ["day", "actor_key", "requests"]);
  assert.ok(identityReads > 0);
  assert.equal(unexpectedOutbound, 0);
});
