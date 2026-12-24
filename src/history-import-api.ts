import { credentialHeaders, HistoryError, historyFetch } from "./chat-history-api";

export type ImportPhase = "uploading" | "scanning" | "ready" | "importing" | "complete" | "cancelled" | "failed";

export interface ImportJob {
  id: string;
  name: string;
  size: number;
  format: "zip" | "json";
  chunkBytes: number;
  uploadedBytes: number;
  nextChunk: number;
  phase: ImportPhase;
  version: number | null;
  sessionCount: number;
  scannedCount: number;
  messageCount: number;
  branchingCount: number;
  completeCount: number;
  degradedCount: number;
  missingAttachments: number;
  recoverableAttachments?: number;
  recoveredAttachments?: number;
  unrecoveredAttachments?: number;
  preparingAttachments?: boolean;
  duplicates: number;
  failedCount: number;
  selectedCount: number;
  importedCount: number;
  skippedCount: number;
  importFailedCount: number;
  importedDegradedCount: number;
  startAt: number | string | null;
  endAt: number | string | null;
  error: string | null;
  expiresAt: number | string;
  expired: boolean;
}

export interface ImportItem {
  sessionId: string;
  title: string | null;
  messageCount: number;
  branchCount: number;
  missingAttachments: number;
  recoverableAttachments?: number;
  recoveredAttachments?: number;
  unrecoveredAttachments?: number;
  warnings: string[];
  status: "ready" | "duplicate" | "invalid" | "pending" | "imported" | "skipped" | "failed";
  conversationId: string | null;
  error: string | null;
}

export interface ImportList {
  jobs: ImportJob[];
  maxBytes: number;
  maxJsonBytes?: number;
  chunkBytes: number;
  attachments?: ImportAttachmentCapacity;
}

export interface ImportAttachmentCapacity {
  enabled: boolean;
  maxOriginalBytes: number;
  maxPerSession: number | null;
  accountLimitBytes: number;
  usedBytes: number;
  remainingBytes: number;
}

export interface ImportItems {
  items: ImportItem[];
  nextOffset: number | null;
}

export const importApi = "/api/history/imports";

export function formatImportBytes(bytes: number) {
  const unit = bytes >= 1024 ** 3 ? "GiB" : bytes >= 1024 ** 2 ? "MiB" : bytes >= 1024 ? "KiB" : "B";
  const power = { B: 0, KiB: 1, MiB: 2, GiB: 3 }[unit];
  return `${(bytes / 1024 ** power).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} ${unit}`;
}

export function importJobPath(id: string) {
  return importApi + "/" + encodeURIComponent(id);
}

export async function importJson<T>(context: string, path: string, signal: AbortSignal, method = "GET", data?: object, timeoutMs?: number) {
  const response = await historyFetch(context, path, { method, signal, body: data ? JSON.stringify(data) : undefined }, timeoutMs);
  return await response.json() as T;
}

export async function importChunk(context: string, id: string, index: number, body: Blob, signal: AbortSignal) {
  const response = await fetch(importJobPath(id) + "/chunks/" + index, {
    method: "PUT", body, cache: "no-store", redirect: "error",
    headers: { ...credentialHeaders(context), "Content-Type": "application/octet-stream" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new HistoryError(payload.error ?? "IMPORT_UNAVAILABLE", response.status);
  }
  return (await response.json() as { job: ImportJob }).job;
}
