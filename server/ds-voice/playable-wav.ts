import { voiceLimits } from "../contracts/ds-voice";
import { readVoiceBody, VoiceError } from "./body";

const riff = 0x52494646;
const wave = 0x57415645;
const format = 0x666d7420;
const data = 0x64617461;
const streamLength = 0xffffffff;

/** DeepSeek's streaming WAV can leave RIFF and data lengths unset. Once the
 * bounded body reaches EOF, give browsers a finite PCM container. */
export async function playableVoiceWav(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const unavailable = new VoiceError("VOICE_UNAVAILABLE", 503);
  const bytes = await readVoiceBody(new Response(stream), voiceLimits.maxAudioResponseBytes, unavailable, signal);
  if (bytes.byteLength < 44) throw unavailable;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== riff || view.getUint32(8) !== wave) throw unavailable;
  const riffSize = view.getUint32(4, true);
  if (riffSize !== streamLength && riffSize !== 0 && riffSize !== bytes.byteLength - 8) throw unavailable;
  let frameSize = 0;
  let dataHeader: number | undefined;
  let dataBytes = 0;
  let cursor = 12;
  let chunks = 0;
  while (cursor < bytes.byteLength) {
    if (++chunks > 32 || cursor + 8 > bytes.byteLength) throw unavailable;
    const kind = view.getUint32(cursor);
    const start = cursor + 8;
    const size = view.getUint32(cursor + 4, true);
    // An unset data size is only meaningful as the final chunk of a streamed RIFF.
    const length = kind === data && size === streamLength && (riffSize === streamLength || riffSize === 0)
      ? bytes.byteLength - start : size;
    const next = start + length + length % 2;
    if (next > bytes.byteLength) throw unavailable;
    if (kind === format) {
      if (frameSize || length < 16 || view.getUint16(start, true) !== 1 || view.getUint16(start + 14, true) !== 16) throw unavailable;
      const channels = view.getUint16(start + 2, true);
      const rate = view.getUint32(start + 4, true);
      frameSize = view.getUint16(start + 12, true);
      if ((channels !== 1 && channels !== 2) || rate < 8000 || rate > 96000 || frameSize !== channels * 2
        || view.getUint32(start + 8, true) !== frameSize * rate) throw unavailable;
    }
    if (kind === data) {
      if (!frameSize || dataHeader !== undefined || length === 0 || length % frameSize) throw unavailable;
      dataHeader = cursor + 4;
      dataBytes = length;
    }
    cursor = next;
  }
  if (dataHeader === undefined) throw unavailable;
  view.setUint32(4, bytes.byteLength - 8, true);
  view.setUint32(dataHeader, dataBytes, true);
  return bytes;
}
