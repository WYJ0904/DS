import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { chatFileLimits, type ChatFile, type ChatFileFormat, type ChatFileStatus, type ChatUploadReply } from "../server/contracts/ds-files";
import type { LibraryFile } from "../server/contracts/ds-library";
import { videoEvidenceLimits, videoSourceFormat, type ChatVideoSourceFormat } from "../server/contracts/ds-video";
import { historicalImageMimes, historicalImageSize, type HistoricalImageFormat } from "../server/ds-history-import/image-validation";
import { credentialHeaders, HistoryError, historyFetch, timestampDate } from "./chat-history-api";
import { IconPaperclipOutline16 } from "./icons";
import { uploadWalletHeaders } from "./operation-quote";

const LibraryPicker = lazy(() => import("./DsLibrary").then(module => ({ default: module.LibraryPicker })));

export function adminToolSelfTestHeaders(enabled: boolean): Record<string, string> {
  return enabled ? { "X-DS-Admin-Tool-Self-Test": "1" } : {};
}

const statuses: Record<ChatFileStatus, string> = {
  processing: "处理中",
  ready: "可分析",
  unknown: "上传结果待确认",
  failed: "处理失败",
  delete_pending: "等待删除供应商副本",
  deleted: "已删除",
  expired: "已过期",
};

export const fileErrors: Record<string, string> = {
  FILE_FORMAT_UNSUPPORTED: "文件格式无法验证，或当前模型不支持该格式。",
  FILE_EMPTY: "文件为空。请选择有内容的文件。",
  FILE_LIMIT: "文件超出可处理大小。",
  FREE_MONTHLY_LIMIT: "本月免费额度已用完。",
  LIBRARY_CAPACITY: "资料空间已满。删除部分文件后可以继续上传。",
  LIBRARY_UNAVAILABLE: "资料空间暂时不可用。",
  FILE_UPLOAD_EXPIRED: "本次上传已过期，请重新选择文件。",
  FILE_UPLOAD_CANCELED: "本次上传已取消。",
  FILE_UPLOAD_INCOMPLETE: "部分文件分块尚未收到，可以继续上传。",
  FILE_CHUNK_CONFLICT: "分块与已保存的数据不一致，请取消后重新选择文件。",
  FILE_UPLOAD_BUSY: "上一分块仍在保存，可以稍后继续。",
  FILE_UPLOAD_FAILED: "文件未能通过处理，请查看附件状态。",
  FILE_IMAGE_ANALYSIS_UNAVAILABLE: "图片可以暂存。当前环境尚未开放图片分析，请移除图片后继续文字聊天。",
  VIDEO_FORMAT_UNSUPPORTED: "视频格式无法验证。请使用浏览器可解码的 MP4、WebM 或 MOV。",
  VIDEO_FILE_LIMIT: "无法读取视频文件。请重新选择有效视频。",
  VIDEO_STAGING_UNAVAILABLE: "当前暂无法安全上传视频样本。请稍后再试。",
  VIDEO_DECODE_UNAVAILABLE: "当前浏览器无法解码此视频。请换用兼容编码。",
  VIDEO_PREPARE_TIMEOUT: "视频取样超时。请尝试较短的视频。",
  VIDEO_RESULT_LIMIT: "视频样本超出上传上限。请缩短视频。",
  DEEPSEEK_BALANCE_UNAVAILABLE: "暂时无法连接 DeepSeek 核验余额。请稍后重试。",
  DEEPSEEK_BALANCE_INVALID: "DeepSeek 返回的余额信息暂无法核实。请稍后重试。",
  DEEPSEEK_BALANCE_INSUFFICIENT: "平台在 DeepSeek 的可用余额不足，暂时无法处理此附件。",
  PRICE_UNVERIFIED: "当前无法核验 DeepSeek 价格，暂时无法处理此附件。",
  FILE_PARSE_BUDGET: "当前无法预留供应商文件处理费用。请尝试更小的文件或稍后重试。",
  FILE_UNAVAILABLE: "附件暂不可分析。若已删除或过期，请重新上传。",
  FILE_DELETE_PENDING: "供应商副本仍待删除，可在附件列表重试。",
  FILE_DISABLED: "当前账户或模型暂未开放上传。",
  FILE_UPLOAD_UNKNOWN: "上传结果待确认。请查看附件列表再决定是否重传。",
  FILE_BUSY: "该附件仍在处理，稍后可在附件列表查看。",
  FILE_TEXT_UNAVAILABLE: "此文档没有可提取的文字。若当前未开放扫描识别，请上传带可选文字的文档。",
  FILE_CONTEXT_UNAVAILABLE: "该附件无法用于当前模型。旧附件可在原模型使用，或重新上传。",
  FILE_CONTEXT_LIMIT: "附件内容超出当前模型的上下文预算。请减少附件或拆分文档。",
  FILE_PARSE_LIMIT: "文档超出页数、解压或文本提取上限。请拆分后再上传。",
};

export function fileLimitMessage(maxBytes: number) {
  return `当前模型支持每个文件最多 ${sizeLabel(maxBytes)}。`;
}

export interface FileUploadCapability {
  formats?: readonly ChatFileFormat[];
  maxBytes?: number;
  maxBytesByFormat?: Partial<Record<ChatFileFormat, number>>;
  chunkBytes?: number;
  inputMode?: "text-only" | "provider-file";
  platform?: true;
  imageAnalysis?: "available" | "unavailable";
  videoFormats?: readonly ChatVideoSourceFormat[];
  videoAnalysis?: "available" | "unavailable";
  localReadOnly?: true;
}

function fileFormat(name: string) {
  return name.trim().match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase() as ChatFileFormat | undefined;
}

function imageFormat(format: ChatFileFormat | undefined): HistoricalImageFormat | undefined {
  return format && Object.hasOwn(historicalImageMimes, format) ? format as HistoricalImageFormat : undefined;
}

function formatLimit(format: ChatFileFormat | undefined, capability: FileUploadCapability) {
  if (capability.formats && (!format || !capability.formats.includes(format))) return;
  const formatBytes = format ? capability.maxBytesByFormat?.[format] : undefined;
  const bytes = capability.chunkBytes ? formatBytes : formatBytes ?? capability.maxBytes ?? chatFileLimits.bytes;
  return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export function fileUploadLimit(file: File, capability: FileUploadCapability) {
  const video = videoSourceFormat(file.name.trim());
  if (video && capability.videoFormats?.includes(video)) {
    if (!capability.chunkBytes) return;
    // Raw originals use Library capacity. Each derived batch uses the staging asset limit.
    return file.type === "application/json" ? videoEvidenceLimits.wireBytes : Number.MAX_SAFE_INTEGER;
  }
  return formatLimit(fileFormat(file.name), capability);
}

export function fileAvailableForModel(file: ChatFile, modelId: string | undefined, capability: FileUploadCapability | undefined) {
  if (!capability || (file.modelId && file.modelId !== modelId)) return false;
  // The upload catalog gates only new work. Existing renditions and scoped
  // legacy references remain usable without reopening paid upload formats.
  if (capability.platform) return true;
  const limit = formatLimit(file.format, capability);
  return limit !== undefined && file.bytes <= limit;
}

export function fileUploadProblem(file: File, capability: FileUploadCapability) {
  const video = videoSourceFormat(file.name.trim());
  if (video && capability.videoFormats?.includes(video)) {
    if (!capability.chunkBytes) return fileErrors.VIDEO_STAGING_UNAVAILABLE;
    if (!file.size) return fileErrors.FILE_EMPTY;
    if (file.type === "application/json" && file.size > videoEvidenceLimits.wireBytes) return fileErrors.VIDEO_RESULT_LIMIT;
    return;
  }
  const size = fileUploadLimit(file, capability);
  if (size === undefined) return fileErrors.FILE_FORMAT_UNSUPPORTED;
  if (!file.size) return fileErrors.FILE_EMPTY;
  if (file.size > size) return fileLimitMessage(size);
}

function filePath(conversationId: string, id?: string) {
  return "/api/chat/files" + (id ? "/" + encodeURIComponent(id) : "") +
    "?" + new URLSearchParams({ conversationId });
}

export async function loadChatFiles(context: string, conversationId: string, signal: AbortSignal, adminToolSelfTest = false) {
  const response = await historyFetch(context, filePath(conversationId), { signal, headers: adminToolSelfTestHeaders(adminToolSelfTest) });
  const { files } = await response.json() as { files: ChatFile[] };
  return files;
}

export async function deleteChatFile(context: string, conversationId: string, id: string, adminToolSelfTest = false) {
  const response = await historyFetch(context, filePath(conversationId, id), {
    method: "DELETE", headers: adminToolSelfTestHeaders(adminToolSelfTest),
  });
  const { file } = await response.json() as { file: ChatFile };
  return file;
}

export function uploadChatFile(
  context: string, conversationId: string, modelId: string | undefined, requestId: string, file: File, signal: AbortSignal,
  onProgress: (value: number) => void, adminToolSelfTest = false, quoteId?: string,
) {
  const form = new FormData();
  form.append("id", requestId);
  if (modelId !== undefined) form.append("modelId", modelId);
  form.append("file", file);
  const path = filePath(conversationId, modelId === undefined ? "local" : undefined);
  return transfer<{ file: ChatFile }>(context, path, form, signal, 255_000, onProgress, undefined,
    modelId !== undefined && adminToolSelfTest, quoteId)
    .then(result => {
      if (!result.file) throw new HistoryError("FILE_UPLOAD_UNKNOWN", 503);
      return result.file;
    });
}

function transfer<T>(context: string, path: string, body: FormData | Blob, signal: AbortSignal, timeout: number,
  onProgress: (value: number) => void, digest?: string, adminToolSelfTest = false, quoteId?: string) {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open(digest ? "PUT" : "POST", path);
    xhr.responseType = "json";
    xhr.timeout = timeout;
    for (const [name, value] of Object.entries({ ...credentialHeaders(context), ...adminToolSelfTestHeaders(adminToolSelfTest), ...uploadWalletHeaders(quoteId) })) {
      xhr.setRequestHeader(name, value);
    }
    if (digest) {
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-DS-Chunk-SHA256", digest);
    }
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      const result = xhr.response as (T & { error?: string }) | null;
      if (xhr.status >= 200 && xhr.status < 300 && result) resolve(result);
      else reject(new HistoryError(result?.error ?? "FILE_UPLOAD_UNKNOWN", xhr.status));
    };
    xhr.onerror = () => reject(new HistoryError("FILE_UPLOAD_UNKNOWN", 503));
    xhr.ontimeout = () => reject(new HistoryError("FILE_UPLOAD_UNKNOWN", 504));
    xhr.onabort = () => reject(new HistoryError("FILE_UPLOAD_UNKNOWN", 499));
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    if (signal.aborted) {
      reject(new HistoryError("FILE_UPLOAD_UNKNOWN", 499));
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    xhr.send(body);
  });
}

function uploadPath(conversationId: string, suffix = "", libraryId?: string) {
  return "/api/chat/files/uploads" + suffix + "?" + new URLSearchParams({ conversationId, ...(libraryId ? { libraryId } : {}) });
}

async function uploadState(context: string, path: string, init: RequestInit, timeout?: number, adminToolSelfTest = false) {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(adminToolSelfTestHeaders(adminToolSelfTest))) headers.set(name, value);
  return (await historyFetch(context, path, { ...init, headers }, timeout)).json() as Promise<ChatUploadReply>;
}

function checkUploadState(result: ChatUploadReply, id: string, bytes: number, maxChunkBytes: number) {
  const state = result?.upload;
  if (!state || state.id !== id || state.bytes !== bytes) throw new HistoryError("FILE_UPLOAD_UNKNOWN", 503);
  if (state.state === "expired") throw new HistoryError("FILE_UPLOAD_EXPIRED", 410);
  if (state.state === "canceled") throw new HistoryError("FILE_UPLOAD_CANCELED", 409);
  if (!Number.isSafeInteger(state.chunkBytes) || state.chunkBytes <= 0 || state.chunkBytes > maxChunkBytes
    || !Number.isSafeInteger(state.receivedBytes) || state.receivedBytes < 0 || state.receivedBytes > bytes
    || state.nextChunk !== Math.ceil(state.receivedBytes / state.chunkBytes)
    || (state.receivedBytes < bytes && state.receivedBytes % state.chunkBytes !== 0)) {
    throw new HistoryError("FILE_UPLOAD_UNKNOWN", 503);
  }
  return state;
}

export async function uploadChunkedChatFile(context: string, conversationId: string, modelId: string, id: string,
  file: File, maxChunkBytes: number, resume: "new" | "unknown" | "confirmed" | "status", signal: AbortSignal, onProgress: (state: UploadProgress) => void,
  adminToolSelfTest = false, libraryId?: string, confirmPayment?: () => Promise<string>,
) {
  const scoped = "/" + encodeURIComponent(id);
  let result: ChatUploadReply | undefined;
  if (resume !== "new") {
    try {
      result = await uploadState(context, uploadPath(conversationId, scoped), { signal }, undefined, adminToolSelfTest);
    } catch (error) {
      // Creation may have failed before the server recorded it. Keep the same id on retry.
      if (!(error instanceof HistoryError) || error.status !== 404) throw error;
      if (resume !== "unknown") throw new HistoryError("FILE_UPLOAD_EXPIRED", 410);
    }
  }
  result ??= await uploadState(context, uploadPath(conversationId), {
    method: "POST", body: JSON.stringify({ id, modelId, name: file.name, bytes: file.size }), signal,
  }, undefined, adminToolSelfTest);
  let current = checkUploadState(result, id, file.size, maxChunkBytes);
  if (resume === "status" && current.state === "uploading") throw new HistoryError("FILE_UPLOAD_INCOMPLETE", 409);
  while (current.state === "uploading" && current.receivedBytes < file.size) {
    const offset = current.receivedBytes;
    const index = current.nextChunk;
    const end = Math.min(offset + current.chunkBytes, file.size);
    const chunk = file.slice(offset, end);
    onProgress({ name: file.name, progress: offset / file.size, phase: "uploading" });
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await chunk.arrayBuffer()));
    const digest = btoa(String.fromCharCode(...hash)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
    result = await transfer<ChatUploadReply>(context, uploadPath(conversationId, scoped + "/chunks/" + index),
      chunk, signal, 90_000, progress => {
        onProgress({ name: file.name, progress: (offset + progress * chunk.size) / file.size, phase: "uploading" });
      }, digest, adminToolSelfTest);
    current = checkUploadState(result, id, file.size, maxChunkBytes);
    if (current.receivedBytes < end) throw new HistoryError("FILE_UPLOAD_UNKNOWN", 503);
  }
  onProgress({ name: file.name, progress: 1, phase: "processing" });
  if (current.state === "uploading") {
    result = await uploadState(context, uploadPath(conversationId, scoped + "/commit", libraryId), {
      method: "POST", signal, headers: uploadWalletHeaders(await confirmPayment?.()),
    }, 255_000, adminToolSelfTest);
    current = checkUploadState(result, id, file.size, maxChunkBytes);
  }
  if (current.state === "processing") {
    const file = result.file;
    if (current.receivedBytes === current.bytes && file?.id === id && fileStatus(file) === "ready") return file;
    return;
  }
  if (current.state !== "complete" || !result.file) throw new HistoryError("FILE_UNAVAILABLE", 409);
  return result.file;
}

export function cancelChatFileUpload(context: string, conversationId: string, id: string, adminToolSelfTest = false) {
  return uploadState(context, uploadPath(conversationId, "/" + encodeURIComponent(id)), { method: "DELETE" }, undefined, adminToolSelfTest);
}

export function fileStatus(file: ChatFile): ChatFileStatus {
  if (file.status === "ready" && file.expiresAt !== null && file.expiresAt * 1000 <= Date.now()) return "expired";
  return file.status;
}

export function AttachmentPicker({ disabled, capability, onFile, onLibraryFile, libraryContext }: {
  disabled: boolean;
  capability: FileUploadCapability;
  onFile: (file: File) => void;
  onLibraryFile?: (file: LibraryFile) => void;
  libraryContext?: string;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const controls = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const requirementsId = useId();
  const { formats, maxBytes, inputMode } = capability;
  const videoFormats = capability.chunkBytes ? capability.videoFormats : undefined;
  const supported = formats?.filter(format => formatLimit(format, capability) !== undefined);
  const accept = (supported !== undefined || Boolean(videoFormats?.length)) ? [...new Set([...(supported ?? []).flatMap(format => {
    const image = imageFormat(format);
    return image ? ["." + format, historicalImageMimes[image]] : ["." + format];
  }), ...(videoFormats ?? []).map(format => "." + format)])].join(",") : undefined;
  const limits = new Map<number, string[]>();
  for (const format of supported ?? []) {
    const limit = formatLimit(format, capability);
    if (limit === undefined) continue;
    const group = limits.get(limit) ?? [];
    group.push(format.toUpperCase());
    limits.set(limit, group);
  }
  const requirements = [
    inputMode === "text-only" ? "仅分析文档中的文字与可提取结构。" : "",
    limits.size ? [...limits].map(([bytes, labels]) => labels.join("、") + " · " + sizeLabel(bytes)).join("。") + "。"
      : "单文件上限 " + sizeLabel(maxBytes ?? chatFileLimits.bytes) + "。",
    videoFormats?.length ? "支持浏览器可解码的 MP4、WebM 和 MOV。" : "",
  ].filter(Boolean).join(" ");
  useEffect(() => {
    if (!limitsOpen) return;
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !controls.current?.contains(event.target)) setLimitsOpen(false);
    }
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [limitsOpen]);
  return (
    <span className="attachment-picker-controls" ref={controls} onKeyDown={event => {
      if (event.key === "Escape" && limitsOpen) {
        event.stopPropagation();
        setLimitsOpen(false);
        trigger.current?.focus();
      }
    }}>
      <input ref={picker} type="file" accept={accept} hidden
        aria-label="选择分析文件" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) onFile(file);
        }} />
      <button ref={trigger} type="button" className="composer-icon-button attachment-choice" disabled={disabled}
        aria-label="添加文件" aria-describedby={requirementsId} aria-expanded={limitsOpen || undefined} onClick={() => {
          if (onLibraryFile && libraryContext || window.matchMedia("(hover: none) and (pointer: coarse)").matches) setLimitsOpen(value => !value);
          else picker.current?.click();
        }}>
        <IconPaperclipOutline16 />
      </button>
      <span id={requirementsId} className="attachment-limit-hint" role="tooltip">{requirements}</span>
      {limitsOpen && !disabled ? <span className="attachment-limit-menu" role="group" aria-label="附件菜单">
        <button type="button" className="msg-action-btn" onClick={() => { setLimitsOpen(false); picker.current?.click(); }}>选择文件</button>
        {onLibraryFile && libraryContext ? <button type="button" className="msg-action-btn"
          onClick={() => { setLimitsOpen(false); setLibraryOpen(true); }}>从资料空间选用</button> : null}
      </span> : null}
      {libraryOpen && libraryContext && onLibraryFile ? <Suspense fallback={null}><LibraryPicker context={libraryContext}
        onClose={() => setLibraryOpen(false)} onSelect={file => { setLibraryOpen(false); onLibraryFile(file); }} /></Suspense> : null}
    </span>
  );
}

const previewTextFormats = new Set<ChatFileFormat>(["txt", "md", "csv"]);
const previewBytes = 8 * 1024;

async function imageThumbnail(file: File, format: HistoricalImageFormat) {
  const [head, tail] = await Promise.all([
    file.slice(0, format === "jpg" || format === "jpeg" ? 1024 * 1024 : 32).arrayBuffer(),
    file.slice(-12).arrayBuffer(),
  ]);
  const size = historicalImageSize(format, file.size, new Uint8Array(head), new Uint8Array(tail));
  if (!size || size.width > 4096 || size.height > 4096 || size.width * size.height > 8_000_000) return;
  return createImageBitmap(file);
}

export function AttachmentPreview({ file, capability, onConfirm, onClose }: {
  file: File;
  capability: FileUploadCapability;
  onConfirm: () => void;
  onClose: () => void;
  adminToolSelfTest?: boolean;
  platformToolsSponsored?: boolean;
}) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [text, setText] = useState<string>();
  const [imageReady, setImageReady] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const format = fileFormat(file.name);
  const videoFormat = videoSourceFormat(file.name.trim());
  const previewText = Boolean(format && previewTextFormats.has(format));
  const image = imageFormat(format);
  const previewImage = image && file.size <= chatFileLimits.bytes && typeof createImageBitmap === "function" ? image : undefined;

  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => { node?.close(); };
  }, []);

  useEffect(() => {
    let canceled = false;
    if (previewText) {
      void file.slice(0, previewBytes).text().then((value) => { if (!canceled) setText(value); },
        () => { if (!canceled) setUnavailable(true); });
    } else if (previewImage) {
      // Draw only into an inert local canvas. Keep the site's CSP and avoid
      // exposing the original file or opening it in a document viewer.
      void imageThumbnail(file, previewImage).then((bitmap) => {
        if (!bitmap) {
          if (!canceled) setUnavailable(true);
          return;
        }
        try {
          if (canceled) return;
          const target = canvas.current;
          const context = target?.getContext("2d");
          if (!target || !context) { setUnavailable(true); return; }
          const scale = Math.min(1, 360 / bitmap.width, 360 / bitmap.height);
          target.width = Math.max(1, Math.floor(bitmap.width * scale));
          target.height = Math.max(1, Math.floor(bitmap.height * scale));
          context.drawImage(bitmap, 0, 0, target.width, target.height);
          setImageReady(true);
        } finally {
          bitmap.close();
        }
      }, () => { if (!canceled) setUnavailable(true); });
    }
    return () => { canceled = true; };
  }, [file, previewText, previewImage]);

  return <dialog ref={dialog} className="history-dialog attachment-preview" aria-labelledby={title} onCancel={(event) => {
    event.preventDefault();
    onClose();
  }}>
    <h2 id={title}>附件预览</h2>
    <p className="attachment-preview-name">{file.name}</p>
    <p className="attachment-preview-meta">{(videoFormat ?? format)?.toUpperCase()} · {sizeLabel(file.size)}</p>
    {previewImage ? <canvas ref={canvas} hidden={!imageReady} role="img" aria-label={file.name + "的图片预览"} /> : null}
    {previewText && text !== undefined ? <pre tabIndex={0} aria-label="本地文本预览">{text}</pre> : null}
    {previewText && file.size > previewBytes ? <p className="attachment-preview-meta">显示文件开头 8 KiB。</p> : null}
    {unavailable ? <p className="attachment-preview-meta" role="status">无法预览文件内容，可查看文件信息。</p> : null}
    {capability.platform ? <p className="attachment-preview-meta">
      分析所需内容可能交由 DeepSeek 处理。<a href="/privacy">隐私说明</a>
    </p> : null}
    <div className="history-dialog-actions">
      <button type="button" className="control-button" autoFocus onClick={onClose}>取消</button>
      <button type="button" className="control-button" data-variant="primary" onClick={onConfirm}>
        {capability.localReadOnly ? "提取文字" : "开始上传"}
      </button>
    </div>
  </dialog>;
}

export interface UploadProgress {
  name: string;
  progress?: number;
  phase?: "uploading" | "processing";
}

function sizeLabel(bytes: number) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toLocaleString("zh-CN", { maximumFractionDigits: 1 }) + " MiB";
  return Math.max(1, Math.ceil(bytes / 1024)) + " KiB";
}

function expires(file: ChatFile) {
  if (file.expiresAt === null) return undefined;
  const date = timestampDate(file.expiresAt);
  return Number.isFinite(date.valueOf()) ? date.toLocaleString() : undefined;
}

export function AttachmentPanel({ files, selected, selectable, availableForModel, saving, disabled, notice, onSelect, onRead, onDelete, onCancel, onRefresh, onRetry, retryLabel, onCancelRetry }: {
  files: ChatFile[];
  selected: ChatFile[];
  selectable: boolean;
  availableForModel: (file: ChatFile) => boolean;
  saving?: UploadProgress;
  disabled: boolean;
  notice?: string;
  onSelect: (id: string) => void;
  onRead?: (file: ChatFile) => void;
  onDelete: (id: string) => void;
  onCancel: () => void;
  onRefresh: () => void;
  onRetry?: () => void;
  retryLabel?: string;
  onCancelRetry?: () => void;
}) {
  const visible = files.filter(file => file.status !== "deleted");
  if (!visible.length && !selected.length && !notice && !saving && !onRetry && !onCancelRetry) return null;
  const selectedIds = new Set(selected.map(file => file.id));
  return (
    <div className="chat-attachments">
      {selected.length ? <ul className="chat-selected-files" aria-label="本次使用的附件">
        {selected.map(file => <li key={file.id}>
          <span>{file.name}</span>
          {!availableForModel(file) ? <small>当前模型无法使用此附件。请移除或切回可用模型。</small>
            : fileStatus(file) !== "ready" ? <small>{statuses[fileStatus(file)]} · 请移除</small> : null}
          <button type="button" className="msg-action-btn" disabled={disabled} onClick={() => onSelect(file.id)}
            aria-label={"移除本次附件 " + file.name}>移除</button>
        </li>)}
      </ul> : null}
      {saving ? <div className="chat-file-progress">
        <span role="status">{saving.phase === "processing" || saving.phase === undefined && saving.progress === 1
          ? "等待文件处理" : "正在上传"} · {saving.name}</span>
        <progress max={1} value={saving.progress} aria-label={"上传进度 " + saving.name} />
        <button type="button" className="msg-action-btn" onClick={onCancel}>取消上传</button>
      </div> : null}
      {notice ? <p role="status" className="chat-tool-status">{notice}</p> : null}
      {onRetry || onCancelRetry ? <div className="chat-file-progress">
        {onRetry ? <button type="button" className="control-button" disabled={disabled} onClick={onRetry}>
          {retryLabel ?? "重试本次上传"}
        </button> : null}
        {onCancelRetry ? <button type="button" className="msg-action-btn" disabled={disabled} onClick={onCancelRetry}>
          取消本次上传
        </button> : null}
      </div> : null}
      {notice && !visible.length ? <button type="button" className="msg-action-btn" disabled={disabled}
        onClick={onRefresh}>刷新附件</button> : null}
      {visible.length ? <details>
        <summary>管理附件（{visible.length}）</summary>
        <button type="button" className="msg-action-btn" disabled={disabled} onClick={onRefresh}>刷新附件</button>
        <ul className="chat-managed-files">
          {visible.map(file => {
            const picked = selectedIds.has(file.id);
            const status = fileStatus(file);
            const expiry = expires(file);
            const deletable = status !== "processing";
            return <li key={file.id}>
              <span>{file.name}</span>
              <small>{sizeLabel(file.bytes)} · {status === "ready" && file.localTextAvailable
                ? "文字已提取" : statuses[status]}{status === "ready" && expiry ? " · 到期 " + expiry : ""}</small>
              {status === "ready" && !file.localTextAvailable && !availableForModel(file) ? <small>当前模型无法使用此附件</small> : null}
              {status === "ready" && file.localTextAvailable && onRead ? <button type="button"
                className="msg-action-btn" disabled={disabled} aria-label={"查看提取文字 " + file.name}
                onClick={() => onRead(file)}>查看文字</button> : null}
              {status === "ready" && selectable && availableForModel(file) ? <button type="button" className="msg-action-btn"
                disabled={disabled}
                aria-pressed={picked} aria-label={(picked ? "取消选用附件 " : "使用附件 ") + file.name} onClick={() => onSelect(file.id)}>
                {picked ? "已选用" : "选用"}
              </button> : null}
              {deletable ? <button type="button" className="msg-action-btn" data-variant="danger" disabled={disabled}
                aria-label={(status === "delete_pending" ? "重试删除 " : "删除附件 ") + file.name}
                onClick={() => onDelete(file.id)}>{status === "delete_pending" ? "重试删除" : "删除"}</button> : null}
            </li>;
          })}
        </ul>
      </details> : null}
    </div>
  );
}

export function LocalAttachmentText({ context, conversationId, file, onClose, onError }: {
  context: string;
  conversationId: string;
  file: ChatFile;
  onClose: () => void;
  onError: (error: unknown) => void;
}) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [result, setResult] = useState<{ text: string; truncated?: true } | null>();
  const report = useRef(onError);
  useLayoutEffect(() => { report.current = onError; }, [onError]);
  useLayoutEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    const path = "/api/chat/files/" + encodeURIComponent(file.id) + "/text?" + new URLSearchParams({ conversationId });
    void historyFetch(context, path, { signal: controller.signal }).then(response => response.json()).then(value => {
      if (controller.signal.aborted) return;
      const { text, truncated } = value as { text?: unknown; truncated?: unknown };
      if (typeof text !== "string") throw new Error("Invalid attachment text response");
      setResult({ text, ...(truncated === true ? { truncated } : {}) });
    }).catch(error => {
      if (controller.signal.aborted) return;
      setResult(null);
      report.current(error);
    });
    return () => controller.abort();
  }, [context, conversationId, file.id]);
  return <dialog ref={dialog} className="history-dialog attachment-preview" aria-labelledby={title} onCancel={event => {
    event.preventDefault();
    onClose();
  }}>
    <h2 id={title}>提取的文字</h2>
    <p className="attachment-preview-name">{file.name}</p>
    {result ? <pre tabIndex={0} aria-label="附件提取文字">{result.text}</pre>
      : <p role="status">{result === null ? "无法打开提取结果。请检查附件状态后重试。" : "正在读取文字…"}</p>}
    {result?.truncated ? <p className="attachment-preview-meta">只显示已提取的部分内容。</p> : null}
    <div className="history-dialog-actions">
      <button type="button" className="control-button" autoFocus onClick={onClose}>关闭</button>
    </div>
  </dialog>;
}

export function AttemptFiles({ files }: { files?: ChatFile[] }) {
  if (!files?.length) return null;
  return <ul className="chat-attempt-files" aria-label="本次回复使用的附件">
    {files.map(file => <li key={file.id}>{file.name} · {sizeLabel(file.bytes)} · {(file.videoFormat ?? file.format).toUpperCase()}</li>)}
  </ul>;
}
