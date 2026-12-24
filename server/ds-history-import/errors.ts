export type DeepSeekImportErrorCode =
  | "INVALID_DEEPSEEK_ARCHIVE"
  | "UNSUPPORTED_DEEPSEEK_EXPORT"
  | "DEEPSEEK_EXPORT_TOO_LARGE"
  | "DEEPSEEK_SOURCE_CONFLICT"
  | "DEEPSEEK_HISTORY_TRASHED"
  | "DEEPSEEK_PERSISTENCE_LIMIT"
  | "DEEPSEEK_IMPORT_LEASE_LOST";

export class DeepSeekImportError extends Error {
  constructor(readonly code: DeepSeekImportErrorCode) {
    super(code);
    this.name = "DeepSeekImportError";
  }
}
