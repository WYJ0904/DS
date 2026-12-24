import { requestedVideoRanges, videoEvidenceLimits as limits, type VideoEvidenceHeaderV2, type VideoEvidenceHeaderV3,
  type VideoEvidenceFrameV2, type VideoEvidenceAudioV2, type VideoEvidenceCaptionV2, type VideoEvidenceBatch,
  type VideoTimeRange } from "../server/contracts/ds-video";
import { extractLocalVideoAudio, type LocalVideoAudio } from "./video-audio";
import { identifyBrowserVideo } from "./video-container";

type VideoErrorCode = "VIDEO_FORMAT_UNSUPPORTED" | "VIDEO_FILE_LIMIT"
  | "VIDEO_DECODE_UNAVAILABLE" | "VIDEO_PREPARE_TIMEOUT" | "VIDEO_RESULT_LIMIT";

export class VideoPreparationError extends Error {
  constructor(readonly code: VideoErrorCode) {
    super(code);
  }
}

export interface VideoCaption { startMs: number; endMs: number; text: string }
export interface ExtractedVideoEvidence extends VideoEvidenceHeaderV2 {
  frames: { atMs: number; blob: Blob }[];
  audioChunks: LocalVideoAudio["audioChunks"];
  captions: VideoCaption[];
}

const mediaMime = { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm" } as const;
const probeTimeoutMs = 6_000;
const imageProcessingPixels = 1300 * 1300;
const probeWidth = 32;
const probeHeight = 18;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

function waitForMedia(video: HTMLVideoElement, events: readonly string[], signal: AbortSignal, ready: () => boolean,
  start?: () => void) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      for (const event of events) video.removeEventListener(event, check);
      video.removeEventListener("error", check);
      signal.removeEventListener("abort", check);
    };
    function check() {
      if (signal.aborted || video.error) {
        cleanup();
        reject(signal.aborted ? signal.reason : new VideoPreparationError("VIDEO_DECODE_UNAVAILABLE"));
      } else if (ready()) {
        cleanup();
        resolve();
      }
    }
    for (const event of events) video.addEventListener(event, check);
    video.addEventListener("error", check);
    signal.addEventListener("abort", check, { once: true });
    try {
      signal.throwIfAborted();
      start?.();
      check();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function seek(video: HTMLVideoElement, milliseconds: number, signal: AbortSignal) {
  const seconds = milliseconds / 1000;
  return waitForMedia(video, ["seeked", "loadeddata", "canplay"], AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
    () => !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
    () => {
      if (Math.abs(video.currentTime - seconds) > 0.0005) video.currentTime = seconds;
    });
}

function timelinePositions(durationMs: number, count: number) {
  return Array.from({ length: count }, (_, index) => Math.floor(durationMs * (index + 0.5) / count));
}

function focusPositions(question: string, durationMs: number) {
  return new Set(requestedVideoRanges(question, durationMs)
    .flatMap(range => [range.startMs, Math.floor((range.startMs + range.endMs) / 2), Math.min(durationMs - 1, range.endMs)]));
}

function imageDifference(current: Uint8ClampedArray, previous: Uint8ClampedArray | undefined) {
  if (!previous) return 0;
  let sum = 0;
  for (let index = 0; index < current.length; index += 4) sum +=
    Math.abs(current[index] - previous[index]) + Math.abs(current[index + 1] - previous[index + 1])
    + Math.abs(current[index + 2] - previous[index + 2]);
  return sum / (probeWidth * probeHeight * 3);
}

async function chooseSamples(video: HTMLVideoElement, probe: CanvasRenderingContext2D, durationMs: number,
  question: string, caller: AbortSignal, { startMs, endMs }: VideoTimeRange) {
  const windowMs = endMs - startMs;
  const focused = /(?:逐帧|细节|快速|变化|发生|动作|detail|motion|change)/iu.test(question);
  const sampleDistance = focused ? 3_500 : 8_000;
  const anchors = new Set(timelinePositions(windowMs, Math.min(Math.floor(limits.visionImageCount / 3),
    Math.max(3, Math.ceil(windowMs / sampleDistance)))).map(at => at + startMs));
  const focus = new Set([...focusPositions(question, durationMs)].filter(at => at >= startMs && at < endMs));
  const probeCount = Math.min(limits.visionImageCount, Math.max(5, anchors.size * 3));
  const scans = timelinePositions(windowMs, probeCount).map(at => at + startMs);
  const scanTimes = [...new Set([...scans, ...anchors, ...focus])].sort((first, second) => first - second);
  const differences: { at: number; score: number }[] = [];
  let previous: Uint8ClampedArray | undefined;
  let partial = false;
  for (const at of scanTimes) {
    caller.throwIfAborted();
    try {
      await seek(video, at, caller);
      probe.drawImage(video, 0, 0, probeWidth, probeHeight);
      const current = probe.getImageData(0, 0, probeWidth, probeHeight).data;
      const score = imageDifference(current, previous);
      if (score >= 7) differences.push({ at, score });
      previous = current;
    } catch {
      caller.throwIfAborted();
      partial = true;
    }
  }
  const selected = new Set([...anchors, ...focus]);
  differences.sort((first, second) => second.score - first.score);
  for (const { at } of differences) {
    // Retain pronounced scene changes without crowding out the timeline.
    if (selected.size >= anchors.size * 3 + focus.size || selected.size >= limits.visionImageCount) break;
    if ([...selected].every(prior => Math.abs(prior - at) >= Math.min(650, windowMs / 10))) selected.add(at);
  }
  return { positions: [...selected].sort((first, second) => first - second), partial };
}

function imageBlob(canvas: HTMLCanvasElement, quality: number) {
  return new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
}

async function frameAt(video: HTMLVideoElement, canvas: HTMLCanvasElement, context: CanvasRenderingContext2D,
  atMs: number, signal: AbortSignal, frameBudget: number) {
  await seek(video, atMs, signal);
  const sampledAt = Math.round(video.currentTime * 1000);
  // Label the native media playback position that supplied the pixels.
  if (!Number.isSafeInteger(sampledAt) || Math.abs(sampledAt - atMs) > 100) {
    throw new VideoPreparationError("VIDEO_DECODE_UNAVAILABLE");
  }
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.84, 0.68, 0.48, 0.3]) {
    const blob = await abortable(imageBlob(canvas, quality), signal);
    if (blob?.type === "image/jpeg" && blob.size && blob.size <= Math.min(limits.frameBytes, frameBudget)) return { atMs: sampledAt, blob };
  }
  throw new VideoPreparationError("VIDEO_RESULT_LIMIT");
}

function subtitleTracks(video: HTMLVideoElement) {
  const list: TextTrack[] = [];
  for (let index = 0; index < video.textTracks.length; index++) {
    const track = video.textTracks[index];
    if (track.kind === "captions" || track.kind === "subtitles") {
      track.mode = "hidden";
      list.push(track);
    }
  }
  return list;
}

function collectCaptions(tracks: readonly TextTrack[], range: VideoTimeRange) {
  let bytes = 0;
  const captions: VideoCaption[] = [];
  const seen = new Set<string>();
  let partial = false;
  for (const track of tracks) {
    for (let index = 0; track.cues && index < track.cues.length; index++) {
      const cue = track.cues[index];
      if (!("text" in cue) || typeof cue.text !== "string") continue;
      const startMs = Math.max(range.startMs, Math.round(cue.startTime * 1000));
      const endMs = Math.min(range.endMs, Math.round(cue.endTime * 1000));
      if (endMs <= startMs) continue;
      if (cue.text.length > limits.captionTextBytes) { partial = true; continue; }
      const text = decoder.decode(encoder.encode(cue.text)).trim();
      if (!(startMs >= 0 && endMs > startMs) || !text) continue;
      const key = JSON.stringify([startMs, endMs, text]);
      if (seen.has(key)) continue;
      const textBytes = encoder.encode(text).byteLength;
      const recordBytes = encoder.encode(JSON.stringify({ kind: "caption", startMs, endMs, text })).byteLength;
      if (textBytes > limits.captionTextBytes || recordBytes + 1 > limits.recordHeaderBytes) { partial = true; continue; }
      if (bytes + recordBytes + 1 > limits.evidenceIndexBytes) return { captions, bytes, partial: true };
      seen.add(key);
      bytes += recordBytes + 1;
      captions.push({ startMs, endMs, text });
    }
  }
  return { captions, bytes, partial };
}

/** Read local browser media. Only sampled images, separate PCM portions and cue text are prepared for upload. */
export async function extractVideoEvidence(file: File, caller: AbortSignal = new AbortController().signal,
  question = "", window?: VideoTimeRange): Promise<ExtractedVideoEvidence> {
  caller.throwIfAborted();
  if (!file.size || !Number.isSafeInteger(file.size)) throw new VideoPreparationError("VIDEO_FILE_LIMIT");
  const metadataSignal = AbortSignal.any([caller, AbortSignal.timeout(probeTimeoutMs)]);
  let video: HTMLVideoElement | undefined;
  let objectUrl: string | undefined;
  let probe: HTMLCanvasElement | undefined;
  let canvas: HTMLCanvasElement | undefined;
  try {
    const format = await abortable(identifyBrowserVideo(file), metadataSignal);
    if (!format) throw new VideoPreparationError("VIDEO_FORMAT_UNSUPPORTED");
    video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    objectUrl = URL.createObjectURL(new Blob([file], { type: mediaMime[format] }));
    const media = video;
    await waitForMedia(media, ["loadedmetadata"], metadataSignal,
      () => media.readyState >= HTMLMediaElement.HAVE_METADATA, () => { media.src = objectUrl!; });
    const durationMs = Math.round(media.duration * 1000);
    const { videoWidth: width, videoHeight: height } = media;
    if (!Number.isSafeInteger(durationMs) || durationMs < 1 || !width || !height) {
      throw new VideoPreparationError("VIDEO_DECODE_UNAVAILABLE");
    }
    const range = window ?? { startMs: 0, endMs: durationMs };
    if (range.startMs < 0 || range.endMs > durationMs || range.endMs <= range.startMs) {
      throw new VideoPreparationError("VIDEO_DECODE_UNAVAILABLE");
    }
    media.preload = "auto";
    const tracks = subtitleTracks(media);
    probe = document.createElement("canvas");
    probe.width = probeWidth;
    probe.height = probeHeight;
    const probeContext = probe.getContext("2d", { willReadFrequently: true });
    if (!probeContext) throw new VideoPreparationError("VIDEO_DECODE_UNAVAILABLE");
    const choice = await chooseSamples(media, probeContext, durationMs, question, caller, range);

    canvas = document.createElement("canvas");
    const scale = Math.min(1, Math.sqrt(imageProcessingPixels / (width * height)), limits.denseFrameSide / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new VideoPreparationError("VIDEO_DECODE_UNAVAILABLE");
    const frames: ExtractedVideoEvidence["frames"] = [];
    const predictedAudioBytes = (range.endMs - range.startMs) * limits.audioRate * 2 / 1000;
    const encodedFrameBudget = Math.min(limits.visionRequestBytes, limits.wireBytes -
      Math.min(predictedAudioBytes, limits.wireBytes - limits.visionRequestBytes) - limits.evidenceIndexBytes);
    const frameBudget = Math.max(limits.recordHeaderBytes, Math.floor(encodedFrameBudget / choice.positions.length));
    let imageBytes = 0;
    let partial = choice.partial;
    for (const position of choice.positions) {
      caller.throwIfAborted();
      if (imageBytes >= encodedFrameBudget) { partial = true; break; }
      try {
        const frame = await frameAt(media, canvas, context, position, caller, frameBudget);
        if (frame.atMs >= range.startMs && frame.atMs < range.endMs && frame.atMs > (frames.at(-1)?.atMs ?? -1)
          && imageBytes + frame.blob.size <= encodedFrameBudget) {
          frames.push(frame);
          imageBytes += frame.blob.size + 128;
        } else partial = true;
      } catch {
        caller.throwIfAborted();
        partial = true;
      }
    }
    if (!frames.length) {
      throw new VideoPreparationError(metadataSignal.aborted ? "VIDEO_PREPARE_TIMEOUT" : "VIDEO_DECODE_UNAVAILABLE");
    }
    const embedded = collectCaptions(tracks, range);
    const captions = embedded.captions.sort((first, second) => first.startMs - second.startMs || first.endMs - second.endMs);

    // Native video and the ranged audio decoder need not reside together.
    canvas.width = canvas.height = probe.width = probe.height = 0;
    media.pause();
    media.removeAttribute("src");
    media.load();
    URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    video = undefined;

    const audioBudget = limits.wireBytes - imageBytes - embedded.bytes - 512;
    const audio = await extractLocalVideoAudio(file, durationMs, audioBudget,
      caller, caller, window)
      .catch(() => {
        caller.throwIfAborted();
        return { audioStatus: "unsupported" as const, audioChunks: [], partial: true };
      });
    return { version: 2, durationMs, frames, audioStatus: audio.audioStatus, audioChunks: audio.audioChunks,
      captions, partial: partial || embedded.partial || audio.partial };
  } catch (error) {
    caller.throwIfAborted();
    if (error instanceof VideoPreparationError) throw error;
    throw new VideoPreparationError(metadataSignal.aborted ? "VIDEO_PREPARE_TIMEOUT" : "VIDEO_DECODE_UNAVAILABLE");
  } finally {
    if (canvas) canvas.width = canvas.height = 0;
    if (probe) probe.width = probe.height = 0;
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

/** Framed evidence is composed from Blobs. */
export async function prepareVideoUpload(file: File, signal?: AbortSignal, question = "", batch?: VideoEvidenceBatch): Promise<File> {
  const data = await extractVideoEvidence(file, signal, question, batch);
  const parts: BlobPart[] = [];
  const shared = { durationMs: data.durationMs, audioStatus: data.audioStatus, partial: data.partial };
  const header: VideoEvidenceHeaderV2 | VideoEvidenceHeaderV3 = batch ? { version: 3, ...shared, batch } : { version: 2, ...shared };
  let bytes = 0;
  function append(record: typeof header | VideoEvidenceFrameV2 | VideoEvidenceAudioV2 | VideoEvidenceCaptionV2, payload?: Blob) {
    const line = encoder.encode(JSON.stringify(record) + "\n");
    bytes += line.byteLength + (payload?.size ?? 0);
    if (line.byteLength > limits.recordHeaderBytes || bytes > limits.wireBytes) throw new VideoPreparationError("VIDEO_RESULT_LIMIT");
    parts.push(line);
    if (payload) parts.push(payload);
  }
  append(header);
  for (const { atMs, blob } of data.frames) append({ kind: "frame", atMs, bytes: blob.size }, blob);
  for (const { startMs, durationMs, blob } of data.audioChunks) append({ kind: "audio", startMs, durationMs, bytes: blob.size }, blob);
  for (const cue of data.captions) append({ kind: "caption", ...cue });
  signal?.throwIfAborted();
  return new File(parts, file.name, { type: "application/json", lastModified: file.lastModified });
}

const maxAudioRanges = Math.floor((limits.wireBytes - limits.visionRequestBytes - limits.evidenceIndexBytes - limits.recordHeaderBytes)
  / (limits.audioDurationMs * limits.audioRate * 2 / 1000 + limits.recordHeaderBytes + 44));
const pieceDuration = maxAudioRanges * limits.audioDurationMs;

export function videoUploadParts(durationMs: number, groupId: string) {
  const count = Math.ceil(durationMs / pieceDuration);
  return Array.from({ length: count }, (_, ordinal) => ({
    id: ordinal === 0 ? groupId : crypto.randomUUID(),
    batch: count === 1 ? undefined : {
      groupId, ordinal, count, startMs: ordinal * pieceDuration, endMs: Math.min(durationMs, (ordinal + 1) * pieceDuration),
    },
  }));
}

export type VideoUploadParts = ReturnType<typeof videoUploadParts>;

export async function prepareVideoUploadPlan(file: File, groupId: string, signal: AbortSignal): Promise<VideoUploadParts> {
  if (!file.size) throw new VideoPreparationError("VIDEO_FILE_LIMIT");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]);
  const media = document.createElement("video");
  media.preload = "metadata";
  let url: string | undefined;
  try {
    const format = await abortable(identifyBrowserVideo(file), deadline);
    if (!format) throw new VideoPreparationError("VIDEO_FORMAT_UNSUPPORTED");
    url = URL.createObjectURL(new Blob([file], { type: mediaMime[format] }));
    await waitForMedia(media, ["loadedmetadata"], deadline,
      () => media.readyState >= HTMLMediaElement.HAVE_METADATA, () => { media.src = url!; });
    const durationMs = Math.round(media.duration * 1000);
    if (!Number.isSafeInteger(durationMs) || durationMs < 1 || !media.videoWidth || !media.videoHeight) {
      throw new VideoPreparationError("VIDEO_DECODE_UNAVAILABLE");
    }
    return videoUploadParts(durationMs, groupId);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof VideoPreparationError) throw error;
    throw new VideoPreparationError(deadline.aborted ? "VIDEO_PREPARE_TIMEOUT" : "VIDEO_DECODE_UNAVAILABLE");
  } finally {
    media.removeAttribute("src");
    media.load();
    if (url) URL.revokeObjectURL(url);
  }
}
