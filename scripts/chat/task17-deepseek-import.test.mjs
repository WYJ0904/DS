import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const bundled = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
    loader: "ts",
    contents: `
      import { openDeepSeekHistoryZip, previewDeepSeekHistorySessionJson, previewDeepSeekHistoryZip } from "./server/ds-history-import/preview";
      export { openDeepSeekHistoryZip, previewDeepSeekHistorySessionJson, previewDeepSeekHistoryZip };
      export { deepSeekV3Limits } from "./server/ds-history-import/deepseek-v3";
      export default {
        async fetch(request: Request) {
          const bytes = new Uint8Array(await request.arrayBuffer());
          return Response.json(await previewDeepSeekHistoryZip(bytes));
        }
      };
    `,
  },
  bundle: true, write: false, format: "esm", platform: "browser",
});
const moduleText = bundled.outputFiles[0].text;
const { openDeepSeekHistoryZip, previewDeepSeekHistorySessionJson: previewJson,
  previewDeepSeekHistoryZip: previewZip, deepSeekV3Limits } =
  await import("data:text/javascript;base64," + Buffer.from(moduleText).toString("base64"));

const invalid = { code: "INVALID_DEEPSEEK_ARCHIVE" };
const unsupported = { code: "UNSUPPORTED_DEEPSEEK_EXPORT" };
const tooLarge = { code: "DEEPSEEK_EXPORT_TOO_LARGE" };
const encoder = new TextEncoder();
const json = value => encoder.encode(JSON.stringify(value));

const id = "f2c317be-06bc-4438-bffa-a55d2d21c555";
const secondId = "32da3003-4aab-49ad-a250-2a1bf4a99120";
const earlier = "2026-11-18T10:00:00.000Z";
const later = "2026-11-18T10:00:01.000Z";

function message(id, parent_id, role, fragments, inserted_at = later) {
  return {
    id, parent_id, role, fragments, inserted_at, status: "FINISHED",
    thinking_enabled: role === "ASSISTANT", search_enabled: false, accumulated_token_usage: id,
  };
}

function session(sessionId = id) {
  return {
    id: sessionId, title: "独立的合成导出对话", pinned: true, current_message_id: 3, inserted_at: earlier, updated_at: later,
    messages: [
      message(3, 1, "ASSISTANT", [
        { type: "THINK", content: "合成思考内容", elapsed_secs: null },
        { type: "RESPONSE", content: "保留选择的分支" },
        { type: "SYNTHETIC_UNKNOWN_FRAGMENT", content: "不可解释的扩展字段", field: { untouched: true } },
        { type: "FILE", files: null },
      ], earlier),
      message(5, 4, "USER", [{ type: "REQUEST", content: "另一条分支中的问题" }]),
      message(1, null, "USER", [{ type: "REQUEST", content: "原始问题" }]),
      message(4, 1, "ASSISTANT", [{ type: "RESPONSE", content: "恢复出的旧回复" }]),
      message(2, 1, "ASSISTANT", [{ type: "RESPONSE", content: "选择的早期回复" }]),
    ],
  };
}

function zipParts(entries, { comment = "", split = false, zip64 = false } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const { name, body, segments, method = 0, descriptor, flags = 0, localName = name, badCrc = false } = entry;
    const originals = segments ?? [Buffer.isBuffer(body) ? body : Buffer.from(body)];
    const expandedSize = originals.reduce((total, part) => total + part.length, 0);
    const declaredSize = entry.declaredSize ?? expandedSize;
    assert.ok(!segments || method === 0);
    const filename = Buffer.from(name);
    const localFilename = Buffer.from(localName);
    const encodedParts = method === 8 ? [deflateRawSync(body)] : originals;
    const compressedSize = encodedParts.reduce((total, part) => total + part.length, 0);
    const bits = flags | 0x0800 | (descriptor ? 8 : 0);
    const crc = originals.reduce((value, part) => crc32(part, value), 0);
    const checksum = badCrc ? (crc ^ 1) >>> 0 : crc;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(bits, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(descriptor ? 0 : checksum, 14);
    local.writeUInt32LE(descriptor ? 0 : compressedSize, 18);
    local.writeUInt32LE(descriptor ? 0 : declaredSize, 22);
    local.writeUInt16LE(localFilename.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(bits, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);

    const descriptorFields = Buffer.alloc(descriptor === "signed" ? 16 : descriptor === "unsigned" ? 12 : 0);
    if (descriptor) {
      const skip = descriptor === "signed" ? 4 : 0;
      if (skip) descriptorFields.writeUInt32LE(0x08074b50, 0);
      descriptorFields.writeUInt32LE(checksum, skip);
      descriptorFields.writeUInt32LE(compressedSize, skip + 4);
      descriptorFields.writeUInt32LE(declaredSize, skip + 8);
    }
    localParts.push(local, localFilename, ...encodedParts, descriptorFields);
    centralParts.push(central, filename);
    offset += local.length + localFilename.length + compressedSize + descriptorFields.length;
  }

  const end = Buffer.alloc(22);
  const commentBytes = Buffer.from(comment);
  end.writeUInt32LE(0x06054b50, 0);
  if (split) end.writeUInt16LE(1, 4);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 8);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
  end.writeUInt32LE(centralParts.reduce((size, part) => size + part.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(commentBytes.length, 20);
  return [...localParts, ...centralParts, end, commentBytes];
}

function zip(entries, options) {
  return Buffer.concat(zipParts(entries, options));
}

function rangeSource(parts) {
  const records = [];
  const reads = [];
  let size = 0;
  for (const bytes of parts) {
    records.push({ offset: size, next: size + bytes.length, bytes });
    size += bytes.length;
  }
  return {
    size,
    reads,
    async read(offset, length) {
      const output = new Uint8Array(length);
      const end = offset + length;
      assert.ok(offset >= 0 && end <= size);
      reads.push({ offset, length });
      for (const record of records) {
        if (record.offset >= end) break;
        if (record.next <= offset) continue;
        const first = Math.max(offset, record.offset);
        const last = Math.min(end, record.next);
        output.set(record.bytes.subarray(first - record.offset, last - record.offset), first - offset);
      }
      return output;
    },
  };
}

function sessionPath(sessionId) {
  return "chat_sessions/" + sessionId + ".json";
}

function exportEntries({ sessions = [session()], exportVersion = 3, indexCounts = [], sessionOptions = {} } = {}) {
  return [
    { name: "manifest.json", body: json({ export_format_version: exportVersion }) },
    { name: "chat_session_index.json", body: json(sessions.map((item, index) => ({
      id: item.id, title: item.title, message_count: indexCounts[index] ?? item.messages.length, pinned: item.pinned,
      inserted_at: item.inserted_at, updated_at: item.updated_at, export_path: sessionPath(item.id),
    }))) },
    ...sessions.map(item => ({ name: sessionPath(item.id), body: json(item), ...sessionOptions })),
  ];
}

test("standalone DeepSeek v3 session preserves the selected branch, other replies and raw fragment order", async () => {
  const raw = session();
  const original = json(raw);
  const result = await previewJson(original);
  assert.deepEqual(original, json(raw));
  assert.equal(result.id, id);
  assert.equal(result.title, raw.title);
  assert.equal(result.pinned, true);
  assert.deepEqual(result.messages.map(item => item.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(result.messages.map(item => item.sourceOrder), [2, 4, 0, 3, 1]);
  assert.equal(result.currentMessageId, 3);
  assert.deepEqual(result.currentPath, [1, 3]);
  const early = result.messages.find(item => item.id === 3);
  assert.equal(early.insertedAt, earlier);
  assert.deepEqual(early.fragments.map(item => item.type), ["THINK", "RESPONSE", "SYNTHETIC_UNKNOWN_FRAGMENT", "FILE"]);
  assert.deepEqual(early.fragments.map(item => item.status), ["recognized", "recognized", "unknown", "degraded"]);
  assert.deepEqual(early.fragments[2], {
    type: "SYNTHETIC_UNKNOWN_FRAGMENT", status: "unknown", raw: raw.messages[0].fragments[2],
  });
  assert.deepEqual(early.fragments[3].raw, raw.messages[0].fragments[3]);
  const roots = session();
  roots.messages[1].parent_id = null;
  roots.current_message_id = 5;
  assert.deepEqual((await previewJson(json(roots))).currentPath, [5]);
});

test("malformed message graphs fail closed with stable errors", async () => {
  const cases = [
    ["duplicate IDs", raw => { raw.messages[0].id = raw.messages[1].id; }],
    ["missing parent", raw => { raw.messages[0].parent_id = 900; }],
    ["forward parent and cycle", raw => { raw.messages[0].parent_id = 2; raw.messages[4].parent_id = 3; }],
    ["same-role parent", raw => { raw.messages[0].parent_id = 2; }],
    ["assistant root", raw => { raw.messages[4].parent_id = null; }],
    ["missing selected message", raw => { raw.current_message_id = 900; }],
    ["unsafe ID", raw => { raw.messages[2].id = Number.MAX_SAFE_INTEGER + 1; }],
  ];
  for (const [label, mutate] of cases) {
    const raw = session();
    mutate(raw);
    await assert.rejects(async () => previewJson(json(raw)), invalid, label);
  }
});

test("DeepSeek official v3 ZIP previews STORE/DEFLATE and scopes output to indexed sessions", async () => {
  const first = session();
  const second = { ...structuredClone(first), id: secondId, title: "另一会话" };
  const privateMarker = "SYNTHETIC_ACCOUNT_ENTRY_MUST_NOT_APPEAR";
  const [manifest, ...history] = exportEntries({ sessions: [first, second],
    indexCounts: [9, second.messages.length], sessionOptions: { method: 8, descriptor: "signed" } });
  const archive = zip([
    manifest,
    { name: "user.json", body: encoder.encode(privateMarker + " — deliberately not JSON"), descriptor: "unsigned" },
    ...history,
    { name: "chat_sessions/" + id + "_files/示例.png", body: encoder.encode("synthetic image placeholder") },
  ], { comment: "synthetic export fixture" });
  const preview = await previewZip(archive);
  assert.equal(preview.version, 3);
  assert.deepEqual(preview.index.map(item => item.id), [id, secondId]);
  assert.deepEqual(preview.sessions.map(item => item.id), [id, secondId]);
  assert.deepEqual(preview.sessions[0], await previewJson(json(first)));
  assert.deepEqual(preview.indexCountMismatches, [{ sessionId: id, declared: 9, actual: first.messages.length }]);
  assert.doesNotMatch(JSON.stringify(preview), /SYNTHETIC_ACCOUNT_ENTRY_MUST_NOT_APPEAR|synthetic image placeholder/u);
});

test("official JSON and ZIP readers reject malformed data, mislabeled versions and bounded expansions", async () => {
  const raw = session();
  const fresh = () => exportEntries({ sessions: [raw] });
  assert.deepEqual((await previewZip(zip(fresh()))).sessions[0], await previewJson(json(raw)));
  const cases = [
    ["damaged ZIP", () => zip(fresh()).subarray(0, 33), invalid],
    ["manifest is not first on disk", () => {
      const [manifest, ...history] = fresh();
      return zip([...history, manifest]);
    }, invalid],
    ["duplicate path", () => zip([...fresh(), fresh()[2]]), invalid],
    ["selected CRC mismatch", () => zip(fresh().map((entry, index) => index === 2 ? { ...entry, badCrc: true } : entry)), invalid],
    ["different local file name", () => zip(fresh().map((entry, index) => index === 2 ? {
      ...entry, localName: sessionPath(secondId),
    } : entry)), invalid],
    ["unsupported compression", () => zip(fresh().map((entry, index) => index === 2 ? { ...entry, method: 12 } : entry)), unsupported],
    ["encrypted entry", () => zip(fresh().map((entry, index) => index === 2 ? { ...entry, flags: 1 } : entry)), unsupported],
    ["split archive", () => zip(fresh(), { split: true }), unsupported],
    ["ZIP64 footer", () => zip(fresh(), { zip64: true }), unsupported],
    ["traversal outside selected paths", () => zip([...fresh(), { name: "../user.json", body: json({}) }]), invalid],
    ["missing indexed session", () => zip(fresh().slice(0, 2)), invalid],
    ["unindexed session", () => zip([...fresh(), { name: sessionPath(secondId), body: json(session(secondId)) }]), invalid],
    ["archive advertises another export version", () => zip(exportEntries({ sessions: [raw], exportVersion: 2 })), unsupported],
    ["oversized selected JSON declaration", () => zip(fresh().map((entry, index) => index === 2 ? {
      ...entry, method: 8, declaredSize: 4 * 1024 * 1024 + 1,
    } : entry)), tooLarge],
  ];
  for (const [label, fixture, expected] of cases) await assert.rejects(async () => previewZip(fixture()), expected, label);
  await assert.rejects(async () => previewJson(new Uint8Array([0xff, 0xfe, 0x7b])), invalid);
  await assert.rejects(async () => previewJson(new Uint8Array(8 * 1024 * 1024 + 1)), tooLarge);
  await assert.rejects(async () => previewJson(json([{ messages: [], title: "third-party archive" }])), unsupported);
  const longSession = { ...raw, messages: Array.from({ length: deepSeekV3Limits.messagesPerSession + 1 },
    (_, index) => message(index, null, "USER", [])) };
  await assert.rejects(async () => previewJson(json(longSession)), tooLarge);
});

test("Workerd reads a DEFLATE export without storage or outbound access", { timeout: 15000 }, async t => {
  const raw = session();
  const archive = zip(exportEntries({ sessions: [raw], sessionOptions: { method: 8, descriptor: "unsigned" } }));
  const outbound = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: moduleText, compatibilityDate: "2026-11-18", cf: false,
    outboundService: request => { outbound.push(request.url); return new Response(null, { status: 503 }); },
  }));
  t.after(() => mf.dispose());
  const response = await mf.dispatchFetch("https://synthetic-import.example.test/preview", { method: "POST", body: archive });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), await previewZip(archive));
  assert.deepEqual(outbound, []);
});

test("bounded ranges read all official-shaped sessions from a ZIP32 larger than 256 MiB", async t => {
  const sessions = Array.from({ length: 566 }, (_, index) => session(`synthetic-session-${index}`));
  const [manifest, index, ...conversations] = exportEntries({ sessions, sessionOptions: { method: 8, descriptor: "signed" } });
  const file = Buffer.alloc(480 * 1024, 21);
  const largeFile = Buffer.alloc(9_246_943, 32);
  const attachmentId = "a11d6bce-f854-4b50-8d25-fba608b3a0f1";
  const attachmentPath = `chat_sessions/${sessions[0].id}_files/${attachmentId}_截图-é.png`;
  const attachments = Array.from({ length: 576 }, (_, cursor) => ({
    name: cursor === 0 ? attachmentPath : `chat_sessions/${sessions[cursor % sessions.length].id}_files/${cursor}_说明.png`,
    body: cursor === 1 ? largeFile : file,
    descriptor: cursor % 2 ? "unsigned" : "signed",
  }));
  const source = rangeSource(zipParts([
    { ...manifest, descriptor: "signed" },
    { name: "user.json", body: json({ synthetic: true }), method: 8, descriptor: "signed" },
    ...conversations,
    { ...index, method: 8, descriptor: "unsigned" },
    ...attachments,
    { name: `chat_sessions/${sessions.at(-1).id}_files/secondary-example.png`,
      body: Uint8Array.of(1, 2, 3), method: 8, descriptor: "signed" },
  ]));
  assert.ok(source.size >= 278 * 1024 * 1024 && source.size < 280 * 1024 * 1024);
  const archive = await openDeepSeekHistoryZip(source);
  assert.equal(archive.entryCount, 1146);
  assert.equal(archive.version, 3);
  assert.equal(archive.index.length, 566);
  assert.ok(source.reads.reduce((total, entry) => total + entry.length, 0) < 256 * 1024);
  for (let start = 0; start < archive.entryCount; start += 8) {
    await archive.validateEntries(start, Math.min(8, archive.entryCount - start));
  }
  let userMessages = 0;
  let assistantMessages = 0;
  let branches = 0;
  for (const [ordinal, sessionEntry] of archive.index.entries()) {
    const parsed = await archive.readSession(sessionEntry.id);
    assert.deepEqual(parsed, previewJson(json(sessions[ordinal])));
    assert.deepEqual(parsed.currentPath, [1, 3]);
    assert.deepEqual(parsed.messages.map(message => message.parentId), [null, 1, 1, 1, 4]);
    const parents = new Set(parsed.messages.map(message => message.parentId));
    branches += parsed.messages.filter(message => !parents.has(message.id)).length;
    userMessages += parsed.messages.filter(message => message.role === "USER").length;
    assistantMessages += parsed.messages.filter(message => message.role === "ASSISTANT").length;
  }
  assert.deepEqual({ branches, userMessages, assistantMessages }, { branches: 1698, userMessages: 1132, assistantMessages: 1698 });
  const attachment = archive.attachment(sessions[0].id, attachmentPath.normalize("NFC"), attachmentId);
  assert.equal(attachment.size, file.length);
  assert.deepEqual(await attachment.read(), new Uint8Array(file));
  assert.equal(archive.attachment(sessions[1].id, attachmentPath, attachmentId), null);
  assert.equal(archive.attachment(sessions[0].id, attachmentPath, "mismatched-id"), null);
  const largestRange = Math.max(...source.reads.map(read => read.length));
  const bytesRead = source.reads.reduce((total, entry) => total + entry.length, 0);
  assert.ok(largestRange < 512 * 1024);
  assert.ok(bytesRead < 2 * 1024 * 1024);
  t.diagnostic(JSON.stringify({ syntheticArchiveBytes: source.size, entries: archive.entryCount,
    sessions: archive.index.length, userMessages, assistantMessages, branches, largestRange, bytesRead }));
});

test("v3 archive preserves older official variants and raw tools, Markdown and template replies", async () => {
  const raw = session();
  const fileId = "614ab372-2dd4-4282-a51e-e7ef08cc81b2";
  const includedPath = `chat_sessions/${id}_files/${fileId}_有原件.png`;
  const missingPath = `chat_sessions/${id}_files/other-file_缺失.png`;
  delete raw.current_message_id;
  const assistant = raw.messages[0];
  assistant.fragments = [
    { type: "THINK", content: "🧪 思考" },
    { type: "RESPONSE", content: "🧪 甲\n\n| A | B |\n|--|--|\n| x | y |\n\n```js\n" + "const x = 1;\n".repeat(1024) + "```" },
    { type: "TOOL_SEARCH", queries: ["查询"], results: [{ url: "https://example.test/搜索" }] },
    { type: "TOOL_OPEN", status: "FINISHED", url: "https://example.test/打开" },
    { type: "READ_LINK", results: [{ url: "https://example.test/原文", title: "保留来源" }] },
  ];
  delete assistant.search_enabled;
  delete assistant.thinking_enabled;
  delete assistant.accumulated_token_usage;
  raw.messages[3].status = "FAILED";
  raw.messages[3].fragments = [{ type: "TEMPLATE_RESPONSE", content: "历史错误模板" }];
  raw.messages[2].fragments.push({
    type: "FILE",
    files: [
      { id: fileId, file_name: "有原件.png", file_size: 4, is_image: true, export_path: includedPath },
      { id: "other-file", file_name: "缺失.png", is_image: true, export_path: missingPath },
    ],
  });
  const [manifest, index, ...history] = exportEntries({ sessions: [raw] });
  index.body = json([{ id, inserted_at: earlier, updated_at: later, export_path: sessionPath(id) }]);
  delete raw.updated_at;
  history[0].body = json(raw);
  const archive = await openDeepSeekHistoryZip(rangeSource(zipParts([
    manifest, ...history, index, { name: includedPath, body: Uint8Array.of(1, 2, 3, 4) },
  ])));
  const parsed = await archive.readSession(id);
  assert.equal(archive.index[0].messageCount, null);
  assert.equal(parsed.updatedAt, later);
  assert.equal(parsed.currentMessageFallback, true);
  assert.deepEqual(parsed.currentPath, [1, 4, 5]);
  const parsedAssistant = parsed.messages.find(message => message.id === assistant.id);
  assert.equal(parsedAssistant.accumulatedTokenUsage, null);
  assert.equal(parsedAssistant.thinkingEnabled, null);
  assert.equal(parsedAssistant.searchEnabled, null);
  assert.deepEqual(parsedAssistant.fragments.map(fragment => fragment.status), Array(5).fill("recognized"));
  assert.deepEqual(parsedAssistant.fragments.map(fragment => fragment.raw), assistant.fragments);
  assert.equal(parsed.messages[3].status, "FAILED");
  assert.equal(parsed.messages[3].fragments[0].type, "TEMPLATE_RESPONSE");
  assert.equal(parsed.messages[0].fragments[1].status, "recognized");
  assert.equal(archive.attachment(id, missingPath, "other-file"), null);
  assert.deepEqual(await archive.attachment(id, includedPath, fileId).read(), Uint8Array.of(1, 2, 3, 4));
});

test("range reader enforces entry limits and verifies referenced payloads", async () => {
  const entries = exportEntries();
  const open = items => openDeepSeekHistoryZip(rangeSource(zipParts(items)));
  const corrupt = { ...entries[2], badCrc: true, descriptor: "signed" };
  await assert.rejects(async () => (await open([...entries.slice(0, 2), corrupt])).readSession(id), invalid);
  const mismatch = JSON.parse(new TextDecoder().decode(entries[1].body));
  mismatch[0].export_path = sessionPath(secondId);
  await assert.rejects(open([entries[0], { ...entries[1], body: json(mismatch) }, entries[2]]), invalid);
  const oversized = { ...entries[2], body: Buffer.alloc(8 * 1024 * 1024 + 1) };
  await assert.rejects(async () => (await open([...entries.slice(0, 2), oversized])).readSession(id), tooLarge);
  const compressionLimit = { ...entries[2], body: Buffer.alloc(1024 * 1024), method: 8 };
  await assert.rejects(open([...entries.slice(0, 2), compressionLimit]), tooLarge);
  const attachment = { name: `chat_sessions/${id}_files/example-é.png`, body: Uint8Array.of(1, 2, 3, 4) };
  await assert.rejects(open([...entries, attachment, { ...attachment, name: attachment.name.normalize("NFD") }]), invalid);
  const raw = session();
  let nested = 17;
  for (let level = 0; level < 65; level++) nested = { nested };
  raw.messages[0].fragments.push({ type: "FUTURE", nested });
  await assert.rejects(async () => previewJson(json(raw)), tooLarge);
});

test("standalone and staged JSON can contain more than 4 MiB of conversation text", async () => {
  const raw = session();
  raw.messages = Array.from({ length: 6 }, (_, index) => {
    const role = index % 2 ? "ASSISTANT" : "USER";
    return message(index + 1, index || null, role, [
      { type: role === "USER" ? "REQUEST" : "RESPONSE", content: (index + "abc").repeat(200_000) },
    ]);
  });
  raw.current_message_id = raw.messages.length;
  const bytes = json(raw);
  assert.ok(bytes.length > 4 * 1024 * 1024);
  const parsed = previewJson(bytes);
  const archive = await openDeepSeekHistoryZip(rangeSource(zipParts(exportEntries({ sessions: [raw] }))));
  assert.deepEqual(await archive.readSession(raw.id), parsed);
  assert.deepEqual(parsed.currentPath, [1, 2, 3, 4, 5, 6]);
});

const mebibyte = 1024 * 1024;

async function streamedDigest(stream) {
  const reader = stream.getReader();
  const digest = createHash("sha256");
  let length = 0;
  let largest = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) return { length, largest, sha256: digest.digest("hex") };
      digest.update(item.value);
      length += item.value.byteLength;
      largest = Math.max(largest, item.value.byteLength);
    }
  } finally {
    reader.releaseLock();
  }
}

test("100 MiB STORE attachment is read in 1 MiB ranges and over-limit originals stay out of chat import", async () => {
  const supportedName = `chat_sessions/${id}_files/allowed.png`;
  const oversizedName = `chat_sessions/${id}_files/oversized.jpeg`;
  const sample = randomBytes(mebibyte);
  const segments = Array(100).fill(sample);
  const archiveSource = rangeSource(zipParts([
    ...exportEntries(),
    { name: supportedName, segments, descriptor: "unsigned" },
    { name: oversizedName, segments: [...segments, Buffer.of(255)], descriptor: "signed" },
  ]));
  assert.ok(archiveSource.size > 200 * mebibyte);
  const archive = await openDeepSeekHistoryZip(archiveSource);
  assert.equal(archive.index.length, 1);
  await archive.validateEntries(0, archive.entryCount);
  assert.deepEqual((await archive.readSession(id)).currentPath, [1, 3]);
  const large = archive.attachment(id, supportedName);
  const oversized = archive.attachment(id, oversizedName);
  assert.equal(large.size, 100 * mebibyte);
  assert.equal(large.blocked, undefined);
  assert.equal(oversized.blocked, "size_limit");
  const priorCount = archiveSource.reads.length;
  await assert.rejects(large.read(), tooLarge);
  await assert.rejects(oversized.openStream(), tooLarge);
  assert.equal(archiveSource.reads.length, priorCount);
  const cancelled = (await large.openStream()).getReader();
  const beforeChunk = archiveSource.reads.length;
  assert.equal((await cancelled.read()).value.byteLength, mebibyte);
  await cancelled.cancel();
  cancelled.releaseLock();
  assert.equal(archiveSource.reads.length, beforeChunk + 1);

  const result = await streamedDigest(await large.openStream());
  const expected = createHash("sha256");
  for (const bytes of segments) expected.update(bytes);
  assert.deepEqual(result, { length: 100 * mebibyte, largest: mebibyte, sha256: expected.digest("hex") });
  assert.ok(archiveSource.reads.every(range => range.length <= mebibyte));

  const unapproved = { name: `chat_sessions/${id}_files/unsupported.dat`, segments: segments.slice(0, 33) };
  await assert.rejects(openDeepSeekHistoryZip(rangeSource(zipParts([...exportEntries(), unapproved]))), tooLarge);
});

test("DEFLATE image streams keep ZIP expansion checks, exact bytes and CRC at EOF", async () => {
  const name = `chat_sessions/${id}_files/expanded.webp`;
  const data = randomBytes(33 * mebibyte);
  const image = { name, body: data, method: 8, descriptor: "signed" };
  const opening = async attachment => {
    const source = rangeSource(zipParts([...exportEntries(), attachment]));
    const archive = await openDeepSeekHistoryZip(source);
    return { archive, source, attachment: archive.attachment(id, attachment.name) };
  };
  const accepted = await opening(image);
  const result = await streamedDigest(await accepted.attachment.openStream());
  assert.equal(result.length, data.length);
  assert.equal(result.sha256, createHash("sha256").update(data).digest("hex"));
  assert.ok(result.largest <= mebibyte && accepted.source.reads.every(range => range.length <= mebibyte));
  const corrupted = await opening({ ...image, body: Buffer.alloc(65 * 1024, 1), badCrc: true, method: 0 });
  await assert.rejects(async () => streamedDigest(await corrupted.attachment.openStream()), invalid);
  const miscount = await opening({ ...image, body: randomBytes(128 * 1024), declaredSize: 64 * 1024 });
  await assert.rejects(async () => streamedDigest(await miscount.attachment.openStream()), invalid);

  const excessiveCompression = await opening({ ...image, body: Buffer.alloc(1024 * 1024) });
  assert.equal(excessiveCompression.attachment.blocked, "compression_limit");
  await assert.rejects(excessiveCompression.attachment.openStream(), tooLarge);
  assert.deepEqual((await excessiveCompression.archive.readSession(id)).currentPath, [1, 3]);
  await assert.rejects(opening({ ...image, body: Buffer.of(1), declaredSize: 2048 * mebibyte + 1 }), tooLarge);
});
