import { libraryChunkBytes, libraryPath, type LibraryFile, type LibraryPage, type LibraryUpload } from "../server/contracts/ds-library";
import { credentialHeaders, HistoryError, historyFetch } from "./chat-history-api";
import { uploadWalletHeaders } from "./operation-quote";

export async function loadLibrary(context: string, query: string, before: string | null, signal?: AbortSignal): Promise<LibraryPage> {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (before) params.set("before", before);
  const response = await historyFetch(context, libraryPath + (params.size ? "?" + params : ""), { signal });
  return response.json() as Promise<LibraryPage>;
}

export async function uploadLibraryFile(context: string, file: File, id: string, signal: AbortSignal, progress?: (fraction: number) => void, fromChat = false) {
  const response = await historyFetch(context, libraryPath, {
    method: "POST", body: JSON.stringify({ id, name: file.name, bytes: file.size, ...(fromChat ? { fromChat } : {}) }), signal,
  });
  const { upload } = await response.json() as { upload: LibraryUpload };
  const path = libraryPath + "/" + id;
  const parts = new Set(upload.parts);
  for (let offset = 0; offset < file.size; offset += libraryChunkBytes) {
    const index = offset / libraryChunkBytes;
    const end = Math.min(offset + libraryChunkBytes, file.size);
    if (!parts.has(index) && !upload.ready) {
      const chunk = file.slice(offset, end);
      const put = await fetch(path + "/chunks/" + index, {
        method: "PUT", cache: "no-store", redirect: "error", body: chunk, signal,
        headers: { ...credentialHeaders(context), "Content-Type": "application/octet-stream" },
      });
      if (!put.ok) {
        const problem = await put.json().catch(() => ({})) as { error?: string };
        throw new HistoryError(problem.error ?? "FILE_UPLOAD_UNKNOWN", put.status);
      }
    }
    progress?.(end / file.size);
  }
  const finished = await historyFetch(context, path + "/commit", { method: "POST", signal });
  return (await finished.json() as { file: LibraryFile }).file;
}

export async function attachLibraryFile(context: string, fileId: string, conversationId: string, modelId: string, attachmentId: string,
  signal: AbortSignal, quoteId?: string) {
  const response = await fetch(libraryPath + "/" + fileId + "/attach", {
    method: "POST", body: JSON.stringify({ conversationId, modelId, attachmentId }), signal, cache: "no-store", redirect: "error",
    headers: { ...credentialHeaders(context), "Content-Type": "application/json", ...uploadWalletHeaders(quoteId) },
  });
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({})) as { error?: string };
    throw new HistoryError(error ?? "FILE_UPLOAD_UNKNOWN", response.status);
  }
  return (await response.json() as { file: import("../server/contracts/ds-files").ChatFile }).file;
}

export async function openLibraryDownload(context: string, fileId: string, signal: AbortSignal) {
  const response = await fetch(libraryPath + "/" + fileId + "/download", {
    headers: credentialHeaders(context), signal, cache: "no-store", redirect: "error",
  });
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({})) as { error?: string };
    throw new HistoryError(error ?? "FILE_UNAVAILABLE", response.status);
  }
  return response;
}

export async function downloadLibraryFile(context: string, fileId: string, signal: AbortSignal) {
  return (await openLibraryDownload(context, fileId, signal)).blob();
}

export function deleteLibraryFile(context: string, fileId: string, signal?: AbortSignal) {
  return historyFetch(context, libraryPath + "/" + fileId, { method: "DELETE", signal });
}


export function setLibraryPreferences(context: string, saveChatFiles: boolean, signal: AbortSignal) {
  return historyFetch(context, libraryPath + "/settings", { method: "POST", body: JSON.stringify({ saveChatFiles }), signal });
}

let chatSelection: { context: string; files: readonly LibraryFile[] } | undefined;

export function queueLibrarySelection(context: string, files: readonly LibraryFile[]) {
  chatSelection = { context, files };
}

export function takeLibrarySelection(context: string): LibraryFile[] {
  const selection = chatSelection;
  chatSelection = undefined;
  return selection?.context === context ? [...selection.files] : [];
}
