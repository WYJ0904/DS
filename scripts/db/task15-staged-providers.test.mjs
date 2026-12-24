import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { fixtureOfficeZip, fixturePdf, proDocumentFixtures } from "../chat/task14-documents-fixture.mjs";

const resolveDir = fileURLToPath(new URL("../../", import.meta.url));
const signal = new AbortController().signal;
const bytes = value => Buffer.isBuffer(value) ? value : Buffer.from(value);

function source(data, chunkBytes = 17) {
  const content = bytes(data);
  return {
    bytes: content.length,
    async read(offset, length) {
      assert.ok(length <= 1024 * 1024, "validation must use bounded ranges");
      return content.subarray(offset, offset + length);
    },
    stream() {
      let offset = 0;
      return new ReadableStream({
        pull(controller) {
          if (offset === content.length) controller.close();
          else {
            const next = Math.min(content.length, offset + chunkBytes);
            controller.enqueue(content.subarray(offset, next));
            offset = next;
          }
        },
      });
    },
  };
}

function sparseCompound(size, streamName) {
  const sectorBytes = 512, sectors = size / sectorBytes - 1, width = sectorBytes / 4;
  const fatCount = Math.ceil(sectors / width);
  const difatCount = Math.ceil((fatCount - 109) / (width - 1));
  const directory = fatCount + difatCount;
  const chunks = new Map();
  const header = Buffer.alloc(sectorBytes);
  Buffer.from("d0cf11e0a1b11ae1", "hex").copy(header);
  for (const [offset, number] of [[26, 3], [28, 0xfffe], [30, 9], [32, 6]]) header.writeUInt16LE(number, offset);
  for (const [offset, number] of [[44, fatCount], [48, directory], [56, 4096],
    [68, fatCount], [72, difatCount]]) header.writeUInt32LE(number, offset);
  for (let index = 0; index < 109; index++) header.writeUInt32LE(index, 76 + 4 * index);
  chunks.set(0, header);
  let next = 109;
  for (let index = 0; index < difatCount; index++) {
    const sector = Buffer.alloc(sectorBytes, 0xff);
    for (let at = 0; at < width - 1 && next < fatCount; at++) sector.writeUInt32LE(next++, at * 4);
    sector.writeUInt32LE(index === difatCount - 1 ? 0xfffffffe : fatCount + index + 1, sectorBytes - 4);
    chunks.set((fatCount + index + 1) * sectorBytes, sector);
  }
  const directoryFat = Buffer.alloc(sectorBytes, 0xff);
  directoryFat.writeUInt32LE(0xfffffffe, (directory % width) * 4);
  chunks.set((Math.floor(directory / width) + 1) * sectorBytes, directoryFat);
  const records = Buffer.alloc(sectorBytes);
  function entry(offset, type, name, first, length) {
    const encoded = Buffer.from(name + "\0", "utf16le");
    encoded.copy(records, offset);
    records.writeUInt16LE(encoded.byteLength, offset + 64);
    records.writeUInt8(type, offset + 66);
    records.writeUInt32LE(first, offset + 116);
    records.writeUInt32LE(length, offset + 120);
  }
  entry(0, 5, "Root Entry", 0xfffffffe, 0);
  entry(128, 2, streamName, directory + 1, size / 2);
  chunks.set((directory + 1) * sectorBytes, records);
  return {
    bytes: size,
    async read(offset, length) {
      assert.ok(length <= 1024 * 1024, "compound metadata reads must remain bounded");
      const data = Buffer.alloc(length);
      for (const [at, block] of chunks) {
        const start = Math.max(at, offset), end = Math.min(at + block.length, offset + length);
        if (end > start) block.copy(data, start - offset, start - at, end - at);
      }
      return data;
    },
    stream() { assert.fail("compound validation does not read document contents"); },
  };
}

function storedZip(parts) {
  const bodies = [], entries = [];
  let offset = 0;
  for (const [name, text] of parts) {
    const key = Buffer.from(name), data = Buffer.from(text);
    const crc = crc32(data);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    central.writeUInt32LE(0x02014b50);
    local.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    local.writeUInt32LE(crc, 14);
    central.writeUInt32LE(crc, 16);
    for (const field of [18, 22]) local.writeUInt32LE(data.byteLength, field);
    for (const field of [20, 24]) central.writeUInt32LE(data.byteLength, field);
    local.writeUInt16LE(key.byteLength, 26);
    central.writeUInt16LE(key.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    bodies.push(local, key, data);
    entries.push(central, key);
    offset += local.byteLength + key.byteLength + data.byteLength;
  }
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  for (const field of [8, 10]) footer.writeUInt16LE(parts.length, field);
  footer.writeUInt32LE(entries.reduce((sum, entry) => sum + entry.byteLength, 0), 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...bodies, ...entries, footer]);
}

test("staged format validation checks expanded Office content, PDF actions, and split multibyte text", async () => {
  const { outputFiles } = await build({
    stdin: { resolveDir, contents: 'export * from "./server/ds-files/formats";' },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  const { detectStagedChatFile, identifyChatFileName } = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
  for (const fixture of proDocumentFixtures()) {
    const detected = await detectStagedChatFile(fixture.name, source(fixture.buffer), signal);
    assert.equal(detected.mime, fixture.mimeType);
    assert.equal(detected.format, fixture.format);
  }
  assert.deepEqual(identifyChatFileName("  报告.PDF "), { name: "报告.PDF", format: "pdf" });
  assert.throws(() => identifyChatFileName("../report.pdf"), { code: "FILE_FORMAT_UNSUPPORTED" });
  assert.equal((await detectStagedChatFile("备忘.txt", source("日本語 🪴", 1), signal)).format, "txt");
  await assert.rejects(() => detectStagedChatFile("invalid.txt", source(Buffer.from([0xf0, 0x9f]), 1), signal),
    { code: "FILE_FORMAT_UNSUPPORTED" });
  await assert.rejects(() => detectStagedChatFile("active.pdf", source(
    "%PDF-1.7\n1 0 obj\n<< /#4fpenAction 2 0 R >>\nendobj\n%%EOF\n", 4
  ), signal), { code: "FILE_FORMAT_UNSUPPORTED" });
  await assert.rejects(() => detectStagedChatFile("too-many-pages.pdf", source(
    "%PDF-1.7\n" + "<< /Type /Page >>\n".repeat(1001) + "%%EOF\n", 137
  ), signal), { code: "FILE_PARSE_LIMIT" });

  const bad = [
    fixtureOfficeZip({ "word/document.xml": "<document/>", "word/../evil": "content" }),
    fixtureOfficeZip({ "word/document.xml": "<document/>", "word/vbaProject.bin": "content" }),
    fixtureOfficeZip({
      "word/document.xml": "<document/>",
      "word/_rels/document.xml.rels": '<Relationships><Relationship Type="custom" TargetMode="External" Target="https://example.invalid"/></Relationships>',
    }),
    fixtureOfficeZip({
      "word/document.xml": '<document><fldSimple instr="DDEAUTO unsafe"/></document>',
    }),
    fixtureOfficeZip({ "word/document.xml": '<!DOCTYPE document [<!ENTITY x "expanded">]><document>&x;</document>' }),
    fixtureOfficeZip({ "word/document.xml": "<document/>" }, true),
  ];
  for (const content of bad) {
    await assert.rejects(() => detectStagedChatFile("unsafe.docx", source(content), signal), { code: "FILE_FORMAT_UNSUPPORTED" });
  }
  const bomb = fixtureOfficeZip({ "word/document.xml": "<document>" + "a".repeat(100_000) + "</document>" });
  await assert.rejects(() => detectStagedChatFile("archive-bomb.docx", source(bomb), signal), { code: "FILE_PARSE_LIMIT" });
});

test("unified staging uses official image, Office, text, spreadsheet and ebook byte limits", async () => {
  const { outputFiles } = await build({
    stdin: { resolveDir, contents: 'export * from "./server/ds-files/formats"; export { unifiedFileByteLimit, unifiedFormats } from "./server/ds-files/unified-results";' },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  const { detectStagedChatFile, unifiedFileByteLimit, unifiedFormats } = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
  const mib = 1024 * 1024;
  for (const ext of ["pdf", "doc", "docx", "ppt", "pptx"]) assert.equal(unifiedFileByteLimit(ext, true, true), 100 * mib);
  for (const ext of ["png", "jpeg", "gif", "webp"]) assert.equal(unifiedFileByteLimit(ext, true, true), 64 * mib);
  for (const ext of ["txt", "csv", "xlsx", "xls", "epub", "mobi", "json", "ts"]) {
    assert.equal(unifiedFileByteLimit(ext, true, true), 32 * mib);
    assert.ok(unifiedFormats(true, true).includes(ext));
  }
  assert.equal(unifiedFileByteLimit("epub", true, false), 0);
  assert.equal(unifiedFileByteLimit("txt", false, false), 64 * 1024);
  for (const [ext, stream] of [["doc", "WordDocument"], ["ppt", "PowerPoint Document"], ["xls", "Workbook"]]) {
    const found = await detectStagedChatFile("exact." + ext, sparseCompound((ext === "xls" ? 32 : 100) * mib, stream), signal);
    assert.equal(found.format, ext);
  }
  await assert.rejects(() => detectStagedChatFile("wrong.ppt", sparseCompound(100 * mib, "WordDocument"), signal),
    { code: "FILE_FORMAT_UNSUPPORTED" });
  const textChunk = Buffer.alloc(mib, 97);
  assert.equal((await detectStagedChatFile("large.log", {
    bytes: 32 * mib,
    read: async () => assert.fail("text validation should stream"),
    stream() {
      let remaining = 32;
      return new ReadableStream({ pull(controller) { if (remaining-- > 0) controller.enqueue(textChunk); else controller.close(); } });
    },
  }, signal)).kind, "text");
  const contents = [["mimetype", "application/epub+zip"], ["META-INF/container.xml", "<container/>"]];
  assert.equal((await detectStagedChatFile("book.epub", source(storedZip(contents)), signal)).format, "epub");
  await assert.rejects(() => detectStagedChatFile("wrong.epub", source(storedZip(contents.toReversed())), signal),
    { code: "FILE_FORMAT_UNSUPPORTED" });
  const mobi = Buffer.alloc(106);
  mobi.write("BOOKMOBI", 60);
  mobi.writeUInt16BE(1, 76);
  mobi.writeUInt32BE(86, 78);
  mobi.write("MOBI", 102);
  assert.equal((await detectStagedChatFile("book.mobi", source(mobi), signal)).format, "mobi");
  mobi.writeUInt16BE(2, 98);
  await assert.rejects(() => detectStagedChatFile("encrypted.mobi", source(mobi), signal), { code: "FILE_FORMAT_UNSUPPORTED" });
});

test("Workerd relays exact fixed-length Files API bodies to DeepSeek and Gemini using only mock upstreams", async t => {
  const fixture = fixturePdf();
  const hash = createHash("sha256").update(fixture).digest("base64url");
  const id = "5dddc150-1bc0-4dfd-8734-42fe58a0c1de";
  const { outputFiles } = await build({
    stdin: { resolveDir, contents: `
      import { uploadDeepSeekFile } from "./server/ds-files/deepseek";
      import { uploadGeminiFile } from "./server/ds-files/gemini";
      import { detectStagedChatFile } from "./server/ds-files/formats";
      export default {
        async fetch(request) {
          const data = new Uint8Array(await request.arrayBuffer());
          const id = "${id}";
          const mime = "application/pdf";
          const dispatchedAt = Math.floor(Date.now() / 1000);
          const source = {
            bytes: data.length,
            read: async () => { throw new Error("Provider should use the stream"); },
            stream() {
              let offset = 0;
              return new ReadableStream({
                pull(controller) {
                  if (offset === data.length) controller.close();
                  else {
                    const next = Math.min(data.length, offset + 19);
                    controller.enqueue(data.subarray(offset, next));
                    offset = next;
                  }
                },
              });
            },
          };
          await detectStagedChatFile("receipt.pdf", {
            ...source,
            read: async (offset, length) => data.subarray(offset, offset + length),
          }, request.signal);
          const path = new URL(request.url).pathname;
          if (path === "/gemini") {
            return Response.json(await uploadGeminiFile("synthetic-only", {
              id, dispatchedAt, bytes: source.bytes, mime, contentHash: "${hash}",
            }, source, request.signal));
          }
          return Response.json(await uploadDeepSeekFile(path === "/redirect" ? "redirect-only" : "synthetic-only", {
            id, dispatchedAt, bytes: source.bytes, format: "pdf", purpose: "text_recognition",
          }, source, mime, request.signal));
        },
      };
    ` },
    bundle: true, write: false, format: "esm",
  });
  const calls = [];
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: "2026-11-18",
    outboundService: async request => {
      const url = new URL(request.url);
      calls.push(url.origin);
      assert.equal(request.method, "POST");
      const now = Math.floor(Date.now() / 1000);
      if (url.hostname === "api.deepseek.com") {
        assert.equal(url.pathname, "/files");
        if (request.headers.get("Authorization") === "Bearer redirect-only") {
          return Response.redirect("https://forbidden.invalid/redirect", 307);
        }
        assert.equal(request.headers.get("Authorization"), "Bearer synthetic-only");
        const wire = await request.arrayBuffer();
        assert.equal(Number(request.headers.get("Content-Length")), wire.byteLength);
        const form = await new Response(wire, { headers: {
          "Content-Type": request.headers.get("Content-Type"),
        } }).formData();
        assert.deepEqual([...form.keys()], ["purpose", "expires_after[anchor]", "expires_after[seconds]", "file"]);
        assert.equal(form.get("purpose"), "text_recognition");
        assert.equal(form.get("expires_after[anchor]"), "created_at");
        assert.equal(form.get("expires_after[seconds]"), "3600");
        const file = form.get("file");
        assert.equal(file.name, "ds-" + id + ".pdf");
        assert.equal(file.type, "application/pdf");
        assert.deepEqual(bytes(await file.arrayBuffer()), fixture);
        return Response.json({ id: "file-api-staged-fixture", object: "file", bytes: fixture.length,
          created_at: now, expires_at: now + 3600, filename: file.name, purpose: "text_recognition" });
      }
      assert.equal(url.origin, "https://generativelanguage.googleapis.com");
      assert.equal(url.pathname, "/upload/v1beta/files");
      if (!url.search) {
        assert.equal(request.headers.get("x-goog-api-key"), "synthetic-only");
        assert.equal(request.headers.get("X-Goog-Upload-Protocol"), "resumable");
        assert.equal(request.headers.get("X-Goog-Upload-Header-Content-Length"), String(fixture.length));
        assert.equal(request.headers.get("X-Goog-Upload-Header-Content-Type"), "application/pdf");
        const record = await request.json();
        assert.equal(record.file.name, "files/ds-" + id);
        return new Response(null, { headers: { "X-Goog-Upload-URL": url.origin + url.pathname + "?upload_id=mock-id" } });
      }
      assert.equal(request.headers.get("X-Goog-Upload-Command"), "upload, finalize");
      assert.equal(request.headers.get("Content-Length"), String(fixture.length));
      assert.equal(request.headers.get("X-Goog-Upload-Offset"), "0");
      assert.deepEqual(bytes(await request.arrayBuffer()), fixture);
      const name = "files/ds-" + id;
      return Response.json({ file: { name, uri: url.origin + "/v1beta/" + name, sizeBytes: String(fixture.length),
        mimeType: "application/pdf", state: "ACTIVE", sha256Hash: hash, createTime: new Date(now * 1000).toISOString(),
        expirationTime: new Date((now + 48 * 3600) * 1000).toISOString() } });
    },
  }));
  t.after(() => worker.dispose());
  const post = async path => (await worker.dispatchFetch("https://staged.test" + path, { method: "POST", body: fixture })).json();
  assert.equal((await post("/deepseek")).state, "ready");
  assert.equal((await post("/gemini")).state, "ready");
  assert.equal((await post("/redirect")).state, "unknown");
  assert.deepEqual(calls, ["https://api.deepseek.com", "https://generativelanguage.googleapis.com",
    "https://generativelanguage.googleapis.com", "https://api.deepseek.com"]);
});
