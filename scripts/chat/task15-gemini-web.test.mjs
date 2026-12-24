import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
    contents: `
      export { GeminiWebStream, geminiWebTools } from "./server/ds-chat/gemini-web";
      export { normalizeModelUsage, modelUsageSnapshot } from "./server/ds-usage/model-usage";
      export { streamGeneration } from "./server/ds-chat/providers";
      export { readSse } from "./server/ds-chat/sse";
    `,
  },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { GeminiWebStream, geminiWebTools, streamGeneration, readSse, normalizeModelUsage, modelUsageSnapshot } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

const key = "task15-synthetic-google-key";
const privateHint = "test-private-grounding-suggestion-marker";
const model = { provider: "google", externalId: "gemini-3.1-flash-lite", apiKey: key };
const url = "https://example.com/gemini";
const later = "https://example.com/later";
const paid = "https://example.com/paywall";
const headers = { "Content-Type": "text/event-stream" };
const frame = value => "data: " + JSON.stringify(value) + "\n\n";
const sse = (...values) => new Response(values.map(frame).join(""), { headers });
const chunk = (candidate, usageMetadata) => ({ responseId: "synthetic-google", candidates: [candidate], usageMetadata });
const parts = (...texts) => ({ parts: texts.map(text => ({ text })) });
const read = (retrievedUrl, status) => ({ retrievedUrl, urlRetrievalStatus: "URL_RETRIEVAL_STATUS_" + status });
const source = (uri, title) => ({ web: { uri, title } });
const support = (segment, ...groundingChunkIndices) => ({ segment, groundingChunkIndices });
const evidence = () => ({
  upstreamStatus: null, upstreamId: null, inputTokens: null, outputTokens: null, cachedInputTokens: null, thinkingTokens: null,
});
const messages = [{ role: "system", content: "测试" }, { role: "user", content: "读取 " + url }];

test("StreamGenerateContent URL Context keeps the exact existing thinking and exposes only retrieval evidence", async t => {
  const fetched = [];
  const observed = [];
  const receipt = evidence();
  const response = sse(
    chunk({ content: { parts: [{ text: "公开思考", thought: true }, { text: "前言 " }] } }),
    chunk({
      content: parts("武汉😊下雨"),
      urlContextMetadata: { urlMetadata: [read(url, "SUCCESS"), read(paid, "PAYWALL"), read("javascript:ignored", "SUCCESS")] },
      groundingMetadata: {
        groundingChunks: [source(url, "示例网页")],
        groundingSupports: [support({ endIndex: 10, text: "武汉😊" }, 0)],
      },
    }),
    chunk({
      content: parts("，结束。"), finishReason: "STOP",
      urlContextMetadata: { urlMetadata: [read(url, "SUCCESS"), read(later, "SUCCESS")] },
    }, { promptTokenCount: 41, candidatesTokenCount: 9, thoughtsTokenCount: 11, toolUsePromptTokenCount: 760 }),
  );
  t.mock.method(globalThis, "fetch", (endpoint, request) => {
    fetched.push({ endpoint, request, payload: JSON.parse(request.body) });
    return Promise.resolve(response);
  });
  const result = await streamGeneration(model, messages, 128, new AbortController().signal,
    { thinkingConfig: { thinkingLevel: "LOW", includeThoughts: true } }, receipt,
    async event => { observed.push(event); }, undefined, { mode: "read", thinking: "low", replay: new Map([[0, "private"]]) });
  assert.equal(result, "stop");
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].endpoint, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:streamGenerateContent?alt=sse");
  assert.equal(fetched[0].request.headers["x-goog-api-key"], key);
  assert.equal(fetched[0].request.redirect, "manual");
  assert.deepEqual(fetched[0].payload, {
    systemInstruction: { parts: [{ text: "测试" }] }, contents: [{ role: "user", parts: [{ text: "读取 " + url }] }],
    generationConfig: { maxOutputTokens: 128, thinkingConfig: { thinkingLevel: "LOW", includeThoughts: true } },
    tools: [{ urlContext: {} }], store: false,
  });
  assert.deepEqual(observed.filter(event => event.type === "web_tool").map(({ call }) => [call.id, call.state, call.error]), [
    ["gemini-read-1", "completed", null], ["gemini-read-2", "failed", "url_paywall"], ["gemini-read-3", "completed", null],
  ]);
  assert.deepEqual(observed.map(event => event.type), ["web_tool", "web_tool", "web_tool", "delta", "delta"]);
  assert.equal(observed.filter(event => event.channel === "answer").map(event => event.text).join(""), "前言 武汉😊下雨，结束。");
  assert.equal(receipt.inputTokens, 41);
  assert.equal(receipt.outputTokens, 9);
  assert.equal(receipt.thinkingTokens, 11);
  assert.deepEqual(receipt.web.usage, { search: null, fetch: 3, imageSearch: null, toolInputTokens: 760 });
  assert.deepEqual(receipt.web.sources, [
    { url, title: "示例网页", publishedAt: null, range: { start: 3, end: 6 } },
    { url: later, title: later, publishedAt: null, range: null },
  ]);
  assert.deepEqual(receipt.web.anomalies, ["GEMINI_URL_RECEIPT_INVALID"]);
  assert.equal(receipt.web.complete, true);
  assert.equal(receipt.webReplay, undefined);
  assert.ok(!JSON.stringify([receipt, observed]).includes(privateHint));
});

test("URL Context with late Search metadata never emits buffered text into persisted chat", async t => {
  const receipt = evidence();
  const events = [];
  const unclassifiedText = "不应进入历史的供应商回答";
  const response = sse(
    chunk({ content: { parts: [{ text: "不应进入历史的供应商思考", thought: true }, { text: unclassifiedText }] },
      urlContextMetadata: { urlMetadata: [read(url, "SUCCESS")] } }),
    chunk({ finishReason: "STOP" }),
    chunk({ groundingMetadata: {
      webSearchQueries: [privateHint], searchEntryPoint: { renderedContent: "<span>" + privateHint + "</span>" },
      groundingChunks: [source(later, "不能公开的 Search 结果")],
    } }, { promptTokenCount: 41, candidatesTokenCount: 9, toolUsePromptTokenCount: 760 }),
  );
  t.mock.method(globalThis, "fetch", () => Promise.resolve(response));
  await assert.rejects(streamGeneration(model, messages, 128, new AbortController().signal,
    { thinkingConfig: { thinkingLevel: "LOW" } }, receipt, async event => { events.push(event); }, undefined,
    { mode: "read", thinking: "low" }), { code: "GEMINI_GROUNDING_UNVERIFIED" });
  assert.deepEqual(events.map(event => event.type), ["web_tool"]);
  assert.deepEqual(receipt.web.anomalies, ["GEMINI_SEARCH_METADATA_UNREQUESTED"]);
  assert.deepEqual(receipt.web.sources, []);
  assert.equal(receipt.web.complete, false);
  assert.equal(receipt.web.usage.toolInputTokens, 760);
  const serialized = JSON.stringify([events, receipt]);
  for (const privateValue of [unclassifiedText, privateHint, later, "不能公开的 Search 结果"]) {
    assert.ok(!serialized.includes(privateValue));
  }
});

test("Gemini FileData attaches only the server-authorized PDF to the current turn and withholds provider identifiers", async t => {
  const uri = "https://generativelanguage.googleapis.com/v1beta/files/ds-bb5d915e-505a-4409-89d4-a990679a1ef2";
  const files = { geminiFiles: [{ uri, mimeType: "application/pdf" }], textFiles: [] };
  const raw = [];
  t.mock.method(globalThis, "fetch", (endpoint, init) => {
    raw.push({ endpoint, init, body: JSON.parse(init.body) });
    return sse(chunk({ content: parts("已读取 PDF 示意金额 72 元"), finishReason: "STOP",
      urlContextMetadata: { urlMetadata: [read(uri, "SUCCESS")] },
      groundingMetadata: { groundingChunks: [source(uri, "私有附件 URI")] },
    }));
  });
  const events = [];
  const receipt = evidence();
  const input = [...messages.slice(0, 1), { role: "user", content: "先前消息" }, { role: "assistant", content: "先前回答" },
    ...messages.slice(1)];
  await assert.rejects(() => streamGeneration(model, input, 128, new AbortController().signal, {}, receipt,
    async event => { events.push(event); }, undefined, { mode: "read", thinking: "default" }, [], files),
  { code: "GEMINI_GROUNDING_UNVERIFIED" });
  assert.equal(raw.length, 1);
  assert.deepEqual(raw[0].body.contents.map(({ parts }) => parts), [
    [{ text: "先前消息" }], [{ text: "先前回答" }], [{ text: messages[1].content }, { fileData: { fileUri: uri, mimeType: "application/pdf" } }],
  ]);
  assert.doesNotMatch(JSON.stringify({ events, receipt }), /ds-bb5d915e/);
  const wrong = { geminiFiles: [{ uri: "https://different.invalid/" + uri.split("/").at(-1), mimeType: "application/pdf" }],
    textFiles: [] };
  await assert.rejects(() => streamGeneration(model, messages, 128, new AbortController().signal, {}, evidence(),
    async () => {}, undefined, undefined, [], wrong), { code: "FILE_CONTEXT_UNAVAILABLE" });
  assert.equal(raw.length, 1);
});

test("URL Context distinguishes unverified grounding from ordinary answers without a read", async t => {
  const answer = "只有普通文字";
  for (const [name, candidate, publish] of [
    ["missing retrieval receipt", { groundingMetadata: { groundingChunks: [source(url, "缺少读取确认")] } }, false],
    ["missing grounding chunk", {
      urlContextMetadata: { urlMetadata: [read(url, "SUCCESS")] },
      groundingMetadata: { groundingSupports: [support({ endIndex: 3 }, 0)] },
    }, false],
    ["source URI does not match successful retrieval", {
      urlContextMetadata: { urlMetadata: [read(url, "SUCCESS")] }, groundingMetadata: { groundingChunks: [source(later, "无确认来源")] },
    }, false],
    ["ordinary no-tool result", {}, true],
    ["ordinary failed retrieval", { urlContextMetadata: { urlMetadata: [read(url, "ERROR")] } }, true],
  ]) {
    await t.test(name, async subtest => {
      const receipt = evidence();
      const events = [];
      const response = sse(chunk({ content: parts(answer), finishReason: "STOP", ...candidate }));
      subtest.mock.method(globalThis, "fetch", () => Promise.resolve(response));
      const run = streamGeneration(model, messages, 128, new AbortController().signal, {}, receipt,
        async event => { events.push(event); }, undefined, { mode: "read", thinking: "default" });
      if (publish) assert.equal(await run, "stop");
      else await assert.rejects(run, { code: "GEMINI_GROUNDING_UNVERIFIED" });
      assert.equal(events.filter(event => event.type === "delta").map(event => event.text).join(""), publish ? answer : "");
      assert.equal(receipt.web.complete, publish);
      assert.deepEqual(receipt.web.sources, []);
      assert.equal(receipt.web.anomalies.includes("GEMINI_GROUNDING_UNVERIFIED"), !publish);
      const statuses = candidate.urlContextMetadata?.urlMetadata.map(entry =>
        entry.urlRetrievalStatus === "URL_RETRIEVAL_STATUS_SUCCESS" ? "completed" : "failed") ?? [];
      assert.deepEqual(receipt.web.calls.map(call => call.state), statuses);
    });
  }
});

test("Task 15C persistent adapter refuses Gemini Search and unverified models before fetch", async t => {
  let fetched = 0;
  t.mock.method(globalThis, "fetch", () => { fetched++; throw new Error("Synthetic provider should never be dispatched"); });
  for (const [target, mode] of [[model, "search"], [model, "search_and_read"], [{ ...model, externalId: "gemini-4-hydrogen" }, "read"]]) {
    await assert.rejects(streamGeneration(target, messages, 128, new AbortController().signal,
      {}, evidence(), async () => {}, undefined, { mode, thinking: "default" }), { code: "WEB_TOOL_UNAVAILABLE" });
  }
  assert.equal(fetched, 0);
});

test("isolated Search Grounding fixture follows REST chunk indices and byte offsets with no HTML or charge claims", async () => {
  assert.deepEqual(geminiWebTools("search_and_read"), [{ googleSearch: {} }, { urlContext: {} }]);
  const observer = new GeminiWebStream("search", key);
  const searchResponses = sse(
    chunk({
      content: parts("前言"),
      groundingMetadata: { groundingChunks: [source("javascript:unsafe", "invalid slot"), source(url, "首个来源")] },
    }),
    chunk({
      content: parts("。", "😊e\u0301与👩‍💻"), finishReason: "STOP",
      groundingMetadata: {
        webSearchQueries: ["synthetic one", "synthetic two", "synthetic one"],
        searchEntryPoint: { renderedContent: "<span>" + privateHint + "</span>" },
        groundingChunks: [source(later, "后续来源")],
        groundingSupports: [
          support({ partIndex: 1, endIndex: 7, text: "😊e\u0301" }, 1, 2),
          support({ partIndex: 1, startIndex: 1, endIndex: 7, text: "mid-byte" }, 2),
          support({ partIndex: 1, endIndex: 7, text: "false snippet" }, 2),
          support({ partIndex: 1, endIndex: 7, text: "😊e\u0301" }, 0),
        ],
      },
    }, { toolUsePromptTokenCount: 17 }),
  );
  let answer = "";
  for await (const raw of readSse(searchResponses.body, new AbortController().signal)) {
    const response = JSON.parse(raw);
    const candidate = response.candidates[0];
    observer.usage(response.usageMetadata);
    observer.observe(candidate);
    answer += candidate.content.parts.map(part => part.text).join("");
  }
  observer.finish(answer);
  assert.deepEqual(observer.searchMetadata(), { distinctQueriesObserved: 2, suggestionsReturned: true });
  assert.deepEqual(observer.evidence.calls.map(call => call.id), ["gemini-search-1", "gemini-search-2"]);
  assert.equal(observer.evidence.usage.search, null);
  assert.equal(observer.evidence.usage.toolInputTokens, 17);
  assert.deepEqual(observer.evidence.sources.map(({ url, range }) => [url, range]), [
    [url, { start: 3, end: 6 }], [later, { start: 3, end: 6 }], [later, null],
  ]);
  assert.deepEqual(observer.evidence.anomalies, ["WEB_CITATION_RANGE_INVALID", "WEB_CITATION_SOURCE_UNCONFIRMED"]);
  const serialized = JSON.stringify(observer.evidence);
  for (const value of [privateHint, "synthetic one", "synthetic two", "javascript:"]) assert.ok(!serialized.includes(value));
});

test("URL Context preserves supplier token usage and partial call receipts on a streamed error", async t => {
  const receipt = evidence();
  const events = [];
  const response = sse(
    chunk({ content: parts("已返回"), urlContextMetadata: { urlMetadata: [read(url, "SUCCESS")] } }),
    { error: { code: 503, message: key }, usageMetadata: { toolUsePromptTokenCount: 190 } },
  );
  t.mock.method(globalThis, "fetch", () => Promise.resolve(response));
  await assert.rejects(streamGeneration(model, messages, 128, new AbortController().signal,
    {}, receipt, async event => { events.push(event); }, undefined, { mode: "read", thinking: "default" }), { code: "PROVIDER_REQUEST_FAILED" });
  assert.equal(receipt.web.complete, false);
  assert.equal(receipt.web.usage.toolInputTokens, 190);
  assert.equal(receipt.web.calls[0].state, "completed");
  assert.deepEqual(receipt.web.sources, []);
  assert.deepEqual(events.map(event => event.type), ["web_tool"]);
});

test("Gemini terminal receipts distinguish model redirects, conflicting identities and absent cache evidence", async t => {
  const usage = { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10,
    promptTokensDetails: [{modality: "TEXT", tokenCount: 8}] };
  let reply;
  t.mock.method(globalThis, "fetch", async () => reply);
  for (const [initial, terminalModel, conflict] of [[{}, "resolved-version", false],
    [{modelVersion: "other-version"}, "resolved-version", true], [{responseId: "other-response"}, "resolved-version", true]]) {
    reply = sse({ ...chunk({content: parts("A")}, {...usage, cachedContentTokenCount: 6}), ...initial },
      { ...chunk({content: parts("B"), finishReason: "STOP"}, usage), modelVersion: terminalModel });
    const receipt = evidence();
    await streamGeneration(model, messages, 128, new AbortController().signal, {}, receipt, async () => {});
    assert.equal(receipt.actualModel, conflict ? null : terminalModel);
    assert.equal(receipt.terminalUsage, !conflict);
    assert.equal(receipt.cachedInputTokens, null);
    assert.ok(!("cachedContentTokenCount" in receipt.rawUsage));
  }
  const split = normalizeModelUsage("google", { ...usage, cachedContentTokenCount: 6,
    cacheTokensDetails: [{modality: "TEXT", tokenCount: 6}] });
  assert.deepEqual(split.meters.filter(m=>m.meter.endsWith("_text")).map(m=>[m.meter,m.units,m.includedIn]),
    [["input_text","8","input"],["cached_input_text","6","cached_input"],["uncached_input_text","2","uncached_input"]]);
  assert.equal(split.tokens,10);
  const malformed = modelUsageSnapshot({ ...usage, cacheTokensDetails: [{modality: "not-a-modality", tokenCount: 4}] });
  assert.equal(normalizeModelUsage("google", malformed).incomplete, true);
});
