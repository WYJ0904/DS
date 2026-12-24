import { chatFileLimits, proFileLimits, type ChatFileFormat, type ProFileFormat } from "../contracts/ds-files";
import type { ChatModel } from "../contracts/ds-models";

export type FileAdapter = "deepseek_flash" | "gemini_files" | "deepseek_pro_text";
type Model = Pick<ChatModel, "provider" | "externalId">;

const mib = 1024 * 1024;
export const deepSeekParsedTextMaxBytes = 8 * mib;

// Flash's plain text is already its own extracted representation. Legacy
// Office documents stay on the bounded compound-file validator.
const flashLimits = {
  pdf: 100 * mib, docx: 100 * mib, pptx: 100 * mib,
  doc: chatFileLimits.bytes, ppt: chatFileLimits.bytes, xls: chatFileLimits.bytes,
  xlsx: 32 * mib, txt: deepSeekParsedTextMaxBytes, md: deepSeekParsedTextMaxBytes, csv: deepSeekParsedTextMaxBytes,
  png: 64 * mib, jpg: 64 * mib, jpeg: 64 * mib, webp: 64 * mib, gif: 64 * mib,
} satisfies Partial<Record<ChatFileFormat, number>>;
const geminiMimeTypes: Partial<Record<ChatFileFormat, string>> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
};
const geminiLimits = {
  pdf: 50_000_000, png: chatFileLimits.bytes, jpg: chatFileLimits.bytes,
  jpeg: chatFileLimits.bytes, webp: chatFileLimits.bytes,
} satisfies Partial<Record<ChatFileFormat, number>>;
const adapterLimits: Readonly<Record<FileAdapter, Readonly<Partial<Record<ChatFileFormat, number>>>>> = {
  deepseek_flash: flashLimits,
  gemini_files: geminiLimits,
  deepseek_pro_text: proFileLimits.maxBytesByFormat,
};

// Bound to the existing Gemini streaming catalog entry. Additional model
// variants require a verified streaming file-input contract and explicit rollout.
const geminiFileModel = "gemini-3.1-flash-lite";

export function fileAdapter({ provider, externalId }: Model): FileAdapter | null {
  if (provider === "deepseek") {
    if (externalId === "deepseek-flash") return "deepseek_flash";
    if (externalId === "deepseek-v4-pro") return "deepseek_pro_text";
  } else if (provider === "google" && externalId.replace(/^models\//, "") === geminiFileModel) {
    return "gemini_files";
  }
  return null;
}

export function formatsForAdapter(adapter: FileAdapter) {
  return Object.keys(adapterLimits[adapter]) as ChatFileFormat[];
}

export function fileByteLimitsByFormat(model: Model): Readonly<Partial<Record<ChatFileFormat, number>>> {
  const adapter = fileAdapter(model);
  return adapter ? adapterLimits[adapter] : {};
}

export function fileByteLimit(model: Model, format?: ChatFileFormat) {
  const limits = fileByteLimitsByFormat(model);
  return format ? limits[format] ?? 0 : Math.max(0, ...Object.values(limits));
}

export function isProFileFormat(format: ChatFileFormat): format is ProFileFormat {
  return Object.hasOwn(proFileLimits.maxBytesByFormat, format);
}

export function fileInputMode(model: Model) {
  return fileAdapter(model) === "deepseek_pro_text" ? "text-only" as const : "provider-file" as const;
}

export const geminiFileMime = (format: ChatFileFormat) => geminiMimeTypes[format];
