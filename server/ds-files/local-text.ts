import { getDocument } from "unpdf/pdfjs";
import { proFileLimits, type ProFileFormat } from "../contracts/ds-files";
import { GenerationError } from "../ds-chat/providers";
import type { ResolvedModel } from "../ds-models/store";
import { extractOfficeText } from "./office-text";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
export const localFileLifetime = 60 * 60;
export const localFileId = (id: string) => "ds-local-" + id;

interface Scope {
  userId: string;
  conversationId: string;
  fileId: string;
}

async function localFileKey(model: ResolvedModel) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode("ds-local-file-text-v1\0" + model.apiKey));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function associatedData(model: ResolvedModel, { userId, conversationId, fileId }: Scope) {
  return encoder.encode(JSON.stringify([userId, conversationId, fileId, model.id, model.externalId, model.credentialRevision]));
}

async function extractPdfText(content: ArrayBuffer, signal: AbortSignal) {
  signal.throwIfAborted();
  const task = getDocument({
    data: new Uint8Array(content), disableAutoFetch: true, disableStream: true, maxImageSize: 4 * 1024 * 1024,
    useSystemFonts: false, useWorkerFetch: false, stopAtErrors: true, verbosity: 0,
  });
  const stop = () => { void task.destroy().catch(() => undefined); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const document = await task.promise;
    if (document.numPages > 60) throw new GenerationError("FILE_PARSE_LIMIT", 413);
    const lines: string[] = [];
    let bytes = 0;
    let readable = false;
    for (let index = 1; index <= document.numPages; index++) {
      signal.throwIfAborted();
      const page = await document.getPage(index);
      try {
        const { items } = await page.getTextContent();
        const heading = "第 " + index + " 页\n";
        lines.push(heading);
        bytes += encoder.encode(heading).byteLength;
        let hasPageText = false;
        for (const item of items) {
          if (!("str" in item)) continue;
          const entry = item.str + (item.hasEOL ? "\n" : " ");
          bytes += encoder.encode(entry).byteLength;
          if (bytes > proFileLimits.extractedBytes) throw new GenerationError("FILE_PARSE_LIMIT", 413);
          lines.push(entry);
          hasPageText ||= Boolean(item.str.trim());
        }
        if (!hasPageText) lines.push("[无可提取文本]");
        lines.push("\n");
        readable ||= hasPageText;
      } finally {
        page.cleanup();
      }
    }
    return readable ? lines.join("") : "";
  } finally {
    signal.removeEventListener("abort", stop);
    await task.destroy().catch(() => undefined);
  }
}

export async function extractFileText(format: ProFileFormat, content: ArrayBuffer, signal: AbortSignal) {
  const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  try {
    const text = format === "pdf" ? await extractPdfText(content, boundedSignal)
      : format === "docx" || format === "xlsx" || format === "pptx" ? await extractOfficeText(format, content, boundedSignal)
        : decoder.decode(content);
    boundedSignal.throwIfAborted();
    const plain = Array.from(text.replace(/\r\n?/g, "\n")).filter(character => {
      const code = character.charCodeAt(0);
      return code === 9 || code === 10 || code === 12 || code >= 32 && code !== 127;
    }).join("");
    if (!plain.trim()) throw new GenerationError("FILE_TEXT_UNAVAILABLE", 422);
    const buffer = encoder.encode(plain);
    if (buffer.byteLength > proFileLimits.extractedBytes) throw new GenerationError("FILE_PARSE_LIMIT", 413);
    return buffer;
  } catch (error) {
    if (signal.aborted) throw new GenerationError("FILE_UNAVAILABLE", 409);
    if (boundedSignal.aborted) throw new GenerationError("FILE_PARSE_LIMIT", 413);
    if (error instanceof GenerationError) throw error;
    throw new GenerationError("FILE_FORMAT_UNSUPPORTED", 415);
  }
}

export async function parseAndProtectText(model: ResolvedModel, scope: Scope, format: ProFileFormat, content: ArrayBuffer,
  signal: AbortSignal) {
  const buffer = await extractFileText(format, content, signal);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: associatedData(model, scope) }, await localFileKey(model), buffer,
  );
  return { nonce, ciphertext };
}

export async function readProtectedText(model: ResolvedModel, scope: Scope, nonce: ArrayBuffer, ciphertext: ArrayBuffer,
  revision: number) {
  const buffer = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce, additionalData: associatedData(model, scope) }, await localFileKey(model), ciphertext,
  );
  if (buffer.byteLength > (revision === 1 ? 8192 : proFileLimits.extractedBytes)) throw new Error("Invalid file text");
  return decoder.decode(buffer);
}
