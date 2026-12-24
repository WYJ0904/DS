import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fixtureOfficeZip, fixturePdf, proDocumentFixtures } from "./task14-documents-fixture.mjs";

const bundled = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
    contents: 'export { extractFileText } from "./server/ds-files/local-text"; export { streamGeneration } from "./server/ds-chat/providers";'
      + 'export { detectChatFile, detectStagedChatFile } from "./server/ds-files/formats";' },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { extractFileText, streamGeneration, detectChatFile, detectStagedChatFile } = await import("data:text/javascript;base64," +
  Buffer.from(bundled.outputFiles[0].contents).toString("base64"));
const bytes = buffer => Uint8Array.from(buffer).buffer;

test("PDF admission applies the same page policy before multipart and staged dispatch", async () => {
  const sample = fixturePdf();
  const overLimit = fixturePdf(Array.from({ length: 1_001 }, () => "Fixture page"));
  const source = content => ({
    bytes: content.byteLength,
    stream: () => new Blob([content]).stream(),
    read: async (offset, length) => content.subarray(offset, offset + length),
  });
  assert.deepEqual(detectChatFile("notes.pdf", bytes(sample)), await detectStagedChatFile("notes.pdf", source(sample)));
  assert.throws(() => detectChatFile("notes.pdf", bytes(overLimit)), { code: "FILE_PARSE_LIMIT" });
  await assert.rejects(() => detectStagedChatFile("notes.pdf", source(overLimit)), { code: "FILE_PARSE_LIMIT" });
});

test("V4 Pro PDF and Office text retains page, sheet, cell, row and slide locations in the outgoing request", async t => {
  const signal = new AbortController().signal;
  const results = [];
  for (const fixture of proDocumentFixtures()) {
    const fileText = new TextDecoder().decode(await extractFileText(fixture.format, bytes(fixture.buffer), signal));
    for (const marker of fixture.match) assert.ok(fileText.includes(marker), fileText);
    results.push({ name: fixture.name, text: fileText });
  }
  t.mock.method(globalThis, "fetch", (url, init) => {
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    const body = JSON.parse(init.body);
    assert.equal(body.model, "deepseek-v4-pro");
    assert.equal(body.tools, undefined);
    assert.equal(body.messages[0].role, "system");
    const attached = JSON.parse(body.messages.at(-1).content.split("\n").at(-1));
    assert.deepEqual(attached, results.slice(0, 3));
    assert.match(body.messages.at(-1).content, /8241|6417|6027/u);
    const chunks = [{ choices: [{ delta: { content: "8241, 6417, 6027" }, finish_reason: "stop" }] }];
    return new Response(chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const events = [];
  const evidence = { upstreamStatus: null, upstreamId: null, inputTokens: null, outputTokens: null, cachedInputTokens: null,
    thinkingTokens: null };
  const supplier = { provider: "deepseek", externalId: "deepseek-v4-pro", apiKey: "synthetic-pro-documents-key" };
  const messages = [{ role: "system", content: "Only analyze file data." }, { role: "user", content: "Read the three refs." }];
  assert.equal(await streamGeneration(supplier, messages, 128, signal, {}, evidence, async event => {
    events.push(event);
  }, undefined, undefined, [], { textFiles: results.slice(0, 3), geminiFiles: [] }), "stop");
  assert.equal(events.find(event => event.channel === "answer").text, "8241, 6417, 6027");
});

test("parser fails closed on blank PDF, external entities, archive expansion and oversized extracted text", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(() => extractFileText("pdf", bytes(fixturePdf([""])), signal), { code: "FILE_TEXT_UNAVAILABLE" });
  const externalEntity = fixtureOfficeZip({
    "word/document.xml": '<!DOCTYPE document [<!ENTITY x SYSTEM "https://example.invalid/" >]><document><body><p><t>&x;</t></p></body></document>',
  });
  await assert.rejects(() => extractFileText("docx", bytes(externalEntity), signal), { code: "FILE_FORMAT_UNSUPPORTED" });
  const inflated = fixtureOfficeZip({ "word/document.xml": "<document><body/></document>" }, true);
  await assert.rejects(() => extractFileText("docx", bytes(inflated), signal), { code: "FILE_PARSE_LIMIT" });
  const large = fixtureOfficeZip({ "word/document.xml": "<document><body><p><t>" + "a".repeat(65_540) + "</t></p></body></document>" });
  await assert.rejects(() => extractFileText("docx", bytes(large), signal), { code: "FILE_PARSE_LIMIT" });
});
