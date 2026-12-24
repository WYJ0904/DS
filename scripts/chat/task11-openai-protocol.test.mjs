import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts",
    contents: `
      export * from "./server/ds-chat/openai-responses";
      export { discoverModels } from "./server/ds-models/discovery";
      export { openAICatalogDefaults, openAIModelMetadata } from "./server/ds-models/openai-catalog";
      export { resolveThinkingCapability, thinkingParameters } from "./server/ds-models/thinking";
    `,
  },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { discoverModels, openAICatalogDefaults, openAIModelMetadata, openAIResponseError, openAIResponsesRequest,
  openAIRequestIdentity, readOpenAIResponseStream, resolveThinkingCapability, serializeOpenAIResponses, thinkingParameters } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

const apiKey = "task11-mock-openai-project-private-secret";
const model = { provider: "openai", externalId: "gpt-6.2-sol", apiKey };
const messages = [
  { role: "system", content: "Use the active DS instructions." },
  { role: "user", content: "Prior question" },
  { role: "assistant", content: "Prior selected branch answer" },
  { role: "user", content: "Current question" },
];
const signal = () => new AbortController().signal;
const evidence = () => ({
  upstreamStatus: null, upstreamId: null, inputTokens: null, outputTokens: null, cachedInputTokens: null, thinkingTokens: null,
  cacheWriteTokens: null,
});
const responseId = "resp_test_11";
const usage = {
  input_tokens: 40,
  input_tokens_details: {
    cached_tokens: 15, cache_write_tokens: 8, cache_write_tokens_details: { ttl_30m_tokens: 8, ttl_12h_tokens: 0 },
  },
  output_tokens: 22,
  output_tokens_details: { reasoning_tokens: 17 },
};
const frame = value => "data: " + JSON.stringify(value) + "\r\n\r\n";
const sse = (events, headers = {}) => new Response(events.map(frame).join(""), {
  headers: { "Content-Type": "text/event-stream; charset=utf-8", ...headers },
});
const terminal = (status = "completed", fields = {}) => ({
  type: "response." + status, response: { id: responseId, status, service_tier: "default", usage, ...fields },
});
const text = delta => ({ type: "response.output_text.delta", delta });
const summary = delta => ({ type: "response.reasoning_summary_text.delta", delta });

test("Models API records classified candidates and rejects inferred chat IDs", async t => {
  const models = [
    "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-6.2-luna", "gpt-4o-mini-transcribe",
    "text-embedding-3-small", "omni-moderation-latest", "gpt-image-2.5-sunburst", "gpt-4o-mini-tts", "ft:gpt-4.1:mock",
    "gpt-6.2-sol", apiKey, "invalid/<id>", "not-a-model",
  ];
  const request = t.mock.method(globalThis, "fetch", async (target, options) => {
    assert.equal(target.href, "https://api.openai.com/v1/models");
    assert.equal(options.headers.get("authorization"), "Bearer " + apiKey);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    assert.equal(options.cache, "no-store");
    return Response.json({
      object: "list",
      data: models.map(id => ({ id, object: id === "not-a-model" ? "other_object" : "model" })),
    });
  });
  const discovered = await discoverModels("openai", apiKey);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(discovered.length, 11);
  assert.deepEqual(discovered.filter(row => row.chatCompatibility === "text_chat").map(row => row.externalId), models.slice(0, 4));
  assert.equal(discovered.find(row => row.externalId === "gpt-6.2-luna").inputTokenLimit, null);
  assert.equal(discovered.find(row => row.externalId === "gpt-4o-mini-transcribe").chatCompatibility, "audio_transcription");
  assert.equal(openAICatalogDefaults("gpt-image-2.5-sunburst").family, "OpenAI Image");
  assert.equal(openAICatalogDefaults("text-embedding-3-small").family, "OpenAI Embeddings");
  assert.equal(openAICatalogDefaults("omni-moderation-latest").family, "OpenAI Moderation");
  assert.equal(openAICatalogDefaults("gpt-4o-mini-tts").family, "OpenAI Audio");
  const luna = openAIModelMetadata("gpt-6-luna");
  assert.deepEqual([luna.inputTokenLimit, luna.outputTokenLimit, luna.contextWindow], [922_000, 128_000, 1_050_000]);
  assert.equal(luna.publishedPrice.cacheWrite30mMicrosPerMillion, 125_000);
  assert.deepEqual(luna.reasoning.modes, ["standard", "pro"]);
  assert.equal(luna.reasoning.defaultEffort, "medium");
  assert.ok(luna.reasoning.efforts.includes("none"));
  assert.equal(openAIModelMetadata("gpt-6.2-astra").reasoning.efforts.includes("none"), false);
  assert.equal(openAIModelMetadata("gpt-6.2-luna"), undefined);
});

test("Granted canonical GPT editions use the exact documented Responses and reasoning features", () => {
  const current = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6.1-terra",
    "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"];
  const earlier = ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-pro", "gpt-5.2", "gpt-5.2-pro"];
  for (const id of [...current, ...earlier]) {
    const meta = openAIModelMetadata(id);
    const currentProtocol = current.includes(id);
    const effort = id.endsWith("-pro") ? "medium" : "low";
    const capability = resolveThinkingCapability("openai", id, null, meta.outputTokenLimit);
    const parameters = thinkingParameters("openai", id, effort, false);
    const payload = JSON.parse(serializeOpenAIResponses(id, messages, 80, parameters.reasoning));
    assert.equal(openAICatalogDefaults(id).compatibility, "text_chat");
    assert.equal(payload.reasoning.effort, effort);
    assert.equal(payload.reasoning.mode, currentProtocol ? "standard" : undefined);
    assert.equal(capability.defaultReasoningMode, currentProtocol ? "standard" : undefined);
    assert.equal(payload.prompt_cache_options?.ttl, currentProtocol ? "30m" : undefined);
    assert.equal(payload.prompt_cache_retention, undefined);
    assert.equal(payload.store, false);
    assert.equal(payload.service_tier, "default");
  }
  assert.equal(openAIModelMetadata("gpt-6.1-sol").reasoning.defaultEffort, "medium");
  assert.equal(openAIModelMetadata("gpt-5.2-pro").priceInputTokenLimit, 128_000);
  for (const id of ["gpt-5.5-pro", "gpt-5.4-nano", "gpt-5.4-2026-03-05", "gpt-6.2-astra-healthcare"]) {
    assert.equal(openAICatalogDefaults(id).compatibility, "unsupported_protocol");
  }
  assert.throws(() => serializeOpenAIResponses("gpt-5.4", messages, 80, { effort: "low", mode: "pro" }),
    { code: "PROVIDER_REQUEST_FAILED" });
  assert.throws(() => serializeOpenAIResponses("gpt-5.4-pro", messages, 80, { effort: "low" }),
    { code: "PROVIDER_REQUEST_FAILED" });
});

test("Responses request and status stream preserve DS context and separate reason settings", async t => {
  const observed = [];
  const receipt = evidence();
  t.mock.method(globalThis, "fetch", async (target, options) => {
    assert.equal(target, "https://api.openai.com/v1/responses");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers.get("authorization"), "Bearer " + apiKey);
    assert.equal(options.headers.get("openai-organization"), "org-testDS");
    assert.equal(options.headers.get("openai-project"), "proj_testDS");
    assert.deepEqual(JSON.parse(options.body), {
      model: "gpt-6.2-sol",
      input: [{ role: "developer", content: messages[0].content }, ...messages.slice(1)],
      max_output_tokens: 128,
      reasoning: { effort: "high", mode: "pro", summary: "auto" },
      stream: true,
      store: false,
      truncation: "disabled",
      service_tier: "default",
      prompt_cache_options: { ttl: "30m" },
    });
    return sse([
      { type: "response.created", response: { id: responseId, status: "in_progress" } },
      { type: "response.reasoning_text.delta", delta: "Private raw reasoning. " },
      summary("Official "),
      summary("summary."),
      text("An "),
      text("answer."),
      terminal("completed", {
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Not duplicated" }] }],
      }),
    ], { "x-request-id": "req_mock_openai" });
  });
  const request = await openAIResponsesRequest(model, messages, 128, {
    effort: "high", mode: "pro", summary: "auto",
  }, signal(), { organizationId: "org-testDS", projectId: "proj_testDS" });
  const result = await readOpenAIResponseStream(request, signal(), receipt, async event => { observed.push(event); }, apiKey, true);
  assert.equal(result, "stop");
  assert.equal(receipt.upstreamId, "req_mock_openai");
  assert.deepEqual([receipt.inputTokens, receipt.cachedInputTokens, receipt.cacheWriteTokens, receipt.outputTokens,
    receipt.thinkingTokens], [40, 15, 8, 22, 17]);
  assert.deepEqual(observed.map(({ channel, text: part }) => [channel, part]), [
    ["thinking", "Official "], ["thinking", "summary."], ["answer", "An "], ["answer", "answer."],
  ]);
});

test("Unsupported model/effort/project combinations fail before request dispatch", t => {
  const mock = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected provider request"));
  assert.throws(() => openAIResponsesRequest({ ...model, externalId: "gpt-6.2-luna" }, messages, 128, {}, signal()),
    { code: "PROVIDER_MODEL_UNAVAILABLE" });
  assert.throws(() => openAIResponsesRequest(model, messages, 128, { effort: "none" }, signal()),
    { code: "PROVIDER_REQUEST_FAILED" });
  assert.throws(() => openAIResponsesRequest(model, messages, 128, undefined, signal(), {
    organizationId: "org-test\r\nX-Unsafe: value", projectId: "proj_testDS",
  }), { code: "PROVIDER_REQUEST_FAILED" });
  assert.equal(mock.mock.callCount(), 0);
});

test("Incomplete output retains provider usage and accepts only official terminal reasons", async () => {
  const observed = [];
  const receipt = evidence();
  const result = await readOpenAIResponseStream(sse([
    summary("Do not show unrequested summary. "),
    terminal("incomplete", {
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Partial" }] }],
    }),
  ]), signal(), receipt, async event => { observed.push(event); }, apiKey, false);
  assert.equal(result, "length");
  assert.deepEqual(observed, [{ type: "delta", channel: "answer", text: "Partial" }]);
  assert.equal(receipt.thinkingTokens, 17);
  assert.equal(receipt.upstreamId, responseId);
  await assert.rejects(readOpenAIResponseStream(sse([terminal("incomplete", {
    incomplete_details: { reason: "content_filter" },
  })]), signal(), evidence(), async () => {}, apiKey, false), { code: "PROVIDER_CONTENT_BLOCKED" });
});

test("valid large answer frames complete without applying the old character cutoff", async () => {
  const answer = "可完整保存的内容。🌐".repeat(18_000);
  const received = [];
  const receipt = evidence();
  const finish = await readOpenAIResponseStream(sse([text(answer), terminal()]),
    signal(), receipt, async event => { received.push(event.text); }, apiKey, false);
  assert.equal(finish, "stop");
  assert.equal(received.join(""), answer);
  assert.equal(receipt.outputTokens, usage.output_tokens);
});

test("Missing terminal, provider-declined, malformed accounting and split credential echoes are safe", async () => {
  const seen = [];
  const emit = async ({ text: part }) => { seen.push(part); };
  const interrupted = evidence();
  await assert.rejects(readOpenAIResponseStream(sse([text("Partial")], { "x-request-id": "req_interrupted" }),
    signal(), interrupted, emit, apiKey, false), { code: "PROVIDER_STREAM_INTERRUPTED" });
  assert.equal(interrupted.upstreamId, "req_interrupted");
  assert.equal(interrupted.outputTokens, null);
  await assert.rejects(readOpenAIResponseStream(sse([terminal("failed", { usage: null, error: { code: "insufficient_quota" } })]),
    signal(), evidence(), emit, apiKey, false), { code: "PROVIDER_QUOTA" });
  const malformed = evidence();
  await readOpenAIResponseStream(sse([terminal("completed", {
    usage: { ...usage, input_tokens_details: { cached_tokens: 38, cache_write_tokens: 8 } },
  })]), signal(), malformed, emit, apiKey, false);
  assert.equal(malformed.cacheWriteTokens, null);
  await assert.rejects(readOpenAIResponseStream(sse([text(apiKey.slice(0, 8)), text(apiKey.slice(8)), terminal()]),
    signal(), evidence(), emit, apiKey, false), { code: "PROVIDER_INVALID_RESPONSE" });
  assert.deepEqual(seen, ["Partial"]);
});

test("HTTP protocol errors are sanitized and a redirect never resubmits", async () => {
  for (const [status, code, expected] of [
    [302, undefined, "PROVIDER_REDIRECT"],
    [401, undefined, "PROVIDER_KEY_INVALID"],
    [403, undefined, "PROVIDER_DENIED"],
    [404, undefined, "PROVIDER_MODEL_UNAVAILABLE"],
    [408, undefined, "PROVIDER_TIMEOUT"],
    [429, "insufficient_quota", "PROVIDER_QUOTA"],
    [429, "rate_limit_exceeded", "PROVIDER_QUOTA"],
    [503, undefined, "PROVIDER_UNAVAILABLE"],
    [400, "context_length_exceeded", "INPUT_LIMIT"],
  ]) {
    const response = Response.json({ error: { code, message: apiKey } }, { status, headers: {
      location: "https://not-openai.test/", "x-request-id": "req_failure",
    } });
    const error = await openAIResponseError(response);
    assert.equal(error.code, expected);
    assert.equal(error.retryable, false);
    assert.doesNotMatch(error.message, new RegExp(apiKey));
    assert.equal(openAIRequestIdentity(response, apiKey), "req_failure");
  }
});

test("Abort interrupts a waiting SSE reader without a completed response", async () => {
  const stop = new AbortController();
  let cancelled = false;
  const response = new Response(new ReadableStream({
    cancel() { cancelled = true; },
  }), { headers: { "Content-Type": "text/event-stream" } });
  const result = readOpenAIResponseStream(response, stop.signal, evidence(), async () => {}, apiKey, false);
  stop.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(cancelled, true);
});


test("Optional reasoning and unmatched billing configurations stay explicit", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_target, options) => {
    requests.push(JSON.parse(options.body));
    return sse([terminal("completed", { service_tier: "priority" })]);
  });
  const luna = { ...model, externalId: "gpt-6-luna" };
  const unsupportedTier = evidence();
  const response = await openAIResponsesRequest(luna, messages, 128, { effort: "none", mode: "standard" }, signal());
  await readOpenAIResponseStream(response, signal(), unsupportedTier, async () => {}, apiKey, false);
  await openAIResponsesRequest(luna, messages, 128, undefined, signal());
  assert.deepEqual(requests[0].reasoning, { effort: "none", mode: "standard" });
  assert.equal(requests[1].reasoning, undefined);
  assert.equal(unsupportedTier.inputTokens, 40);
  assert.equal(unsupportedTier.cacheWriteTokens, null);
});

test("only an explicitly returned terminal OpenAI tier can match the Standard price", async () => {
  for (const [actual, expected, standard] of [
    ["default","default",true], ["priority","priority",false], ["flex","flex",false],
    ["fast","fast",false], [undefined,null,false], [null,null,false], ["unexpected-value",null,false],
  ]) {
    const receipt = evidence();
    await readOpenAIResponseStream(sse([terminal("completed", {service_tier: actual})]), signal(), receipt,
      async () => {}, apiKey, false);
    assert.equal(receipt.openAiServiceTier, expected);
    assert.equal(receipt.openAiStandardTier, standard);
    assert.equal(receipt.inputTokens, 40);
    if (!standard) assert.equal(receipt.cacheWriteTokens, null);
  }
});
