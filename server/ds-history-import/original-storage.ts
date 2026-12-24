import { apiHeaders } from "../http";
import { type HistoricalImageFormat, type HistoricalImageMime, validHistoricalImage } from "./image-validation";
import { importError, type ImportEnvironment } from "./job-store";

import { maxOriginalBytes } from "./attachment-ledger";
const frameBytes = 1024 * 1024;
const nonceBytes = 12;
const frameOverhead = nonceBytes + 16;
const encoding = "history-original-aesgcm-v1";
const encoder = new TextEncoder();

type ByteStream = ReadableStream<Uint8Array<ArrayBuffer>>;
type StoredObject = { objectKey: string; bytes: number };
type ReadyObject = StoredObject & { name: string; mime: HistoricalImageMime; sha256: string };

export function privateOriginalReader(env: ImportEnvironment) {
  const bucket = env.DS_HISTORY_IMPORT_ORIGINAL_BUCKET;
  const key = env.DS_HISTORY_IMPORT_ORIGINAL_KEY;
  return bucket && key && /^[A-Za-z0-9_-]{43}$/u.test(key) ? { bucket, key } : null;
}

export function originalStorage(env: ImportEnvironment) {
  const backend = privateOriginalReader(env);
  const configured = env.DS_HISTORY_IMPORT_ORIGINAL_DEPLOY_LIMIT_BYTES;
  if (!backend || !configured || !/^[1-9]\d{0,15}$/u.test(configured)) return null;
  const limit = Number(configured);
  return Number.isSafeInteger(limit) && limit >= maxOriginalBytes ? { ...backend, limit } : null;
}

type Storage = NonNullable<ReturnType<typeof privateOriginalReader>>;
export class OriginalImageError extends Error {
  constructor() {
    super("Invalid historical image");
  }
}

async function objectKey(secret: string, name: string) {
  const material = await crypto.subtle.importKey("raw", Uint8Array.fromBase64(secret, { alphabet: "base64url" }), "HKDF", false,
    ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: encoder.encode(name),
    info: encoder.encode("ds-history-original/v1") }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

const encryptedLength = (size: number) => size + Math.ceil(size / frameBytes) * frameOverhead;
const frameParameters = (nonce: Uint8Array<ArrayBuffer>, index: number) =>
  ({ name: "AES-GCM", iv: nonce, additionalData: encoder.encode(String(index)) });

function fixedReader(source: ByteStream) {
  const reader = source.getReader();
  let pending: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  let done = false;
  async function advance() {
    const result = await reader.read();
    done = result.done;
    pending = result.value ?? new Uint8Array(0);
  }
  return {
    async read(length: number) {
      const result = new Uint8Array(length);
      let offset = 0;
      while (offset < length) {
        if (!pending.length && !done) await advance();
        if (done) throw new Error("Unexpected end of original stream");
        const bytes = pending.subarray(0, length - offset);
        result.set(bytes, offset);
        pending = pending.subarray(bytes.length);
        offset += bytes.length;
      }
      return result;
    },
    async end() {
      while (!done && !pending.length) await advance();
      if (!done || pending.length) throw new Error("Excess original stream bytes");
    },
    cancel() {
      return reader.cancel();
    },
  };
}

export async function saveHistoricalOriginal(storage: Storage, object: StoredObject, format: HistoricalImageFormat, source: ByteStream,
  renewLease?: () => Promise<void>) {
  const key = await objectKey(storage.key, object.objectKey);
  const length = encryptedLength(object.bytes);
  const transfer = new FixedLengthStream(length);
  const writer = transfer.writable.getWriter();
  const input = fixedReader(source);
  const digester = new crypto.DigestStream("SHA-256");
  const digestWriter = digester.getWriter();
  // A failing PUT must never leave the source producer waiting for downstream demand.
  const digest = digester.digest.catch(() => null);
  const stored = storage.bucket.put(object.objectKey, transfer.readable, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { encoding },
  });
  const feed = (async () => {
    let head: Uint8Array<ArrayBuffer> = new Uint8Array(0);
    const tail = new Uint8Array(12);
    for (let offset = 0, index = 0; offset < object.bytes; offset += frameBytes, index++) {
      if (renewLease && index > 0 && index % 16 === 0) await renewLease();
      const plain = await input.read(Math.min(frameBytes, object.bytes - offset));
      if (index === 0) head = plain;
      const tailSlice = plain.subarray(-tail.length);
      tail.copyWithin(0, tailSlice.length);
      tail.set(tailSlice, tail.length - tailSlice.length);
      await digestWriter.write(plain);
      const nonce = crypto.getRandomValues(new Uint8Array(nonceBytes));
      const encrypted = await crypto.subtle.encrypt(frameParameters(nonce, index), key, plain);
      const frame = new Uint8Array(nonce.length + encrypted.byteLength);
      frame.set(nonce);
      frame.set(new Uint8Array(encrypted), nonce.length);
      if (offset + plain.byteLength === object.bytes) {
        // The R2 PUT may commit as soon as it has received its fixed length.
        // Keep the final encrypted frame until the ZIP and image checks pass.
        await input.end();
        if (!validHistoricalImage(format, object.bytes, head, tail)) throw new OriginalImageError();
      }
      await writer.write(frame);
    }
    await digestWriter.close();
    await writer.close();
    return digest;
  })();
  try {
    const [receipt, sha256] = await Promise.all([stored, feed]);
    if (!receipt || receipt.size !== length || !sha256) throw new Error("Incomplete original write");
    return new Uint8Array(sha256).toHex();
  } catch (error) {
    await Promise.allSettled([writer.abort(error), digestWriter.abort(error), input.cancel(), stored, feed]);
    throw error;
  }
}

export function originalHeaders(contentType: string, name: string, bytes?: number, sha256?: string) {
  return {
    ...apiHeaders,
    "Content-Type": contentType,
    "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name)
      .replace(/['()*]/gu, char => "%" + char.charCodeAt(0).toString(16).toUpperCase()),
    "Content-Security-Policy": "default-src 'none'; sandbox",
    ...(bytes === undefined ? {} : { "Content-Length": String(bytes) }),
    ...(sha256 ? { "X-Content-SHA256": sha256 } : {}),
  };
}

export async function readHistoricalOriginal(storage: Storage, row: ReadyObject) {
  const object = await storage.bucket.get(row.objectKey);
  if (!object || object.size !== encryptedLength(row.bytes) || object.customMetadata?.encoding !== encoding) {
    return importError("IMPORT_STORAGE_UNAVAILABLE", 503);
  }
  const key = await objectKey(storage.key, row.objectKey);
  const input = fixedReader(object.body);
  let remaining = row.bytes;
  let index = 0;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (!remaining) {
        await input.end();
        controller.close();
        return;
      }
      const length = Math.min(frameBytes, remaining);
      try {
        const frame = await input.read(length + frameOverhead);
        const plain = await crypto.subtle.decrypt(frameParameters(frame.subarray(0, nonceBytes), index), key, frame.subarray(nonceBytes));
        remaining -= length;
        index++;
        controller.enqueue(new Uint8Array(plain));
      } catch (error) {
        await input.cancel().catch(() => undefined);
        throw error;
      }
    },
    cancel() { return input.cancel(); },
  });
  const output = new FixedLengthStream(row.bytes);
  void stream.pipeTo(output.writable).catch(() => undefined);
  return new Response(output.readable, { headers: originalHeaders(row.mime, row.name, row.bytes, row.sha256) });
}
