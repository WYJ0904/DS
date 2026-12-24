export const geminiFixtureKey = "task15-synthetic-gemini";
export const geminiFixtureModel = "gemini-3.1-flash-lite";
export const geminiFixtureEndpoint = "https://generativelanguage.googleapis.com/v1beta/models/" + geminiFixtureModel +
  ":streamGenerateContent?alt=sse";
export const geminiFixtureUrl = "https://example.com/";
export const geminiFixtureAnswer = "Gemini 模拟读取示例页面。";
export const geminiUnexpectedSearch = {
  prompt: "触发合成的意外 Search 元数据。",
  answer: "SYNTHETICGEMINIRESTRICTEDANSWER",
  thinking: "SYNTHETICGEMINIRESTRICTEDTHINKING",
  query: "SYNTHETICGEMINIRESTRICTEDQUERY",
  suggestion: "SYNTHETICGEMINIRESTRICTEDSUGGESTION",
  title: "SYNTHETICGEMINIRESTRICTEDTITLE",
  url: "https://restricted.example.com/grounding",
};
export const geminiContextCheck = {
  prompt: "检查后续 Gemini 上下文。",
  answer: "合成供应商确认仅收到获准的上一轮回复。",
};

const usage = { promptTokenCount: 16, candidatesTokenCount: 10, thoughtsTokenCount: 4, toolUsePromptTokenCount: 22 };
const retrieval = { urlMetadata: [{ retrievedUrl: geminiFixtureUrl, urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" }] };

function response(chunks) {
  return new Response(chunks.map(chunk => "data: " + JSON.stringify({ responseId: "gemini-url-context-synthetic", ...chunk }) + "\n\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

export function task15GeminiResponse(init) {
  const body = JSON.parse(init.body);
  if (JSON.stringify(body.tools) !== '[{"urlContext":{}}]' || init.headers["x-goog-api-key"] !== geminiFixtureKey
    || body.store !== false || body.generationConfig.thinkingConfig?.thinkingLevel !== "LOW") return new Response(null, { status: 422 });
  const prompt = body.contents?.at(-1)?.parts?.[0]?.text ?? "";
  if (prompt.startsWith(geminiUnexpectedSearch.prompt)) {
    return response([
      { candidates: [{ content: { parts: [
        { text: geminiUnexpectedSearch.thinking, thought: true }, { text: geminiUnexpectedSearch.answer },
      ] }, urlContextMetadata: retrieval }] },
      { candidates: [{ finishReason: "STOP" }] },
      { candidates: [{ groundingMetadata: {
        webSearchQueries: [geminiUnexpectedSearch.query],
        searchEntryPoint: { renderedContent: "<span>" + geminiUnexpectedSearch.suggestion + "</span>" },
        groundingChunks: [{ web: { uri: geminiUnexpectedSearch.url, title: geminiUnexpectedSearch.title } }],
      } }], usageMetadata: usage },
    ]);
  }
  const checkContext = prompt.startsWith(geminiContextCheck.prompt);
  if (checkContext) {
    const actual = body.contents.map(message => [message.role, message.parts.map(part => part.text).join("")]);
    const expected = [["user", geminiFixtureUrl], ["model", geminiFixtureAnswer], ["user", prompt]];
    if (JSON.stringify(actual) !== JSON.stringify(expected)) return new Response(null, { status: 422 });
  }
  return response([{
    candidates: [{
      content: { parts: [{ text: checkContext ? geminiContextCheck.answer : geminiFixtureAnswer }] }, finishReason: "STOP",
      urlContextMetadata: retrieval,
    }],
    usageMetadata: usage,
  }]);
}
