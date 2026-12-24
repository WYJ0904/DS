import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";

const bundled = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents:
    "export { playableVoiceWav } from './server/ds-voice/playable-wav';\n"
    + "export { makeWav } from './server/ds-voice/wav';" },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { playableVoiceWav, makeWav } = await import(
  "data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64")
);
const signal = new AbortController().signal;

function streamedFixture() {
  const wav = makeWav(new Uint8Array([1, 0, 2, 0, 0, 0, 0, 0]));
  const view = new DataView(wav.buffer);
  view.setUint32(4, 0xffffffff, true);
  view.setUint32(24, 24000, true);
  view.setUint32(28, 48000, true);
  view.setUint32(40, 0xffffffff, true);
  return wav;
}

test("Production TTS turns the verified provider streaming header into a finite WAV without altering PCM", async () => {
  const raw = streamedFixture();
  const split = new ReadableStream({ start(controller) {
    for (const part of [raw.slice(0, 9), raw.slice(9, 41), raw.slice(41)]) controller.enqueue(part);
    controller.close();
  } });
  const playable = await playableVoiceWav(split, signal);
  const view = new DataView(playable.buffer, playable.byteOffset, playable.byteLength);
  assert.equal(view.getUint32(4, true), raw.length - 8);
  assert.equal(view.getUint32(40, true), raw.length - 44);
  assert.equal(view.getUint32(24, true), 24000);
  assert.deepEqual(playable.slice(44), raw.slice(44));
  assert.deepEqual(await playableVoiceWav(new Response(playable).body, signal), playable);
});

test("Production TTS rejects empty, truncated, invalid and non-PCM bodies", async () => {
  const badFormat = streamedFixture();
  new DataView(badFormat.buffer).setUint16(20, 3, true);
  const badLength = streamedFixture();
  new DataView(badLength.buffer).setUint32(4, badLength.length, true);
  for (const raw of [streamedFixture().slice(0, 44), streamedFixture().slice(0, 51), badFormat, badLength]) {
    await assert.rejects(playableVoiceWav(new Response(raw).body, signal), { code: "VOICE_UNAVAILABLE" });
  }
});
