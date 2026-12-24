export const libraryBaseBytes = 512 * 1_000_000;
// Independently encrypted chunks keep request memory bounded.
export const libraryChunkBytes = 8 * 1024 * 1024;
export const libraryPath = "/api/chat/files/library";

export interface LibraryFile {
  id: string;
  name: string;
  bytes: number;
  savedAt: number;
}

export interface LibraryPage {
  files: LibraryFile[];
  usedBytes: number;
  reservedBytes?: number;
  overBytes?: number;
  metered?: boolean;
  protectionDeadline?: number;
  storageManagementUrl?: string;
  capacityUnavailable?: boolean;
  capacityBytes: number | null;
  expiringAt: number | null;
  saveChatFiles: boolean;
  next: string | null;
}

export interface LibraryUpload {
  id: string;
  bytes: number;
  parts: number[];
  ready: boolean;
}
