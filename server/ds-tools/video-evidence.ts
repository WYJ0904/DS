import { videoEvidenceLimits as limits, type VideoEvidenceAudioStatus, type VideoEvidenceBatch } from "../contracts/ds-video";
import { GenerationError } from "../ds-chat/providers";
import type { ChatFileSource } from "../ds-files/source";
import { readWavPcm } from "../ds-voice/wav";

const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const malformed = () => new GenerationError("VIDEO_FORMAT_UNSUPPORTED", 415);
const oversized = () => new GenerationError("VIDEO_RESULT_LIMIT", 413);
const legacyJsonBytes = 4 * 1024 * 1024;
const readChunkBytes = 1024 * 1024;
const wavHeaderBytes = 44;
const maxTimeline = Number.MAX_SAFE_INTEGER - limits.audioDurationMs;

type Caption = { startMs: number; endMs: number; text: string };
export interface EvidencePayload {
  bytes: number;
  stream(): ReadableStream<Uint8Array>;
  read(): Promise<Uint8Array<ArrayBuffer>>;
}
export interface EvidenceFrame extends EvidencePayload {
  atMs: number;
  width: number;
  height: number;
}
export interface EvidenceAudio extends EvidencePayload {
  startMs: number;
  durationMs: number;
}
export interface StoredVideoEvidence {
  version: 1 | 2 | 3;
  batch?: VideoEvidenceBatch;
  durationMs: number;
  partial: boolean;
  frames: EvidenceFrame[];
  audioStatus: VideoEvidenceAudioStatus;
  audio: EvidenceAudio[];
  captions: Caption[];
}

function fields(value: unknown, allowed: readonly string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) throw malformed();
  return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw malformed();
  return value;
}

function audioStatus(value: unknown): VideoEvidenceAudioStatus {
  if (value !== "included" && value !== "absent" && value !== "unsupported") throw malformed();
  return value;
}

function decodeBase64(value: unknown, byteLimit: number) {
  if (typeof value !== "string" || value.length > Math.ceil(byteLimit / 3) * 4 || value.length % 4 !== 0
    || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) throw malformed();
  const binary = atob(value);
  if (binary.length > byteLimit || btoa(binary) !== value) throw malformed();
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function jpegDimensions(head: Uint8Array, tail: Uint8Array) {
  if (head.length < 12 || head[0] !== 0xff || head[1] !== 0xd8
    || tail[0] !== 0xff || tail[1] !== 0xd9) throw malformed();
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let offset = 2;
  while (offset + 4 < head.length) {
    if (head[offset++] !== 0xff) throw malformed();
    while (head[offset] === 0xff) offset++;
    const marker = head[offset++];
    if (marker === 0xda || offset + 2 > head.length) throw malformed();
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > head.length) throw malformed();
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 8 || head[offset + 2] !== 8) throw malformed();
      const height = view.getUint16(offset + 3);
      const width = view.getUint16(offset + 5);
      if (width < 1 || height < 1 || Math.max(width, height) > limits.frameSide) throw malformed();
      return { width, height };
    }
    offset += length;
  }
  throw malformed();
}

function canonicalWavDuration(header: Uint8Array, bytes: number) {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  // V2 emits canonical mono PCM16 WAV headers in the browser. The separate
  // voice-message decoder has a different per-message quota.
  const dataBytes = bytes - wavHeaderBytes;
  if (header.byteLength !== wavHeaderBytes || bytes > limits.audioBytes || dataBytes < 2 || dataBytes % 2
    || view.getUint32(0) !== 0x52494646 || view.getUint32(4, true) !== bytes - 8 || view.getUint32(8) !== 0x57415645
    || view.getUint32(12) !== 0x666d7420 || view.getUint32(16, true) !== 16
    || view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1
    || view.getUint32(24, true) !== limits.audioRate || view.getUint32(28, true) !== limits.audioRate * 2
    || view.getUint16(32, true) !== 2 || view.getUint16(34, true) !== 16
    || view.getUint32(36) !== 0x64617461 || view.getUint32(40, true) !== dataBytes) throw malformed();
  return integer(Math.ceil(dataBytes * 1000 / (limits.audioRate * 2)), 1, limits.audioDurationMs);
}

function caption(value: unknown, durationMs: number): Caption {
  const entry = fields(value, ["kind", "startMs", "endMs", "text"]);
  const startMs = integer(entry.startMs, 0, durationMs - 1);
  const endMs = integer(entry.endMs, startMs + 1, durationMs);
  if (typeof entry.text !== "string" || !entry.text.trim()
    || utf8.encode(entry.text).byteLength > limits.captionTextBytes) throw malformed();
  return { startMs, endMs, text: entry.text };
}

function memoryPayload(bytes: Uint8Array<ArrayBuffer>): EvidencePayload {
  return { bytes: bytes.length, stream: () => new Blob([bytes]).stream(), read: async () => bytes };
}

// One request-local decrypted staging window makes many small frame reads
// share a chunk without retaining the entire asset or sharing account data.
function stagedRangeReader(source: ChatFileSource) {
  let cached: { offset: number; bytes: Uint8Array } | undefined;
  return async (start: number, bytes: number) => {
    const output = new Uint8Array(bytes);
    let read = 0;
    while (read < bytes) {
      const absolute = start + read;
      const offset = Math.floor(absolute / readChunkBytes) * readChunkBytes;
      if (cached?.offset !== offset) {
        const length = Math.min(readChunkBytes, source.bytes - offset);
        const chunk = await source.read(offset, length);
        if (chunk.length !== length) throw malformed();
        cached = { offset, bytes: chunk };
      }
      const from = absolute - offset;
      const part = cached.bytes.subarray(from, from + bytes - read);
      if (!part.length) throw malformed();
      output.set(part, read);
      read += part.length;
    }
    return output;
  };
}

function stagedPayload(readRange: ReturnType<typeof stagedRangeReader>, start: number, bytes: number): EvidencePayload {
  return {
    bytes,
    stream() {
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (offset === bytes) { controller.close(); return; }
          const length = Math.min(readChunkBytes, bytes - offset);
          const data = await readRange(start + offset, length);
          if (data.byteLength !== length) throw malformed();
          offset += length;
          controller.enqueue(data);
        },
      });
    },
    async read() {
      // The only whole-payload consumer is an individually bounded ASR part.
      if (bytes > limits.audioBytes) throw oversized();
      const data = await readRange(start, bytes);
      if (data.byteLength !== bytes) throw malformed();
      return data;
    },
  };
}

/** Historical v1 uploads expire normally and keep the same raw evidence. */
export function readVideoEvidence(bytes: Uint8Array): StoredVideoEvidence {
  if (!bytes.length || bytes.length > legacyJsonBytes) throw oversized();
  try {
    const source = fields(JSON.parse(decoder.decode(bytes)), ["version", "durationMs", "frames", "audioStatus", "audio", "captions"]);
    if (source.version !== 1 || !Array.isArray(source.frames) || !source.frames.length) throw malformed();
    const durationMs = integer(source.durationMs, 1, maxTimeline);
    let previous = -1;
    const frames = source.frames.map(value => {
      const frame = fields(value, ["atMs", "jpegBase64"]);
      const atMs = integer(frame.atMs, 0, durationMs - 1);
      if (atMs <= previous) throw malformed();
      previous = atMs;
      const jpeg = decodeBase64(frame.jpegBase64, limits.frameBytes);
      return { atMs, ...jpegDimensions(jpeg, jpeg.subarray(-2)), ...memoryPayload(jpeg) };
    });
    const status = audioStatus(source.audioStatus);
    const audio: EvidenceAudio[] = [];
    if (status === "included") {
      const entry = fields(source.audio, ["durationMs", "wavBase64"]);
      const wav = decodeBase64(entry.wavBase64, limits.audioBytes);
      const actual = Math.ceil(readWavPcm(wav).byteLength * 1000 / (limits.audioRate * 2));
      if (Math.abs(integer(entry.durationMs, 1, limits.audioDurationMs) - actual) > 1 || actual > durationMs + 250) throw malformed();
      audio.push({ startMs: 0, durationMs: actual, ...memoryPayload(wav) });
    } else if (source.audio !== undefined) throw malformed();
    const entries = source.captions ?? [];
    if (!Array.isArray(entries)) throw malformed();
    return { version: 1, durationMs, frames, audioStatus: status, partial: status === "unsupported", audio,
      captions: entries.map(value => caption(value, durationMs)) };
  } catch {
    throw malformed();
  }
}

// Validate each encrypted chunk once, retaining only metadata and bounded
// header windows in memory. No full-video or full-evidence allocation.
class Cursor {
  offset = 0;
  indexBytes = 0;
  private pending: Uint8Array = new Uint8Array(0);
  private header = new Uint8Array(limits.recordHeaderBytes);
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  constructor(private readonly source: ChatFileSource, private readonly signal: AbortSignal) {
    this.reader = source.stream().getReader();
  }
  async close() {
    await this.reader.cancel().catch(() => undefined);
    this.reader.releaseLock();
  }
  private async chunk() {
    this.signal.throwIfAborted();
    if (!this.pending.length) {
      const next = await this.reader.read();
      if (next.done || !next.value.length || this.offset + next.value.length > this.source.bytes) throw malformed();
      this.pending = next.value;
    }
    return this.pending;
  }
  private consume(size: number) {
    const result = this.pending.subarray(0, size);
    this.pending = this.pending.subarray(size);
    this.offset += size;
    return result;
  }
  private async transfer(length: number, target?: Uint8Array) {
    if (length < 0 || this.offset + length > this.source.bytes) throw malformed();
    let position = 0;
    while (position < length) {
      const chunk = await this.chunk();
      const size = Math.min(length - position, chunk.length);
      const part = this.consume(size);
      target?.set(part, position);
      position += size;
    }
  }
  skip(bytes: number) { return this.transfer(bytes); }
  async read(bytes: number) {
    const target = new Uint8Array(bytes);
    await this.transfer(bytes, target);
    return target;
  }
  async record(): Promise<unknown> {
    const line = this.header;
    let used = 0;
    while (this.offset < this.source.bytes) {
      const chunk = await this.chunk();
      const lf = chunk.indexOf(10);
      const size = lf < 0 ? chunk.length : lf;
      if (used + size > line.length) throw oversized();
      line.set(this.consume(size), used);
      used += size;
      if (lf >= 0) {
        this.consume(1);
        this.indexBytes += used + 1;
        if (this.indexBytes > limits.evidenceIndexBytes) throw oversized();
        return JSON.parse(decoder.decode(line.subarray(0, used)));
      }
    }
    throw malformed();
  }
}

export async function readStagedVideoEvidence(source: ChatFileSource, signal: AbortSignal): Promise<StoredVideoEvidence> {
  if (!Number.isSafeInteger(source.bytes) || !source.bytes || source.bytes > limits.wireBytes) throw oversized();
  const prefix = await source.read(0, Math.min(source.bytes, 13));
  if (!/^\{"version":[23],/u.test(new TextDecoder().decode(prefix))) {
    if (source.bytes > legacyJsonBytes) throw malformed();
    return readVideoEvidence(await source.read(0, source.bytes));
  }
  const reader = new Cursor(source, signal);
  const readRange = stagedRangeReader(source);
  try {
    const header = fields(await reader.record(), ["version", "durationMs", "audioStatus", "partial", "batch"]);
    if ((header.version !== 2 && header.version !== 3) || typeof header.partial !== "boolean"
      || (header.version === 3) !== Object.hasOwn(header, "batch")) throw malformed();
    const durationMs = integer(header.durationMs, 1, maxTimeline);
    let batch: VideoEvidenceBatch | undefined;
    if (header.version === 3) {
      const meta = fields(header.batch, ["groupId", "ordinal", "count", "startMs", "endMs"]);
      if (typeof meta.groupId !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(meta.groupId)) throw malformed();
      const count = integer(meta.count, 2, durationMs);
      const ordinal = integer(meta.ordinal, 0, count - 1);
      const startMs = integer(meta.startMs, 0, durationMs - 1);
      const endMs = integer(meta.endMs, startMs + 1, durationMs);
      if ((ordinal === 0) !== (startMs === 0) || (ordinal === count - 1) !== (endMs === durationMs)) throw malformed();
      batch = { groupId: meta.groupId, count, ordinal, startMs, endMs };
    }
    const start = batch?.startMs ?? 0;
    const end = batch?.endMs ?? durationMs;
    const status = audioStatus(header.audioStatus);
    const frames: EvidenceFrame[] = [];
    const audio: EvidenceAudio[] = [];
    const captions: Caption[] = [];
    let partial = header.partial || status === "unsupported";
    while (reader.offset < source.bytes) {
      const raw = await reader.record();
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw malformed();
      const kind = (raw as Record<string, unknown>).kind;
      if (kind === "frame") {
        const item = fields(raw, ["kind", "atMs", "bytes"]);
        const atMs = integer(item.atMs, start, end - 1);
        if (atMs <= (frames.at(-1)?.atMs ?? -1)) throw malformed();
        const length = integer(item.bytes, 12, limits.frameBytes);
        const payload = stagedPayload(readRange, reader.offset, length);
        const head = await reader.read(Math.min(readChunkBytes, length - 2));
        await reader.skip(length - head.length - 2);
        const tail = await reader.read(2);
        frames.push({ atMs, ...jpegDimensions(head, tail), ...payload });
      } else if (kind === "audio") {
        if (status !== "included") throw malformed();
        const item = fields(raw, ["kind", "startMs", "durationMs", "bytes"]);
        const startMs = integer(item.startMs, start, end - 1);
        const prior = audio.at(-1);
        const previousEnd = prior ? prior.startMs + prior.durationMs : start;
        if (startMs < previousEnd) throw malformed();
        const length = integer(item.bytes, wavHeaderBytes + 2, limits.audioBytes);
        const payload = stagedPayload(readRange, reader.offset, length);
        const actual = canonicalWavDuration(await reader.read(wavHeaderBytes), length);
        if (Math.abs(integer(item.durationMs, 1, limits.audioDurationMs) - actual) > 1
          || startMs + actual > end + 250) throw malformed();
        await reader.skip(length - wavHeaderBytes);
        audio.push({ startMs, durationMs: actual, ...payload });
        partial ||= startMs > previousEnd + 250;
      } else if (kind === "caption") {
        const cue = caption(raw, durationMs);
        if (batch && (cue.startMs < start || cue.endMs > end)) throw malformed();
        captions.push(cue);
      } else throw malformed();
    }
    if (!frames.length || (status === "included" && !audio.length)) throw malformed();
    const lastAudio = audio.at(-1);
    partial ||= Boolean(lastAudio && lastAudio.startMs + lastAudio.durationMs + 250 < end);
    return { version: header.version, batch, durationMs, audioStatus: status, partial, frames, audio, captions };
  } catch (error) {
    if (signal.aborted || error instanceof GenerationError) throw error;
    throw malformed();
  } finally {
    await reader.close();
  }
}
