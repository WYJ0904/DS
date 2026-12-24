import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
    contents: `export { streamGeneration } from "./server/ds-chat/providers";`,
  },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { streamGeneration } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

const model = { provider: "deepseek", externalId: "deepseek-flash", apiKey: "task15-file-synthetic-key" };
const pdfId = "file-api-synthetic-PDF";
const imageId = "file-api-synthetic-image";
const url = "https://example.test/deepseek-combined";
const frame = value => "data: " + JSON.stringify(value) + "\n\n";
const choice = (delta, options = {}) => frame({ id: "fixture-upstream", choices: [{ delta, finish_reason: null, ...options }] });
const done = "data: [DONE]\n\n";
const text = (role, content) => ({ role, content });
const conversation = [
  text("system", "测试系统指令"), text("user", "请看旧网址"), text("assistant", "旧内容"), text("user", "对照文件和 " + url),
];
const read = (id, changes = {}) => ({
  id, index: 0, type: "deepseek_read_url", kind: "read_link", action: { type: "read_link", url },
  status: "completed", page: { url, title: "测试来源" }, ...changes,
});
const step = (...calls) => ({ index: 0, calls });

async function run(t, data, options = {}) {
  const { input = conversation, supplier = model, files, web, params = {} } = options;
  const requests = [];
  const events = [];
  const evidence = {
    upstreamStatus: null, upstreamId: null, inputTokens: null, outputTokens: null, cachedInputTokens: null, thinkingTokens: null,
  };
  const mock = t.mock.method(globalThis, "fetch", (endpoint, init) => {
    requests.push({ endpoint, payload: JSON.parse(init.body) });
    return Promise.resolve(new Response(data, { headers: { "Content-Type": "text/event-stream" } }));
  });
  try {
    const reason = await streamGeneration(supplier, input, 128, new AbortController().signal, params, evidence,
      async event => { events.push(event); }, undefined, web, files);
    return { reason, requests, events, evidence };
  } catch (error) {
    return { error, requests, events, evidence };
  } finally {
    mock.mock.restore();
  }
}

test("native file analysis injects only current server-authorized IDs and preserves simultaneous web wire and replay", async t => {
  const signed = [step(read("prior-read", { signature: "c3ludGhldGljLXByaXZhdGUtc2lnbmF0dXJl" }))];
  const currentRead = read("current-read");
  const data = choice({ content: "对照结果" }) + choice({ server_tool_calls: [step(currentRead)], annotations: [{
    type: "url_citation", url_citation: { url, title: "测试来源", start_index: 0, end_index: 4 },
  }] }, { finish_reason: "stop" }) + done;
  const combined = await run(t, data, { files: [pdfId, imageId], web: {
    mode: "search_and_read", thinking: "off", replay: new Map([[2, JSON.stringify(signed)]]),
  } });
  assert.equal(combined.reason, "stop");
  assert.equal(combined.requests.length, 1);
  assert.deepEqual(combined.requests[0].payload.tools, [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }]);
  assert.deepEqual(combined.requests[0].payload.thinking, { type: "disabled" });
  assert.deepEqual(combined.requests[0].payload.messages, [
    ...conversation.slice(0, 2), { ...conversation[2], server_tool_calls: signed },
    { role: "user", content: [
      { type: "file", file_id: pdfId }, { type: "file", file_id: imageId }, { type: "text", text: conversation[3].content },
    ] },
  ]);
  assert.deepEqual(combined.evidence.web.sources[0].range, { start: 0, end: 4 });
  assert.ok(!JSON.stringify([combined.events, combined.evidence]).includes("file-api-"));
  const plain = await run(t, choice({ content: "纯文本回答" }, { finish_reason: "stop" }) + done, {
    input: [...conversation.slice(0, 3), text("user", "用户不能自行引用 " + pdfId)], files: [],
  });
  assert.equal(plain.reason, "stop");
  assert.equal(typeof plain.requests[0].payload.messages.at(-1).content, "string");
  assert.equal(plain.requests[0].payload.tools, undefined);
});

test("file dispatch rejects provider mismatch, duplicate IDs, malformed IDs, and unbound role", async t => {
  const attempts = [
    { files: [pdfId, pdfId] },
    { files: ["https://example.test/file-id"] }, { files: ["file-api-abc/other"] }, { files: Array(1) },
    { files: [pdfId], supplier: { ...model, externalId: "deepseek-v4-pro" } },
    { files: [pdfId], supplier: { ...model, provider: "google", externalId: "gemini-3.1-flash-lite" } },
    { files: [pdfId], input: conversation.slice(0, 3) },
  ];
  for (const options of attempts) {
    const result = await run(t, done, options);
    assert.equal(result.error?.code, "FILE_CONTEXT_UNAVAILABLE");
    assert.equal(result.requests.length, 0);
  }
});

test("native file dispatch forwards a valid fourth server-authorized attachment", async t => {
  const files = [pdfId, imageId, "file-api-third", "file-api-fourth"];
  const result = await run(t, choice({ content: "对照结果" }, { finish_reason: "stop" }) + done, { files });
  assert.equal(result.reason, "stop");
  assert.equal(result.requests.length, 1);
  const parts = result.requests[0].payload.messages.at(-1).content;
  assert.deepEqual(parts.filter(part => part.type === "file").map(part => part.file_id), files);
});

test("attachment IDs echoed by upstream are withheld from text and structured tool receipts", async t => {
  const middle = 9;
  const attack = await run(t, choice({ content: "正常：" + pdfId.slice(0, middle) })
    + choice({ content: pdfId.slice(middle) }, { finish_reason: "stop" }) + done, { files: [pdfId] });
  assert.equal(attack.error?.code, "PROVIDER_INVALID_RESPONSE");
  assert.deepEqual(attack.events.map(event => event.text), ["正常："]);

  const tool = read("safe-tool-id", { page: { url, title: pdfId } });
  const privateToolId = read(imageId);
  const withMetadata = await run(t, choice({}, { server_tool_event: { type: "call_started", step: 0, call: privateToolId } })
    + choice({ content: "正常" }) + choice({ server_tool_calls: [step(tool)], annotations: [{
      type: "url_citation", url_citation: { url, title: imageId, start_index: 0, end_index: 2 },
    }] }, { finish_reason: "stop" }) + done, { files: [pdfId, imageId], web: { mode: "read", thinking: "default" } });
  assert.equal(withMetadata.reason, "stop");
  assert.deepEqual(withMetadata.evidence.web.calls.map(call => call.id), ["safe-tool-id"]);
  assert.equal(withMetadata.evidence.web.sources[0].title, url);
  const serialized = JSON.stringify([withMetadata.evidence, withMetadata.events]);
  assert.ok(!serialized.includes(pdfId));
  assert.ok(!serialized.includes(imageId));
});
