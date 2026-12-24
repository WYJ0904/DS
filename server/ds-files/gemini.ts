import { unixTime } from "../auth/tokens";
import { readJsonObject } from "../http";
import type { ChatFileSource } from "./source";
import { fixedChatFileBody } from "./upload-body";

const origin = "https://generativelanguage.googleapis.com";
const uploadPath = "/upload/v1beta/files";
const filesPath = "/v1beta/";
const v1Path = "/v1/";
const geminiFileLifetime = 48 * 60 * 60;
export const geminiFileUncertainLifetime = geminiFileLifetime + 900;
export const geminiFileIdPattern = /^files\/ds-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const geminiFileId = (id: string) => "files/ds-" + id;
export const geminiFileUri = (id: string) => origin + filesPath + id;

interface Dispatch {
  id: string;
  dispatchedAt: number;
  bytes: number;
  mime: string;
  contentHash: string;
}

export type GeminiFileReceipt = {
  state: "processing" | "ready" | "delete_pending";
  file: { id: string; expiresAt: number | null };
};

type UploadResult = GeminiFileReceipt | { state: "failed" | "unknown" };

function resource(response: Awaited<ReturnType<typeof readJsonObject>> | null, file: Dispatch): GeminiFileReceipt | null {
  if (!response) return null;
  const { name, uri, sizeBytes, mimeType, createTime, expirationTime, state, sha256Hash } = response;
  const expectedId = geminiFileId(file.id);
  if (name !== expectedId || (uri !== geminiFileUri(expectedId) && uri !== origin + v1Path + expectedId)
    || sizeBytes !== String(file.bytes) || mimeType !== file.mime || typeof createTime !== "string") return null;
  if (sha256Hash !== undefined && (typeof sha256Hash !== "string"
    || sha256Hash.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") !== file.contentHash)) return null;
  const createdAt = Math.floor(Date.parse(createTime) / 1000);
  if (!Number.isSafeInteger(createdAt) || createdAt < file.dispatchedAt - 60 || createdAt > file.dispatchedAt + 900) return null;
  const parsedExpiry = typeof expirationTime === "string" ? Math.floor(Date.parse(expirationTime) / 1000) : NaN;
  const expiresAt = Number.isSafeInteger(parsedExpiry) && parsedExpiry > unixTime()
    && parsedExpiry <= createdAt + geminiFileUncertainLifetime ? parsedExpiry : null;
  const status = state === "ACTIVE" ? "ready" : state === "PROCESSING" ? "processing" : state === "FAILED" ? "delete_pending" : null;
  if (!status) return null;
  return { state: expiresAt === null ? "delete_pending" : status, file: { id: expectedId, expiresAt } };
}

function uploadUrl(value: string | null) {
  if (!value || value.length > 3000) return null;
  try {
    const url = new URL(value);
    const uploadId = url.searchParams.get("upload_id");
    return url.origin === origin && url.pathname === uploadPath && !url.username && !url.password && !url.hash
      && !!uploadId && /^[A-Za-z0-9_-]{1,2000}$/.test(uploadId) && url.searchParams.getAll("upload_id").length === 1
      && [...url.searchParams.keys()].every(key => key === "upload_id" || key === "upload_protocol")
      ? url : null;
  } catch {
    return null;
  }
}

export async function uploadGeminiFile(apiKey: string, file: Dispatch, content: ArrayBuffer | ChatFileSource,
  signal: AbortSignal): Promise<UploadResult> {
  const bytes = content instanceof ArrayBuffer ? content.byteLength : content.bytes;
  if (bytes !== file.bytes) return { state: "failed" };
  const storageSignal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  const name = geminiFileId(file.id);
  let transfer: ReturnType<typeof fixedChatFileBody> | undefined;
  try {
    const start = await fetch(origin + uploadPath, {
      method: "POST", redirect: "manual", signal: storageSignal,
      headers: { "X-Goog-Api-Key": apiKey, "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(bytes), "X-Goog-Upload-Header-Content-Type": file.mime,
        "Content-Type": "application/json" },
      body: JSON.stringify({ file: { name, displayName: name.slice(6) } }),
    });
    const endpoint = uploadUrl(start.headers.get("X-Goog-Upload-URL"));
    await start.body?.cancel().catch(() => undefined);
    if (!start.ok || !endpoint) {
      return { state: [400, 401, 403, 413, 415, 422].includes(start.status) ? "failed" : "unknown" };
    }
    if (!(content instanceof ArrayBuffer)) transfer = fixedChatFileBody(content, storageSignal);
    const result = await fetch(endpoint, {
      method: "POST", redirect: "manual", signal: storageSignal,
      headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize", "Content-Type": file.mime },
      body: content instanceof ArrayBuffer ? content : transfer!.body,
    });
    if (!result.ok) {
      await result.body?.cancel().catch(() => undefined);
      return { state: "unknown" };
    }
    const saved = await readJsonObject(result, 16_384).catch(() => null);
    if (transfer && !await transfer.completed) return { state: "unknown" };
    const record = saved?.file;
    return resource(record && typeof record === "object" && !Array.isArray(record) ? record as Record<string, unknown> : null,
      file) ?? { state: "unknown" };
  } catch {
    return { state: "unknown" };
  } finally {
    transfer?.cancel();
  }
}

export async function readGeminiFile(apiKey: string, file: Dispatch) {
  try {
    const response = await fetch(geminiFileUri(geminiFileId(file.id)), {
      redirect: "manual", headers: { "X-Goog-Api-Key": apiKey }, signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return resource(await readJsonObject(response, 16_384).catch(() => null), file);
  } catch {
    return null;
  }
}

export async function deleteGeminiFile(apiKey: string, providerId: string): Promise<"deleted" | "absent" | "pending"> {
  if (!geminiFileIdPattern.test(providerId)) return "pending";
  try {
    const response = await fetch(geminiFileUri(providerId), {
      method: "DELETE", redirect: "manual", headers: { "X-Goog-Api-Key": apiKey }, signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 204) return "deleted";
    if (response.status === 200 || response.status === 404) {
      const data = await readJsonObject(response, 4096).catch(() => null);
      if (response.status === 200 && data && !Object.keys(data).length) return "deleted";
      const error = data?.error;
      if (response.status === 404 && error && typeof error === "object" && "status" in error && error.status === "NOT_FOUND") {
        return "absent";
      }
      return "pending";
    }
    await response.body?.cancel().catch(() => undefined);
  } catch { /* Keep cleanup pending until Google confirms removal or absence. */ }
  return "pending";
}
