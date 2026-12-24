import { chatEbookFormats, chatSourceTextFormats, type ChatFileFormat, type ChatFilePurpose } from "../contracts/ds-files";
import { GenerationError } from "../ds-chat/providers";
import { deepSeekParsedTextMaxBytes } from "./adapter-policy";
import { providerFileIdPattern } from "./provider-id";
import type { ChatFileSource } from "./source";
import { fixedChatFileBody } from "./upload-body";

const filesEndpoint = "https://api.deepseek.com/files";
// Workers supports manual redirects. Reject 3xx as unsuccessful responses so
// an origin cannot redirect a request that carries the provider credential.
const redirect = "manual";
export const providerFileLifetime = 3600;
// Supplier documents up to 10 minutes to accept non-documents, and 120+120
// seconds for documents. Add a bounded buffer when dispatch has no receipt.
export const providerFileUncertainLifetime = providerFileLifetime + 900;
export const uploadTimeout = 245_000;
// Text and spreadsheets can have a different stored representation, bounded by
// DeepSeek's 8 MiB text limit. DS still records the bytes it actually submitted.
const normalizedUserDataFormats = new Set<ChatFileFormat>(["txt", "md", "csv", "xls", "xlsx",
  ...chatSourceTextFormats, ...chatEbookFormats]);

interface NativeFile {
  id: string;
  expiresAt: number | null;
}

interface FileDispatch {
  id: string;
  format: ChatFileFormat;
  purpose: ChatFilePurpose;
  bytes: number;
  dispatchedAt: number;
}

const nameOf = (file: Pick<FileDispatch, "id" | "format">) => "ds-" + file.id + "." + file.format;

export async function boundedBuffer(body: ReadableStream<Uint8Array> | null, max: number) {
  if (!body) throw new GenerationError("INVALID_REQUEST", 400);
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new GenerationError("FILE_LIMIT", 413);
      parts.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes.buffer;
}

async function receipt(response: Response, max = 16_384): Promise<Record<string, unknown> | null> {
  try {
    const data: unknown = JSON.parse(new TextDecoder().decode(await boundedBuffer(response.body, max)));
    return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function matchesReceiptBytes(bytes: unknown, file: FileDispatch) {
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1) return false;
  return bytes === file.bytes || (file.purpose === "user_data" && normalizedUserDataFormats.has(file.format)
    && bytes <= deepSeekParsedTextMaxBytes);
}

function viewProviderFile(data: unknown, file: FileDispatch): NativeFile | null {
  if (!data || typeof data !== "object") return null;
  const { id, object, bytes, filename, created_at: created, expires_at: expires, purpose } = data as Record<string, unknown>;
  if (typeof id !== "string" || !providerFileIdPattern.test(id) || object !== "file" || filename !== nameOf(file)
    || purpose !== file.purpose || !matchesReceiptBytes(bytes, file) || typeof created !== "number" || !Number.isSafeInteger(created)
    || created < file.dispatchedAt - 60 || created > file.dispatchedAt + 900) return null;
  const expiresAt = typeof expires === "number" && expires === created + providerFileLifetime
    && expires > Math.floor(Date.now() / 1000) ? expires : null;
  return { id, expiresAt };
}

export type UploadOutcome = { state: "ready" | "delete_pending"; file: NativeFile } | { state: "failed" | "unknown" };

export async function uploadDeepSeekFile(apiKey: string, file: FileDispatch, data: ArrayBuffer | ChatFileSource, mime: string,
  signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<UploadOutcome> {
  const uploadSignal = AbortSignal.any([signal, AbortSignal.timeout(uploadTimeout)]);
  const fields = {
    purpose: file.purpose,
    "expires_after[anchor]": "created_at",
    "expires_after[seconds]": String(providerFileLifetime),
  };
  const headers: Record<string, string> = { Authorization: "Bearer " + apiKey };
  let transfer: ReturnType<typeof fixedChatFileBody> | undefined;
  try {
    let body: FormData | ReadableStream;
    if (data instanceof ArrayBuffer) {
      body = new FormData();
      for (const [key, value] of Object.entries(fields)) body.set(key, value);
      body.set("file", new Blob([data], { type: mime }), nameOf(file));
    } else {
      const name = nameOf(file);
      if (data.bytes !== file.bytes || !/^[a-zA-Z0-9.-]+$/u.test(name) || !/^[a-z0-9./+_-]+$/iu.test(mime)) {
        return { state: "failed" };
      }
      const boundary = "ds-file-" + crypto.randomUUID();
      const prefix = Object.entries(fields).map(([key, value]) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`).join("")
        + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`;
      transfer = fixedChatFileBody(data, uploadSignal, prefix, `\r\n--${boundary}--\r\n`);
      headers["Content-Type"] = "multipart/form-data; boundary=" + boundary;
      body = transfer.body;
    }
    const response = await fetcher(filesEndpoint, { method: "POST", headers, body, signal: uploadSignal, redirect });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { state: [400, 401, 403, 413, 415, 422].includes(response.status) ? "failed" : "unknown" };
    }
    const saved = viewProviderFile(await receipt(response), file);
    if (transfer && !await transfer.completed) return { state: "unknown" };
    return saved ? { state: saved.expiresAt === null ? "delete_pending" : "ready", file: saved } : { state: "unknown" };
  } catch {
    return { state: "unknown" };
  } finally {
    transfer?.cancel();
  }
}

export async function findDeepSeekFile(apiKey: string, file: FileDispatch) {
  try {
    const query = new URLSearchParams({ purpose: file.purpose, order: "desc", limit: "50" });
    const response = await fetch(filesEndpoint + "?" + query, { headers: { Authorization: "Bearer " + apiKey },
      signal: AbortSignal.timeout(10_000), redirect });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const data = await receipt(response, 65_536);
    if (!Array.isArray(data?.data) || data.data.length > 50) return null;
    const candidates = data.data.flatMap(row => viewProviderFile(row, file) ?? []);
    return candidates.length === 1 ? candidates[0] : null;
  } catch {
    return null;
  }
}

export async function deleteDeepSeekFile(apiKey: string, providerId: string, fetcher: typeof fetch = fetch) {
  if (!providerFileIdPattern.test(providerId)) return false;
  try {
    const response = await fetcher(filesEndpoint + "/" + encodeURIComponent(providerId), {
      method: "DELETE", headers: { Authorization: "Bearer " + apiKey }, signal: AbortSignal.timeout(10_000), redirect,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const data = await receipt(response);
    return data?.id === providerId && data.deleted === true && data.object === "file";
  } catch {
    return false;
  }
}
