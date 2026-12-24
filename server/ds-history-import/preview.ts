import {
  deepSeekSessionPath, parseDeepSeekV3, parseDeepSeekV3Index, parseDeepSeekV3Manifest, parseDeepSeekV3Session,
} from "./deepseek-v3";
import type { DeepSeekV3IndexEntry, DeepSeekV3Session } from "./deepseek-v3";
import { deepSeekArchiveLimits, openDeepSeekZip, readDeepSeekZip } from "./deepseek-zip";
import type { DeepSeekArchiveSource, DeepSeekZipEntry } from "./deepseek-zip";
import { DeepSeekImportError } from "./errors";

export type { DeepSeekArchiveSource } from "./deepseek-zip";

const manifestEntry = "manifest.json";
const indexEntry = "chat_session_index.json";
const sessionPrefix = "chat_sessions/";
const jsonSuffix = ".json";
const maxJsonDepth = 64;
const maxJsonValues = 200_000;
const maxLocalValidationBatch = 8;

const invalid = () => new DeepSeekImportError("INVALID_DEEPSEEK_ARCHIVE");
const tooLarge = () => new DeepSeekImportError("DEEPSEEK_EXPORT_TOO_LARGE");

function checkJsonStructure(root: unknown) {
  const pending = [{ value: root, depth: 1 }];
  let seen = 1;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (depth > maxJsonDepth) throw tooLarge();
    if (value === null || typeof value !== "object") continue;
    const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
    seen += children.length;
    if (seen > maxJsonValues) throw tooLarge();
    for (const child of children) {
      if (child !== null && typeof child === "object") pending.push({ value: child, depth: depth + 1 });
      else if (typeof child === "number" && !Number.isFinite(child)) throw invalid();
    }
  }
}

function decodeJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength > deepSeekArchiveLimits.jsonEntryBytes) throw tooLarge();
  if (bytes.byteLength === 0) throw invalid();
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown;
  } catch {
    throw invalid();
  }
  checkJsonStructure(value);
  return value;
}

export interface DeepSeekHistoryArchive {
  version: 3;
  index: DeepSeekV3IndexEntry[];
  entryCount: number;
  /** Validate local headers and descriptors in a bounded batch, without extracting any payload. */
  validateEntries(start: number, count: number): Promise<void>;
  readSession(sessionId: string): Promise<DeepSeekV3Session>;
  attachment(sessionId: string, path: string, fileId?: string): {
    size: number;
    blocked?: DeepSeekZipEntry["blocked"];
    /** Bounded helper for small originals. Use the stream for larger entries. */
    read(): Promise<Uint8Array>;
    /** Read through EOF to verify the original length and CRC before publishing. */
    openStream(): Promise<ReadableStream<Uint8Array<ArrayBuffer>>>;
  } | null;
}

/** Open the bounded directory and checked index from an immutable staged ZIP. */
export async function openDeepSeekHistoryZip(source: DeepSeekArchiveSource): Promise<DeepSeekHistoryArchive> {
  const archive = await openDeepSeekZip(source);
  const manifest = await archive.read(manifestEntry);
  if (!manifest) throw invalid();
  const version = parseDeepSeekV3Manifest(decodeJson(manifest));
  const indexBytes = await archive.read(indexEntry);
  if (!indexBytes) throw invalid();
  const index = parseDeepSeekV3Index(decodeJson(indexBytes));
  const byId = new Map(index.map(entry => [entry.id.normalize("NFC"), entry]));
  const sessions = archive.entries.filter(entry => entry.kind === "session");
  if (sessions.length !== index.length || index.some(entry => !archive.entry(deepSeekSessionPath(entry.id)))) throw invalid();
  return {
    version,
    index,
    entryCount: archive.entries.length,
    async validateEntries(start, count) {
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count < 1
        || count > maxLocalValidationBatch || start + count > archive.entries.length) throw invalid();
      await archive.validateLocal(start, count);
    },
    async readSession(sessionId) {
      const entry = byId.get(sessionId.normalize("NFC"));
      if (!entry) throw invalid();
      const sessionBytes = await archive.read(deepSeekSessionPath(entry.id));
      if (!sessionBytes) throw invalid();
      return parseDeepSeekV3Session(decodeJson(sessionBytes), entry);
    },
    attachment(sessionId, path, fileId) {
      const owner = byId.get(sessionId.normalize("NFC"));
      if (!owner) return null;
      const name = path.normalize("NFC");
      const directory = `chat_sessions/${owner.id.normalize("NFC")}_files/`;
      if (!name.startsWith(directory)) return null;
      const file = name.slice(directory.length);
      if (fileId !== undefined) {
        const id = fileId.normalize("NFC");
        if (!id || (!file.startsWith(id + "_") && !file.startsWith(id + "-"))) return null;
      }
      const entry = archive.entry(name);
      if (entry?.kind !== "attachment") return null;
      return {
        size: entry.size,
        ...(entry.blocked ? { blocked: entry.blocked } : {}),
        async read() {
          const bytes = await archive.read(name);
          if (!bytes) throw invalid();
          return bytes;
        },
        async openStream() {
          const stream = await archive.streamAttachment(name);
          if (!stream) throw invalid();
          return stream;
        },
      };
    },
  };
}

export async function previewDeepSeekHistoryZip(bytes: Uint8Array) {
  const entries = await readDeepSeekZip(bytes);
  const manifest = entries.get(manifestEntry);
  const index = entries.get(indexEntry);
  if (!manifest || !index) throw invalid();

  const sessions = new Map<string, unknown>();
  for (const [name, payload] of entries) {
    if (name === manifestEntry || name === indexEntry) continue;
    if (!name.startsWith(sessionPrefix) || !name.endsWith(jsonSuffix)) {
      throw invalid();
    }
    const id = name.slice(sessionPrefix.length, -jsonSuffix.length);
    if (!id || id.includes("/")) throw invalid();
    sessions.set(id, decodeJson(payload));
  }
  return parseDeepSeekV3(decodeJson(manifest), decodeJson(index), sessions);
}

export function previewDeepSeekHistorySessionJson(bytes: Uint8Array) {
  const document = decodeJson(bytes);
  if (!document || typeof document !== "object" || !Object.hasOwn(document, "messages")
    || !Object.hasOwn(document, "current_message_id")) {
    throw new DeepSeekImportError("UNSUPPORTED_DEEPSEEK_EXPORT");
  }
  return parseDeepSeekV3Session(document);
}
