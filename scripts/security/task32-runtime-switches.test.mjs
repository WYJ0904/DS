import assert from "node:assert/strict";
import { test } from "node:test";
import { runtimePaused, scheduledJobPaused } from "../../server/ds-security/switches.ts";

test("runtime and scheduled switches have independent scopes and retain the legacy generation switch", () => {
  const flash = { id: "ds-flash", provider: "deepseek", externalId: "deepseek-flash" };
  const gemini = { id: "ds-google", provider: "google", externalId: "gemini-3.1-pro-preview" };
  assert.equal(runtimePaused({}, "generation", flash), false);
  assert.equal(runtimePaused({ DS_CHAT_DISABLED: "true" }, "generation", flash), true);
  assert.equal(runtimePaused({ DS_CHAT_DISABLED: "true" }, "files", flash), false);
  const env = { DS_RUNTIME_PAUSED: " web, MODEL:ds-flash, provider:Gemini, job:pricing " };
  assert.equal(runtimePaused(env, "generation", flash), true);
  assert.equal(runtimePaused(env, "memory", gemini), true);
  assert.equal(runtimePaused(env, "generation", { provider: "openai", externalId: "gpt-5.4" }), false);
  assert.equal(runtimePaused(env, "generation", { provider: "deepseek", externalId: "ds-flash-standard" }), false);
  assert.equal(runtimePaused(env, "web"), true);
  assert.equal(runtimePaused(env, "voice"), false);
  assert.equal(scheduledJobPaused(env, "pricing"), true);
  assert.equal(scheduledJobPaused(env, "file-maintenance"), false);
  assert.equal(runtimePaused({ DS_RUNTIME_PAUSED: "model:deepseek-flash" }, "compression", flash), true);
  assert.equal(runtimePaused({ DS_RUNTIME_PAUSED: "all" }, "compression", flash), true);
  assert.equal(scheduledJobPaused({ DS_RUNTIME_PAUSED: "all" }, "import-maintenance"), false);
  assert.equal(runtimePaused({ DS_RUNTIME_PAUSED: "" }, "generation", flash), false);
});
