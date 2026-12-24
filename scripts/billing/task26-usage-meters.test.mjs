import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

const compiled = await build({ stdin: { contents: [
  "export { normalizeCallSaleMeters } from './server/ds-pricing/usage-meters';",
  "export { normalizeModelUsage } from './server/ds-usage/model-usage';",
  "export { publicScopes } from './server/ds-pricing/authorities';",
].join("\n"), resolveDir: process.cwd() }, bundle: true, platform: "node", format: "esm", write: false });
const { normalizeCallSaleMeters: normalize, normalizeModelUsage, publicScopes } = await import("data:text/javascript;base64,"
  + Buffer.from(compiled.outputFiles[0].contents).toString("base64"));
const lines = publicScopes.map(({ meter }) => ({ reference: { meter } }));
const call = (provider, model, activity = "chat") => ({ accountId: "synthetic-account", provider, model, activity });
const terminal = (provider, actualModel, rawUsage) => ({ ...normalizeModelUsage(provider, rawUsage), rawUsage, actualModel,
  status: "completed", standardTier: provider === "openai" ? true : undefined });
const resultMap = rows => Object.fromEntries(rows.map(row => [row.meter.meter, row.units]));

test("Task 25 redacted terminal evidence replays exact DeepSeek and OpenAI model identity, and holds a Gemini redirect", async () => {
  const doc = await readFile(new URL("../../docs/task25/MODEL_USAGE_EVIDENCE.md", import.meta.url), "utf8");
  const evidence = JSON.parse(doc.match(/`{3}json\s*([\s\S]+?)`{3}/u)[1]);
  const ds = call("deepseek", "deepseek-flash");
  const dsResult = terminal("deepseek", ds.model, evidence.deepseek);
  assert.deepEqual(resultMap(normalize(ds, dsResult, lines)), { uncached_input: "39", output: "23", reasoning: "19" });
  assert.equal(normalize(ds, { ...dsResult, actualModel: "deepseek-v4-pro" }, lines), null);
  const oa = call("openai", "gpt-5.4-mini");
  const oaResult = terminal("openai", "gpt-5.4-mini-2026-03-17", evidence.openai);
  assert.deepEqual(resultMap(normalize(oa, oaResult, lines)), { uncached_input: "19", output: "7" });
  assert.equal(normalize(oa, { ...oaResult, actualModel: "gpt-5.4-mini-2099-03-17" }, lines), null);
  assert.equal(normalize(oa, { ...oaResult, standardTier: undefined }, lines), null);
  assert.equal(normalize(oa, { ...oaResult, standardTier: false }, lines), null);
  assert.equal(normalize(call("google", "gemini-3.5-flash"), terminal("google", "gemini-3.6-flash", evidence.google), lines), null);
});

test("DeepSeek Flash native web usage bills model tokens once and keeps included usage as evidence", () => {
  const c = call("deepseek", "deepseek-flash");
  const raw = { prompt_tokens: 1300, prompt_cache_hit_tokens: 500, prompt_cache_miss_tokens: 800,
    completion_tokens: 144, total_tokens: 1444, completion_tokens_details: { reasoning_tokens: 60, safety_tokens: 21 },
    server_tool_use: { tool_search: 4, tool_fetch: 3, tool_image_search: 0 } };
  const result = terminal("deepseek", c.model, raw);
  assert.equal(result.tokens, 1444);
  assert.deepEqual(result.meters.filter(meter => ["safety_output", "tool_search", "tool_fetch"].includes(meter.meter)), [
    { meter: "safety_output", unit: "token", units: "21", includedIn: "output" },
    { meter: "tool_search", unit: "request", units: "4", includedIn: "model_tokens" },
    { meter: "tool_fetch", unit: "request", units: "3", includedIn: "model_tokens" },
  ]);
  assert.deepEqual(resultMap(normalize(c, result, lines)), { uncached_input: "800", cached_input: "500", output: "144", reasoning: "60" });
  const oversized = { ...raw, completion_tokens_details: { safety_tokens: 145 } };
  assert.equal(normalize(c, terminal("deepseek", c.model, oversized), lines), null);
});

test("Gemini paid quantities reconcile separate tool prompts and thought tokens, with cached PDF/image attribution", () => {
  const c = call("google", "gemini-3.1-flash-lite");
  const raw = { promptTokenCount: 30, cachedContentTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 4,
    toolUsePromptTokenCount: 5, totalTokenCount: 42, promptTokensDetails: [
      { modality: "DOCUMENT", tokenCount: 15 }, { modality: "IMAGE", tokenCount: 5 }, { modality: "TEXT", tokenCount: 10 }],
    cacheTokensDetails: [{ modality: "DOCUMENT", tokenCount: 6 }, { modality: "IMAGE", tokenCount: 2 }, { modality: "TEXT", tokenCount: 2 }] };
  const result = terminal("google", c.model, raw);
  assert.deepEqual(resultMap(normalize(c, result, lines)), { uncached_input: "25", output: "7", cached_input: "10", reasoning: "4",
    document_input_cached_input: "6", document_input_uncached_input: "9",
    image_input_cached_input: "2", image_input_uncached_input: "3" });
  const invalid = { ...raw, cacheTokensDetails: [{ modality: "IMAGE", tokenCount: 10 }] };
  assert.equal(normalize(c, terminal("google", c.model, invalid), lines), null);
  assert.equal(normalize(c, terminal("google", c.model, { ...raw, totalTokenCount: 41 }), lines), null);
  const { cachedContentTokenCount, ...unproven } = raw;
  assert.equal(cachedContentTokenCount, 10);
  assert.equal(normalize(c, terminal("google", c.model, unproven), lines), null);
  assert.equal(normalize(c, { ...result, meters: [{ meter: "output", unit: "token", units: "9999" }] }, lines), null);
  assert.equal(normalize(c, { ...result, status: "canceled" }, lines), null);
});

test("OpenAI 30-minute writes take a distinct subset of input, while a 12h write or missing write counter holds calculation", () => {
  const c = call("openai", "gpt-6.2-sol");
  const detail = { cached_tokens: 2, cache_write_tokens: 3, cache_write_tokens_details: { ttl_30m_tokens: 3, ttl_12h_tokens: 0 } };
  const raw = { input_tokens: 10, output_tokens: 7, total_tokens: 17, input_tokens_details: detail, output_tokens_details: { reasoning_tokens: 4 } };
  assert.deepEqual(resultMap(normalize(c, terminal("openai", c.model, raw), lines)), { uncached_input: "5", cached_input: "2",
    cache_write: "3", output: "7", reasoning: "4" });
  for (const input_tokens_details of [{ cached_tokens: 2 },
    { ...detail, cache_write_tokens_details: { ttl_30m_tokens: 1, ttl_12h_tokens: 2 } }]) {
    assert.equal(normalize(c, terminal("openai", c.model, { ...raw, input_tokens_details }), lines), null);
  }
});

test("standalone evidence confirms successful requests, pages and rounded ASR seconds, not submitted TTS length", () => {
  function tool(activity, rawUsage, meter, unit, units) {
    return normalize(call("deepseek", null, activity), { status: "completed", rawUsage, meters: [{ meter, unit, units }] }, lines);
  }
  assert.deepEqual(resultMap(tool("search", { http_status: 200, result_count: 10 }, "successful_requests", "request", "1")),
    { successful_requests: "1" });
  assert.deepEqual(resultMap(tool("read", { http_status: 200, produced: true }, "successful_requests", "request", "1")), { successful_requests: "1" });
  assert.equal(tool("read", { http_status: 404, result_count: 1 }, "successful_requests", "request", "1"), null);
  assert.deepEqual(resultMap(tool("ocr", { http_status: 200, page_count: 2 }, "pages", "page", "2")), { pages: "2" });
  assert.equal(tool("parse", { http_status: 200, purpose: "text_recognition" }, "pages", "page", "1"), null);
  assert.deepEqual(resultMap(tool("voice_asr", { duration_ms: 3200 }, "audio_duration", "second", "4")), { audio_duration: "4" });
  assert.equal(tool("video_asr", { http_status: 200, duration_ms: 3200 }, "audio_duration", "second", "3"), null);
  assert.equal(tool("voice_tts", { submitted_characters: 17, filter_markdown: true }, "characters", "character", "17"), null);
});
