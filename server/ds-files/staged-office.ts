import { SaxesParser } from "saxes";
import { GenerationError } from "../ds-chat/providers";
import type { ChatFileSource } from "./source";

// These independently bound ZIP metadata, decompression, and XML inspection.
const mib = 1024 * 1024;
const directoryLimit = 2 * mib;
const expandedLimit = 256 * mib;
const xmlLimit = 16 * mib;
const archiveEntryLimit = 2048;
const descriptorFlag = 8;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const documentRoots = new Map([
  ["[content_types].xml", "types"],
  ["word/document.xml", "document"],
  ["xl/workbook.xml", "workbook"],
  ["ppt/presentation.xml", "presentation"],
]);
const invalid = () => new GenerationError("FILE_FORMAT_UNSUPPORTED", 415);
const limit = () => new GenerationError("FILE_PARSE_LIMIT", 413);
const dataView = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);

interface Entry {
  name: string;
  encodedName: Uint8Array;
  directory: boolean;
  xml: boolean;
  version: number;
  method: number;
  flags: number;
  checksum: number;
  compressed: number;
  expanded: number;
  offset: number;
}

async function range(source: ChatFileSource, offset: number, length: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (offset < 0 || length < 0 || offset + length > source.bytes) throw invalid();
  const bytes = await source.read(offset, length);
  if (bytes.byteLength !== length) throw invalid();
  return bytes;
}

export function cachedRanges(source: ChatFileSource, signal?: AbortSignal): ChatFileSource {
  const blocks = new Map<number, Uint8Array>();
  async function block(offset: number) {
    const previous = blocks.get(offset);
    if (previous) return previous;
    const data = await range(source, offset, Math.min(mib, source.bytes - offset), signal);
    if (blocks.size === 2) {
      const oldest = blocks.keys().next().value;
      if (oldest !== undefined) blocks.delete(oldest);
    }
    blocks.set(offset, data);
    return data;
  }
  return {
    ...source,
    async read(offset, length) {
      const start = Math.floor(offset / mib) * mib;
      const first = await block(start);
      const position = offset - start;
      if (position + length <= first.byteLength) return first.subarray(position, position + length);
      const second = await block(start + mib);
      const bytes = new Uint8Array(length);
      bytes.set(first.subarray(position));
      bytes.set(second.subarray(0, length - (first.byteLength - position)), first.byteLength - position);
      return bytes;
    },
  };
}

function checkExtra(view: DataView, start: number, length: number) {
  const end = start + length;
  if (length > 4096) throw limit();
  while (start < end) {
    if (start + 4 > end) throw invalid();
    const id = view.getUint16(start, true);
    const next = start + 4 + view.getUint16(start + 2, true);
    // Reject ZIP64 and extra metadata that can alter the name or extraction.
    if (next > end || [0x0001, 0x000d, 0x7075, 0x756e, 0x9901].includes(id)) throw invalid();
    start = next;
  }
}

function safeEntryName(encoded: Uint8Array) {
  const name = decoder.decode(encoded).normalize("NFC").toLowerCase();
  const directory = name.endsWith("/");
  const path = directory ? name.slice(0, -1) : name;
  if (/[\\:\u202a-\u202e\u2066-\u2069]/u.test(path)
    || [...path].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    || path.split("/").some(part => !part || part.endsWith(".") || part.length > 255 || part.trim() !== part
      || /%2[ef]|%5c/iu.test(part))
    || /(?:^|\/)(?:activex|embeddings|externallinks|customui|vbaproject\.bin|vbadata\.xml)(?:[/.]|$)/u.test(path)
    || /\.(?:exe|dll|com|bat|cmd|scr|msi|hta|js|vbs|jar|zip|rar|7z)$/u.test(path)) throw invalid();
  return { name, directory, xml: /\.(?:xml|rels)$/u.test(path) };
}

function parseDirectory(data: Uint8Array, count: number, directoryStart: number) {
  const view = dataView(data);
  const entries: Entry[] = [];
  const names = new Set<string>();
  let cursor = 0;
  let totalExpanded = 0;
  let totalXml = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > data.byteLength || view.getUint32(cursor, true) !== 0x02014b50) throw invalid();
    const version = view.getUint16(cursor + 6, true);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const checksum = view.getUint32(cursor + 16, true);
    const compressed = view.getUint32(cursor + 20, true);
    const expanded = view.getUint32(cursor + 24, true);
    const nameSize = view.getUint16(cursor + 28, true);
    const extraSize = view.getUint16(cursor + 30, true);
    const offset = view.getUint32(cursor + 42, true);
    const attributes = view.getUint32(cursor + 38, true);
    const nameStart = cursor + 46;
    const extraStart = nameStart + nameSize;
    const next = extraStart + extraSize + view.getUint16(cursor + 32, true);
    const flagsAllowed = 0x0800 | descriptorFlag | (method === 8 ? 6 : 0);
    if (nameSize < 1 || nameSize > 512 || next > data.byteLength || offset + 30 >= directoryStart
      || view.getUint16(cursor + 34, true) !== 0 || version > 20 || (method !== 0 && method !== 8)
      || (flags & ~flagsAllowed) !== 0 || (method === 0 && compressed !== expanded)
      || (method === 8 && compressed === 0) || offset + compressed > directoryStart) throw invalid();
    const encodedName = data.subarray(nameStart, extraStart);
    const entry = safeEntryName(encodedName);
    const unixType = (attributes >>> 16) & 0xf000;
    if (names.has(entry.name) || (attributes & 8) !== 0
      || (unixType && unixType !== (entry.directory ? 0x4000 : 0x8000))
      || (entry.directory && (compressed || expanded))) throw invalid();
    checkExtra(view, extraStart, extraSize);
    names.add(entry.name);
    totalExpanded += expanded;
    if (entry.xml) totalXml += expanded;
    if (totalExpanded > expandedLimit || expanded > 100 * mib || expanded > Math.max(64 * 1024, compressed * 250)
      || (entry.xml && expanded > xmlLimit) || totalXml > 4 * xmlLimit) throw limit();
    entries.push({ ...entry, encodedName, version, method, flags, checksum, compressed, expanded, offset });
    cursor = next;
  }
  if (cursor !== data.byteLength) throw invalid();
  return entries.sort((left, right) => left.offset - right.offset);
}

async function localRecord(source: ChatFileSource, entry: Entry, next: number, signal?: AbortSignal) {
  const header = await range(source, entry.offset, 30 + entry.encodedName.byteLength, signal);
  const view = dataView(header);
  const hasDescriptor = Boolean(entry.flags & descriptorFlag);
  const expected = [entry.checksum, entry.compressed, entry.expanded];
  if (view.getUint32(0, true) !== 0x04034b50 || view.getUint16(4, true) !== entry.version
    || view.getUint16(6, true) !== entry.flags || view.getUint16(8, true) !== entry.method
    || view.getUint16(26, true) !== entry.encodedName.byteLength
    || entry.encodedName.some((byte, index) => header[30 + index] !== byte)
    || expected.some((value, index) => {
      const field = view.getUint32(14 + 4 * index, true);
      return field !== value && !(hasDescriptor && field === 0);
    })) throw invalid();
  const extraBytes = view.getUint16(28, true);
  const extraStart = entry.offset + header.byteLength;
  const dataStart = extraStart + extraBytes;
  const dataEnd = dataStart + entry.compressed;
  if (dataEnd > next) throw invalid();
  if (extraBytes) checkExtra(dataView(await range(source, extraStart, extraBytes, signal)), 0, extraBytes);
  const tailBytes = next - dataEnd;
  if (!hasDescriptor && tailBytes) throw invalid();
  if (hasDescriptor) {
    if (tailBytes !== 12 && tailBytes !== 16) throw invalid();
    const descriptor = dataView(await range(source, dataEnd, tailBytes, signal));
    const signed = tailBytes === 16;
    if ((signed && descriptor.getUint32(0, true) !== 0x08074b50)
      || expected.some((value, index) => descriptor.getUint32((signed ? 4 : 0) + 4 * index, true) !== value)) throw invalid();
  }
  return dataStart;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

function xmlInspector(name: string) {
  const parser = new SaxesParser();
  const fieldInstruction = /\b(?:DDE(?:AUTO)?|INCLUDETEXT|INCLUDEPICTURE)\b/iu;
  const expectedRoot = documentRoots.get(name);
  let count = 0;
  let depth = 0;
  let instructionDepth = 0;
  parser.on("doctype", () => { throw invalid(); });
  parser.on("error", () => { throw invalid(); });
  parser.on("opentag", tag => {
    if (++count > 500_000 || ++depth > 96 || Object.keys(tag.attributes).length > 128) throw limit();
    const localName = tag.name.slice(tag.name.lastIndexOf(":") + 1).toLowerCase();
    if (depth === 1 && expectedRoot && localName !== expectedRoot) throw invalid();
    if (["oleobject", "externaldata", "ddelink", "ddeservice", "attachedtemplate"].includes(localName)) throw invalid();
    if (localName === "instrtext") instructionDepth = depth;
    if (name === "[content_types].xml" || localName === "relationship" || localName === "fldsimple") {
      const attrs = Object.fromEntries(Object.entries(tag.attributes)
        .map(([key, value]) => [key.slice(key.lastIndexOf(":") + 1).toLowerCase(), value]));
      if ((name === "[content_types].xml" && /macroenabled|vbaproject|activex/u.test(attrs.contenttype?.toLowerCase() ?? ""))
        || (localName === "relationship" && attrs.targetmode?.trim().toLowerCase() === "external"
          && !(attrs.type?.endsWith("/hyperlink") && /^https?:\/\//iu.test(attrs.target ?? "")))
        || (localName === "fldsimple" && fieldInstruction.test(attrs.instr ?? ""))) throw invalid();
    }
  });
  const verifyInstruction = (value: string) => {
    if (instructionDepth && fieldInstruction.test(value)) throw invalid();
  };
  parser.on("text", verifyInstruction);
  parser.on("cdata", verifyInstruction);
  parser.on("closetag", () => {
    if (instructionDepth === depth) instructionDepth = 0;
    depth--;
  });
  return parser;
}

async function validatePayload(source: ChatFileSource, start: number, entry: Entry, signal?: AbortSignal) {
  if (entry.directory) return;
  let read = 0;
  let position = 0;
  let buffer: Uint8Array = new Uint8Array();
  const input = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (position === buffer.byteLength) {
        if (read === entry.compressed) {
          controller.close();
          return;
        }
        buffer = await range(source, start + read, Math.min(mib, entry.compressed - read), signal);
        read += buffer.byteLength;
        position = 0;
      }
      // Small native inflate writes bound transient expansion before size checks.
      const next = Math.min(buffer.byteLength, position + (entry.method === 0 ? mib : 4096));
      controller.enqueue(buffer.subarray(position, next));
      position = next;
    },
  }, { highWaterMark: 0 });
  const payload = entry.method === 0 ? input : input.pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = payload.getReader();
  const parser = entry.xml ? xmlInspector(entry.name) : null;
  let xmlDecoder: TextDecoder | undefined;
  let firstByte: number | undefined;
  let crc = 0xffffffff;
  let bytes = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const item = await reader.read();
      if (item.done) break;
      const data = item.value;
      bytes += data.byteLength;
      if (bytes > entry.expanded) throw invalid();
      for (const value of data) crc = (crc >>> 8) ^ crcTable[(crc ^ value) & 0xff];
      if (parser && data.byteLength) {
        if (!xmlDecoder && firstByte === undefined && data.byteLength === 1) {
          firstByte = data[0];
          continue;
        }
        const first = firstByte ?? data[0];
        const second = firstByte === undefined ? data[1] : data[0];
        xmlDecoder ??= new TextDecoder(first === 0xff && second === 0xfe ? "utf-16le"
          : first === 0xfe && second === 0xff ? "utf-16be" : "utf-8", { fatal: true, ignoreBOM: false });
        if (firstByte !== undefined) {
          parser.write(xmlDecoder.decode(Uint8Array.of(firstByte), { stream: true }));
          firstByte = undefined;
        }
        parser.write(xmlDecoder.decode(data, { stream: true }));
      }
    }
    if (bytes !== entry.expanded || ((crc ^ 0xffffffff) >>> 0) !== entry.checksum) throw invalid();
    parser?.write(xmlDecoder?.decode() ?? "").close();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function validateStagedOffice(source: ChatFileSource, mainPart: string, signal?: AbortSignal) {
  if (source.bytes < 22) throw invalid();
  const archive = cachedRanges(source, signal);
  const tailBytes = Math.min(source.bytes, 22 + 65_535);
  const tailOffset = source.bytes - tailBytes;
  const tail = dataView(await range(archive, tailOffset, tailBytes, signal));
  let footer = tailBytes - 22;
  while (footer >= 0 && (tail.getUint32(footer, true) !== 0x06054b50
    || footer + 22 + tail.getUint16(footer + 20, true) !== tailBytes)) footer--;
  if (footer < 0 || tail.getUint32(footer + 4, true) !== 0) throw invalid();
  const count = tail.getUint16(footer + 10, true);
  const directoryBytes = tail.getUint32(footer + 12, true);
  const directoryStart = tail.getUint32(footer + 16, true);
  if (!count || tail.getUint16(footer + 8, true) !== count
    || directoryStart + directoryBytes !== tailOffset + footer || count * 46 > directoryBytes) throw invalid();
  if (count > archiveEntryLimit || directoryBytes > directoryLimit) throw limit();
  const directory = new Uint8Array(directoryBytes);
  for (let offset = 0; offset < directoryBytes; offset += mib) {
    directory.set(await range(archive, directoryStart + offset, Math.min(mib, directoryBytes - offset), signal), offset);
  }
  const entries = parseDirectory(directory, count, directoryStart);
  const epub = mainPart === "meta-inf/container.xml";
  const marker = entries[0];
  if (marker?.offset !== 0 || !entries.some(entry => entry.name === mainPart && entry.expanded > 0)) throw invalid();
  if (epub ? marker.name !== "mimetype" || marker.method !== 0 || marker.expanded !== 20
    : !entries.some(entry => entry.name === "[content_types].xml" && entry.expanded > 0)) throw invalid();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const start = await localRecord(archive, entry, entries[index + 1]?.offset ?? directoryStart, signal);
    if (epub && index === 0 && decoder.decode(await range(archive, start, 20, signal)) !== "application/epub+zip") throw invalid();
    await validatePayload(archive, start, entry, signal);
  }
}
