import { base64Url, unixTime } from "../auth/tokens";
import { chatFileLimits, proFileLimits, chatUploadChunkBytes, type ChatFile, type ChatFileFormat, type ChatFilePurpose, type SupplementalFileInputs } from "../contracts/ds-files";
import type { ChatModel } from "../contracts/ds-models";
import type { EligibilityActor } from "../ds-eligibility/store";
import { beginSupplierCall, finishSupplierCall, supplierIdentifier } from "../ds-usage/calls";
import { runtimePaused, type RuntimeSwitchEnvironment } from "../ds-security/switches";
import { GenerationError } from "../ds-chat/providers";
import { chatUsagePolicy, sponsoredModelAvailable, type ChatQuotaEnvironment } from "../ds-chat/quota";
import { task15ExistingFileCleanupAllowed, task15ToolsAllowed, type Task15Environment } from "../ds-chat/tool-environment";
import { owner, query, readConversation } from "../ds-history/store";
import { decryptCredential, modelMasterEncryptionKey, type CredentialEnvironment } from "../ds-models/credentials";
import { isCurrentModel, readConnection, type ResolvedModel } from "../ds-models/store";
import { toolChargeState } from "../ds-tools/charging";
import { deleteDeepSeekFile, findDeepSeekFile, providerFileUncertainLifetime, uploadDeepSeekFile } from "./deepseek";
import { additionalChatFileFormat, detectChatFile, detectStagedChatFile, identifyChatFileName } from "./formats";
import { videoEvidenceLimits, videoSourceFormat } from "../contracts/ds-video";
import { analyzeVideoEvidence, type VideoPartValue } from "../ds-tools/video";
import { readStagedVideoEvidence } from "../ds-tools/video-evidence";
import { hasVideoEvidenceBatches, readConversationVideo, videoAttachmentIsComplete } from "./video-group";
import { stagedVideoName, videoCaptureAvailable, type VideoUploadEnvironment } from "./video-upload";
import { chatUploadAvailable, hashChatFileSource, type ChatFileSource, type ChatUploadEnvironment } from "./source";
import { providerFileIdPattern } from "./provider-id";
import { requireStorageWrite } from "./shared-storage";
import { hasLibrary, openLibrarySource, type LibraryEnvironment } from "./library";
import { readLibraryRendition, saveLibraryRendition } from "./library-renditions";
import { relevantAttachmentText, relevantOcrPages, relevantSourceText } from "./library-evidence";
import { beginOcrArchive, hasOcrArchives, previewOcrArchive, readOcrArchive } from "./ocr-archives";
import { assertTemporaryAttachmentScope, isTemporaryAttachmentScope, type TemporaryAttachmentEnvironment } from "./temporary";
import { resolveContextCapability } from "../ds-context/capabilities";
import { deepSeekParsedTextMaxBytes, fileAdapter, fileByteLimit, fileInputMode as legacyFileInputMode, formatsForAdapter,
  geminiFileMime, isProFileFormat, type FileAdapter } from "./adapter-policy";
import { deleteGeminiFile, geminiFileId, geminiFileIdPattern, geminiFileUncertainLifetime, geminiFileUri,
  readGeminiFile, uploadGeminiFile } from "./gemini";
import { localFileId, localFileLifetime, parseAndProtectText, readProtectedText } from "./local-text";
import { parseUnifiedAttachment, unifiedAttachmentPaid, type UnifiedAttachmentPorts } from "./unified-provider";
import { cleanupChatUploads, hasRetainedImage, openRetainedImage, openRetainedText } from "./staging";
import { attachmentResultText, attachmentUploadAdmissionOpen, boundedAttachmentText, hasUnifiedAttachments, imageQuestionHash,
  openAttachmentRendition, openAttachmentResult, protectAttachmentResult, unifiedAttachmentModelId,
  sponsoredAttachmentsEnabled, unifiedAttachmentRevision, unifiedAttachmentsEnabled, unifiedFileByteLimit, unifiedFormats, unifiedLocalFormats,
  type UnifiedAttachmentEnvironment, type UnifiedAttachmentResult } from "./unified-results";

export { fileByteLimit } from "./adapter-policy";
export { hasUnifiedAttachments, unifiedAttachmentsEnabled } from "./unified-results";

export interface ChatFileEnvironment extends CredentialEnvironment, Task15Environment, ChatUploadEnvironment, UnifiedAttachmentEnvironment,
  VideoUploadEnvironment, ChatQuotaEnvironment, LibraryEnvironment, TemporaryAttachmentEnvironment, RuntimeSwitchEnvironment {
  DS_CHAT_HISTORY_ENABLED?: string;
  DS_CHAT_FILES_ENABLED?: string;
  DS_CHAT_FILE_MODELS?: string;
  DS_CHAT_FILE_PARSE_DAILY_MICROS?: string;
  DS_WALLET_CHARGING_ENABLED?: string;
}

const staleUpload = 250;
const fields = "f.id,f.user_id AS userId,f.name,f.kind,f.format,f.bytes,f.state AS status,f.expires_at AS expiresAt,f.billing_status AS billingStatus,"
  + "f.provider_id AS providerId,f.credential_revision AS credentialRevision,f.model_id AS modelId,"
  + "f.dispatched_at AS dispatchedAt,f.purpose,f.created_at AS createdAt,f.content_hash AS contentHash,"
  + "f.expiry_unverified AS expiryUnverified";
const staffRole = "EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role IN ('admin','super_admin'))";
const liveFile = "('processing','ready','unknown','delete_pending')";
const anyAttachmentInFlight = `EXISTS (SELECT 1 FROM chat_history_attempt_files r
  JOIN chat_history_attempts a ON a.id=r.attempt_id JOIN ds_generation_events e ON e.id=a.id
  WHERE r.file_id=chat_history_files.id AND a.state IN ('pending','streaming') AND e.outcome='started' AND e.lease_until>?2)`;

interface FileRow extends Omit<ChatFile, "expiresAt"> {
  userId: string;
  expiresAt: number;
  expiryUnverified: number;
  providerId: string | null;
  credentialRevision: number;
  modelId: string;
  dispatchedAt: number | null;
  purpose: ChatFilePurpose;
  createdAt: number;
  contentHash: string;
  adapter: FileAdapter;
}

const fileFields = (adapters: boolean) => fields + (adapters ? ",f.adapter" : ",'deepseek_flash' AS adapter");
const localUploadBytes: Partial<Record<ChatFileFormat, number>> = Object.fromEntries(
  unifiedLocalFormats.map(format => [format, unifiedFileByteLimit(format, false, false)]),
);
export const publicLocalFileBytes = Math.max(...unifiedLocalFormats.map(format => unifiedFileByteLimit(format, false, false)));
const localUploadLimits = { formats: unifiedLocalFormats, maxBytesByFormat: localUploadBytes,
  maxBytes: publicLocalFileBytes, chunkBytes: undefined, inputMode: "text-only" as const };

function localFilesConfigured(env: ChatFileEnvironment) {
  return task15ToolsAllowed(env) && env.DS_CHAT_HISTORY_ENABLED === "true" && env.DS_CHAT_FILES_ENABLED === "true"
    && Boolean(env.DS_MODEL_KEYS);
}

export async function publicLocalFileCapability(db: D1Database, env: ChatFileEnvironment) {
  if (!localFilesConfigured(env) || !await hasUnifiedAttachments(db)) return undefined;
  const { formats, maxBytes, maxBytesByFormat, inputMode } = localUploadLimits;
  return { formats, maxBytes, maxBytesByFormat, inputMode };
}

const freeTextFile = (row: FileRow) => row.modelId === unifiedAttachmentModelId && row.billingStatus === "not_billable"
  && row.bytes <= (localUploadBytes[row.format] ?? 0);

type FileModel = Pick<ChatModel, "id" | "provider" | "externalId" | "availability" | "thinkingCapability">;

export function fileFormats(model: FileModel,
  env: ChatFileEnvironment, staff: boolean, ports?: UnifiedAttachmentPorts, actor?: EligibilityActor) {
  if (model.availability !== "ready" || runtimePaused(env, "files", model) || !task15ToolsAllowed(env)
    || env.DS_CHAT_HISTORY_ENABLED !== "true" || env.DS_CHAT_FILES_ENABLED !== "true"
    || !attachmentUploadAdmissionOpen(env, actor)) return [];
  if (unifiedAttachmentsEnabled(env, actor)) {
    const sponsored = Boolean(actor && sponsoredAttachmentsEnabled(env, actor));
    const policy = chatUsagePolicy(env, staff);
    const available = sponsoredModelAvailable(model, policy)
      || env.DS_WALLET_CHARGING_ENABLED === "true" && policy.mode === "free" && sponsoredModelAvailable(model, { mode: "staff" });
    if ((!staff && !sponsored) || sponsored && !available) return [];
    return unifiedFormats(!runtimePaused(env, "files", { provider: "deepseek" }) && unifiedAttachmentPaid(ports), chatUploadAvailable(env));
  }
  if (!staff) return [];
  const adapter = fileAdapter(model);
  const configured = (modelId: string) => model.provider === "google" ? modelId.replace(/^models\//, "") : modelId;
  if (!adapter || env.DS_CHAT_FILE_MODELS?.split(",").some(value => configured(value.trim()) === configured(model.externalId)) !== true) return [];
  return formatsForAdapter(adapter);
}

export function fileCapability(model: FileModel,
  env: ChatFileEnvironment, staff: boolean, ports?: UnifiedAttachmentPorts, actor?: EligibilityActor) {
  return fileFormats(model, env, staff, ports, actor).length > 0;
}

export function fileInputMode(model: Pick<ChatModel, "provider" | "externalId">, env?: ChatFileEnvironment, actor?: EligibilityActor) {
  return env && unifiedAttachmentsEnabled(env, actor) ? "text-only" as const : legacyFileInputMode(model);
}

export async function hasStagedChatFiles(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_file_uploads'").first());
}

const paidDocumentFormats: readonly ChatFileFormat[] = ["pdf", "doc", "docx", "ppt", "pptx"];
const parseReservationMicros = 225_000;

function parseDailyBudget(env: ChatFileEnvironment) {
  const input = env.DS_CHAT_FILE_PARSE_DAILY_MICROS ?? "";
  const micros = Number(input);
  return /^[1-9][0-9]{5,9}$/u.test(input) && Number.isSafeInteger(micros) && micros >= parseReservationMicros ? micros : 0;
}

export function fileTransportLimits(model: Pick<ChatModel, "provider" | "externalId">, formats: readonly ChatFileFormat[],
  env: ChatFileEnvironment, stageInstalled: boolean, ports?: UnifiedAttachmentPorts, actor?: EligibilityActor) {
  const adapter = fileAdapter(model);
  const unified = unifiedAttachmentsEnabled(env, actor);
  const staged = stageInstalled && chatUploadAvailable(env) && (unified || adapter === "deepseek_flash" || adapter === "gemini_files");
  const paidTool = unified && unifiedAttachmentPaid(ports);
  const maxBytesByFormat = Object.fromEntries(formats.map(format => {
    if (unified) return [format, unifiedFileByteLimit(format, staged, paidTool)];
    const paid = adapter === "deepseek_flash" && paidDocumentFormats.includes(format);
    const allowLarge = staged && (!paid || parseDailyBudget(env) > 0);
    const cap = fileByteLimit(model, format);
    return [format, allowLarge ? cap : Math.min(cap, chatFileLimits.bytes)];
  })) as Partial<Record<ChatFileFormat, number>>;
  return { maxBytesByFormat, maxBytes: Math.max(0, ...Object.values(maxBytesByFormat)),
    ...(staged ? { chunkBytes: chatUploadChunkBytes } : {}) };
}

export async function hasFileAdapters(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_history_file_text'").first());
}

export async function hasProDocumentFiles(db: D1Database) {
  return (await db.prepare("PRAGMA table_info(chat_history_file_text)").all<{ name: string }>()).results
    .some(column => column.name === "parser_revision");
}

export async function hasFileHistory(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_history_files'").first());
}

function viewFile(row: FileRow): ChatFile {
  const { id, name, kind, format, bytes, status, expiresAt, billingStatus, createdAt, expiryUnverified } = row;
  const now = unixTime();
  const state = status === "failed" || status === "deleted" ? status
    : expiryUnverified === 0 && expiresAt <= now ? "expired"
    : status === "processing" && row.providerId === null && createdAt + staleUpload <= now ? "unknown" : status;
  const videoFormat = row.modelId === unifiedAttachmentModelId && kind === "image" && format === "jpg" ? videoSourceFormat(name) : undefined;
  const visibleFormat = row.modelId === unifiedAttachmentModelId && format === "txt"
    ? additionalChatFileFormat(name) ?? format : format;
  return { id, name, kind, format: visibleFormat, ...(videoFormat ? { videoFormat } : {}), bytes, status: state,
    expiresAt: state === "failed" || state === "deleted" || expiryUnverified === 1 ? null : expiresAt, billingStatus };
}

async function viewManagedFile(db: D1Database, row: FileRow): Promise<ChatFile> {
  const file = viewFile(row);
  if (row.modelId !== unifiedAttachmentModelId) return { ...file, modelId: row.modelId };
  if (file.status === "ready" && freeTextFile(row)) return { ...file, localTextAvailable: true };
  if (file.billingStatus !== "not_billable" && await toolChargeState(db, row.userId, row.id) === "settled") {
    return { ...file, billingStatus: "usage_recorded" };
  }
  return file;
}

function fileRow(db: D1Database, actor: EligibilityActor, conversationId: string, id: string, adapters: boolean) {
  return query(db, actor, `SELECT ${fileFields(adapters)} FROM chat_history_files f JOIN conversations c ON c.id=f.conversation_id
    WHERE ${owner} AND c.id=?4 AND f.id=?5 AND f.user_id=?3`, conversationId, id).first<FileRow>();
}

export async function readConversationFile(db: D1Database, actor: EligibilityActor, conversationId: string, id: string) {
  if (!await hasFileHistory(db)) return null;
  const row = await fileRow(db, actor, conversationId, id, await hasFileAdapters(db));
  return row ? viewManagedFile(db, row) : null;
}

async function clearExpiredLocalText(db: D1Database) {
  // The expiry check on resolution is authoritative. Normal file traffic also
  // bounds cleanup work without delaying a request to scan the full table.
  await db.prepare(`DELETE FROM chat_history_file_text WHERE file_id IN (
    SELECT file_id FROM chat_history_file_text WHERE expires_at<=unixepoch() ORDER BY expires_at,file_id LIMIT 20
  )`).run();
}

async function clearExpiredUnifiedResults(db: D1Database) {
  await db.prepare(`DELETE FROM ds_unified_attachment_results WHERE file_id IN (
    SELECT file_id FROM ds_unified_attachment_results WHERE expires_at<=unixepoch() ORDER BY expires_at,file_id LIMIT 20)`).run();
}

type StoredAttachmentParts = { part: number; nonce: number[]; ciphertext: number[] };
async function readRenditionParts(db: D1Database, actor: EligibilityActor, conversationId: string,
  id: string, partCount: number, staffOnly: boolean) {
  const parts = partCount ? (await query(db, actor, `SELECT p.part,p.nonce,p.ciphertext FROM ds_unified_attachment_result_parts p
    JOIN chat_history_files f ON f.id=p.file_id JOIN conversations c ON c.id=f.conversation_id
    WHERE ${owner} ${staffOnly ? "AND " + staffRole : ""} AND c.id=?4 AND f.id=?5 AND f.user_id=?3 AND f.state='ready'
      AND f.expires_at>?2 AND c.deleted_at IS NULL AND c.archived_at IS NULL ORDER BY p.part LIMIT 13`,
  conversationId, id).all<StoredAttachmentParts>()).results : [];
  if (parts.length !== partCount || parts.some((part, index) => part.part !== index + 1)) throw new GenerationError("FILE_UNAVAILABLE", 404);
  return parts;
}

export async function readPublicLocalAttachmentText(db: D1Database, actor: EligibilityActor, env: ChatFileEnvironment,
  conversationId: string, id: string) {
  if (!localFilesConfigured(env) || !await hasUnifiedAttachments(db)) throw new GenerationError("FILE_DISABLED", 403);
  const unavailable = () => new GenerationError("FILE_UNAVAILABLE", 404);
  const saved = await query(db, actor, `SELECT ${fileFields(true)},
    r.key_version AS keyVersion,r.nonce,r.ciphertext,r.part_count AS partCount
    FROM chat_history_files f JOIN conversations c ON c.id=f.conversation_id
    JOIN ds_unified_attachment_results r ON r.file_id=f.id AND r.expires_at=f.expires_at AND r.parser_revision=1
    WHERE ${owner} AND c.id=?4 AND f.id=?5 AND f.user_id=?3 AND c.deleted_at IS NULL AND c.archived_at IS NULL
      AND f.state='ready' AND f.expires_at>?2 AND f.expiry_unverified=0
      AND f.model_id=?6 AND f.credential_revision=?7 AND f.adapter='deepseek_pro_text' AND r.mode='local_text'`,
  conversationId, id, unifiedAttachmentModelId, unifiedAttachmentRevision)
    .first<FileRow & { keyVersion: number; nonce: number[]; ciphertext: number[]; partCount: number }>();
  if (!saved || !freeTextFile(saved) || saved.providerId !== localFileId(id)) throw unavailable();
  try {
    const parts = await readRenditionParts(db, actor, conversationId, id, saved.partCount, false);
    const rendition = await openAttachmentRendition(env, { userId: actor.userId, conversationId, fileId: id, contentHash: saved.contentHash },
      { mode: "local_text", keyVersion: saved.keyVersion, nonce: saved.nonce, ciphertext: saved.ciphertext,
        expiresAt: saved.expiresAt, parts });
    if (rendition.mode !== "local_text") throw unavailable();
    const readable = boundedAttachmentText(rendition.text);
    const available = await query(db, actor, `SELECT 1 FROM chat_history_files f JOIN conversations c ON c.id=f.conversation_id
      JOIN ds_unified_attachment_results r ON r.file_id=f.id AND r.expires_at=f.expires_at
      WHERE ${owner} AND c.id=?4 AND f.id=?5 AND f.user_id=?3 AND c.deleted_at IS NULL AND c.archived_at IS NULL
        AND f.state='ready' AND f.expires_at>?2 AND f.expires_at=?6 AND f.content_hash=?7 AND r.mode='local_text'`,
    conversationId, id, saved.expiresAt, saved.contentHash).first();
    if (!available) throw unavailable();
    return { name: saved.name, text: readable.text, truncated: readable.partial || rendition.partial };
  } catch {
    throw unavailable();
  }
}

async function refreshGeminiFiles(db: D1Database, actor: EligibilityActor, conversationId: string,
  env: ChatFileEnvironment, candidates: FileRow[]) {
  const connection = await readConnection(db, "google");
  if (!connection?.ciphertext) return false;
  const key = await decryptCredential(env, "google", connection).catch(() => null);
  if (!key) return false;
  const refreshed = await Promise.all(candidates.map(async row => {
    const mime = geminiFileMime(row.format);
    if (!mime || !row.dispatchedAt || row.credentialRevision !== connection.credentialRevision) return false;
    const poll = await query(db, actor, `UPDATE chat_history_files SET status_checked_at=?2
      WHERE id=?5 AND conversation_id=?4 AND user_id=?3 AND state IN ('processing','unknown')
        AND coalesce(status_checked_at,0)<=?2-5 AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=?4 AND ${owner})
      RETURNING id`, conversationId, row.id).first();
    if (!poll) return false;
    const receipt = await readGeminiFile(key, { ...row, dispatchedAt: row.dispatchedAt, mime });
    if (!receipt) return false;
    const result = await query(db, actor, `UPDATE chat_history_files SET state=?6,provider_id=?7,expires_at=coalesce(?8,expires_at),
      expiry_unverified=?9 WHERE id=?5 AND conversation_id=?4 AND user_id=?3 AND state IN ('processing','unknown')
        AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=?4 AND ${owner})
      RETURNING id`, conversationId, row.id, receipt.state, receipt.file.id, receipt.file.expiresAt,
    Number(receipt.file.expiresAt === null)).first();
    return Boolean(result);
  }));
  return refreshed.some(Boolean);
}

export async function listConversationFiles(db: D1Database, actor: EligibilityActor, conversationId: string, env?: ChatFileEnvironment) {
  await readConversation(db, actor, conversationId, true);
  if (!await hasFileHistory(db)) return [];
  const adapters = await hasFileAdapters(db);
  const videoBatches = await hasVideoEvidenceBatches(db);
  const load = () => query(db, actor, `SELECT ${fileFields(adapters)} FROM chat_history_files f JOIN conversations c ON c.id=f.conversation_id
    WHERE ${owner} AND c.id=?4 AND f.user_id=?3 AND f.state<>'deleted'
    ${videoBatches ? `AND NOT EXISTS (SELECT 1 FROM ds_video_evidence_batches v WHERE v.attachment_id=f.id AND
      (v.ordinal>0 OR (f.state='ready' AND v.batch_count<>(SELECT count(*) FROM ds_video_evidence_batches p
        JOIN chat_history_files pf ON pf.id=p.attachment_id WHERE p.group_id=v.group_id AND pf.state='ready' AND pf.expires_at>?2))))` : ""}
    ORDER BY f.created_at DESC,f.id DESC`, conversationId).all<FileRow>();
  const { results } = await load();
  if (adapters) await clearExpiredLocalText(db);
  if (env && (unifiedAttachmentsEnabled(env, actor) || localFilesConfigured(env)) && await hasUnifiedAttachments(db)) {
    await clearExpiredUnifiedResults(db);
  }
  const candidates = results.filter(row => row.adapter === "gemini_files" && row.dispatchedAt !== null
    && (row.status === "processing" || row.status === "unknown") && viewFile(row).status !== "expired").slice(0, 8);
  if (env && candidates.length && task15ExistingFileCleanupAllowed(env)
    && await refreshGeminiFiles(db, actor, conversationId, env, candidates)) {
    return Promise.all((await load()).results.map(row => viewManagedFile(db, row)));
  }
  return Promise.all(results.map(row => viewManagedFile(db, row)));
}

interface ResolvedFileInputs extends SupplementalFileInputs {
  providerIds: string[];
  files: ChatFile[];
  opaqueFiles?: readonly ChatFile[];
  visionFiles?: readonly ChatFile[];
}

async function resolveLegacyFileInputs(db: D1Database, actor: EligibilityActor, model: ResolvedModel, conversationId: string,
  attachmentIds: readonly string[]): Promise<ResolvedFileInputs> {
  const empty = { providerIds: [], files: [], geminiFiles: [], textFiles: [] };
  if (!attachmentIds.length) return empty;
  const unavailable = () => new GenerationError("FILE_UNAVAILABLE", 409);
  const adapter = fileAdapter(model);
  if (!adapter || new Set(attachmentIds).size !== attachmentIds.length
    || !await hasFileHistory(db)) throw unavailable();
  const adapters = await hasFileAdapters(db);
  if (!adapters && adapter !== "deepseek_flash") throw unavailable();
  const local = adapter === "deepseek_pro_text";
  if (local && !await hasProDocumentFiles(db)) throw unavailable();
  const { results } = await query(db, actor, `SELECT ${fileFields(adapters)} ${local ? ",t.nonce,t.ciphertext,t.parser_revision AS parserRevision" : ""} FROM json_each(?7) ref
    JOIN chat_history_files f ON f.id=ref.value JOIN conversations c ON c.id=f.conversation_id
    ${local ? "JOIN chat_history_file_text t ON t.file_id=f.id AND t.expires_at>?2" : ""}
    WHERE ${owner} AND ${staffRole} AND c.id=?4 AND f.user_id=?3 AND c.deleted_at IS NULL AND c.archived_at IS NULL
      AND f.model_id=?5 AND f.credential_revision=?6 AND f.state='ready' AND f.expires_at>?2 AND f.expiry_unverified=0
      ${adapters ? "AND f.adapter=?8" : ""} ORDER BY ref.key`, conversationId, model.id, model.credentialRevision,
  JSON.stringify(attachmentIds), ...(adapters ? [adapter] : [])).all<FileRow & { nonce?: number[]; ciphertext?: number[]; parserRevision?: number }>();
  if (results.length !== attachmentIds.length) throw unavailable();
  const files = results.map(viewFile);
  if (adapter === "deepseek_flash") {
    const rawTextBytes = results.reduce((sum, row) => sum + (["txt", "md", "csv"].includes(row.format) ? row.bytes : 0), 0);
    if (rawTextBytes > deepSeekParsedTextMaxBytes) throw new GenerationError("FILE_TEXT_LIMIT", 413);
    if (results.some(row => !row.providerId || !providerFileIdPattern.test(row.providerId))) throw unavailable();
    return { ...empty, providerIds: results.map(row => row.providerId!), files };
  }
  if (adapter === "gemini_files") {
    const geminiFiles = results.map(row => {
      const mimeType = geminiFileMime(row.format);
      if (!row.providerId || row.providerId !== geminiFileId(row.id) || !geminiFileIdPattern.test(row.providerId) || !mimeType) {
        throw unavailable();
      }
      return { uri: geminiFileUri(row.providerId), mimeType };
    });
    return { ...empty, geminiFiles, files };
  }
  const textFiles = await Promise.all(results.map(async row => {
    if (!row.nonce || !row.ciphertext || !row.parserRevision || row.providerId !== localFileId(row.id)) throw unavailable();
    const text = await readProtectedText(model, { userId: actor.userId, conversationId, fileId: row.id },
      Uint8Array.from(row.nonce).buffer, Uint8Array.from(row.ciphertext).buffer, row.parserRevision).catch(() => { throw unavailable(); });
    return { name: row.name, text };
  }));
  return { ...empty, textFiles, files };
}

export async function resolveFileInputs(db: D1Database, actor: EligibilityActor, model: ResolvedModel, conversationId: string,
  attachmentIds: readonly string[], env?: ChatFileEnvironment, question = ""): Promise<ResolvedFileInputs> {
  if (attachmentIds.length && await isTemporaryAttachmentScope(db, conversationId)) await assertTemporaryAttachmentScope(db, actor, conversationId);
  if (attachmentIds.length && env && !attachmentUploadAdmissionOpen(env, actor)) throw new GenerationError("FILE_DISABLED", 403);
  if (!attachmentIds.length || !env || !unifiedAttachmentsEnabled(env, actor)) {
    return resolveLegacyFileInputs(db, actor, model, conversationId, attachmentIds);
  }
  const unavailable = () => new GenerationError("FILE_UNAVAILABLE", 409);
  const sponsored = sponsoredAttachmentsEnabled(env, actor);
  const entitlement = sponsored ? "(f.model_id='" + unifiedAttachmentModelId + "' OR " + staffRole + ")" : staffRole;
  if (new Set(attachmentIds).size !== attachmentIds.length
    || !await hasUnifiedAttachments(db)) throw unavailable();
  const { results } = await query(db, actor, `SELECT ${fileFields(true)},
    r.mode,r.key_version AS keyVersion,r.nonce,r.ciphertext,r.expires_at AS resultExpiresAt,r.part_count AS partCount
    FROM json_each(?5) ref JOIN chat_history_files f ON f.id=ref.value JOIN conversations c ON c.id=f.conversation_id
    LEFT JOIN ds_unified_attachment_results r ON r.file_id=f.id AND r.expires_at=f.expires_at AND r.parser_revision=1
    WHERE ${owner} AND ${entitlement} AND c.id=?4 AND f.user_id=?3 AND c.deleted_at IS NULL AND c.archived_at IS NULL
      AND f.state='ready' AND f.expires_at>?2 AND f.expiry_unverified=0 ORDER BY ref.key`,
  conversationId, JSON.stringify(attachmentIds)).all<FileRow & {
    mode: UnifiedAttachmentResult["mode"] | null; keyVersion: number | null; nonce: number[] | null;
    ciphertext: number[] | null; resultExpiresAt: number | null; partCount: number | null;
  }>();
  if (results.length !== attachmentIds.length) throw unavailable();
  const legacy = await resolveLegacyFileInputs(db, actor, model, conversationId,
    results.filter(row => row.modelId !== unifiedAttachmentModelId).map(row => row.id));
  const platform = results.filter(row => row.modelId === unifiedAttachmentModelId);
  if (platform.some(row => row.adapter !== "deepseek_pro_text" || row.credentialRevision !== unifiedAttachmentRevision
    || row.providerId !== localFileId(row.id))) throw unavailable();
  const images = platform.filter(row => row.kind === "image");

  const visionFiles = await Promise.all(images.map(async row => {
    const video = videoSourceFormat(row.name);
    if (video && !await videoAttachmentIsComplete(db, actor, conversationId, row.id)) throw unavailable();
    const libraryId = video ? null : await linkedLibraryFileId(db, actor, row.id);
    if (libraryId) await requireStorageWrite(db, env, actor);
    if (!libraryId && (!chatUploadAvailable(env) || !await hasRetainedImage(db, actor, conversationId, row.id, env))) throw unavailable();
    return viewFile(row);
  }));
  const resolveText = async (row: typeof results[number]) => {
    if (!row.mode || !row.keyVersion || !row.nonce || !row.ciphertext || !row.resultExpiresAt
      || row.partCount === null || (row.kind === "document" ? row.mode !== "ocr" : row.mode !== "local_text" && row.mode !== "spreadsheet")) {
      throw unavailable();
    }
    if (!await libraryReferenceIsLive(db, actor, row.id)) throw unavailable();
    const libraryId = await linkedLibraryFileId(db, actor, row.id);
    if (libraryId) await requireStorageWrite(db, env, actor);
    const capability = resolveContextCapability(model);
    const inputTokens = capability.inputTokenLimit ?? capability.contextWindow;
    const modelShare = inputTokens === null ? row.bytes : Math.floor(inputTokens / (2 * attachmentIds.length));
    const wholeFile = /(?:全文|整个|全部|完整|概括|总结|summary|summarize|entire|whole)/iu.test(question);
    const budget = Math.max(1024, Math.min(modelShare, wholeFile ? modelShare : 16_384 + Math.floor(Math.sqrt(row.bytes) * 36)));
    if (row.mode === "ocr") {
      const archive = await readOcrArchive(db, actor, env, { scope: libraryId ? "library" : "staged",
        fileId: libraryId ?? row.id, contentHash: row.contentHash });
      if (archive) return { name: row.name, text: await relevantOcrPages(archive.read(), question,
        Math.max(budget, Math.min(modelShare, 16_384)), archive.partial) };
    }
    if (libraryId) {
      const rendition = await readLibraryRendition(db, actor, env, libraryId, row.contentHash);
      if (row.kind === "text" && (!rendition || rendition.partial)) {
        const source = (await openLibrarySource(db, actor, env, libraryId)).source;
        return { name: row.name, text: await relevantSourceText(source, question, budget) };
      }
      if (rendition) return { name: row.name,
        text: relevantAttachmentText(rendition, question, Math.max(budget, Math.min(modelShare, 16_384))) };
    } else if (row.kind === "text" && row.bytes > proFileLimits.extractedBytes) {
      const source = await openRetainedText(db, actor, env, conversationId, row.id);
      if (source) return { name: row.name, text: await relevantSourceText(source, question, budget) };
    }
    const parts = await readRenditionParts(db, actor, conversationId, row.id, row.partCount, !sponsored);
    const contents = await openAttachmentResult(env, { userId: actor.userId, conversationId, fileId: row.id, contentHash: row.contentHash },
      { mode: row.mode, keyVersion: row.keyVersion, nonce: row.nonce, ciphertext: row.ciphertext, expiresAt: row.resultExpiresAt, parts });
    return { name: row.name, text: contents };
  };
  const unifiedTextFiles = [];
  try {
    for (const row of platform) {
      if (row.kind !== "image") unifiedTextFiles.push(await resolveText(row));
    }
  } catch {
    throw unavailable();
  }
  return { ...legacy, unifiedTextFiles, ...(visionFiles.length ? { visionFiles } : {}), files: results.map(viewFile),
    opaqueFiles: legacy.textFiles.length ? [] : legacy.files };
}

async function linkedLibraryFileId(db: D1Database, actor: EligibilityActor, attachmentId: string) {
  if (!await hasLibrary(db)) return null;
  return query(db, actor, `SELECT l.file_id FROM ds_library_attachment_links l JOIN ds_library_files d ON d.id=l.file_id
    WHERE l.attachment_id=?4 AND d.user_id=?3 AND d.state='ready' AND ?1 IS NOT NULL AND ?2>0`, attachmentId).first<string>("file_id");
}

async function libraryReferenceIsLive(db: D1Database, actor: EligibilityActor, attachmentId: string) {
  if (!await hasLibrary(db)) return true;
  return !await query(db, actor, `SELECT 1 FROM ds_library_attachment_links l JOIN ds_library_files d ON d.id=l.file_id
    WHERE l.attachment_id=?4 AND (d.user_id<>?3 OR d.state<>'ready') AND ?1 IS NOT NULL AND ?2>0`, attachmentId).first();
}

const visionMime: Partial<Record<ChatFileFormat, string>> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
};

export async function resolveQuestionVision(db: D1Database, actor: EligibilityActor, env: ChatFileEnvironment,
  conversationId: string, attachments: ResolvedFileInputs, question: string, signal: AbortSignal, ports?: UnifiedAttachmentPorts,
  authorizeQuestion: () => Promise<boolean> = async () => true,
  options?: { contextBytes: number; progress?: () => void }): Promise<ResolvedFileInputs> {
  if (!attachments.visionFiles?.length) return attachments;
  const results = [...attachments.unifiedTextFiles ?? []];
  const unavailable = () => new GenerationError("FILE_UNAVAILABLE", 409);
  const temporary = await isTemporaryAttachmentScope(db, conversationId);
  if (temporary) await assertTemporaryAttachmentScope(db, actor, conversationId);
  if (!unifiedAttachmentsEnabled(env, actor) || !question.trim()) throw unavailable();
  const entitlement = sponsoredAttachmentsEnabled(env, actor) ? "1=1" : staffRole;
  const requestSalt = temporary ? "\n" + crypto.randomUUID() : "";
  const activeTemporaryScope = () => temporary
    ? assertTemporaryAttachmentScope(db, actor, conversationId).then(() => true, () => false)
    : Promise.resolve(true);
  for (const file of attachments.visionFiles) {
    const libraryId = file.videoFormat ? null : await linkedLibraryFileId(db, actor, file.id);
    if (libraryId) await requireStorageWrite(db, env, actor);
    const canDispatch = async () => await authorizeQuestion() && await activeTemporaryScope() && (!file.videoFormat || await libraryReferenceIsLive(db, actor, file.id)) && (libraryId
      ? await linkedLibraryFileId(db, actor, file.id) === libraryId
      : await hasRetainedImage(db, actor, conversationId, file.id, env));
    if (signal.aborted || !await canDispatch()) throw unavailable();
    const row = await fileRow(db, actor, conversationId, file.id, true);
    const mime = row && visionMime[row.format];
    if (!row || !mime || row.modelId !== unifiedAttachmentModelId || row.kind !== "image"
      || row.providerId !== localFileId(row.id) || row.status !== "ready") throw unavailable();
    const scope = { userId: actor.userId, conversationId, fileId: file.id, contentHash: row.contentHash };
    const questionHash = await imageQuestionHash(env, scope, question + requestSalt);
    const cachedResult = (digest: string) => query(db, actor, `SELECT v.key_version AS keyVersion,v.nonce,v.ciphertext,v.expires_at AS expiresAt
      FROM ds_unified_attachment_vision_results v JOIN chat_history_files f ON f.id=v.file_id JOIN conversations c ON c.id=f.conversation_id
      WHERE ${owner} AND ${entitlement} AND c.id=?4 AND f.id=?5 AND f.user_id=?3 AND f.state='ready'
        AND f.expires_at>?2 AND v.expires_at=f.expires_at AND c.deleted_at IS NULL AND c.archived_at IS NULL
        AND v.question_hash=?6 AND v.parser_revision=1`, conversationId, row.id, digest)
      .first<{ keyVersion: number; nonce: number[]; ciphertext: number[]; expiresAt: number }>();
    const cached = temporary || file.videoFormat ? null : await cachedResult(questionHash);
    if (cached) {
      const text = await openAttachmentResult(env, { ...scope, questionHash }, { mode: "vision", ...cached }, true);
      results.push({ name: row.name, text });
      continue;
    }
    if (!ports || !unifiedAttachmentPaid(ports)) {
      throw new GenerationError(file.videoFormat ? "VIDEO_ANALYSIS_UNAVAILABLE" : "FILE_IMAGE_ANALYSIS_UNAVAILABLE", 403);
    }
    const encryption = await modelMasterEncryptionKey(env);
    const content = libraryId ? (await openLibrarySource(db, actor, env, libraryId)).source
      : await openRetainedImage(db, actor, env, conversationId, file.id);
    const { id: fileId, expiresAt } = row;
    async function saveRendition(digest: string, rendition: UnifiedAttachmentResult,
      info: Parameters<typeof protectAttachmentResult>[4]) {
      const protectedResult = await protectAttachmentResult({ ...scope, questionHash: digest }, expiresAt, rendition, encryption, info);
      const saved = await db.prepare(`INSERT INTO ds_unified_attachment_vision_results
      (file_id,question_hash,parser_revision,key_version,nonce,ciphertext,expires_at)
      SELECT ?5,?6,1,?7,?8,?9,?10 WHERE EXISTS (SELECT 1 FROM conversations c WHERE c.id=?4 AND ${owner} AND ${entitlement}
        AND c.deleted_at IS NULL AND c.archived_at IS NULL) ON CONFLICT DO NOTHING RETURNING file_id`)
        .bind(actor.tokenDigest, unixTime(), actor.userId, conversationId, fileId, digest, protectedResult.keyVersion,
          protectedResult.nonce, protectedResult.ciphertext, expiresAt).first<string>("file_id");
      if (saved !== fileId || !await canDispatch()) throw unavailable();
    }

    const { videoFormat } = file;
    if (videoFormat) {
      if (!videoCaptureAvailable(env, actor) || content.bytes > videoEvidenceLimits.wireBytes) throw unavailable();
      const connection = await readConnection(db, "deepseek");
      if (!connection || connection.state !== "enabled") throw new GenerationError("VIDEO_ANALYSIS_UNAVAILABLE", 503);
      const apiKey = await decryptCredential(env, "deepseek", connection);
      const audioDigest = await imageQuestionHash(env, scope, requestSalt, "video-asr");
      const analysis = await analyzeVideoEvidence({
        db, accountId: actor.userId, fileId: row.id, sourceDigest: audioDigest, questionDigest: questionHash,
        question, apiKey, evidence: await readConversationVideo(db, actor, env, conversationId, row.id, content, question, signal, options?.progress),
        charging: ports.charging, signal, progress: options?.progress,
        contextBytes: options ? Math.floor(options.contextBytes / attachments.visionFiles.length) : undefined,
        fetcher: ports.fetch, canDispatch: async () => {
          if (!await canDispatch()) return false;
          const current = await readConnection(db, "deepseek");
          return current?.state === "enabled" && current.credentialRevision === connection.credentialRevision;
        },
        readPart: async part => {
          if (temporary) return null;
          const stored = await cachedResult(part.cacheDigest);
          if (!stored || await toolChargeState(db, actor.userId, part.key) !== "settled") return null;
          const rendition = await openAttachmentRendition(env, { ...scope, questionHash: part.cacheDigest },
            { mode: "vision", ...stored }, true);
          if (rendition.mode !== "vision" || rendition.media !== "video") throw unavailable();
          const value = JSON.parse(rendition.text) as VideoPartValue;
          if (typeof value.text !== "string" || typeof value.partial !== "boolean"
            || part.kind === "video_asr" && !Number.isSafeInteger(value.durationMs)) throw unavailable();
          return value;
        },
        savePart: async (part, value, receipt) => {
          if (temporary) return;
          await saveRendition(part.cacheDigest, { mode: "vision", media: "video", text: JSON.stringify(value), partial: value.partial }, {
            name: row.name, format: videoFormat, ...(part.kind === "video_frames" ? { question } : {}), receipt,
            video: { tool: part.kind, locations: part.locations },
          });
        },
      });
      results.push({ name: row.name, text: analysis.text });
    } else {
      const parsed = await parseUnifiedAttachment(db, env,
        { id: row.id, userId: actor.userId, contentHash: row.contentHash, kind: "image", format: row.format, mime, content },
        signal, canDispatch, ports, { text: question, hash: questionHash });
      if (!temporary) await saveRendition(questionHash, parsed.result,
        { name: row.name, format: row.format, question, receipt: parsed.receipt });
      results.push({ name: row.name, text: attachmentResultText(parsed.result) });
    }
  }
  return { ...attachments, visionFiles: undefined, unifiedTextFiles: results };
}

export function attemptFileWrites(db: D1Database, requestId: string, attachmentIds: readonly string[]) {
  if (!attachmentIds.length) return [];
  return [db.prepare(`INSERT INTO chat_history_attempt_files(attempt_id,file_id,position)
    SELECT ?1,value,CAST(key AS INTEGER)+1 FROM json_each(?2) WHERE changes()=1
      AND EXISTS (SELECT 1 FROM chat_history_attempts WHERE id=?1 AND state='pending')`)
    .bind(requestId, JSON.stringify(attachmentIds))];
}

function storedAttachmentResult(result: UnifiedAttachmentResult): UnifiedAttachmentResult {
  if (result.mode !== "ocr") {
    const clipped = boundedAttachmentText(result.text);
    return { ...result, text: clipped.text, partial: result.partial || clipped.partial };
  }
  let remaining = 40 * 1024;
  const pages: typeof result.pages = [];
  for (const page of result.pages) {
    if (!remaining) break;
    const clipped = boundedAttachmentText(page.text, remaining);
    remaining -= clipped.bytes;
    pages.push({ ...page, text: clipped.text, partial: page.partial || clipped.partial });
    if (clipped.partial) break;
  }
  return { ...result, pages, partial: result.partial || pages.length !== result.pages.length || pages.some(page => page.partial) };
}

export function uploadConversationFile(db: D1Database, actor: EligibilityActor, env: ChatFileEnvironment,
  model: ResolvedModel, conversationId: string, id: string, filename: string, content: ArrayBuffer | ChatFileSource, signal: AbortSignal,
  stagedLease?: string, ports?: UnifiedAttachmentPorts, libraryId?: string) {
  return storeConversationFile(db, actor, env, model, conversationId, id, filename, content, signal, stagedLease, ports, libraryId);
}

export function uploadPublicLocalAttachment(db: D1Database, actor: EligibilityActor, env: ChatFileEnvironment,
  conversationId: string, id: string, filename: string, content: ArrayBuffer, signal: AbortSignal) {
  if (!localFilesConfigured(env)) throw new GenerationError("FILE_DISABLED", 403);
  return storeConversationFile(db, actor, env, null, conversationId, id, filename, content, signal);
}

async function storeConversationFile(db: D1Database, actor: EligibilityActor, env: ChatFileEnvironment,
  model: ResolvedModel | null, conversationId: string, id: string, filename: string, content: ArrayBuffer | ChatFileSource, signal: AbortSignal,
  stagedLease?: string, ports?: UnifiedAttachmentPorts, libraryId?: string) {
  const temporary = await isTemporaryAttachmentScope(db, conversationId);
  if (temporary) {
    if (libraryId || !stagedLease || !unifiedAttachmentsEnabled(env, actor)) throw new GenerationError("FILE_DISABLED", 403);
    await assertTemporaryAttachmentScope(db, actor, conversationId);
  }
  const eligibleConversation = await readConversation(db, actor, conversationId);
  if (eligibleConversation.archivedAt || (eligibleConversation.role && eligibleConversation.role.status !== "active")) {
    throw new GenerationError("HISTORY_READ_ONLY", 409);
  }
  if (model) {
    const staff = await query(db, actor, "SELECT 1 WHERE ?1 IS NOT NULL AND ?2>0 AND " + staffRole).first();
    if (!fileCapability(model.snapshot, env, Boolean(staff), ports, actor)) throw new GenerationError("FILE_DISABLED", 403);
  }
  const uploadRole = model && !sponsoredAttachmentsEnabled(env, actor) ? staffRole : "1=1";
  const unified = !model || unifiedAttachmentsEnabled(env, actor);
  if (unified && !await hasUnifiedAttachments(db)) throw new GenerationError("FILE_UNAVAILABLE", 503);
  const adapter = !model || unified ? "deepseek_pro_text" : fileAdapter(model)!;
  const storageModelId = !model || unified ? unifiedAttachmentModelId : model.id;
  const storageRevision = !model || unified ? unifiedAttachmentRevision : model.credentialRevision;
  if (!await hasFileHistory(db)) throw new GenerationError("FILE_UNAVAILABLE", 503);
  const adapters = await hasFileAdapters(db);
  if (!adapters && adapter !== "deepseek_flash") throw new GenerationError("FILE_DISABLED", 403);
  const streaming = !(content instanceof ArrayBuffer);
  const stageInstalled = await hasStagedChatFiles(db);
  const formats = unified ? unifiedFormats(unifiedAttachmentPaid(ports), streaming && stageInstalled) : formatsForAdapter(adapter);
  const limits = model ? fileTransportLimits(model, formats, env, streaming && stageInstalled, ports, actor) : localUploadLimits;
  const byteLength = streaming ? content.bytes : content.byteLength;
  if (streaming && (!stagedLease && !libraryId || !limits.chunkBytes)) throw new GenerationError("FILE_DISABLED", 403);
  if (byteLength > limits.maxBytes) throw new GenerationError("FILE_LIMIT", 413);
  if (!model && !localUploadBytes[identifyChatFileName(filename).format]) throw new GenerationError("FILE_FORMAT_UNSUPPORTED", 415);
  const video = videoCaptureAvailable(env, actor) && streaming && stageInstalled ? stagedVideoName(filename) : undefined;
  let videoBatch: Awaited<ReturnType<typeof readStagedVideoEvidence>>["batch"];
  let videoDuration: number | undefined;
  if (video && streaming) {
    if (byteLength > videoEvidenceLimits.wireBytes) throw new GenerationError("VIDEO_RESULT_LIMIT", 413);
    signal.throwIfAborted();
    const evidence = await readStagedVideoEvidence(content, signal);
    videoBatch = evidence.batch;
    videoDuration = evidence.durationMs;
    if (videoBatch && (!await hasVideoEvidenceBatches(db) || (videoBatch.ordinal === 0) !== (videoBatch.groupId === id))) {
      throw new GenerationError("VIDEO_FORMAT_UNSUPPORTED", 415);
    }
  }
  const detected = video ? { name: video.name, kind: "image" as const, format: "jpg" as const,
    purpose: "user_data" as const, mime: "application/json" }
    : streaming ? await detectStagedChatFile(filename, content, signal) : unified
    ? await detectStagedChatFile(filename, {
      bytes: content.byteLength,
      stream: () => new Blob([content]).stream(),
      read: async (offset, length) => new Uint8Array(content, offset, length),
    }, signal) : detectChatFile(filename, content);
  const formatLimit = video ? videoEvidenceLimits.wireBytes : limits.maxBytesByFormat[detected.format];
  if (!formatLimit) throw new GenerationError("FILE_FORMAT_UNSUPPORTED", 415);
  if (byteLength > formatLimit) throw new GenerationError("FILE_LIMIT", 413);
  const local = adapter === "deepseek_pro_text";
  if (local && !unified && !await hasProDocumentFiles(db)) throw new GenerationError("FILE_DISABLED", 403);
  const gemini = adapter === "gemini_files";
  const lifetime = local ? localFileLifetime : gemini ? geminiFileUncertainLifetime : providerFileUncertainLifetime;
  const purpose = gemini ? "user_data" : detected.purpose;
  if (unified) await clearExpiredUnifiedResults(db);
  else if (local) await clearExpiredLocalText(db);
  const hash = streaming ? await hashChatFileSource(content, signal)
    : base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", content)));
  const previous = await fileRow(db, actor, conversationId, id, adapters);
  if (previous) {
    if (previous.contentHash !== hash || previous.modelId !== storageModelId || previous.adapter !== adapter || previous.name !== detected.name) {
      throw new GenerationError("IDEMPOTENCY_CONFLICT", 409);
    }
    return { file: await viewManagedFile(db, previous), duplicate: true };
  }
  const roleScope = eligibleConversation.role ? " AND EXISTS (SELECT 1 FROM ds_roles r WHERE r.id=c.role_ref" +
    " AND r.user_id=c.user_id AND r.status='active')" : "";
  const temporaryScope = temporary
    ? " AND EXISTS (SELECT 1 FROM ds_temporary_attachment_scopes s WHERE s.conversation_id=c.id AND s.expires_at>?2)" : "";
  const scope = `EXISTS (SELECT 1 FROM conversations c WHERE c.id=?4 AND ${owner}
    AND c.archived_at IS NULL AND c.deleted_at IS NULL${roleScope}${temporaryScope})`;
  const cleanup = query(db, actor, `UPDATE chat_history_files SET state='expired',provider_id=NULL
    WHERE conversation_id=?4 AND user_id=?3 AND expiry_unverified=0 AND expires_at<=?2 AND state IN ${liveFile} AND ${scope}`, conversationId);
  const stageGate = (leaseParameter: string) => stagedLease ? `AND EXISTS (
      SELECT 1 FROM chat_file_uploads u JOIN ds_models m ON m.id=u.model_id
        JOIN ds_model_connections c ON c.provider=m.provider
      WHERE u.id=?5 AND u.conversation_id=?4 AND u.user_id=?3 AND u.state='processing'
        AND m.revision=u.model_revision AND c.credential_revision=u.credential_revision
        AND m.enabled=1 AND m.available=1 AND m.removed=0 AND c.state='enabled'
        AND u.expires_at>?2 AND u.lease_until>?2 AND u.lease_token=${leaseParameter}
    )` : "";
  const legacyStageGate = stageInstalled && !stagedLease && !libraryId ? `AND NOT EXISTS (
    SELECT 1 FROM chat_file_uploads u WHERE u.id=?5
  )` : "";
  const reserve = query(db, actor, `INSERT INTO chat_history_files(id,conversation_id,user_id,model_id,credential_revision,
    content_hash,name,kind,format,bytes,purpose,created_at,expires_at${adapters ? ",adapter" : ""})
    SELECT ?5,?4,?3,?6,?7,?8,?9,?10,?11,?12,?13,?2,?2+?14${adapters ? ",?15" : ""} WHERE ${scope} AND ${uploadRole}
      ${stageGate(adapters ? "?16" : "?15")} ${legacyStageGate}
      ON CONFLICT DO NOTHING`, conversationId, id, storageModelId, storageRevision, hash, detected.name,
  detected.kind, unified && additionalChatFileFormat(detected.name) ? "txt" : detected.format,
  byteLength, purpose, lifetime, ...(adapters ? [adapter] : []), ...(stagedLease ? [stagedLease] : []));
  const link = libraryId ? query(db, actor, `INSERT INTO ds_library_attachment_links(attachment_id,file_id)
    SELECT ?5,?6 WHERE EXISTS (SELECT 1 FROM chat_history_files WHERE id=?5 AND user_id=?3 AND conversation_id=?4
      AND state='processing' AND dispatched_at IS NULL AND content_hash=?7 AND ?2>0 AND ?1 IS NOT NULL)
    ON CONFLICT DO NOTHING`, conversationId, id, libraryId, hash) : undefined;
  const [, reservation, linked] = await db.batch([cleanup, reserve, ...(link ? [link] : [])]);
  if (reservation.meta.changes !== 1) {
    const raced = await fileRow(db, actor, conversationId, id, adapters);
    if (raced && (raced.contentHash !== hash || raced.modelId !== storageModelId || raced.adapter !== adapter || raced.name !== detected.name)) {
      throw new GenerationError("IDEMPOTENCY_CONFLICT", 409);
    }
    const same = raced ?? await query(db, actor, `SELECT ${fileFields(adapters)} FROM chat_history_files f
      JOIN conversations c ON c.id=f.conversation_id WHERE ${owner} AND c.id=?4 AND f.user_id=?3
        AND f.model_id=?5 AND f.credential_revision=?6 AND f.content_hash=?7 AND f.purpose=?8 AND f.state IN ${liveFile}`,
    conversationId, storageModelId, storageRevision, hash, purpose).first<FileRow>();
    if (same) return { file: await viewManagedFile(db, same), duplicate: true };
    throw new GenerationError("FILE_LIMIT", 429);
  }

  const failUndispatched = () => db.prepare("UPDATE chat_history_files SET state='failed'" +
    " WHERE id=? AND user_id=? AND state='processing' AND dispatched_at IS NULL").bind(id, actor.userId).run();
  if (link && linked?.meta.changes !== 1) {
    await failUndispatched();
    throw new GenerationError("FILE_UNAVAILABLE", 409);
  }
  if (signal.aborted || model && !await isCurrentModel(db, actor, model)) {
    await failUndispatched();
    throw new GenerationError("FILE_UNAVAILABLE", 409);
  }
  const needsParseHold = !unified && streaming && !gemini && purpose === "text_recognition" && byteLength > chatFileLimits.bytes;
  const reservationSql = `INSERT INTO chat_file_parse_holds(file_id,user_id,created_at,reserved_micros,state)
    SELECT ?5,?3,?2,?6,'held' WHERE ${scope} AND ${staffRole} ${stageGate("?8")}
      AND EXISTS (SELECT 1 FROM chat_history_files f WHERE f.id=?5 AND f.state='processing' AND f.dispatched_at IS NULL)
      AND coalesce((SELECT SUM(h.reserved_micros) FROM chat_file_parse_holds h WHERE h.created_at>?2-86400
        AND h.state<>'released'),0)<=?7-?6 ON CONFLICT DO NOTHING`;
  const claim = query(db, actor, `UPDATE chat_history_files SET dispatched_at=?2,expires_at=?2+?6,expiry_unverified=?8,
    billing_status=CASE WHEN ?7=1 THEN 'not_billable' WHEN purpose='text_recognition'
      THEN 'possible_charge' ELSE 'not_separately_billed' END
    WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND state='processing' AND dispatched_at IS NULL
      AND ${scope} AND ${uploadRole} ${stageGate("?9")}
      ${needsParseHold ? "AND EXISTS (SELECT 1 FROM chat_file_parse_holds WHERE file_id=?5 AND state='held')" : ""}
      RETURNING dispatched_at`, conversationId, id, lifetime, Number(local), Number(gemini), ...(stagedLease ? [stagedLease] : []));
  const settleParseHold = (state: "released" | "unconfirmed") => db.prepare(
    "UPDATE chat_file_parse_holds SET state=?2 WHERE file_id=?1 AND state IN ('held','dispatched')"
  ).bind(id, state).run();
  const dispatchedAt = needsParseHold ? (await db.batch<{ dispatched_at: number }>([
    query(db, actor, reservationSql, conversationId, id, parseReservationMicros, parseDailyBudget(env), stagedLease!),
    claim,
    db.prepare(`UPDATE chat_file_parse_holds SET state='dispatched' WHERE file_id=?1 AND state='held'
      AND EXISTS (SELECT 1 FROM chat_history_files WHERE id=?1 AND dispatched_at IS NOT NULL)`).bind(id),
  ]))[1].results[0]?.dispatched_at ?? null : await claim.first<number>("dispatched_at");
  if (dispatchedAt === null) {
    await failUndispatched();
    if (needsParseHold) {
      await settleParseHold("released");
      throw new GenerationError("FILE_PARSE_BUDGET", 429);
    }
    throw new GenerationError("FILE_UNAVAILABLE", 409);
  }

  if (unified) {
    let expiresAt = dispatchedAt + lifetime;
    let archiveWriter: Awaited<ReturnType<typeof beginOcrArchive>> | undefined;
    const markUnready = (uncertain: boolean, charge: "settled" | "unconfirmed" | "no_charge") => db.prepare(`UPDATE chat_history_files SET state=?3,billing_status=?4
      WHERE id=?1 AND user_id=?2 AND state='processing'`)
      .bind(id, actor.userId, uncertain ? "unknown" : "failed", charge === "settled" ? "parse_usage_unconfirmed"
        : charge === "unconfirmed" ? "possible_charge" : "not_billable").run();
    const canDispatch = async () => (!libraryId || await linkedLibraryFileId(db, actor, id) === libraryId) && Boolean(await query(db, actor,
      `SELECT 1 WHERE ${scope} AND ${uploadRole} ${stageGate("?6")} AND EXISTS (
        SELECT 1 FROM chat_history_files WHERE id=?5 AND user_id=?3 AND conversation_id=?4
          AND state='processing' AND expires_at>?2 AND dispatched_at IS NOT NULL
      )`, conversationId, id, ...(stagedLease ? [stagedLease] : [])).first());
    try {
      if (detected.kind === "image" && libraryId && !video) {
        const acquired = await query(db, actor, `UPDATE chat_history_files SET state='ready',provider_id=?6,billing_status='not_billable'
          WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND state='processing' AND ${scope} AND ${uploadRole}
            AND EXISTS (SELECT 1 FROM ds_library_attachment_links l JOIN ds_library_files d ON d.id=l.file_id
              WHERE l.attachment_id=?5 AND d.user_id=?3 AND d.state='ready') RETURNING id`,
        conversationId, id, localFileId(id)).first<string>("id");
        const saved = acquired && await fileRow(db, actor, conversationId, id, adapters);
        if (!saved) throw new GenerationError("FILE_UNAVAILABLE", 409);
        return { file: await viewManagedFile(db, saved) };
      }
      if (detected.kind === "image") {
        const batchWrite = videoBatch ? [query(db, actor, `INSERT INTO ds_video_evidence_batches
          (group_id,attachment_id,ordinal,batch_count,start_ms,end_ms,duration_ms)
          SELECT ?7,?5,?8,?9,?10,?11,?12 WHERE ${scope} AND ${uploadRole} ${stageGate("?6")}`,
        conversationId, id, stagedLease ?? null, videoBatch.groupId, videoBatch.ordinal, videoBatch.count,
        videoBatch.startMs, videoBatch.endMs, videoDuration!)] : [];
        const [source, acquired, finalized] = await db.batch([
          ...batchWrite,
          query(db, actor, `INSERT INTO ds_unified_attachment_sources(file_id,upload_id)
            SELECT ?5,?5 WHERE ${scope} AND ${uploadRole} ${stageGate("?6")}`,
          conversationId, id, stagedLease ?? null),
          query(db, actor, `UPDATE chat_history_files SET state='ready',provider_id=?6,billing_status='not_billable',
            expires_at=(SELECT u.expires_at FROM chat_file_uploads u WHERE u.id=?5)
            WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND state='processing' AND ${scope} AND ${uploadRole} ${stageGate("?7")}
              AND EXISTS (SELECT 1 FROM ds_unified_attachment_sources WHERE file_id=?5)`, conversationId, id, localFileId(id),
          stagedLease ?? null),
          query(db, actor, `UPDATE chat_file_uploads SET state='complete',result_file_id=?5,lease_token=NULL,lease_until=0
            WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND lease_token=?6 AND state='processing' AND ${scope} AND ${uploadRole}
              AND EXISTS (SELECT 1 FROM chat_history_files WHERE id=?5 AND state='ready')`, conversationId, id, stagedLease ?? null),
        ]).then(writes => videoBatch ? writes.slice(1) : writes);
        if (source.meta.changes !== 1 || acquired.meta.changes !== 1 || finalized.meta.changes !== 1) throw new GenerationError("FILE_UNAVAILABLE", 409);
        const saved = await fileRow(db, actor, conversationId, id, adapters);
        if (!saved) throw new GenerationError("FILE_UNAVAILABLE", 409);
        return { file: await viewManagedFile(db, saved) };
      }
      // Fail before a billed call if the server cannot protect a new rendition.
      const encryption = await modelMasterEncryptionKey(env);
      const archiveInstalled = await hasOcrArchives(db);
      const retainText = archiveInstalled && !libraryId && Boolean(stagedLease)
        && detected.kind === "text" && byteLength > proFileLimits.extractedBytes;
      if (retainText) {
        const stagedExpiry = await query(db, actor, `UPDATE chat_history_files SET expires_at=(
          SELECT u.expires_at FROM chat_file_uploads u WHERE u.id=?5
        ) WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND state='processing'
          AND ${scope} ${stageGate("?6")}
          RETURNING expires_at`, conversationId, id, stagedLease!).first<number>("expires_at");
        if (!stagedExpiry) throw new GenerationError("FILE_UNAVAILABLE", 409);
        expiresAt = stagedExpiry;
      }
      const coordinates = { scope: libraryId ? "library" as const : "staged" as const,
        fileId: libraryId ?? id, contentHash: hash };
      const archived = archiveInstalled && detected.kind === "document"
        ? await readOcrArchive(db, actor, env, coordinates) : null;
      const cached = archived ? await previewOcrArchive(archived)
        : libraryId ? await readLibraryRendition(db, actor, env, libraryId, hash) : null;
      if (!cached && archiveInstalled && detected.kind === "document" && env.DS_CHAT_FILE_STAGING) {
        archiveWriter = await beginOcrArchive(db, actor, env.DS_CHAT_FILE_STAGING, coordinates, encryption);
      }
      const parsed = cached ? { result: cached, receipt: null } : await parseUnifiedAttachment(db, env,
        { id, userId: actor.userId, contentHash: hash, ...detected, content, retainFullResult: Boolean(libraryId),
          writeOcrPage: archiveWriter?.write }, signal, canDispatch, ports);
      if (archiveWriter) {
        if (!await canDispatch()) throw new GenerationError("FILE_UNAVAILABLE", 409);
        await archiveWriter.finish(expiresAt);
      } else if (libraryId && !cached) {
        await saveLibraryRendition(db, actor, env, libraryId, hash, parsed.result, encryption);
      }
      const protectedResult = await protectAttachmentResult({ userId: actor.userId, conversationId, fileId: id, contentHash: hash },
        expiresAt, libraryId ? storedAttachmentResult(parsed.result) : parsed.result, encryption, { name: detected.name, format: detected.format, receipt: parsed.receipt });
      const rawSource = retainText ? query(db, actor, `INSERT INTO ds_unified_attachment_sources(file_id,upload_id)
        SELECT ?5,?5 WHERE ${scope} AND ${uploadRole} ${stageGate("?6")}`, conversationId, id, stagedLease!) : null;
      const batch = await db.batch([
        ...(rawSource ? [rawSource] : []),
        db.prepare(`INSERT INTO ds_unified_attachment_results(file_id,parser_revision,mode,key_version,nonce,ciphertext,expires_at,part_count)
          SELECT ?5,1,?6,?7,?8,?9,?10,?11 WHERE ${scope} AND ${uploadRole} ${stageGate("?12")} AND EXISTS (
            SELECT 1 FROM chat_history_files WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND state='processing'
          )`).bind(actor.tokenDigest, unixTime(), actor.userId, conversationId, id, protectedResult.mode, protectedResult.keyVersion,
        protectedResult.nonce, protectedResult.ciphertext, expiresAt, protectedResult.parts.length, ...(stagedLease ? [stagedLease] : [])),
        ...protectedResult.parts.map(({ nonce, ciphertext }, index) => db.prepare(`INSERT INTO ds_unified_attachment_result_parts(file_id,part,nonce,ciphertext)
          SELECT ?1,?2,?3,?4 WHERE EXISTS (SELECT 1 FROM ds_unified_attachment_results WHERE file_id=?1)`)
          .bind(id, index + 1, nonce, ciphertext)),
        query(db, actor, `UPDATE chat_history_files SET state='ready',provider_id=?6,billing_status=?7
          WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND state='processing' AND ${scope} AND ${uploadRole} ${stageGate("?8")}
            AND EXISTS (SELECT 1 FROM ds_unified_attachment_results WHERE file_id=?5)`, conversationId, id, localFileId(id),
        parsed.receipt?.state === "settled" ? "parse_usage_unconfirmed" : "not_billable", ...(stagedLease ? [stagedLease] : [])),
      ]);
      if (batch.some(step => step.meta.changes !== 1)) throw new GenerationError("FILE_UNAVAILABLE", 409);
    } catch (error) {
      await archiveWriter?.discard().catch(() => undefined);
      const uncertain = error instanceof GenerationError && error.code === "FILE_PARSE_PENDING";
      const charge = ports ? await toolChargeState(db, actor.userId, id) : "no_charge";
      await markUnready(uncertain, charge);
      if (!uncertain) throw error;
    }
    const saved = await fileRow(db, actor, conversationId, id, adapters);
    if (!saved) throw new GenerationError("FILE_UNAVAILABLE", 409);
    return { file: await viewManagedFile(db, saved) };
  }

  if (!model) throw new GenerationError("FILE_UNAVAILABLE", 409);
  if (local && !streaming && isProFileFormat(detected.format)) {
    const failLocal = () => db.prepare("UPDATE chat_history_files SET state='failed' WHERE id=? AND user_id=? AND state='processing'")
      .bind(id, actor.userId).run();
    let encrypted: Awaited<ReturnType<typeof parseAndProtectText>>;
    try {
      encrypted = await parseAndProtectText(model, { userId: actor.userId, conversationId, fileId: id },
        detected.format, content, signal);
      if (signal.aborted || !await isCurrentModel(db, actor, model)) throw new GenerationError("FILE_UNAVAILABLE", 409);
    } catch (error) {
      await failLocal();
      throw error;
    }
    const [, savedText] = await db.batch([
      db.prepare(`INSERT INTO chat_history_file_text(file_id,nonce,ciphertext,expires_at,parser_revision)
        SELECT ?5,?6,?7,?8,2 WHERE ${scope} AND ${staffRole} AND EXISTS (
          SELECT 1 FROM chat_history_files WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND state='processing'
        )`).bind(actor.tokenDigest, unixTime(), actor.userId, conversationId, id, encrypted.nonce, encrypted.ciphertext,
      dispatchedAt + lifetime),
      query(db, actor, `UPDATE chat_history_files SET state='ready',provider_id=?6
        WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND state='processing' AND ${scope} AND ${staffRole}
          AND EXISTS (SELECT 1 FROM chat_history_file_text WHERE file_id=?5)`, conversationId, id, localFileId(id)),
    ]);
    if (savedText.meta.changes !== 1) await failLocal();
    const saved = await fileRow(db, actor, conversationId, id, adapters);
    if (!saved) throw new GenerationError("FILE_UNAVAILABLE", 409);
    return { file: await viewManagedFile(db, saved) };
  }
  // Native text_recognition is a separately billable upload. Its file receipt
  // confirms transfer, but may omit both the number of pages and the debit.
  const callId = "file_" + id;
  let parseDispatched = false;
  let parseHttpStatus: number | undefined;
  let parseRequestId: string | null = null;
  const parseTransport: typeof fetch = async (url, init) => {
    await beginSupplierCall(db, { id: callId, requestId: id, sourceId: id, accountId: actor.userId, provider: "deepseek",
      model: null, activity: "parse", funding: "admin_supplier", reservationId: needsParseHold ? id : null });
    parseDispatched = true;
    const response = await fetch(url, init);
    parseHttpStatus = response.status;
    parseRequestId = supplierIdentifier(response.headers.get("x-request-id"), [model.apiKey]);
    return response;
  };
  const provider = gemini
    ? await uploadGeminiFile(model.apiKey, { id, dispatchedAt, bytes: byteLength, mime: geminiFileMime(detected.format)!,
      contentHash: hash }, content, signal)
    : await uploadDeepSeekFile(model.apiKey, { id, ...detected, dispatchedAt, bytes: byteLength },
      content, detected.mime, signal, purpose === "text_recognition" ? parseTransport : fetch);
  if (parseDispatched) await finishSupplierCall(db, callId, { status: signal.aborted ? "canceled" : "file" in provider ? "completed" : "failed",
    requestId: parseRequestId, rawUsage: { http_status: parseHttpStatus, purpose: "text_recognition" } });
  if (needsParseHold) await settleParseHold(provider.state === "failed" ? "released" : "unconfirmed");
  const receipt = "file" in provider ? provider.file : null;
  const billing = provider.state === "failed" ? "not_billable" : purpose === "user_data" ? "not_separately_billed"
    : receipt ? "parse_usage_unconfirmed" : "possible_charge";
  // Cleanup may have independently attributed the file while upload was still
  // waiting for its response. A missing upload receipt must not erase that evidence.
  await db.prepare(`UPDATE chat_history_files SET state=CASE
    WHEN state='delete_pending' AND ?2='failed' AND provider_id IS NULL THEN 'deleted'
    WHEN state='delete_pending' THEN 'delete_pending' ELSE ?2 END,
    provider_id=coalesce(?3,provider_id),expires_at=coalesce(?4,expires_at),
    billing_status=CASE WHEN ?3 IS NULL AND provider_id IS NOT NULL THEN billing_status ELSE ?5 END,
    expiry_unverified=CASE WHEN ?3 IS NULL THEN expiry_unverified ELSE ?6 END
    WHERE id=?1 AND state IN ('processing','delete_pending')`).bind(id, provider.state, receipt?.id ?? null,
  receipt?.expiresAt ?? null, billing, Number(receipt?.expiresAt === null)).run();
  const saved = await fileRow(db, actor, conversationId, id, adapters);
  if (!saved) throw new GenerationError("FILE_UNAVAILABLE", 409);
  const file = saved.status === "delete_pending" && receipt
    ? await deleteConversationFile(db, actor, env, conversationId, id) : await viewManagedFile(db, saved);
  return { file };
}

export async function deleteConversationFile(db: D1Database, actor: EligibilityActor, env: ChatFileEnvironment, conversationId: string,
  id: string): Promise<ChatFile> {
  if (!await hasFileHistory(db)) throw new GenerationError("FILE_UNAVAILABLE", 404);
  const adapters = await hasFileAdapters(db);
  const previous = await fileRow(db, actor, conversationId, id, adapters);
  if (!previous) throw new GenerationError("FILE_UNAVAILABLE", 404);
  const before = await viewManagedFile(db, previous);
  const cleanImage = () => previous.modelId === unifiedAttachmentModelId && (previous.kind === "image" || previous.kind === "text") && env.DS_CHAT_FILE_STAGING
    ? cleanupChatUploads(db, env.DS_CHAT_FILE_STAGING, id).catch(() => undefined) : Promise.resolve();
  if (before.status === "expired") {
    await db.prepare(`UPDATE chat_history_files SET state='expired',provider_id=NULL WHERE id=?
      AND user_id=? AND expiry_unverified=0 AND expires_at<=unixepoch()`).bind(id, actor.userId).run();
    await cleanImage();
    return before;
  }
  if (before.status === "deleted") {
    await cleanImage();
    return before;
  }
  const row = await query(db, actor, `UPDATE chat_history_files SET
    state=CASE WHEN dispatched_at IS NULL OR state='failed' OR ?6=1 THEN 'deleted' ELSE 'delete_pending' END,
    provider_id=CASE WHEN ?6=1 THEN NULL ELSE provider_id END,
    delete_lease_until=?2+30
    WHERE id=?5 AND user_id=?3 AND conversation_id=?4 AND coalesce(delete_lease_until,0)<=?2 AND state NOT IN ('deleted','expired')
      AND NOT ${anyAttachmentInFlight} AND EXISTS (
        SELECT 1 FROM conversations c WHERE c.id=?4 AND ${owner}
      ) RETURNING id`, conversationId, id, Number(previous.adapter === "deepseek_pro_text")).first();
  const pending = await fileRow(db, actor, conversationId, id, adapters);
  if (!pending) throw new GenerationError("FILE_UNAVAILABLE", 404);
  if (!row) {
    if (pending.status === "deleted" || pending.status === "delete_pending") return viewManagedFile(db, pending);
    throw new GenerationError("FILE_BUSY", 409);
  }
  if (pending.status === "deleted") {
    await cleanImage();
    return viewManagedFile(db, pending);
  }
  await finishSupplierFileDeletion(db, env, pending);
  const saved = await fileRow(db, actor, conversationId, id, adapters);
  if (!saved) throw new GenerationError("FILE_UNAVAILABLE", 404);
  return viewManagedFile(db, saved);
}

async function finishSupplierFileDeletion(db: D1Database, env: ChatFileEnvironment, pending: FileRow) {
  if (!task15ExistingFileCleanupAllowed(env)) return false;
  const { id } = pending;
  let removed = false;
  try {
    const provider = pending.adapter === "gemini_files" ? "google" : "deepseek";
    const connection = await readConnection(db, provider);
    if (connection?.ciphertext && connection.credentialRevision === pending.credentialRevision) {
      const key = await decryptCredential(env, provider, connection);
      if (provider === "google") {
        const receipt = await deleteGeminiFile(key, pending.providerId ?? geminiFileId(id));
        removed = receipt === "deleted" || (receipt === "absent" && (
          pending.providerId !== null || pending.createdAt + staleUpload <= unixTime()));
      } else {
        const found = !pending.providerId && pending.dispatchedAt ? await findDeepSeekFile(key,
          { ...pending, dispatchedAt: pending.dispatchedAt }) : null;
        if (found) {
          await db.prepare(`UPDATE chat_history_files SET provider_id=?2,expiry_unverified=?3,
            expires_at=coalesce(?4,expires_at),
            billing_status=CASE WHEN purpose='text_recognition' THEN 'parse_usage_unconfirmed' ELSE billing_status END
            WHERE id=?1 AND state='delete_pending'`)
            .bind(id, found.id, Number(found.expiresAt === null), found.expiresAt).run();
        }
        const providerId = pending.providerId ?? found?.id;
        removed = typeof providerId === "string" && await deleteDeepSeekFile(key, providerId);
      }
    }
  } catch { /* Keep the operation pending when the supplier deletion cannot be verified. */ }
  await db.prepare(`UPDATE chat_history_files SET delete_lease_until=NULL,state=CASE WHEN ?2=1 THEN 'deleted' ELSE state END,
    provider_id=CASE WHEN ?2=1 THEN NULL ELSE provider_id END WHERE id=?1 AND state='delete_pending'`)
    .bind(id, Number(removed)).run();
  return removed;
}

// This path runs after the Aeris erasure has revoked the user's sessions.
// It shares supplier deletion and acknowledgement with an individual file deletion.
export async function eraseSupplierFiles(db: D1Database, env: ChatFileEnvironment, accountId: string) {
  const { results } = await db.prepare(`SELECT ${fileFields(true)} FROM chat_history_files f
    WHERE f.user_id=?1 AND (f.expiry_unverified=1 OR f.expires_at>unixepoch()) AND f.state IN ${liveFile}
      AND EXISTS (SELECT 1 FROM ds_account_erasures e WHERE e.user_id=f.user_id AND e.completed_at IS NULL)
    ORDER BY coalesce(f.status_checked_at,0),f.id LIMIT 4`).bind(accountId).all<FileRow>();
  await Promise.all(results.map(async pending => {
    const local = pending.adapter === "deepseek_pro_text" || pending.modelId === unifiedAttachmentModelId;
    const claimed = await db.prepare(`UPDATE chat_history_files SET
      state=CASE WHEN ?3=1 OR dispatched_at IS NULL THEN 'deleted' ELSE 'delete_pending' END,
      provider_id=CASE WHEN ?3=1 OR dispatched_at IS NULL THEN NULL ELSE provider_id END,
      delete_lease_until=unixepoch()+30,status_checked_at=unixepoch()
      WHERE id=?1 AND user_id=?2 AND coalesce(delete_lease_until,0)<=unixepoch()
        AND state IN ${liveFile} RETURNING state`).bind(pending.id, accountId, Number(local)).first<string>("state");
    if (claimed === "delete_pending") await finishSupplierFileDeletion(db, env, pending);
  }));
  return await db.prepare(`SELECT 1 FROM chat_history_files WHERE user_id=?
    AND (expiry_unverified=1 OR expires_at>unixepoch()) AND state IN ${liveFile} LIMIT 1`).bind(accountId).first() === null;
}

export async function deleteConversationFiles(db: D1Database, actor: EligibilityActor, env: ChatFileEnvironment, conversationId: string) {
  if (!await hasFileHistory(db)) return true;
  const { results } = await query(db, actor, `SELECT f.id FROM chat_history_files f JOIN conversations c ON c.id=f.conversation_id
    WHERE ${owner} AND c.id=?4 AND f.user_id=?3 AND (f.expiry_unverified=1 OR f.expires_at>?2)
      AND f.state IN ${liveFile}`,
  conversationId).all<{ id: string }>();
  const status = await Promise.all(results.map(({ id }) => deleteConversationFile(db, actor, env, conversationId, id)));
  return status.every(file => file.status === "deleted" || file.status === "expired");
}
