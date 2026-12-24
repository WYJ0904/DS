export const memoryCategories = [
  "preference", "background", "routine", "relationship", "health", "finance", "politics", "sexuality", "other",
] as const;

import { chatRequestBodyBytes, chatStorageTextBytes } from "./task11-chat";

export const memoryContentByteLimit = chatStorageTextBytes;
export const memoryRequestBodyBytes = chatRequestBodyBytes;
export const memoryPageSize = 16;

export function memoryPageOffset(value: string | null) {
  const offset = Number(value ?? "0");
  return /^(?:0|[1-9][0-9]*)$/u.test(value ?? "0") && Number.isSafeInteger(offset) ? offset : undefined;
}
export const memoryContextEntryLimit = 8;
export const memoryContextByteLimit = 1024;

export type MemoryCategory = typeof memoryCategories[number];
export type MemoryVisibility = "private" | "shared";
export type MemorySourceType = "manual" | "explicit" | "proposed" | "automatic";
export type MemoryConfidence = "user_stated" | "unverified";
export type MemoryContextUse = "none" | "source_role" | "shared";

export interface ProfileMemory {
  id: string;
  content: string;
  category: MemoryCategory;
  sourceType: MemorySourceType;
  sourceConversationId: string | null;
  sourceMessageId: string | null;
  roleRef: string | null;
  confidence: MemoryConfidence;
  userConfirmed: boolean;
  authorized: boolean;
  sensitive: boolean;
  visibility: MemoryVisibility;
  revision: number;
  createdAt: string;
  updatedAt: string;
  contextUse: MemoryContextUse;
}

export interface ProfileMemorySettings {
  enabled: boolean;
  revision: number;
}

export interface ProfileMemoryList {
  settings: ProfileMemorySettings;
  memories: ProfileMemory[];
  nextOffset?: number;
}

export interface ProfileMemoryClearConfirmation {
  confirmationToken: string;
  expiresAt: string;
  count: number;
}

export function isMemoryCategory(value: unknown): value is MemoryCategory {
  return memoryCategories.some(category => category === value);
}

export function normalizeMemoryContent(value: string) {
  return value.normalize("NFKC").replace(/\s+/gu, " ").toLowerCase();
}
