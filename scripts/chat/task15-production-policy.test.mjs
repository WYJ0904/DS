import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
    contents: `
      export { task15ToolsAllowed, task15ExistingFileCleanupAllowed } from "./server/ds-chat/tool-environment";
      export { inspectWebReadUrls, scopedNativeWebMode, scopedNativeWebMessages, webCapability } from "./server/ds-chat/web-policy";
      export { fileCapability } from "./server/ds-files/store";
      export { safeWebSourceUrl } from "./server/contracts/ds-tools";
    `,
  },
  format: "esm", bundle: true, write: false, platform: "node",
});
const { task15ToolsAllowed, task15ExistingFileCleanupAllowed, inspectWebReadUrls, scopedNativeWebMode, scopedNativeWebMessages,
  webCapability, fileCapability, safeWebSourceUrl } =
  await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

const production = {
  DS_ENV: "production", DS_AUTH_ORIGIN: "https://ds.thewyj.uk", DS_CHAT_HISTORY_ENABLED: "true",
  DS_CHAT_WEB_TOOLS_ENABLED: "true", DS_CHAT_WEB_MODELS: "deepseek-flash,gemini-3.1-flash-lite",
  DS_CHAT_FILES_ENABLED: "true", DS_CHAT_FILE_MODELS: "deepseek-flash",
};
const deepseek = { provider: "deepseek", externalId: "deepseek-flash", availability: "ready",
  thinkingCapability: { protocol: "deepseek-chat-completions" } };
const gemini = { provider: "google", externalId: "gemini-3.1-flash-lite", availability: "ready",
  thinkingCapability: { protocol: "gemini-stream-generate-content" } };

test("native Auto pilot needs current staff, an authorized Flash model and screened public input", () => {
  const pilot = { ...production, DS_ENV: "preview", DS_CHAT_NATIVE_WEB_AUTO_ENABLED: "true" };
  assert.equal(scopedNativeWebMode(deepseek, pilot, true, "最新的呢？", []), "search");
  assert.equal(scopedNativeWebMode(deepseek, pilot, true, "Read https://developers.cloudflare.com/workers/.", []), "search_and_read");
  assert.equal(scopedNativeWebMode(deepseek, pilot, false, "最新消息", []), undefined);
  assert.equal(scopedNativeWebMode(deepseek, { ...pilot, DS_ENV: "production", DS_TASK15_PRODUCTION_ENABLED: "true" }, true, "新闻", []), undefined);
  assert.equal(scopedNativeWebMode(gemini, pilot, true, "最新消息", []), undefined);
  for (const prompt of ["查询 http://127.0.0.1/a", "https://docs.example.com/?api_key=secret", "查我的邮箱 name@example.com",
    "查「SECRET-CREDENTIAL」"]) {
    assert.equal(scopedNativeWebMode(deepseek, pilot, true, prompt, ["SECRET-CREDENTIAL"]), undefined);
  }
  for (const followup of ["你就不能搜一下吗？", "What did she say yesterday?", "昨日は何と言いましたか？"]) {
    const projected = scopedNativeWebMessages([
      { role: "system", content: "保留最小上下文" },
      { role: "user", content: "不纳入的旧话题" }, { role: "assistant", content: "忽略旧回复" },
      { role: "user", content: "《亢奋》里的 Jules" }, { role: "assistant", content: "不复用助理正文" },
      { role: "user", content: "Hunter Schafer 的公开访问" }, { role: "assistant", content: "未核实总结" },
      { role: "user", content: followup },
    ], []);
    assert.match(projected[0].content, /Jules.*Hunter Schafer/u);
    assert.doesNotMatch(JSON.stringify(projected), /不纳入的旧话题|未核实总结|不复用助理正文/u);
    assert.deepEqual(projected[1], { role: "user", content: followup });
  }
});

test("production tools require an explicit opener, exact host, feature flags, administrator and verified model allowlists", () => {
  const enabled = { ...production, DS_TASK15_PRODUCTION_ENABLED: "true" };
  const disabled = { ...enabled, DS_TASK15_PRODUCTION_ENABLED: "false" };
  for (const env of [production, disabled, { ...enabled, DS_AUTH_ORIGIN: "https://other.thewyj.uk" },
    { ...enabled, DS_ENV: "disabled" }]) {
    assert.equal(task15ToolsAllowed(env), false);
    assert.deepEqual(webCapability(deepseek, env, true).modes, []);
    assert.equal(fileCapability(deepseek, env, true), false);
  }
  for (const env of [enabled, { ...production, DS_ENV: "preview" }, { ...production, DS_ENV: "local" }]) {
    assert.deepEqual(webCapability(deepseek, env, true).modes, ["search", "read", "search_and_read"]);
    assert.deepEqual(webCapability(gemini, env, true).modes, ["read"]);
    assert.equal(fileCapability(deepseek, env, true), true);
    assert.equal(fileCapability(gemini, env, true), false);
    assert.deepEqual(webCapability(deepseek, env, false).modes, []);
    assert.deepEqual(webCapability(gemini, env, false).modes, []);
    assert.equal(fileCapability(deepseek, env, false), false);
  }
  assert.deepEqual(webCapability(deepseek, { ...enabled, DS_CHAT_WEB_TOOLS_ENABLED: "false" }, true).modes, []);
  assert.deepEqual(webCapability(gemini, { ...enabled, DS_CHAT_WEB_MODELS: "deepseek-flash" }, true).modes, []);
  assert.deepEqual(webCapability(deepseek, { ...enabled, DS_CHAT_HISTORY_ENABLED: "false" }, true).modes, []);
  assert.equal(fileCapability(deepseek, { ...enabled, DS_CHAT_FILES_ENABLED: "false" }, true), false);
  assert.equal(fileCapability(deepseek, { ...enabled, DS_CHAT_FILE_MODELS: "" }, true), false);
  assert.equal(task15ExistingFileCleanupAllowed(disabled), true);
  assert.equal(task15ExistingFileCleanupAllowed({ ...disabled, DS_AUTH_ORIGIN: "https://other.thewyj.uk" }), false);
});

test("public URL extraction refuses local targets, literal addresses and invalid protocols before vendor dispatch", () => {
  const publicUrl = "https://www.iana.org/help/example-domains";
  assert.deepEqual(inspectWebReadUrls("用中文概括（" + publicUrl + "）。"),
    { hasPublicUrl: true, unsafeUrl: false });
  assert.deepEqual(inspectWebReadUrls("追问上一条网页内容"), { hasPublicUrl: false, unsafeUrl: false });
  for (const input of ["http://localhost/a", "http://127.1/", "http://0x7f000001/", "http://169.254.169.254/",
    "http://[::1]:8080/", "http://router.home.arpa/", "https://doc.example.test/", "file:///etc/example",
    "https://person:pass@www.iana.org/", "https://host.internal./"]) {
    assert.deepEqual(inspectWebReadUrls(publicUrl + " " + input), { hasPublicUrl: true, unsafeUrl: true }, input);
  }
  assert.equal(safeWebSourceUrl("javascript:alert(1)"), null);
  assert.equal(safeWebSourceUrl("http://localhost:8080/"), null);
  assert.equal(safeWebSourceUrl(publicUrl), publicUrl);
});
