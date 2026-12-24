import { chatEbookFormats, chatSourceTextFormats, type ChatFileFormat, type ChatFileKind, type ChatFilePurpose } from "../contracts/ds-files";
import { GenerationError } from "../ds-chat/providers";
import { historicalImageMimes, validHistoricalImage, type HistoricalImageFormat } from "../ds-history-import/image-validation";
import type { ChatFileSource } from "./source";
import { validateStagedOffice } from "./staged-office";
import { validateStagedCompound } from "./staged-compound";

const officeXml = { docx: "word/document.xml", pptx: "ppt/presentation.xml", xlsx: "xl/workbook.xml" } as const;
const officeBinary = { doc: ["WordDocument"], ppt: ["PowerPoint Document"], xls: ["Workbook", "Book"] } as const;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const utf16 = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: false });
const ascii = (bytes: Uint8Array) => String.fromCharCode(...bytes);
type FileFeatures = [ChatFileKind, ChatFilePurpose, string];
const features: Record<Exclude<ChatFileFormat, typeof chatSourceTextFormats[number]>, FileFeatures> = {
  pdf: ["document", "text_recognition", "application/pdf"],
  doc: ["document", "text_recognition", "application/msword"],
  docx: ["document", "text_recognition", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ppt: ["document", "text_recognition", "application/vnd.ms-powerpoint"],
  pptx: ["document", "text_recognition", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  xls: ["spreadsheet", "user_data", "application/vnd.ms-excel"],
  xlsx: ["spreadsheet", "user_data", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  txt: ["text", "user_data", "text/plain"],
  md: ["text", "user_data", "text/markdown"],
  csv: ["text", "user_data", "text/csv"],
  png: ["image", "user_data", "image/png"],
  jpg: ["image", "user_data", "image/jpeg"],
  jpeg: ["image", "user_data", "image/jpeg"],
  webp: ["image", "user_data", "image/webp"],
  gif: ["image", "user_data", "image/gif"],
  epub: ["document", "user_data", "application/epub+zip"],
  mobi: ["document", "user_data", "application/x-mobipocket-ebook"],
};
const additionalText = new Set<string>(chatSourceTextFormats);
const additionalFormats = new Set<string>([...chatSourceTextFormats, ...chatEbookFormats]);

export function additionalChatFileFormat(name: string): ChatFileFormat | undefined {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return name.includes(".") && additionalFormats.has(extension) ? extension as ChatFileFormat : undefined;
}

function featuresFor(format: ChatFileFormat): FileFeatures | undefined {
  if (additionalText.has(format)) return ["text", "user_data", format === "json" ? "application/json" : "text/plain"];
  return Object.hasOwn(features, format) ? features[format as keyof typeof features] : undefined;
}

export type OfficeFileFormat = keyof typeof officeXml;
interface OfficePart { start: number; compressed: number; expanded: number; method: number; crc: number }

function officeZip(bytes: Uint8Array, view: DataView, required: string): Map<string, OfficePart> | null {
  if (bytes.length < 22 || view.getUint32(0, true) !== 0x04034b50) return null;
  let footer = bytes.length - 22;
  const earliest = Math.max(0, footer - 65535);
  while (footer >= earliest && (view.getUint32(footer, true) !== 0x06054b50
    || footer + 22 + view.getUint16(footer + 20, true) !== bytes.length)) footer--;
  if (footer < earliest || view.getUint32(footer + 4, true) !== 0) return null;
  const count = view.getUint16(footer + 10, true);
  const directoryBytes = view.getUint32(footer + 12, true);
  const start = view.getUint32(footer + 16, true);
  if (!count || count > 2048 || view.getUint16(footer + 8, true) !== count || start + directoryBytes !== footer) return null;
  const parts = new Map<string, OfficePart>();
  let offset = start;
  let expanded = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > footer || view.getUint32(offset, true) !== 0x02014b50) return null;
    const nameBytes = view.getUint16(offset + 28, true);
    const method = view.getUint16(offset + 10, true);
    const local = view.getUint32(offset + 42, true);
    const compressed = view.getUint32(offset + 20, true);
    const next = offset + 46 + nameBytes + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    if (!nameBytes || nameBytes > 512 || next > footer || local + 30 > start || view.getUint32(local, true) !== 0x04034b50
      || (method !== 0 && method !== 8) || view.getUint16(offset + 8, true) & 1
      || view.getUint16(local + 8, true) !== method || view.getUint16(local + 26, true) !== nameBytes
      || local + 30 + nameBytes + view.getUint16(local + 28, true) + compressed > start) return null;
    const partBytes = view.getUint32(offset + 24, true);
    expanded += partBytes;
    if (expanded > 40 * 1024 * 1024) return null;
    const name = utf8.decode(bytes.subarray(offset + 46, offset + 46 + nameBytes));
    if (name.startsWith("/") || /[\\:]/u.test(name) || name.includes("\0") || name.split("/").includes("..") || parts.has(name)
      || utf8.decode(bytes.subarray(local + 30, local + 30 + nameBytes)) !== name) return null;
    parts.set(name, { start: local + 30 + nameBytes + view.getUint16(local + 28, true),
      compressed, expanded: partBytes, method, crc: view.getUint32(offset + 16, true) });
    offset = next;
  }
  return offset === footer && parts.has("[Content_Types].xml") && parts.has(required) ? parts : null;
}

export function readOfficeParts(format: OfficeFileFormat, content: ArrayBuffer) {
  return officeZip(new Uint8Array(content), new DataView(content), officeXml[format]);
}

function compoundDocument(bytes: Uint8Array, view: DataView, required: readonly string[]) {
  if (bytes.length < 1024 || view.getUint32(0) !== 0xd0cf11e0 || view.getUint32(4) !== 0xa1b11ae1
    || view.getUint16(28, true) !== 0xfffe || view.getUint16(32, true) !== 6) return false;
  const version = view.getUint16(26, true);
  const shift = view.getUint16(30, true);
  if ((version !== 3 || shift !== 9) && (version !== 4 || shift !== 12)) return false;
  const sectorSize = 1 << shift;
  const sectors = bytes.length / sectorSize - 1;
  const fatCount = view.getUint32(44, true);
  if (!Number.isInteger(sectors) || !fatCount || fatCount > 109 || view.getUint32(72, true) !== 0) return false;
  const fats: number[] = [];
  for (let index = 0; index < fatCount; index++) {
    const fat = view.getUint32(76 + index * 4, true);
    if (fat >= sectors || fats.includes(fat)) return false;
    fats.push(fat);
  }
  const seen = new Set<number>();
  let sector = view.getUint32(48, true);
  let root = false;
  let rootBytes = 0;
  let miniStream = false;
  let normalStream = false;
  while (sector !== 0xfffffffe) {
    if (sector >= sectors || seen.has(sector) || seen.size >= 256) return false;
    seen.add(sector);
    const start = (sector + 1) * sectorSize;
    for (let offset = start; offset < start + sectorSize; offset += 128) {
      const type = view.getUint8(offset + 66);
      if (type !== 2 && type !== 5) continue;
      const nameBytes = view.getUint16(offset + 64, true);
      if (nameBytes < 2 || nameBytes > 64 || nameBytes % 2 || view.getUint16(offset + nameBytes - 2, true) !== 0) return false;
      const name = utf16.decode(bytes.subarray(offset, offset + nameBytes - 2));
      const size = view.getUint32(offset + 120, true);
      const first = view.getUint32(offset + 116, true);
      if (type === 5 && name === "Root Entry") {
        root = true;
        if (first < sectors) rootBytes = size;
      }
      if (type === 2 && required.includes(name) && size > 0) {
        if (size < 4096) miniStream ||= first < sectors * sectorSize / 64;
        else normalStream ||= first < sectors && size <= sectors * sectorSize;
      }
    }
    const entries = sectorSize / 4;
    const fat = fats[Math.floor(sector / entries)];
    if (fat === undefined) return false;
    sector = view.getUint32((fat + 1) * sectorSize + (sector % entries) * 4, true);
  }
  return root && (normalStream || (miniStream && rootBytes > 0 && view.getUint32(60, true) < sectors && view.getUint32(64, true) > 0));
}

function jpeg(bytes: Uint8Array, view: DataView) {
  if (bytes.length < 17 || view.getUint16(0) !== 0xffd8 || view.getUint16(bytes.length - 2) !== 0xffd9) return false;
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length || !marker || marker === 0xda) return false;
    const size = view.getUint16(offset);
    if (size < 2 || offset + size > bytes.length) return false;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return size >= 8 && validImageSize(view.getUint16(offset + 3), view.getUint16(offset + 5));
    }
    offset += size;
  }
  return false;
}

function validImageSize(width: number, height: number) {
  return width > 0 && height > 0 && width <= 8192 && height <= 8192;
}

function pdf(bytes: Uint8Array) {
  if (!/^%PDF-[12]\.\d/u.test(ascii(bytes.subarray(0, 8)))) return false;
  let end = bytes.length;
  while (end > bytes.length - 1024 && [0, 9, 10, 12, 13, 32].includes(bytes[end - 1])) end--;
  if (ascii(bytes.subarray(end - 5, end)) !== "%%EOF") return false;
  const inspect = pdfInspector();
  for (let offset = 0; offset < bytes.length; offset += 65_536) inspect(bytes.subarray(offset, offset + 65_536));
  inspect();
  return true;
}

function webp(bytes: Uint8Array, view: DataView) {
  if (bytes.length < 26 || ascii(bytes.subarray(0, 4)) !== "RIFF" || ascii(bytes.subarray(8, 12)) !== "WEBP"
    || view.getUint32(4, true) !== bytes.length - 8 || view.getUint32(16, true) > bytes.length - 20) return false;
  const codec = ascii(bytes.subarray(12, 16));
  if (codec === "VP8L") {
    const bits = view.getUint32(21, true);
    return bytes[20] === 0x2f && validImageSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (bytes.length < 30) return false;
  if (codec === "VP8X") {
    const dimension = (i: number) => 1 + bytes[i] + (bytes[i + 1] << 8) + (bytes[i + 2] << 16);
    return view.getUint32(16, true) === 10 && validImageSize(dimension(24), dimension(27));
  }
  return codec === "VP8 " && bytes[23] === 0x9d && view.getUint16(24) === 0x012a
    && validImageSize(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
}

function matches(format: ChatFileFormat, bytes: Uint8Array, view: DataView) {
  if (format === "docx" || format === "pptx" || format === "xlsx") return officeZip(bytes, view, officeXml[format]);
  if (format === "doc" || format === "ppt" || format === "xls") return compoundDocument(bytes, view, officeBinary[format]);
  if (format === "pdf") return pdf(bytes);
  if (format === "png") return bytes.length >= 45 && view.getBigUint64(0) === 0x89504e470d0a1a0an
    && view.getUint32(8) === 13 && ascii(bytes.subarray(12, 16)) === "IHDR"
    && validImageSize(view.getUint32(16), view.getUint32(20))
    && view.getUint32(bytes.length - 12) === 0 && ascii(bytes.subarray(-8, -4)) === "IEND";
  if (format === "jpeg" || format === "jpg") return jpeg(bytes, view);
  if (format === "gif") return bytes.length >= 14 && /^GIF8[79]a$/u.test(ascii(bytes.subarray(0, 6)))
    && validImageSize(view.getUint16(6, true), view.getUint16(8, true)) && bytes.at(-1) === 0x3b;
  if (format === "webp") return webp(bytes, view);
  utf8.decode(bytes);
  return !bytes.some(byte => byte < 32 && ![9, 10, 12, 13].includes(byte) || byte === 127);
}

const unsupported = () => new GenerationError("FILE_FORMAT_UNSUPPORTED", 415);

export function identifyChatFileName(filename: string) {
  const name = filename.normalize("NFC").trim();
  const format = name.slice(name.lastIndexOf(".") + 1).toLowerCase() as ChatFileFormat;
  if (!name || !name.isWellFormed() || [...name].length > 120 || !name.includes(".") || /[/\\\u202a-\u202e\u2066-\u2069]/u.test(name)
    || [...name].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    || !featuresFor(format)) throw unsupported();
  return { name, format };
}

export function detectChatFile(filename: string, buffer: ArrayBuffer) {
  const { name, format } = identifyChatFileName(filename);
  try {
    if (!matches(format, new Uint8Array(buffer), new DataView(buffer))) throw new Error();
  } catch (error) {
    if (error instanceof GenerationError) throw error;
    throw unsupported();
  }
  const [kind, purpose, mime] = featuresFor(format)!;
  return { name, format, kind, purpose, mime };
}

async function readStagedRange(source: ChatFileSource, offset: number, length: number) {
  const bytes = await source.read(offset, length);
  if (bytes.byteLength !== length) throw unsupported();
  return bytes;
}

async function inspectStagedStream(source: ChatFileSource, inspect: (data: Uint8Array) => void, signal?: AbortSignal) {
  const reader = source.stream().getReader();
  const abort = () => void reader.cancel(signal?.reason).catch(() => undefined);
  signal?.addEventListener("abort", abort, { once: true });
  let bytes = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > source.bytes) throw unsupported();
      inspect(chunk.value);
    }
    signal?.throwIfAborted();
    if (bytes !== source.bytes) throw unsupported();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

const unsafePdfNames = new Set(["AA", "EmbeddedFile", "Encrypt", "GoToE", "GoToR", "ImportData", "JavaScript", "JS",
  "Launch", "OpenAction", "RichMedia", "SubmitForm", "XFA"]);

function pdfInspector() {
  // Check bounded PDF names without inflating or rendering upstream content.
  // The provider enforces its own parse, page and context limits.
  const decoder = new TextDecoder("iso-8859-1");
  const tokens = /\/([a-z\d#]{1,60})(?=[\0\t\n\f\r ()<>[\]{}/%])/giu;
  let remainder = "";
  let previous = "";
  let pages = 0;
  return (bytes?: Uint8Array) => {
    const last = bytes === undefined;
    const text = remainder + (last ? decoder.decode() + "\n" : decoder.decode(bytes, { stream: true }));
    const boundary = last ? text.length + 1 : Math.max(0, text.length - 64);
    let consumed = 0;
    for (const token of text.matchAll(tokens)) {
      const start = token.index;
      if (start >= boundary) break;
      const name = token[1].replace(/#([\da-f]{2})/giu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      if (unsafePdfNames.has(name)) throw unsupported();
      if (previous === "Type" && name === "Page" && ++pages > 1000) throw new GenerationError("FILE_PARSE_LIMIT", 413);
      previous = name;
      consumed = start + token[0].length;
    }
    remainder = text.slice(Math.max(boundary, consumed));
  };
}

async function validateStagedPdf(source: ChatFileSource, signal?: AbortSignal) {
  if (source.bytes < 13) throw unsupported();
  const header = await readStagedRange(source, 0, 8);
  const tailBytes = Math.min(source.bytes, 1024);
  const tail = await readStagedRange(source, source.bytes - tailBytes, tailBytes);
  if (!/^%PDF-[12]\.\d/u.test(ascii(header)) || !/%%EOF[\0\t\n\f\r ]*$/u.test(ascii(tail))) throw unsupported();
  const inspect = pdfInspector();
  await inspectStagedStream(source, inspect, signal);
  inspect();
}

export async function detectStagedChatFile(filename: string, source: ChatFileSource, signal?: AbortSignal) {
  const { name, format } = identifyChatFileName(filename);
  const [kind, purpose, mime] = featuresFor(format)!;
  if (!Number.isSafeInteger(source.bytes) || source.bytes <= 0) throw unsupported();
  signal?.throwIfAborted();
  try {
    if (format === "docx" || format === "pptx" || format === "xlsx") {
      await validateStagedOffice(source, officeXml[format], signal);
    } else if (format === "doc" || format === "ppt" || format === "xls") {
      await validateStagedCompound(source, officeBinary[format], signal);
    } else if (format === "epub") {
      await validateStagedOffice(source, "meta-inf/container.xml", signal);
    } else if (format === "mobi") {
      const bytes = await readStagedRange(source, 0, 86);
      const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const count = header.getUint16(76);
      const record = header.getUint32(78);
      if (ascii(bytes.subarray(60, 68)) !== "BOOKMOBI" || !count || record < 78 + 8 * count || record > source.bytes - 20) throw unsupported();
      const first = await readStagedRange(source, record, 20);
      if (ascii(first.subarray(16)) !== "MOBI" || first[12] || first[13]) throw unsupported();
    } else if (format === "pdf") {
      await validateStagedPdf(source, signal);
    } else if (kind === "text") {
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
      await inspectStagedStream(source, data => {
        decoder.decode(data, { stream: true });
        if (data.some(byte => byte < 32 && ![9, 10, 12, 13].includes(byte) || byte === 127)) throw unsupported();
      }, signal);
      decoder.decode();
    } else {
      if (!Object.hasOwn(historicalImageMimes, format)) throw unsupported();
      const headBytes = Math.min(source.bytes, format === "jpg" || format === "jpeg" ? 1024 * 1024 : 32);
      const tailBytes = Math.min(source.bytes, 12);
      const head = await readStagedRange(source, 0, headBytes);
      const tail = await readStagedRange(source, source.bytes - tailBytes, tailBytes);
      if (!validHistoricalImage(format as HistoricalImageFormat, source.bytes, head, tail)) throw unsupported();
    }
  } catch (error) {
    if (signal?.aborted || error instanceof GenerationError) throw error;
    throw unsupported();
  }
  signal?.throwIfAborted();
  return { name, format, kind, purpose, mime };
}
