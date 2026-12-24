import { unixTime } from "../auth/tokens";
import { chatEbookFormats, chatFileLimits, chatSourceTextFormats, proFileLimits, type ChatFileFormat } from "../contracts/ds-files";
import { GenerationError } from "../ds-chat/providers";
import { task15ToolsAllowed, type Task15Environment } from "../ds-chat/tool-environment";
import type { EligibilityActor } from "../ds-eligibility/store";
import { modelMasterEncryptionKey, type CredentialEnvironment } from "../ds-models/credentials";
import { hasAdminToolSelfTestScope, hasSponsoredToolScope, sponsoredToolTrialOpen,
  type AdminSelfTestEnvironment } from "../ds-tools/admin-self-test-scope";
import type { ToolChargeReceipt } from "../ds-tools/charging";
import type { ToolResultEnvelope, ToolResultLocation, ToolResultSource } from "../ds-tools/result";
import type { ChatVideoSourceFormat } from "../contracts/ds-video";
import type { ChatUploadEnvironment } from "./source";
import type { RuntimeSwitchEnvironment } from "../ds-security/switches";

export const unifiedAttachmentModelId = "ds-platform-tools-v1";
export const unifiedAttachmentRevision = 1;
const maxPayload = 192 * 1024;
const partBytes = 16 * 1024;
const encoder = new TextEncoder();

export interface UnifiedAttachmentEnvironment extends ChatUploadEnvironment, CredentialEnvironment, Task15Environment, AdminSelfTestEnvironment, RuntimeSwitchEnvironment {
  DS_UNIFIED_TOOLS_ENABLED?: string;
}

export function unifiedAttachmentsEnabled(env: UnifiedAttachmentEnvironment, actor?: EligibilityActor) {
  if (env.DS_ENV === "local" || env.DS_ENV === "preview") return env.DS_UNIFIED_TOOLS_ENABLED === "true";
  return task15ToolsAllowed(env) && (hasAdminToolSelfTestScope(env, actor) || hasSponsoredToolScope(env, actor));
}

export function sponsoredAttachmentsEnabled(env: UnifiedAttachmentEnvironment, actor: EligibilityActor) {
  return task15ToolsAllowed(env) && hasSponsoredToolScope(env, actor);
}

/** An enabled trial must not silently fall through to uncontrolled native uploads. */
export function attachmentUploadAdmissionOpen(env: UnifiedAttachmentEnvironment, actor?: EligibilityActor) {
  return !sponsoredToolTrialOpen(env) || unifiedAttachmentsEnabled(env, actor);
}

export async function hasUnifiedAttachments(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_unified_attachment_sources'").first());
}

export const unifiedLocalFormats = ["txt", "md", "csv", "xlsx"] as const;
const officeFormats: readonly ChatFileFormat[] = ["pdf", "doc", "docx", "ppt", "pptx"];
const stagedTextFormats: readonly ChatFileFormat[] = ["txt", "md", "csv", ...chatSourceTextFormats];
const convertedFormats: readonly ChatFileFormat[] = ["xls", "xlsx", ...chatEbookFormats];
export const unifiedImageFormats: readonly ChatFileFormat[] = ["png", "jpg", "jpeg", "webp", "gif"];

export function usesDeepSeekTextConversion(format: ChatFileFormat) {
  return convertedFormats.includes(format);
}

export function attachmentIntakeOperation(format: ChatFileFormat): "ocr" | "parse" | null {
  if (usesDeepSeekTextConversion(format)) return "parse";
  return officeFormats.includes(format) ? "ocr" : null;
}

export function unifiedFormats(paid: boolean, staged: boolean) {
  return [...new Set([...(paid ? [...officeFormats, ...convertedFormats] : []), ...unifiedLocalFormats,
    ...(staged ? [...stagedTextFormats, ...unifiedImageFormats] : [])])];
}

export function unifiedFileByteLimit(format: ChatFileFormat, staged: boolean, paid: boolean) {
  const mib = 1024 * 1024;
  if (unifiedImageFormats.includes(format)) return staged ? 64 * mib : 0;
  if (staged && stagedTextFormats.includes(format)) return 32 * mib;
  if (paid && officeFormats.includes(format)) return staged ? 100 * mib : chatFileLimits.bytes;
  if (paid && convertedFormats.includes(format)) return staged ? 32 * mib : chatFileLimits.bytes;
  const local = unifiedLocalFormats.find(candidate => candidate === format);
  return local ? proFileLimits.maxBytesByFormat[local] : 0;
}

export type UnifiedAttachmentResult =
  | { mode: "local_text" | "vision" | "spreadsheet"; text: string; partial: boolean; media?: "video" }
  | { mode: "ocr"; pages: { index: number; text: string; partial: boolean; layout?: OcrLayout }[]; partial: boolean };
type Mode = UnifiedAttachmentResult["mode"];

export const maxOcrRegions = 64;
type OcrRegion = { label: string; box: [number, number, number, number] };
type OcrLayout = { regions: OcrRegion[]; invalid: number; truncated: boolean };
const ocrMarker = /<｜(\/?)([a-z][a-z\d_-]{0,31})｜>/giu;
const ocrMarkerTail = /<｜\/?[a-z\d_-]{0,32}｜?$/iu;
const ocrCoordinate = /^\s*\[\s*\[\s*(\d{1,4})\s*,\s*(\d{1,4})\s*,\s*(\d{1,4})\s*,\s*(\d{1,4})\s*\]\s*\]\s*$/u;

function ocrBox(value: string): OcrRegion["box"] | null {
  // The supplier emits integer, normalized coordinates. Bound malformed
  // blocks before testing the exact response grammar.
  if (value.length > 128) return null;
  const match = value.match(ocrCoordinate);
  if (!match) return null;
  const [x1, y1, x2, y2] = match.slice(1).map(Number);
  return x1 <= x2 && y1 <= y2 && x2 <= 1000 && y2 <= 1000 ? [x1, y1, x2, y2] : null;
}

/** Normalize documented OCR layout markers without presenting markup or opaque boxes to the chat model. */
export function readDeepSeekOcrLayout(raw: string, limit = maxOcrRegions): { readable: string; layout?: OcrLayout } {
  const layout: OcrLayout = { regions: [], invalid: 0, truncated: false };
  const text: string[] = [];
  let cursor = 0;
  let state: "text" | "ref" | "box" = "text";
  let pendingLabel: string | null = null;
  for (const marker of raw.matchAll(ocrMarker)) {
    const [tag, slash, name] = marker;
    const kind = name.toLowerCase();
    const start = marker.index;
    const end = start + tag.length;
    if (state === "box" && !(kind === "box" && slash)) continue;
    const span = raw.slice(cursor, start);
    const previous = state;
    cursor = end;
    state = "text";
    if (previous === "box") {
      const box = ocrBox(span);
      if (!box || !pendingLabel) layout.invalid++;
      else if (layout.regions.length >= limit) layout.truncated = true;
      else layout.regions.push({ label: pendingLabel, box });
      if (end < raw.length && !/\s/u.test(raw[end])) text.push("\n");
      pendingLabel = null;
      continue;
    } else {
      text.push(span);
      if (previous === "ref" && kind === "ref" && slash) {
        const label = boundedAttachmentText(span.trim(), 256);
        if (!label.text) layout.invalid++;
        if (label.partial) layout.truncated = true;
        pendingLabel = label.text || null;
        continue;
      }
      if (previous === "ref") layout.invalid++;
      if (span.trim() && pendingLabel) {
        layout.invalid++;
        pendingLabel = null;
      }
    }
    if (!slash && kind === "box") state = "box";
    else {
      if (pendingLabel) layout.invalid++;
      pendingLabel = null;
      if (!slash && kind === "ref") state = "ref";
      else layout.invalid++;
    }
  }
  const tail = raw.slice(cursor);
  const fragment = tail.match(ocrMarkerTail);
  if (state !== "text" || fragment) {
    layout.invalid++;
    layout.truncated = true;
  } else if (pendingLabel) {
    layout.invalid++;
  }
  if (state !== "box") text.push(fragment ? tail.slice(0, fragment.index) : tail);
  const structured = layout.regions.length || layout.invalid || layout.truncated;
  return { readable: structured ? text.join("") : raw, ...(structured ? { layout } : {}) };
}

interface Scope {
  userId: string;
  conversationId: string;
  fileId: string;
  contentHash: string;
  questionHash?: string;
}

function associatedData(scope: Scope, mode: Mode, expiresAt: number, part?: number) {
  return encoder.encode(JSON.stringify(["ds-unified-attachment-v1", scope.userId, scope.conversationId, scope.fileId,
    scope.contentHash, mode, expiresAt, ...(scope.questionHash ? [scope.questionHash] : []), ...(part === undefined ? [] : [part])]));
}

export async function imageQuestionHash(env: UnifiedAttachmentEnvironment, scope: Scope, question: string,
  intent: "image-question" | "video-asr" = "image-question") {
  const secret = env.DS_CHAT_FILE_STAGING_KEY ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/u.test(secret)) throw new GenerationError("FILE_DISABLED", 403);
  const bytes = Uint8Array.from(atob(secret.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const input = JSON.stringify([intent === "video-asr" ? "ds-video-asr-v1" : "ds-image-question-v1",
    scope.userId, scope.conversationId, scope.fileId, scope.contentHash, question]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(input));
  return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function boundedAttachmentText(value: string, max = proFileLimits.extractedBytes as number) {
  const clean = value.toWellFormed().replace(/\r\n?/gu, "\n");
  const parts: string[] = [];
  let size = 0;
  for (const character of clean) {
    const code = character.codePointAt(0)!;
    if (code < 32 && code !== 9 && code !== 10 && code !== 12 || code === 127
      || code >= 0x202a && code <= 0x202e || code >= 0x2066 && code <= 0x2069) continue;
    const bytes = code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (size + bytes > max) return { text: parts.join(""), bytes: size, partial: true };
    size += bytes;
    parts.push(character);
  }
  return { text: parts.join(""), bytes: size, partial: false };
}

export function attachmentResultText(result: UnifiedAttachmentResult) {
  const label = result.mode === "ocr" ? "附件识别文本"
    : result.mode === "vision" ? result.media === "video" ? "视频采样分析结果" : "图片识别结果"
      : result.mode === "spreadsheet" ? "表格提取结果" : "附件提取文本";
  const content = result.mode === "ocr"
    ? result.pages.map(page => "第 " + (page.index + 1) + " 页\n" + readDeepSeekOcrLayout(page.text, 0).readable
      + (page.layout?.invalid || page.layout?.truncated ? "\n[部分区域坐标不可用]" : "")
      + (page.partial ? "\n[本页内容不完整]" : "")).join("\n")
    : result.text;
  const marker = "\n[可用解析结果已截断或不完整]";
  const prefix = label + "\n";
  const { text, partial } = boundedAttachmentText(content, proFileLimits.extractedBytes - encoder.encode(prefix + marker).length);
  if (!text.trim()) throw new GenerationError("FILE_TEXT_UNAVAILABLE", 422);
  return prefix + text + (partial || result.partial ? marker : "");
}

type AttachmentSource = Extract<ToolResultSource, { kind: "attachment" | "image_question" | "video_question" }>;
type AttachmentEnvelope = ToolResultEnvelope<UnifiedAttachmentResult, AttachmentSource>;

function resultLocations(result: UnifiedAttachmentResult): readonly ToolResultLocation[] {
  if (result.mode === "vision") return [{ kind: "image", index: 0 }];
  if (result.mode === "ocr") return result.pages.map(page => ({ kind: "page", page: page.index + 1 }));
  const worksheets = [...result.text.matchAll(/^工作表 ([^\n]{1,120})$/gmu)].slice(0, 128);
  return worksheets.length ? worksheets.map(match => ({ kind: "worksheet", name: match[1] }))
    : [{ kind: "section", name: result.mode === "spreadsheet" ? "工作簿" : "文本" }];
}

type CipherPart = { nonce: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };

export async function protectAttachmentResult(scope: Scope, expiresAt: number, result: UnifiedAttachmentResult,
  { key, keyVersion }: Awaited<ReturnType<typeof modelMasterEncryptionKey>>, info: {
    name: string; format: ChatFileFormat | ChatVideoSourceFormat; question?: string; receipt: ToolChargeReceipt | null;
    video?: { tool: "video_frames" | "video_asr"; locations: ToolResultLocation[] };
  }) {
  const { receipt } = info;
  const attachment = { fileId: scope.fileId, name: info.name, format: info.format, contentHash: scope.contentHash };
  const envelope: AttachmentEnvelope = {
    version: 1, taskId: receipt?.usageEventId ?? scope.fileId, accountId: scope.userId, conversationId: scope.conversationId,
    source: info.question === undefined ? { kind: "attachment", ...attachment }
      : { kind: info.video ? "video_question" : "image_question", ...attachment, question: info.question },
    tool: info.video?.tool ?? (result.mode === "spreadsheet" ? "parse" : result.mode),
    locations: info.video?.locations ?? resultLocations(result), content: result,
    integrity: { complete: !result.partial && (result.mode !== "ocr" || result.pages.every(page => !page.layout?.invalid)),
      truncated: result.partial },
    supplierRequestId: receipt?.supplierRequestId ?? null, actualUsage: receipt?.usage ?? [],
    chargeEventId: receipt?.usageEventId ?? null, createdAt: unixTime(), expiresAt,
  };
  const payload = encoder.encode(JSON.stringify(envelope));
  if (payload.byteLength < 1 || payload.byteLength > maxPayload) throw new GenerationError("FILE_PARSE_LIMIT", 413);
  attachmentResultText(result);
  const parts: CipherPart[] = [];
  const split = !scope.questionHash && payload.byteLength > partBytes;
  const size = split ? partBytes : payload.byteLength;
  for (let offset = 0; offset < payload.byteLength; offset += size) {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({
      name: "AES-GCM", iv: nonce, additionalData: associatedData(scope, result.mode, expiresAt, split ? parts.length : undefined),
    }, key, payload.subarray(offset, offset + size));
    parts.push({ nonce, ciphertext });
  }
  const [first, ...rest] = parts;
  return { mode: result.mode, keyVersion, ...first, parts: rest };
}

type StoredPart = { nonce: number[]; ciphertext: number[] };
type StoredRendition = { mode: Mode; keyVersion: number; nonce: number[]; ciphertext: number[]; expiresAt: number; parts?: StoredPart[] };

export async function openAttachmentRendition(env: UnifiedAttachmentEnvironment, scope: Scope, value: StoredRendition, envelopeOnly = false) {
  if (value.expiresAt <= unixTime()) {
    throw new GenerationError("FILE_UNAVAILABLE", 409);
  }
  const { key } = await modelMasterEncryptionKey(env, value.keyVersion);
  const parts = [value, ...value.parts ?? []];
  const maximum = parts.length === 1 ? maxPayload + 16 : partBytes + 16;
  const segments: string[] = [];
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  for (const [index, part] of parts.entries()) {
    if (part.nonce.length !== 12 || part.ciphertext.length < 17 || part.ciphertext.length > maximum) {
      throw new GenerationError("FILE_UNAVAILABLE", 409);
    }
    const buffer = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: Uint8Array.from(part.nonce),
      additionalData: associatedData(scope, value.mode, value.expiresAt, parts.length === 1 ? undefined : index),
    }, key, Uint8Array.from(part.ciphertext));
    segments.push(text.decode(buffer, { stream: index < parts.length - 1 }));
  }
  const parsed = JSON.parse(segments.join("")) as AttachmentEnvelope | UnifiedAttachmentResult;
  if (envelopeOnly && !("version" in parsed)) throw new GenerationError("FILE_UNAVAILABLE", 409);
  if ("version" in parsed && (parsed.version !== 1 || parsed.accountId !== scope.userId
    || parsed.conversationId !== scope.conversationId || parsed.source.fileId !== scope.fileId
    || parsed.source.contentHash !== scope.contentHash || parsed.expiresAt !== value.expiresAt)) {
    throw new GenerationError("FILE_UNAVAILABLE", 409);
  }
  const result = "version" in parsed ? parsed.content : parsed;
  if (result.mode !== value.mode) throw new GenerationError("FILE_UNAVAILABLE", 409);
  return result;
}

export async function openAttachmentResult(env: UnifiedAttachmentEnvironment, scope: Scope, value: StoredRendition,
  envelopeOnly = false) {
  return attachmentResultText(await openAttachmentRendition(env, scope, value, envelopeOnly));
}
