import { voiceLimits, type VoiceChoice } from "../contracts/ds-voice";
import { VoiceError } from "./body";

const riff = 0x52494646;
const wave = 0x57415645;
const formatChunk = 0x666d7420;
const dataChunk = 0x64617461;
const bytesPerSample = 2;
const headerLength = 44;
const byteRate = voiceLimits.sampleRate * bytesPerSample;

export function readWavPcm(bytes: Uint8Array) {
  if (bytes.byteLength > voiceLimits.maxAudioBytes) throw new VoiceError("VOICE_AUDIO_LIMIT", 413);
  const invalid = new VoiceError("VOICE_INVALID_AUDIO", 400);
  if (bytes.byteLength < headerLength) throw invalid;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== riff || view.getUint32(4, true) !== bytes.byteLength - 8 || view.getUint32(8) !== wave) throw invalid;
  let foundFormat = false;
  let samples: Uint8Array | undefined;
  let cursor = 12;
  let chunks = 0;
  while (cursor < bytes.byteLength) {
    if (++chunks > 32 || cursor + 8 > bytes.byteLength) throw invalid;
    const type = view.getUint32(cursor);
    const size = view.getUint32(cursor + 4, true);
    const start = cursor + 8;
    const next = start + size + size % 2;
    if (next > bytes.byteLength) throw invalid;
    if (type === formatChunk) {
      if (foundFormat || (size !== 16 && size !== 18) || (size === 18 && view.getUint16(start + 16, true) !== 0)
        || view.getUint16(start, true) !== 1 || view.getUint16(start + 2, true) !== 1
        || view.getUint32(start + 4, true) !== voiceLimits.sampleRate || view.getUint32(start + 8, true) !== byteRate
        || view.getUint16(start + 12, true) !== bytesPerSample || view.getUint16(start + 14, true) !== 16) throw invalid;
      foundFormat = true;
    } else if (type === dataChunk) {
      if (!foundFormat || samples || size === 0 || size % bytesPerSample !== 0) throw invalid;
      if (size > voiceLimits.maxDurationSeconds * byteRate) throw new VoiceError("VOICE_AUDIO_LIMIT", 413);
      samples = bytes.subarray(start, start + size);
    }
    cursor = next;
  }
  if (!samples) throw invalid;
  return samples;
}

export function makeWav(samples: Uint8Array) {
  const wav = new Uint8Array(headerLength + samples.byteLength);
  const header = new DataView(wav.buffer);
  header.setUint32(0, riff);
  header.setUint32(4, wav.byteLength - 8, true);
  header.setUint32(8, wave);
  header.setUint32(12, formatChunk);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, voiceLimits.sampleRate, true);
  header.setUint32(28, byteRate, true);
  header.setUint16(32, bytesPerSample, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, dataChunk);
  header.setUint32(40, samples.byteLength, true);
  wav.set(samples, headerLength);
  return wav;
}

export function syntheticVoiceWav(voice: VoiceChoice) {
  const length = voiceLimits.sampleRate * 2;
  const samples = new Uint8Array(length * bytesPerSample);
  const view = new DataView(samples.buffer);
  const frequency = voice === "stella" ? 440 : 330;
  for (let index = 0; index < length; index++) {
    const fade = Math.min(1, index / 320, (length - index) / 320);
    const sample = Math.sin(index * 2 * Math.PI * frequency / voiceLimits.sampleRate) * 4000 * fade;
    view.setInt16(index * bytesPerSample, sample, true);
  }
  return makeWav(samples);
}
