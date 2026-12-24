import { AudioSampleSink, BlobSource, Input, MP4, QTFF, WEBM, type AudioSample } from "mediabunny";
import { videoEvidenceLimits as limits } from "../server/contracts/ds-video";

export interface VideoAudioClip {
  startMs: number;
  durationMs: number;
  blob: Blob;
}

export interface LocalVideoAudio {
  audioStatus: "included" | "absent" | "unsupported";
  audioChunks: VideoAudioClip[];
  partial: boolean;
}

const wavHeaderBytes = 44;
const recordPaddingBytes = 128;
const smallGapFrames = limits.audioRate / 4;
const maxNativeSampleFrames = 65_536;
const maxNativeChannels = 8;

function pcmHeader(frames: number) {
  const header = new DataView(new ArrayBuffer(wavHeaderBytes));
  const bytes = frames * 2;
  header.setUint32(0, 0x52494646);
  header.setUint32(4, 36 + bytes, true);
  header.setUint32(8, 0x57415645);
  header.setUint32(12, 0x666d7420);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, limits.audioRate, true);
  header.setUint32(28, limits.audioRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, 0x64617461);
  header.setUint32(40, bytes, true);
  return header.buffer;
}

interface ClipBuffer {
  start: number;
  count: number;
  frameLimit: number;
  pcm: DataView<ArrayBuffer>;
}

const milliseconds = (at: number) => at * 1000 / limits.audioRate;

function readChannels(sample: AudioSample) {
  if (!Number.isSafeInteger(sample.numberOfFrames) || sample.numberOfFrames < 1 || sample.numberOfFrames > maxNativeSampleFrames
    || !Number.isSafeInteger(sample.numberOfChannels) || sample.numberOfChannels < 1 || sample.numberOfChannels > maxNativeChannels
    || !Number.isSafeInteger(sample.sampleRate) || sample.sampleRate < 1 || sample.sampleRate > 384_000
    || !Number.isFinite(sample.timestamp)) throw new Error("Invalid browser audio sample");
  return Array.from({ length: sample.numberOfChannels }, (_, planeIndex) => {
    const values = new Float32Array(sample.numberOfFrames);
    sample.copyTo(values, { format: "f32-planar", planeIndex });
    return values;
  });
}

function pcmAt(channels: readonly Float32Array[], sampleIndex: number, length: number) {
  const position = Math.min(length - 1, Math.max(0, sampleIndex));
  const low = Math.floor(position);
  const high = Math.min(length - 1, low + 1);
  const weight = position - low;
  let level = 0;
  for (const data of channels) level += data[low] * (1 - weight) + data[high] * weight;
  const mean = level / channels.length;
  if (!Number.isFinite(mean)) return 0;
  const sample = Math.min(1, Math.max(-1, mean));
  return sample * (sample < 0 ? 0x8000 : 0x7fff);
}

/**
 * Demux from Blob ranges and decode one native audio sample at a time. Each
 * completed WAV is independent and at most one provider request in duration.
 */
export async function extractLocalVideoAudio(file: File, durationMs: number, wireBudget: number,
  caller: AbortSignal, deadline: AbortSignal, range?: { startMs: number; endMs: number }): Promise<LocalVideoAudio> {
  const signal = AbortSignal.any([caller, deadline]);
  const input = new Input({
    formats: [MP4, QTFF, WEBM],
    source: new BlobSource(file, { maxCacheSize: 4 * 1024 * 1024 }),
  });
  const stop = () => input.dispose();
  signal.addEventListener("abort", stop, { once: true });
  const audioChunks: VideoAudioClip[] = [];
  let available = wireBudget;
  let chunk: ClipBuffer | undefined;
  let incomplete = false;
  let writtenUntil = 0;
  const minimumFrame = Math.floor((range?.startMs ?? 0) * limits.audioRate / 1000);
  const maximumFrame = Math.floor((range?.endMs ?? durationMs) * limits.audioRate / 1000);
  const framesPerClip = Math.floor(Math.min(limits.audioDurationMs * limits.audioRate / 1000,
    (limits.audioBytes - wavHeaderBytes) / 2));

  function finishClip() {
    if (chunk?.count) {
      const startMs = Math.round(milliseconds(chunk.start));
      const durationMs = Math.ceil(milliseconds(chunk.count));
      const blob = new Blob([pcmHeader(chunk.count), new Uint8Array(chunk.pcm.buffer, 0, chunk.count * 2)], { type: "audio/wav" });
      const previous = audioChunks.at(-1);
      if ((!previous || startMs >= previous.startMs + previous.durationMs)
        && blob.size + recordPaddingBytes <= available) {
        audioChunks.push({ startMs, durationMs, blob });
        available -= blob.size + recordPaddingBytes;
      } else incomplete = true;
    }
    chunk = undefined;
  }

  function nextClip(at: number): ClipBuffer | undefined {
    // Round the leading boundary up to a full millisecond to keep adjacent
    // records from overlapping after serializing integer timestamps.
    const previous = audioChunks.at(-1);
    const startMs = Math.max(Math.ceil(milliseconds(at)), previous ? previous.startMs + previous.durationMs : 0);
    const start = Math.round(startMs * limits.audioRate / 1000);
    const frameLimit = Math.min(framesPerClip, maximumFrame - start,
      Math.floor((available - recordPaddingBytes - wavHeaderBytes) / 2));
    if (frameLimit < 1) return;
    return { start, frameLimit, count: 0, pcm: new DataView(new ArrayBuffer(frameLimit * 2)) };
  }

  try {
    signal.throwIfAborted();
    const track = await input.getPrimaryAudioTrack();
    if (!track) return { audioStatus: "absent", audioChunks, partial: false };
    if (!await track.canDecode()) return { audioStatus: "unsupported", audioChunks, partial: true };
    const sink = new AudioSampleSink(track);
    for await (const sample of sink.samples((range?.startMs ?? 0) / 1000, (range?.endMs ?? durationMs) / 1000)) {
      try {
        signal.throwIfAborted();
        const channels = readChannels(sample);
        const start = Math.max(minimumFrame, Math.round(sample.timestamp * limits.audioRate), writtenUntil);
        const end = Math.min(maximumFrame, Math.round((sample.timestamp + sample.numberOfFrames / sample.sampleRate) * limits.audioRate));
        let position = start;
        if (chunk && position > chunk.start + chunk.count + smallGapFrames) {
          finishClip();
          incomplete = true;
        }
        while (position < end) {
          chunk ??= nextClip(position);
          if (!chunk) {
            incomplete = true;
            break;
          }
          position = Math.max(position, chunk.start);
          if (position >= end) break;
          const boundary = Math.min(end, chunk.start + chunk.frameLimit);
          for (; position < boundary; position++) {
            const sourceIndex = (position / limits.audioRate - sample.timestamp) * sample.sampleRate;
            chunk.pcm.setInt16((position - chunk.start) * 2, pcmAt(channels, sourceIndex, sample.numberOfFrames), true);
          }
          chunk.count = Math.max(chunk.count, position - chunk.start);
          writtenUntil = position;
          if (chunk.count === chunk.frameLimit) finishClip();
        }
        if (!chunk && position < end) break;
      } finally {
        sample.close();
      }
    }
    finishClip();
    caller.throwIfAborted();
    return { audioStatus: audioChunks.length ? "included" : "unsupported", audioChunks,
      partial: incomplete || deadline.aborted || !audioChunks.length };
  } catch {
    caller.throwIfAborted();
    finishClip();
    return { audioStatus: audioChunks.length ? "included" : "unsupported", audioChunks, partial: true };
  } finally {
    signal.removeEventListener("abort", stop);
    input.dispose();
  }
}
