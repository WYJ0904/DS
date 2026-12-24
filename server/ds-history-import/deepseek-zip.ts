import { DeepSeekImportError } from "./errors";
import { jsonLimit, r2ArchiveLimit } from "./limits";

export const deepSeekZipLimits = {
  archiveBytes: 16 * 1024 * 1024,
  entries: 512,
  entryBytes: 16 * 1024 * 1024,
  declaredBytes: 64 * 1024 * 1024,
  jsonEntryBytes: 4 * 1024 * 1024,
  jsonTotalBytes: 24 * 1024 * 1024,
} as const;

export const deepSeekArchiveLimits = {
  archiveBytes: r2ArchiveLimit,
  directoryBytes: 2 * 1024 * 1024,
  entries: 4096,
  entryBytes: 32 * 1024 * 1024,
  imageEntryBytes: 100 * 1024 * 1024,
  declaredBytes: 2 * r2ArchiveLimit,
  jsonEntryBytes: jsonLimit,
  jsonTotalBytes: 2 * r2ArchiveLimit,
  compressionRatio: 250,
} as const;

export interface DeepSeekArchiveSource {
  size: number;
  /** Reads exactly the requested archive range from immutable private staging. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface DeepSeekZipEntry {
  name: string;
  kind: "manifest" | "index" | "session" | "account" | "attachment";
  size: number;
  blocked?: "size_limit" | "compression_limit";
}

const endSignature = 0x06054b50;
const directorySignature = 0x02014b50;
const localSignature = 0x04034b50;
const descriptorSignature = 0x08074b50;
const descriptorFlag = 0x0008;
const utf8Flag = 0x0800;
const deflateLevelFlags = 0x0006;
const storedMethod = 0;
const deflatedMethod = 8;
const endBytes = 22;
const maxEndBytes = endBytes + 0xffff;
const directoryHeaderBytes = 46;
const localHeaderBytes = 30;
const maxNameBytes = 1024;
const maxExtraBytes = 4096;
const maxPathComponent = 255;
const rangeChunkBytes = 1024 * 1024;
const inflateChunkBytes = 4096;

const invalid = () => new DeepSeekImportError("INVALID_DEEPSEEK_ARCHIVE");
const unsupported = () => new DeepSeekImportError("UNSUPPORTED_DEEPSEEK_EXPORT");
const tooLarge = () => new DeepSeekImportError("DEEPSEEK_EXPORT_TOO_LARGE");

interface Entry extends DeepSeekZipEntry {
  nameBytes: Uint8Array;
  local: number;
  flags: number;
  method: number;
  version: number;
  compressed: number;
  checksum: number;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const badPathCharacters = /[\u202a-\u202e\u2066-\u2069\\:*?"<>|]/u;
const conversationPath = /^chat_sessions\/[^/]+\.json$/u;
const attachmentPath = /^chat_sessions\/[^/]+_files\/[^/]+$/u;
const imageSuffix = /\.(?:png|jpe?g|webp|gif)$/iu;

function pathKind(name: string): DeepSeekZipEntry["kind"] {
  for (let index = 0; index < name.length; index++) {
    const character = name.charCodeAt(index);
    if (character < 32 || character === 127) throw invalid();
  }
  if (badPathCharacters.test(name) || name.split("/").some(part => !part || part === "." || part === ".."
    || part.length > maxPathComponent || part.endsWith(".") || part.trim() !== part)) throw invalid();

  if (name === "manifest.json") return "manifest";
  if (name === "chat_session_index.json") return "index";
  if (conversationPath.test(name)) return "session";
  if (name === "user.json") return "account";
  if (attachmentPath.test(name)) return "attachment";
  throw unsupported();
}

function isHistoryJson(kind: DeepSeekZipEntry["kind"]) {
  return kind === "manifest" || kind === "index" || kind === "session";
}

function dataView(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function findEnd(view: DataView) {
  for (let cursor = view.byteLength - endBytes; cursor >= 0; cursor--) {
    if (view.getUint32(cursor, true) === endSignature
      && cursor + endBytes + view.getUint16(cursor + 20, true) === view.byteLength) return cursor;
  }
  throw invalid();
}

function readExtra(view: DataView, start: number, stop: number) {
  if (stop - start > maxExtraBytes) throw tooLarge();
  for (let cursor = start; cursor < stop;) {
    if (cursor + 4 > stop) throw invalid();
    const kind = view.getUint16(cursor, true);
    const next = cursor + 4 + view.getUint16(cursor + 2, true);
    if (next > stop) throw invalid();
    // ZIP64, Unix links and alternate path encodings must not override the
    // directory's bounds, regular-file metadata or exact name.
    if ([0x0001, 0x000d, 0x7075, 0x756e, 0x9901].includes(kind)) throw unsupported();
    cursor = next;
  }
}

async function readExact(source: DeepSeekArchiveSource, offset: number, length: number) {
  if (offset < 0 || length < 0 || offset + length > source.size) throw invalid();
  if (length === 0) return new Uint8Array();
  const result = await source.read(offset, length);
  if (result.byteLength !== length) throw invalid();
  return result.buffer instanceof ArrayBuffer
    ? new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
    : new Uint8Array(result);
}

type ZipLimits = { [Key in keyof typeof deepSeekArchiveLimits]: number };

async function readDirectory(source: DeepSeekArchiveSource, limits: ZipLimits) {
  if (!Number.isSafeInteger(source.size) || source.size < endBytes) throw invalid();
  if (source.size > limits.archiveBytes) throw tooLarge();
  const tailStart = Math.max(0, source.size - maxEndBytes);
  const tail = dataView(await readExact(source, tailStart, source.size - tailStart));
  const footer = findEnd(tail);
  return readCentralDirectory(source, tail, footer, tailStart, limits);
}

async function readCentralDirectory(source: DeepSeekArchiveSource, tail: DataView, footer: number, tailStart: number, limits: ZipLimits) {
  const disk = tail.getUint16(footer + 4, true);
  const directoryDisk = tail.getUint16(footer + 6, true);
  const diskEntries = tail.getUint16(footer + 8, true);
  const count = tail.getUint16(footer + 10, true);
  const directoryLength = tail.getUint32(footer + 12, true);
  const directory = tail.getUint32(footer + 16, true);
  if (disk !== 0 || directoryDisk !== 0 || diskEntries !== count || count === 0xffff
    || directoryLength === 0xffffffff || directory === 0xffffffff) throw unsupported();
  if (count > limits.entries || directoryLength > limits.directoryBytes) throw tooLarge();
  if (directory + directoryLength !== tailStart + footer || count * directoryHeaderBytes > directoryLength) throw invalid();
  const bytes = directory >= tailStart
    ? new Uint8Array(tail.buffer, tail.byteOffset + directory - tailStart, directoryLength)
    : await readDirectoryRange(source, directory, directoryLength);
  return parseDirectory(bytes, count, directory, limits);
}

async function readDirectoryRange(source: DeepSeekArchiveSource, offset: number, length: number) {
  if (length <= rangeChunkBytes) return readExact(source, offset, length);
  const bytes = new Uint8Array(length);
  for (let position = 0; position < length; position += rangeChunkBytes) {
    bytes.set(await readExact(source, offset + position, Math.min(rangeChunkBytes, length - position)), position);
  }
  return bytes;
}

function parseDirectory(bytes: Uint8Array, count: number, directory: number, limits: ZipLimits) {
  const view = dataView(bytes);
  const entries: Entry[] = [];
  const names = new Set<string>();
  let totalDeclared = 0;
  let totalJson = 0;
  let offset = 0;
  for (let index = 0; index < count; index++) {
    if (offset + directoryHeaderBytes > bytes.byteLength || view.getUint32(offset, true) !== directorySignature) throw invalid();
    const version = view.getUint16(offset + 6, true);
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const checksum = view.getUint32(offset + 16, true);
    const compressed = view.getUint32(offset + 20, true);
    const expanded = view.getUint32(offset + 24, true);
    const nameSize = view.getUint16(offset + 28, true);
    const extraSize = view.getUint16(offset + 30, true);
    const commentSize = view.getUint16(offset + 32, true);
    const firstDisk = view.getUint16(offset + 34, true);
    const attributes = view.getUint32(offset + 38, true);
    const local = view.getUint32(offset + 42, true);
    const nameStart = offset + directoryHeaderBytes;
    const extraStart = nameStart + nameSize;
    const extraEnd = extraStart + extraSize;
    const next = extraEnd + commentSize;
    if (!nameSize || nameSize > maxNameBytes || next > bytes.byteLength) throw invalid();
    if (firstDisk || version > 20 || compressed === 0xffffffff || expanded === 0xffffffff || local === 0xffffffff) throw unsupported();
    if (method !== storedMethod && method !== deflatedMethod) throw unsupported();
    const permittedFlags = utf8Flag | descriptorFlag | (method === deflatedMethod ? deflateLevelFlags : 0);
    if (flags & ~permittedFlags) throw unsupported();
    const unixFileType = (attributes >>> 16) & 0xf000;
    if ((unixFileType !== 0 && unixFileType !== 0x8000) || (attributes & 0x0418)) throw unsupported();
    readExtra(view, extraStart, extraEnd);

    const nameBytes = bytes.subarray(nameStart, extraStart);
    let name: string;
    try { name = decoder.decode(nameBytes); } catch { throw invalid(); }
    const kind = pathKind(name);
    const normalized = name.normalize("NFC").toLowerCase();
    if (names.has(normalized)) throw invalid();
    names.add(normalized);

    totalDeclared += expanded;
    if (isHistoryJson(kind)) totalJson += expanded;
    if (totalDeclared > limits.declaredBytes || totalJson > limits.jsonTotalBytes) throw tooLarge();
    const exceedsRatio = expanded > Math.max(64 * 1024, compressed * limits.compressionRatio);
    const image = kind === "attachment" && imageSuffix.test(name);
    const expandedLimit = image ? limits.imageEntryBytes : limits.entryBytes;
    // A DEFLATE stream may be slightly larger than the uncompressed original.
    const compressedLimit = image && method === deflatedMethod ? expandedLimit + rangeChunkBytes : expandedLimit;
    const blocked = expanded > expandedLimit || compressed > compressedLimit ? "size_limit"
      : exceedsRatio ? "compression_limit" : undefined;
    if (blocked && !image) throw tooLarge();
    if (method === storedMethod && compressed !== expanded) throw invalid();
    if (method === deflatedMethod && compressed === 0) throw invalid();

    entries.push({ name, kind, size: expanded, blocked, nameBytes, local, version, flags, method, compressed, checksum });
    offset = next;
  }
  if (offset !== bytes.byteLength) throw invalid();
  entries.sort((left, right) => left.local - right.local);
  if (entries[0]?.local !== 0 || entries[0].name !== "manifest.json") throw invalid();
  // A physical record can hold only its local header, payload and descriptor.
  // Verify central offsets now, even for entries whose payload is never read.
  const records = entries.map((entry, index) => {
    const next = entries[index + 1]?.local ?? directory;
    const descriptorMin = entry.flags & descriptorFlag ? 12 : 0;
    const descriptorMax = entry.flags & descriptorFlag ? 16 : 0;
    const minimum = localHeaderBytes + entry.nameBytes.byteLength + entry.compressed;
    if (next - entry.local < minimum + descriptorMin || next - entry.local > minimum + maxExtraBytes + descriptorMax) {
      throw invalid();
    }
    return { entry, next };
  });
  return records;
}

async function localPayload(source: DeepSeekArchiveSource, entry: Entry, next: number) {
  const bytes = await readExact(source, entry.local, localHeaderBytes + entry.nameBytes.byteLength);
  const view = dataView(bytes);
  if (view.getUint32(0, true) !== localSignature
    || view.getUint16(4, true) !== entry.version
    || view.getUint16(6, true) !== entry.flags
    || view.getUint16(8, true) !== entry.method) throw invalid();

  const fields = [view.getUint32(14, true), view.getUint32(18, true), view.getUint32(22, true)];
  if (fields[1] === 0xffffffff || fields[2] === 0xffffffff) throw unsupported();
  const expected = [entry.checksum, entry.compressed, entry.size];
  const withDescriptor = Boolean(entry.flags & descriptorFlag);
  if (fields.some((value, index) => value !== expected[index] && !(withDescriptor && value === 0))) throw invalid();

  const nameSize = view.getUint16(26, true);
  const extraSize = view.getUint16(28, true);
  const extraStart = entry.local + localHeaderBytes + nameSize;
  const dataStart = extraStart + extraSize;
  const dataEnd = dataStart + entry.compressed;
  if (nameSize !== entry.nameBytes.byteLength || dataEnd > next) throw invalid();
  if (entry.nameBytes.some((byte, index) => bytes[localHeaderBytes + index] !== byte)) throw invalid();
  if (extraSize > maxExtraBytes) throw tooLarge();
  if (extraSize > 0) readExtra(dataView(await readExact(source, extraStart, extraSize)), 0, extraSize);

  const trailing = next - dataEnd;
  if (withDescriptor) {
    if (trailing !== 12 && trailing !== 16) throw invalid();
    const descriptorView = dataView(await readExact(source, dataEnd, trailing));
    const signed = trailing === 16;
    if (signed && descriptorView.getUint32(0, true) !== descriptorSignature) throw invalid();
    const descriptor = signed ? 4 : 0;
    if (expected.some((value, index) => descriptorView.getUint32(descriptor + index * 4, true) !== value)) throw invalid();
  } else if (trailing !== 0) throw invalid();

  return dataStart;
}

const crcTable = new Uint32Array(256);
for (let index = 0; index < crcTable.length; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  crcTable[index] = value;
}

function updateCrc(crc: number, data: Uint8Array) {
  for (let index = 0; index < data.length; index++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ data[index]) & 0xff];
  }
  return crc;
}

function streamPayload(source: DeepSeekArchiveSource, start: number, entry: Entry) {
  let nextRange = 0;
  let position = 0;
  let range = new Uint8Array();
  let sourceFailure: unknown;
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (position === range.byteLength && nextRange === entry.compressed) {
        controller.close();
        return;
      }
      if (position === range.byteLength) {
        try {
          range = await readExact(source, start + nextRange, Math.min(rangeChunkBytes, entry.compressed - nextRange));
        } catch (error) {
          sourceFailure = error;
          throw error;
        }
        position = 0;
        nextRange += range.byteLength;
      }
      const step = entry.method === storedMethod ? rangeChunkBytes : inflateChunkBytes;
      const next = Math.min(range.byteLength, position + step);
      controller.enqueue(range.subarray(position, next));
      position = next;
    },
  }, { highWaterMark: 0 });
  // Small writes bound native inflation work, including entries that claim a
  // shorter size than their compressed data actually produces.
  const payload = entry.method === storedMethod ? input : input.pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = payload.getReader();
  let remaining = new Uint8Array();
  let length = 0;
  let crc = 0xffffffff;
  let released = false;
  function release() {
    if (released) return;
    reader.releaseLock();
    released = true;
  }
  async function cancel(reason: unknown) {
    if (released) return;
    try { await reader.cancel(reason); } finally { release(); }
  }
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      try {
        while (remaining.byteLength === 0) {
          const chunk = await reader.read();
          if (chunk.done) {
            release();
            if (length !== entry.size || ((crc ^ 0xffffffff) >>> 0) !== entry.checksum) throw invalid();
            controller.close();
            return;
          }
          length += chunk.value.byteLength;
          if (length > entry.size) throw invalid();
          crc = updateCrc(crc, chunk.value);
          remaining = chunk.value.buffer instanceof ArrayBuffer
            ? new Uint8Array(chunk.value.buffer, chunk.value.byteOffset, chunk.value.byteLength)
            : new Uint8Array(chunk.value);
        }
        const next = Math.min(remaining.byteLength, rangeChunkBytes);
        controller.enqueue(remaining.subarray(0, next));
        remaining = remaining.subarray(next);
      } catch (error) {
        controller.error(sourceFailure ?? (error instanceof DeepSeekImportError ? error : invalid()));
        await cancel(error).catch(() => undefined);
      }
    },
    cancel,
  }, { highWaterMark: 0 });
}

async function readPayload(stream: ReadableStream<Uint8Array<ArrayBuffer>>, length: number) {
  const output = new Uint8Array(length);
  let position = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return output;
      output.set(chunk.value, position);
      position += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function entryView({ name, kind, size, blocked }: Entry): DeepSeekZipEntry {
  return { name, kind, size, ...(blocked ? { blocked } : {}) };
}

export async function openDeepSeekZip(source: DeepSeekArchiveSource, limits: ZipLimits = deepSeekArchiveLimits) {
  const records = await readDirectory(source, limits);
  const byName = new Map(records.map(record => [record.entry.name.normalize("NFC"), record]));
  return {
    entries: records.map(({ entry }) => entryView(entry)),
    entry(name: string): DeepSeekZipEntry | undefined {
      const entry = byName.get(name.normalize("NFC"))?.entry;
      return entry && entryView(entry);
    },
    async read(name: string) {
      const record = byName.get(name.normalize("NFC"));
      if (!record || record.entry.kind === "account") return undefined;
      const { entry, next } = record;
      if (entry.blocked || entry.size > limits.jsonEntryBytes || entry.compressed > limits.jsonEntryBytes) {
        throw tooLarge();
      }
      const start = await localPayload(source, entry, next);
      return readPayload(streamPayload(source, start, entry), entry.size);
    },
    async streamAttachment(name: string) {
      const record = byName.get(name.normalize("NFC"));
      if (!record || record.entry.kind !== "attachment") return undefined;
      const { entry, next } = record;
      if (entry.blocked) throw tooLarge();
      return streamPayload(source, await localPayload(source, entry, next), entry);
    },
    async validateLocal(start: number, count: number) {
      for (const { entry, next } of records.slice(start, start + count)) await localPayload(source, entry, next);
    },
  };
}

export async function readDeepSeekZip(bytes: Uint8Array): Promise<ReadonlyMap<string, Uint8Array>> {
  const archive = await openDeepSeekZip({
    size: bytes.byteLength,
    async read(offset, length) { return bytes.subarray(offset, offset + length); },
  }, { ...deepSeekArchiveLimits, ...deepSeekZipLimits, imageEntryBytes: deepSeekZipLimits.entryBytes });
  await archive.validateLocal(0, archive.entries.length);
  const selected = new Map<string, Uint8Array>();
  for (const entry of archive.entries) {
    if (!isHistoryJson(entry.kind)) continue;
    const payload = await archive.read(entry.name);
    if (payload === undefined) throw invalid();
    selected.set(entry.name, payload);
  }
  return selected;
}
