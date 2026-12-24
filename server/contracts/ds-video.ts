export const videoEvidenceLimits = {
  // Each encrypted staging asset fits this capacity. Long videos use multiple assets.
  wireBytes: 100 * 1024 * 1024,
  frameBytes: 32 * 1024 * 1024,
  frameSide: 8192,
  denseFrameSide: 4096,
  visionImageCount: 600,
  visionImageTokens: 1024,
  visionInlineBytes: 64 * 1024 * 1024,
  visionRequestBytes: 48 * 1024 * 1024,
  audioRate: 16_000,
  audioBytes: 8 * 1024 * 1024,
  audioDurationMs: 120_000,
  recordHeaderBytes: 16 * 1024,
  evidenceIndexBytes: 4 * 1024 * 1024,
  captionTextBytes: 8 * 1024,
} as const;

export const videoSourceFormats = ["mp4", "webm", "mov"] as const;
export type ChatVideoSourceFormat = typeof videoSourceFormats[number];

export function videoSourceFormat(name: string): ChatVideoSourceFormat | undefined {
  const extension = name.toLowerCase().split(".").at(-1);
  return name.includes(".") ? videoSourceFormats.find(value => value === extension) : undefined;
}

export type VideoEvidenceAudioStatus = "included" | "absent" | "unsupported";

/** Historical JSON form retained for already staged, short-lived assets. */
export interface VideoEvidenceEnvelope {
  version: 1;
  durationMs: number;
  frames: { atMs: number; jpegBase64: string }[];
  audioStatus: VideoEvidenceAudioStatus;
  audio?: { durationMs: number; wavBase64: string };
  captions?: { startMs: number; endMs: number; text: string }[];
}

/** UTF-8 JSON with version first, followed by LF. Each record's JSON header
 * also ends in LF. Frame and audio headers precede exactly bytes raw payload. */
export interface VideoEvidenceHeaderV2 {
  version: 2;
  durationMs: number;
  audioStatus: VideoEvidenceAudioStatus;
  partial: boolean;
}
export interface VideoEvidenceBatch extends VideoTimeRange {
  groupId: string;
  ordinal: number;
  count: number;
}
export interface VideoEvidenceHeaderV3 extends Omit<VideoEvidenceHeaderV2, "version"> {
  version: 3;
  batch: VideoEvidenceBatch;
}
export interface VideoEvidenceFrameV2 {
  kind: "frame";
  atMs: number;
  bytes: number;
}
export interface VideoEvidenceAudioV2 {
  kind: "audio";
  startMs: number;
  durationMs: number;
  bytes: number;
}
export interface VideoEvidenceCaptionV2 {
  kind: "caption";
  startMs: number;
  endMs: number;
  text: string;
}

export interface VideoTimeRange { startMs: number; endMs: number }

export function requestedVideoRanges(question: string, durationMs: number): VideoTimeRange[] {
  const pattern = /(?<!\d)(\d{1,4}):([0-5]\d)(?::([0-5]\d))?(?!\d)|(\d{1,7}(?:\.\d{1,3})?)\s*(秒|分钟|seconds?\b|minutes?\b)/giu;
  const times = Array.from(question.matchAll(pattern), match => {
    const clock = Number(match[1]) * 60 + Number(match[2]);
    const value = match[1] !== undefined ? match[3] === undefined ? clock : clock * 60 + Number(match[3])
      : Number(match[4]) * (/分钟|minute/iu.test(match[5]) ? 60 : 1);
    return { at: Math.round(value * 1000), index: match.index, length: match[0].length, clock: match[1] !== undefined };
  }).filter(({ at }) => at >= 0 && at <= durationMs);
  const result: VideoTimeRange[] = [];
  for (let index = 0; index < times.length; index++) {
    const current = times[index], next = times[index + 1];
    const between = next ? question.slice(current.index + current.length, next.index) : "";
    const before = question.slice(Math.max(0, current.index - 24), current.index);
    const after = question.slice(current.index + current.length);
    if (next && (/^\s*(?:-|–|—|~|～|到|至|to|through)\s*$/iu.test(between)
      || /\bbetween\s*$/iu.test(before) && /^\s*and\s*$/iu.test(between))) {
      result.push({ startMs: Math.min(current.at, next.at), endMs: Math.max(current.at, next.at) });
      index++;
    } else if (/(?:前|最初|开头的?|\bfirst|\bopening)\s*$/iu.test(before)) {
      result.push({ startMs: 0, endMs: current.at });
    } else if (/(?:最后|末尾的?|结尾的?|\blast|\bfinal)\s*$/iu.test(before)) {
      result.push({ startMs: durationMs - current.at, endMs: durationMs });
    } else if (current.clock || /(?:第|在|约|从|\bat|\baround|\bfrom|\bnear)\s*$/iu.test(before)
      || /^\s*(?:处|时(?:[间的]|发生)|附近|那段|发生了|出现了)/u.test(after)) {
      result.push({ startMs: Math.max(0, current.at - 1500), endMs: Math.min(durationMs, current.at + 1500) });
    }
  }
  return result;
}

export function videoRangeIntersects(first: VideoTimeRange, second: VideoTimeRange) {
  return first.startMs <= second.endMs && second.startMs <= first.endMs;
}
