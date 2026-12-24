import type { ChatVideoSourceFormat } from "./ds-video";

export const chatFileLimits = { bytes: 4 * 1024 * 1024 } as const;
export const proFileLimits = {
  extractedBytes: 64 * 1024,
  contextBytes: 128 * 1024,
  maxBytesByFormat: { txt: 64 * 1024, md: 64 * 1024, csv: 64 * 1024,
    pdf: 4 * 1024 * 1024, docx: 2 * 1024 * 1024, xlsx: 2 * 1024 * 1024, pptx: 4 * 1024 * 1024 },
} as const;
export type ProFileFormat = keyof typeof proFileLimits.maxBytesByFormat;

export type ChatFileStatus = "processing" | "ready" | "unknown" | "failed" | "delete_pending" | "deleted" | "expired";
export type ChatFileKind = "document" | "spreadsheet" | "text" | "image";
export type ChatFileBilling = "not_separately_billed" | "parse_usage_unconfirmed" | "possible_charge" | "not_billable" | "usage_recorded";
export const chatSourceTextFormats = ["json", "jsonl", "log", "xml", "yaml", "yml", "html", "css", "js", "ts",
  "py", "java", "go", "rs", "c", "h", "cpp", "sql", "sh"] as const;
export const chatEbookFormats = ["epub", "mobi"] as const;
export type ChatFileFormat = "pdf" | "doc" | "docx" | "ppt" | "pptx" | "xls" | "xlsx" | "txt" | "md" | "csv"
  | "png" | "jpg" | "jpeg" | "webp" | "gif" | typeof chatSourceTextFormats[number] | typeof chatEbookFormats[number];
export type ChatFilePurpose = "user_data" | "text_recognition";

export interface ChatFile {
  id: string;
  modelId?: string;
  name: string;
  kind: ChatFileKind;
  format: ChatFileFormat;
  /** The stored package contains sampled images, optional audio, and captions. */
  videoFormat?: ChatVideoSourceFormat;
  /** The owner can view a free, locally derived text rendition. */
  localTextAvailable?: true;
  bytes: number;
  status: ChatFileStatus;
  expiresAt: number | null;
  billingStatus: ChatFileBilling;
}

export interface GeminiFileInput {
  uri: string;
  mimeType: string;
}

export interface LocalTextFileInput {
  name: string;
  text: string;
}

export interface SupplementalFileInputs {
  geminiFiles: readonly GeminiFileInput[];
  textFiles: readonly LocalTextFileInput[];
  /** Bounded provider-neutral renditions. Never carries provider file IDs. */
  unifiedTextFiles?: readonly LocalTextFileInput[];
}
export const chatUploadChunkBytes = 1024 * 1024;

export interface ChatUploadView {
  id: string;
  bytes: number;
  receivedBytes: number;
  nextChunk: number;
  chunkBytes: number;
  state: "uploading" | "processing" | "complete" | "canceled" | "expired";
  expiresAt: number;
}

export interface ChatUploadReply {
  upload: ChatUploadView;
  file?: ChatFile;
}
