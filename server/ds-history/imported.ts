import type { HistoryImportedMessage } from "../contracts/ds-history";

export function hasImportedHistory(db: D1Database) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_deepseek_source_sessions'")
    .first().then(Boolean);
}

export const importedAttemptJoin = " LEFT JOIN ds_deepseek_source_messages im ON im.native_attempt_id=a.id";
export const importedMessageJoin = " LEFT JOIN ds_deepseek_source_messages im ON im.native_message_id=m.id AND im.native_attempt_id IS NULL";
export const importedField = ",im.display_json AS importedJson";

export function importedDisplay(json?: string | null) {
  return json ? JSON.parse(json) as HistoryImportedMessage : undefined;
}
