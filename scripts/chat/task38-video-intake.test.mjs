import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  stdin: { resolveDir: root, loader: "ts", contents: 'export { claimUploadToolPorts } from "./server/ds-files/upload-quote";' },
  bundle: true, write: false, platform: "neutral", format: "esm", mainFields: ["module", "main"],
});
const { claimUploadToolPorts } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const env = {
  DS_ENV: "local", DS_UNIFIED_TOOLS_ENABLED: "true", DS_UNIFIED_VIDEO_ENABLED: "true",
  DS_CHAT_LARGE_FILES_ENABLED: "true", DS_CHAT_FILE_STAGING: {}, DS_CHAT_FILE_STAGING_KEY: "a".repeat(43),
  DS_TERMS_VERSION: "ds-terms-2026-12-v2",
};
const source = { name: "synthetic.mp4", bytes: 200, conversationId: "test-case", uploadId: "fixture", model: {} };
const ports = { charging: {} };
const invoke = (options = {}) => claimUploadToolPorts(new Request("https://fixture.example", { headers: options.headers }),
  { ...env, ...options.bindings }, {}, {}, { ...source, ...options.file }, ports);

test("staged video evidence persists locally without an attachment-intake quote", async () => {
  assert.equal(await invoke(), ports);
});

test("disabled staging, invalid names and explicit mismatched quote headers do not enter local video intake", async () => {
  const unsupported = { code: "FILE_FORMAT_UNSUPPORTED", status: 415 };
  await assert.rejects(() => invoke({ bindings: { DS_UNIFIED_VIDEO_ENABLED: "false" } }), unsupported);
  await assert.rejects(() => invoke({ file: { name: "nested/synthetic.mp4" } }));
  await assert.rejects(() => invoke({ headers: { "X-DS-Wallet-Charge": "1" } }), unsupported);
});
