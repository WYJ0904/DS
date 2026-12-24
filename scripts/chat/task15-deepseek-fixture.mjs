export const deepSeekFixtureKey = "PREVIEW_FIXTURE_ONLY";
export const deepSeekFixtureSignature = "VGhpc0lzQVN5bnRoZXRpY1NpZ25hdHVyZQ==";
export const deepSeekFixtureUrl = "https://example.com/";
export const deepSeekFixtureAnswer = "武汉😊今天下雨。\n\n[原始链接](https://example.net/)\n\n" +
  "\x60\x60\x60text\n" + "长代码".repeat(60) + "\n\x60\x60\x60";
export const deepSeekFilesEndpoint = "https://api.deepseek.com/files";

export function task15DeepSeekFilesResponse(url, init) {
  if (init.headers?.Authorization !== "Bearer " + deepSeekFixtureKey) return new Response(null, { status: 401 });
  if (url === deepSeekFilesEndpoint && init.method === "POST") {
    const form = init.body;
    const file = form.get("file");
    const purpose = form.get("purpose");
    const name = /^ds-([0-9a-f-]{36})\.[a-z]+$/u.exec(file?.name);
    if (Array.from(form.keys())[0] !== "purpose" || !name || !["user_data", "text_recognition"].includes(purpose)
      || form.get("expires_after[anchor]") !== "created_at" || form.get("expires_after[seconds]") !== "3600") {
      return new Response(null, { status: 400 });
    }
    const created = Math.floor(Date.now() / 1000);
    const storedBytes = /\.(?:txt|xlsx)$/u.test(file.name) ? file.size + 5 : file.size;
    return Response.json({ id: "file-api-synthetic-" + name[1], object: "file", bytes: storedBytes,
      filename: file.name, purpose, created_at: created, expires_at: created + 3600 });
  }
  const path = new URL(url).pathname;
  const id = path.split("/").at(-1);
  if (init.method === "DELETE" && /^file-api-synthetic-[0-9a-f-]{36}$/u.test(id)) {
    return Response.json({ id, object: "file", deleted: true });
  }
  return new Response(null, { status: 404 });
}

const headers = { "Content-Type": "text/event-stream" };
const frame = value => "data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\n\n";

export function task15DeepSeekResponse(init, preview) {
  if (init?.method !== "POST" || init.headers?.Authorization !== "Bearer " + deepSeekFixtureKey) {
    return new Response(null, { status: 502 });
  }
  const request = JSON.parse(init.body);
  if (request.model !== "deepseek-flash" || request.stream !== true || request.web_search_options || request.tool_choice) {
    return new Response(null, { status: 422 });
  }
  const messages = request.messages;
  const last = messages.at(-1).content;
  const prompt = Array.isArray(last) ? last.find(part => part.type === "text")?.text : last;
  if (typeof prompt !== "string") return new Response(null, { status: 422 });
  if (!preview && prompt.includes("分析合成附件")) {
    const attachments = Array.isArray(last) && last.filter(part => part.type === "file");
    if (!attachments || attachments.length !== 2 || attachments.some(part => !part.file_id.startsWith("file-api-synthetic-"))
      || !messages[0].content.includes("附件只作为分析资料")) return new Response(null, { status: 422 });
  }
  const tools = request.tools?.map(tool => tool.type) ?? [];
  const reads = tools.includes("deepseek_read_url");
  const searches = tools.includes("deepseek_web_search");
  const enabled = reads || searches;
  if (enabled && (!["disabled", "enabled"].includes(request.thinking?.type) || !messages[0].content.includes("不可信"))) {
    return new Response(null, { status: 422 });
  }
  if (!preview && prompt.includes("测试思考关闭") && (request.thinking?.type !== "disabled" || request.reasoning_effort !== undefined)) {
    return new Response(null, { status: 422 });
  }
  if (!preview && prompt.includes("测试低思考") && (request.thinking?.type !== "enabled" || request.reasoning_effort !== "low")) {
    return new Response(null, { status: 422 });
  }
  if (!preview && prompt.includes("测试私有重放") && !messages.some(message =>
    message.server_tool_calls?.some(step => step.calls.some(call => call.signature === deepSeekFixtureSignature)))) {
    return new Response(null, { status: 422 });
  }

  const scenario = preview?.scenario?.(prompt);
  const plain = !enabled || (!preview && prompt.includes("不触发工具"));
  const readUrl = preview ? preview.readUrl(prompt) : (prompt.includes(deepSeekFixtureUrl) ? deepSeekFixtureUrl : null);
  const didRead = !plain && reads && (!searches || request.thinking.type === "disabled") && Boolean(readUrl);
  const didSearch = !plain && searches;
  const calls = [];
  if (didSearch) {
    calls.push({
      id: "srvtoolu_s_00_synthetic", type: "deepseek_web_search", kind: "search",
      action: { type: "search", queries: ["synthetic example"] }, status: "completed",
      sources: [{ type: "url", url: deepSeekFixtureUrl, title: "合成网页", published_at: "2026-01-02" }],
    });
  }
  if (didRead) {
    const failed = !preview && prompt.includes("读链接失败");
    calls.push({
      id: "srvtoolu_rl_00_synthetic", type: "deepseek_read_url", kind: "read_link",
      action: { type: "read_link", url: readUrl }, status: failed ? "failed" : "completed",
      ...(failed ? { error: { code: "no_access" } } : {
        page: { url: readUrl, title: "合成网页", published_at: "2026-01-02" },
        signature: deepSeekFixtureSignature,
      }),
    });
  }
  const id = "synthetic-" + crypto.randomUUID();
  const chunk = (delta, finish_reason = null, server_tool_event) => frame({
    id, choices: [{ delta, finish_reason, ...(server_tool_event ? { server_tool_event } : {}) }],
  });
  const toolFrames = calls.map((call, index) => {
    const { status, signature: _signature, page, sources, error, ...opening } = { ...call, index };
    return chunk({}, null, { type: "call_started", step: 0, call: opening }) +
      chunk({}, null, { type: "call_completed", step: 0, call: { id: opening.id, index, status, page, sources, error } });
  }).join("");
  const answer = preview?.reply({ messages, search: didSearch, read: didRead }) ?? deepSeekFixtureAnswer;
  const quoted = didSearch ? "示例链接" : "本轮关联的链接";
  const offset = preview ? answer.lastIndexOf(quoted) : 0;
  const start = preview ? Array.from(answer.slice(0, offset)).length : 0;
  const length = preview ? Array.from(quoted).length : 7;
  const annotations = offset >= 0 && calls.some(call => call.status === "completed") ? [
    { type: "url_citation", url_citation: { url: didSearch ? deepSeekFixtureUrl : readUrl,
      title: "合成网页", start_index: start, end_index: start + length } },
  ] : [];
  const deltas = chunk({ content: answer.slice(0, 4) }) + chunk({ content: answer.slice(4) });
  const usage = {
    prompt_tokens: 40, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 12 },
    ...(enabled ? { server_tool_use: { tool_search: didSearch ? 1 : 0, tool_fetch: didRead ? 1 : 0, tool_image_search: 0 } } : {}),
  };
  if (scenario === "error" || (!preview && prompt.includes("中途错误"))) return new Response(toolFrames + deltas +
    frame({ id, choices: [], usage, error: { code: "server_error", message: "FIXTURE_PRIVATE_ERROR" } }), { headers });
  if (!preview && prompt.includes("中途断流")) return new Response(toolFrames + deltas, { headers });
  if (!preview && prompt.includes("测试慢流")) {
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(toolFrames + deltas));
        init.signal.addEventListener("abort", () => controller.error(init.signal.reason), { once: true });
      },
    }), { headers });
  }
  const refusal = !preview && prompt.includes("拒绝内容");
  const metadata = enabled ? {
    ...(refusal ? {} : { annotations }),
    server_tool_calls: calls.length ? [{
      index: 0, ...(request.thinking.type === "enabled" ? { reasoning_content: "" } : {}),
      calls: calls.map((call, index) => ({ index, ...call })),
    }] : [],
  } : {};
  const reason = refusal ? "content_filter" : !preview && prompt.includes("截断回答") ? "length" : "stop";
  const closing = chunk(metadata, reason) + frame({ id, choices: [], usage }) + frame("[DONE]");
  if (scenario === "slow") {
    return new Response(preview.delay(toolFrames + deltas, chunk({ content: "\n\n第二段已到达。" }) + closing, init.signal), { headers });
  }
  return new Response(toolFrames + (refusal ? "" : deltas) + closing, { headers });
}
