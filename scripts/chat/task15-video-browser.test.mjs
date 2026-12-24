import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixtures = new URL("./fixtures/task15-video/", import.meta.url);
const evidenceProofLimit = 8 * 1024 * 1024;

async function localMedia(name) {
  return { name, bytes: (await readFile(new URL(name, fixtures))).toString("base64") };
}

async function serverValidator() {
  const { outputFiles } = await build({
    stdin: { contents: 'export { readStagedVideoEvidence } from "./server/ds-tools/video-evidence.ts";', resolveDir: root, loader: "ts" },
    bundle: true, write: false, platform: "node", format: "esm",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

async function readRequestBytes(request) {
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > evidenceProofLimit) throw new Error("Test evidence exceeded bounded memory");
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

async function verifyEvidence(bytes, validate) {
    assert.equal(bytes.subarray(0, 13).toString(), '{"version":2,');
    const source = {
      bytes: bytes.length,
      stream() {
        let offset = 0;
        return new ReadableStream({ pull(controller) {
          if (offset === bytes.length) return controller.close();
          const end = Math.min(offset + 9157, bytes.length);
          controller.enqueue(bytes.subarray(offset, end));
          offset = end;
        } });
      },
      async read(offset, length) { return bytes.subarray(offset, offset + length); },
    };
    const result = await validate(source, new AbortController().signal);
    const frames = await Promise.all(result.frames.map(async current => {
      const jpeg = Buffer.from(await current.read());
      assert.equal(jpeg.readUInt16BE(0), 0xffd8);
      return { atMs: current.atMs, width: current.width, height: current.height, bytes: jpeg.length,
        hash: createHash("sha256").update(jpeg).digest("hex") };
    }));
    const audio = await Promise.all(result.audio.map(async current => {
      const wav = Buffer.from(await current.read());
      assert.equal(wav.toString("ascii", 0, 4), "RIFF");
      assert.equal(wav.toString("ascii", 8, 12), "WAVE");
      assert.equal(wav.readUInt32LE(24), 16_000);
      assert.equal(wav.readUInt16LE(22), 1);
      assert.equal(wav.readUInt16LE(34), 16);
      assert.equal(wav.readUInt32LE(40), wav.length - 44);
      return { startMs: current.startMs, durationMs: current.durationMs, bytes: wav.length, nonSilent: wav.subarray(44).some(byte => byte !== 0) };
    }));
  return { version: result.version, durationMs: result.durationMs, audioStatus: result.audioStatus,
    frames, audio, partial: result.partial, bytes: bytes.length };
}

async function proofRequest(request, response, validate, staged) {
  const reply = (status, json) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(json));
  const { pathname } = new URL(request.url, "http://localhost");
  if (request.method === "GET" && pathname === "/") return response.writeHead(200, { "Content-Type": "text/html" })
    .end("<main>Local video fixture</main>");
  try {
    if (pathname === "/evidence" && request.method === "GET") return reply(200, staged.proof);
    if (pathname === "/evidence" && request.method === "POST") return reply(200,
      await verifyEvidence(await readRequestBytes(request), validate));
    if (!pathname.startsWith("/api/chat/files/uploads")) return reply(404, {});
    assert.equal(request.headers["x-ds-account-context"], "native-browser-stage-fixture");
    assert.equal(request.headers["x-ds-csrf"], "1");
    if (pathname === "/api/chat/files/uploads" && request.method === "POST") {
      const input = JSON.parse((await readRequestBytes(request)).toString());
      assert.ok(input.name.endsWith(".mp4") && input.bytes > 4 * 1024 * 1024 && input.bytes < evidenceProofLimit);
      staged.upload = { id: input.id, bytes: input.bytes, receivedBytes: 0, nextChunk: 0,
        chunkBytes: 1024 * 1024, state: "uploading", expiresAt: Math.floor(Date.now() / 1000) + 300 };
      staged.parts = [];
      return reply(201, { upload: staged.upload });
    }
    const upload = staged.upload;
    const prefix = "/api/chat/files/uploads/" + upload.id;
    if (request.method === "PUT" && pathname === prefix + "/chunks/" + upload.nextChunk) {
      const chunk = await readRequestBytes(request);
      assert.ok(chunk.length > 0 && chunk.length <= upload.chunkBytes);
      assert.equal(request.headers["x-ds-chunk-sha256"], createHash("sha256").update(chunk).digest("base64url"));
      staged.parts.push(chunk);
      upload.receivedBytes += chunk.length;
      upload.nextChunk++;
      return reply(200, { upload });
    }
    assert.equal(request.method, "POST");
    assert.equal(pathname, prefix + "/commit");
    assert.equal(upload.receivedBytes, upload.bytes);
    const parsed = await verifyEvidence(Buffer.concat(staged.parts), validate);
    staged.proof = { ...parsed, privateChunks: staged.parts.length };
    upload.state = "complete";
    return reply(200, { upload, file: { id: upload.id, status: "ready", name: "long-frames-audio.mp4" } });
  } catch (error) {
    return reply(400, { error: typeof error.code === "string" ? error.code : error.message });
  }
}

async function openBrowser(t) {
  const module = process.env.DS_TASK11_PLAYWRIGHT;
  const executablePath = process.env.DS_TASK11_CHROMIUM;
  assert.ok(module && isAbsolute(module) && executablePath && isAbsolute(executablePath), "Use CI's pinned real Chrome configuration");
  const { chromium } = await import(pathToFileURL(module).href);
  const chrome = await chromium.launch({ headless: true, executablePath });
  t.after(() => chrome.close());
  const { readStagedVideoEvidence } = await serverValidator();
  const staged = {};
  const server = createServer((request, response) => { void proofRequest(request, response, readStagedVideoEvidence, staged); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  const page = await chrome.newPage();
  const outbound = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (["http:", "https:", "ws:", "wss:"].includes(url.protocol) && url.origin !== origin) outbound.push(url.origin);
  });
  t.after(() => assert.deepEqual(outbound, [], "Only the isolated staged-evidence validator may see the test payload"));
  await page.goto(origin);
  const { outputFiles } = await build({
    stdin: { contents: 'export * from "./src/video-evidence.ts"; export { fileUploadProblem, uploadChunkedChatFile } from "./src/ChatFiles.tsx";',
      resolveDir: root, loader: "ts" },
    loader: { ".css": "empty", ".module.css": "empty" },
    bundle: true, write: false, globalName: "dsVideoEvidence", platform: "browser", format: "iife", target: "es2022",
  });
  await page.addScriptTag({ content: outputFiles[0].text });
  return page;
}

async function measure(page, sample, options = {}) {
  return page.evaluate(async ({ sample, options }) => {
    const bytes = Uint8Array.from(atob(sample.bytes), letter => letter.charCodeAt(0));
    const parts = [bytes];
    if (options.padMp4) {
      // Valid ISO BMFF free atom: no evidence content or fake playback duration.
      const padding = new Uint8Array(33 * 1024 * 1024 + 8);
      new DataView(padding.buffer).setUint32(0, padding.length);
      padding.set([102, 114, 101, 101], 4);
      parts.push(padding);
    }
    const file = new File(parts, options.name ?? sample.name, { type: "application/octet-stream", lastModified: 100 });
    // Ranged reads can operate on slices or the native Blob stream. A
    // whole original File.arrayBuffer() would fail this test immediately.
    Object.defineProperty(file, "arrayBuffer", { value: () => { throw new Error("Whole original read rejected"); } });
    const controller = new AbortController();
    const previous = globalThis.AudioDecoder;
    if (options.audioOff) globalThis.AudioDecoder = undefined;
    try {
      const capability = { videoFormats: ["mp4", "mov", "webm"], chunkBytes: 1024 * 1024 };
      if (options.padMp4 && globalThis.dsVideoEvidence.fileUploadProblem(file, capability, 0)) {
        return { error: "Composer rejected the large original" };
      }
      const pending = globalThis.dsVideoEvidence.prepareVideoUpload(file, controller.signal, options.question);
      if (options.abort) controller.abort();
      const result = await pending;
      if (options.padMp4) {
        const id = crypto.randomUUID();
        const attached = await globalThis.dsVideoEvidence.uploadChunkedChatFile("native-browser-stage-fixture", crypto.randomUUID(),
          "synthetic-model", id, result, capability.chunkBytes, "new", controller.signal, () => {});
        if (attached?.id !== id || attached.status !== "ready") return { error: "Staged video attachment did not commit" };
      }
      const response = await fetch("/evidence", options.padMp4 ? {} : { method: "POST", body: result });
      const proof = await response.json();
      return { ...proof, status: response.status, size: file.size, name: result.name, mime: result.type, lastModified: result.lastModified };
    } catch (error) {
      return { error: typeof error.code === "string" ? error.code : error.name };
    } finally {
      globalThis.AudioDecoder = previous;
    }
  }, { sample, options });
}

test("Task 15 actual Chrome prepares timestamped MP4/MOV/WebM for staged v2 validation", { timeout: 60_000 }, async t => {
  const page = await openBrowser(t);
  for (const format of ["mp4", "webm", "mov"]) await t.test(format, async () => {
    const input = await localMedia("frames-audio." + format);
    const evidence = await measure(page, input);
    assert.equal(evidence.error, undefined, JSON.stringify({ format, error: evidence.error }));
    assert.equal(evidence.status, 200);
    assert.equal(evidence.version, 2);
    assert.equal(evidence.mime, "application/json");
    assert.equal(evidence.name, input.name);
    assert.equal(evidence.lastModified, 100);
    assert.ok(evidence.durationMs >= 1400 && evidence.durationMs < 1800);
    assert.equal(evidence.audioStatus, "included");
    assert.equal(evidence.audio.length, 1);
    assert.ok(evidence.audio[0].nonSilent && evidence.audio[0].durationMs >= 1300);
    assert.ok(evidence.frames.length >= 3);
    assert.ok(evidence.frames.every(frame => frame.width <= 4096 && frame.height <= 4096));
    assert.ok(new Set(evidence.frames.map(frame => frame.hash)).size >= 2);
    if (format === "mp4") assert.equal(evidence.frames[0].width, 720);
  });
});

test("Task 15 actual Chrome processes over-32-MiB 132-second video with segmented audio and question focus", { timeout: 80_000 }, async t => {
  const page = await openBrowser(t);
  const evidence = await measure(page, await localMedia("long-frames-audio.mp4"),
    { padMp4: true, question: "请分析 02:02 附近的画面。" });
  assert.equal(evidence.error, undefined, evidence.error);
  assert.equal(evidence.status, 200);
  assert.ok(evidence.size > 32 * 1024 * 1024);
  assert.ok(evidence.durationMs >= 131_000);
  assert.equal(evidence.audioStatus, "included");
  assert.ok(evidence.audio.length >= 2);
  assert.ok(evidence.audio.every((clip, index, clips) => clip.nonSilent && clip.bytes <= 8 * 1024 * 1024
    && clip.durationMs <= 120_000 && (!index || clip.startMs >= clips[index - 1].startMs + clips[index - 1].durationMs)));
  assert.ok(evidence.audio.at(-1).startMs + evidence.audio.at(-1).durationMs >= 131_000);
  assert.ok(evidence.frames.length > 6 && evidence.frames.some(frame => frame.atMs === 122_000));
  assert.ok(evidence.privateChunks >= 5, "Large derived evidence uses the native staged upload protocol");
  assert.ok(evidence.bytes < evidence.size);
});

test("Task 15 actual Chrome distinguishes missing or unsupported audio and rejects invalid/cancelled media", { timeout: 40_000 }, async t => {
  const page = await openBrowser(t);
  const silent = await measure(page, await localMedia("silent.mp4"));
  assert.equal(silent.audioStatus, "absent");
  assert.deepEqual(silent.audio, []);
  const supported = await localMedia("frames-audio.mp4");
  const unavailable = await measure(page, supported, { audioOff: true });
  assert.equal(unavailable.audioStatus, "unsupported");
  assert.deepEqual(unavailable.audio, []);
  assert.ok(unavailable.partial && unavailable.frames.length);
  assert.deepEqual(await measure(page, { name: "malformed.mp4", bytes: Buffer.from("not a container").toString("base64") }),
    { error: "VIDEO_FORMAT_UNSUPPORTED" });
  assert.deepEqual(await measure(page, supported, { name: "renamed.gif" }), { error: "VIDEO_FORMAT_UNSUPPORTED" });
  assert.deepEqual(await measure(page, supported, { abort: true }), { error: "AbortError" });
});
