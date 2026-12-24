import { voiceLimits, voiceOptions, type VoiceChoice } from "../contracts/ds-voice";
import { supplierIdentifier } from "../ds-usage/calls";
import { countVoiceCharacters, mediaType, readVoiceBody, VoiceError } from "./body";
import { makeWav, readWavPcm } from "./wav";

const deepSeekVoiceOrigin = "https://api.deepseek.com";
const unavailable = () => new VoiceError("VOICE_UNAVAILABLE", 503);

function cappedWav(body: ReadableStream<Uint8Array>, declaredLength: number, signal: AbortSignal) {
  // Check the PCM structure before treating EOF as delivered, without buffering the audio.
  const header = new Uint8Array(16);
  const fields = new DataView(header.buffer);
  let needed = 12;
  let headerRead = 0;
  let total = 0;
  let riffLength = 0;
  let chunks = 0;
  let formatLength = 0;
  let skip = 0;
  let frameSize = 0;
  let hasData = false;
  let openData: number | null = null;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > voiceLimits.maxAudioResponseBytes) throw unavailable();
      for (let offset = 0; offset < chunk.byteLength;) {
        if (openData !== null) {
          openData += chunk.byteLength - offset;
          break;
        }
        if (skip) {
          const length = Math.min(skip, chunk.byteLength - offset);
          offset += length;
          skip -= length;
          continue;
        }
        const take = Math.min(needed - headerRead, chunk.byteLength - offset);
        header.set(chunk.subarray(offset, offset + take), headerRead);
        offset += take;
        headerRead += take;
        if (headerRead < needed) continue;
        headerRead = 0;
        if (needed === 12) {
          if (fields.getUint32(0) !== 0x52494646 || fields.getUint32(8) !== 0x57415645) throw unavailable();
          const size = fields.getUint32(4, true);
          if (size !== 0 && size !== 0xffffffff) {
            riffLength = size + 8;
            if (riffLength < 44 || riffLength > voiceLimits.maxAudioResponseBytes) throw unavailable();
          }
          needed = 8;
          continue;
        }
        if (needed === 16) {
          const channels = fields.getUint16(2, true), sampleRate = fields.getUint32(4, true);
          frameSize = fields.getUint16(12, true);
          if (fields.getUint16(0, true) !== 1 || fields.getUint16(14, true) !== 16
            || (channels !== 1 && channels !== 2) || sampleRate < 8000 || sampleRate > 96000
            || frameSize !== channels * 2 || fields.getUint32(8, true) !== frameSize * sampleRate) throw unavailable();
          skip = formatLength + formatLength % 2 - 16;
          needed = 8;
          continue;
        }
        if (++chunks > 32) throw unavailable();
        const kind = fields.getUint32(0), size = fields.getUint32(4, true);
        if (kind === 0x64617461) {
          if (!frameSize || hasData || !size) throw unavailable();
          hasData = true;
          if (!riffLength && size === 0xffffffff) {
            openData = 0;
            continue;
          }
          if (size % frameSize) throw unavailable();
        }
        if (size > voiceLimits.maxAudioResponseBytes) throw unavailable();
        if (kind === 0x666d7420) {
          if (frameSize || size < 16) throw unavailable();
          formatLength = size;
          needed = 16;
        } else {
          skip = size + size % 2;
        }
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (!hasData || headerRead || skip || needed !== 8
        || (openData !== null && (!openData || openData % frameSize))
        || (declaredLength && total !== declaredLength) || (riffLength && total !== riffLength)) throw unavailable();
    },
  }), { signal });
}

export function deepSeekVoiceAdapter(key: string, transport: typeof fetch = fetch) {
  async function call(path: "/v1/tools/asr" | "/v1/tools/tts", body: BodyInit, accept: string, signal: AbortSignal) {
    const headers = new Headers({ Authorization: "Bearer " + key, Accept: accept });
    if (typeof body === "string") headers.set("Content-Type", "application/json");
    let response: Response;
    try {
      response = await transport(deepSeekVoiceOrigin + path, {
        method: "POST", redirect: "manual", cache: "no-store", headers, body, signal,
      });
    } catch (error) {
      if (error instanceof VoiceError) throw error;
      throw unavailable();
    }
    if (response.status !== 200 || mediaType(response) !== accept || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw unavailable();
    }
    return response;
  }

  async function transcribeWithReceipt(wav: Uint8Array, clientSignal: AbortSignal) {
      const audio = makeWav(readWavPcm(wav));
      const form = new FormData();
      form.set("file", new Blob([audio], { type: "audio/wav" }), "speech.wav");
      const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(150_000)]);
      const response = await call("/v1/tools/asr", form, "application/json", signal);
      try {
        const bytes = await readVoiceBody(response, voiceLimits.maxTextRequestBytes, unavailable(), signal);
        const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
        if (!data || typeof data !== "object" || !("text" in data) || typeof data.text !== "string") throw unavailable();
        if (countVoiceCharacters(data.text, Number.MAX_SAFE_INTEGER) < 0) throw unavailable();
        const durationMs = "duration_ms" in data && typeof data.duration_ms === "number"
          && Number.isSafeInteger(data.duration_ms) && data.duration_ms >= 0 ? data.duration_ms : null;
        const id = supplierIdentifier("request_id" in data ? data.request_id : null, [key]);
        const supplierRequestId = id && /^[A-Za-z0-9._:-]{1,160}$/u.test(id) ? id : null;
        return { text: data.text.replaceAll(key, "[已移除凭据]"), durationMs, supplierRequestId };
      } catch {
        throw unavailable();
      }
  }

  return {
    transcribeWithReceipt,
    async transcribe(wav: Uint8Array, signal: AbortSignal) { return (await transcribeWithReceipt(wav, signal)).text; },
    async synthesize(text: string, voice: VoiceChoice, clientSignal: AbortSignal) {
      const length = countVoiceCharacters(text, voiceLimits.maxTextCharacters, true);
      if (length < 0 || !text.trim() || !voiceOptions.includes(voice)) throw new VoiceError("VOICE_INVALID_TEXT", 400);
      if (length > voiceLimits.maxTextCharacters) throw new VoiceError("VOICE_TEXT_LIMIT", 413);
      const body = JSON.stringify({ text, voice_id: voice, format: "wav", filter_markdown: true });
      if (new TextEncoder().encode(body).byteLength > voiceLimits.maxTextRequestBytes) throw new VoiceError("VOICE_TEXT_LIMIT", 413);
      const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(31 * 60_000)]);
      const response = await call("/v1/tools/tts", body, "audio/wav", signal);
      const lengthHeader = response.headers.get("Content-Length");
      const declaredLength = lengthHeader === null ? 0 : Number(lengthHeader);
      if (lengthHeader !== null && (!Number.isSafeInteger(declaredLength) || declaredLength < 44
        || declaredLength > voiceLimits.maxAudioResponseBytes)) {
        await response.body!.cancel().catch(() => undefined);
        throw unavailable();
      }
      return cappedWav(response.body!, declaredLength, signal);
    },
  };
}
