import { authorizeStorage, flushStorage, sharedStorage } from "../ds-files/shared-storage";
import type { HistoryImportedAttachment } from "../contracts/ds-history";
import { loadLegacyOriginals, loadOriginals, maxOriginalBytes, originalSiteRemaining, physicalOriginalBytes,
  readOwnedOriginal, reserveOriginal, finishOriginal, rejectOriginal, type OriginalScope } from "./attachment-ledger";
import type { DeepSeekV3Session } from "./deepseek-v3";
import { DeepSeekImportError } from "./errors";
import { historicalImageName } from "./image-validation";
import { actorQuery, importError, liveActor, renewImportLease, type ImportEnvironment, type VerifiedImportActor } from "./job-store";
import { originalHeaders, OriginalImageError, originalStorage, privateOriginalReader, readHistoricalOriginal,
  saveHistoricalOriginal } from "./original-storage";
import type { DeepSeekHistoryArchive } from "./preview";

type Failure = NonNullable<HistoryImportedAttachment["reason"]>;

function fileMetadata(value: unknown) {
  if (typeof value !== "object" || !value || !("files" in value) || !Array.isArray(value.files)) return [];
  return value.files.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || !entry || !("file_name" in entry) || typeof entry.file_name !== "string"
      || !("id" in entry) || typeof entry.id !== "string") return [];
    const bytes = "file_size" in entry && typeof entry.file_size === "number" && Number.isSafeInteger(entry.file_size)
      && entry.file_size >= 0 ? entry.file_size : null;
    const path = "export_path" in entry && typeof entry.export_path === "string" ? entry.export_path : null;
    return [{ name: entry.file_name, bytes, path, id: entry.id }];
  });
}

function discoverFiles(session: DeepSeekV3Session) {
  const entries = session.messages.flatMap(message => message.fragments.flatMap(fragment =>
    fragment.type === "FILE" && fragment.status === "recognized" ? fileMetadata(fragment.raw) : []));
  const paths = new Set<string>();
  return entries.filter(({ path }) => {
    if (!path) return true;
    if (paths.has(path)) return false;
    paths.add(path);
    return true;
  });
}

export async function sessionAttachments(auth: VerifiedImportActor, env: ImportEnvironment, session: DeepSeekV3Session,
  archive: DeepSeekHistoryArchive | null, scope?: OriginalScope) {
  const attachments = new Map<string, HistoryImportedAttachment>();
  const storage = originalStorage(env);
  const entries = discoverFiles(session);
  const hasPaths = entries.some(entry => entry.path);
  const checkCapacity = hasPaths && archive && storage;
  const [known, legacy, capacity] = hasPaths
    ? await Promise.all([
      loadOriginals(auth, session.id), loadLegacyOriginals(auth, session.id),
      checkCapacity ? originalSiteRemaining(auth, checkCapacity.limit, scope) : null,
    ]) : [[], [], null];
  if (checkCapacity && capacity === null) importError("IMPORT_PHASE_CHANGED");
  let remainingBytes = capacity ?? 0;
  const existing = new Map(known.map(row => [row.sourceFileId, row]));
  const old = new Map(legacy.map(row => [row.sourceFileId, row]));
  let missing = 0;
  let unsupported = 0;
  let recoverable = 0;
  let recovered = 0;
  let additional = 0;
  for (const entry of entries) {
    const original = entry.path ? archive?.attachment(session.id, entry.path, entry.id) : null;
    const image = historicalImageName(entry.name);
    const bytes = entry.bytes ?? original?.size ?? null;
    const row = existing.get(entry.id);
    const prior = old.get(entry.id);
    let reason: Failure | undefined;
    let downloadId: string | undefined;
    let estimated = false;
    if (image && row && row.name === image.name && row.mime === image.mime && row.bytes === bytes
      && ((row.state === "ready" && privateOriginalReader(env)) || (row.state === "staged" && row.jobId === scope?.id))) {
      downloadId = row.id;
    } else if (image && prior && prior.bytes === bytes && prior.mime === image.mime && prior.name === image.name) {
      downloadId = prior.id;
    } else if (image && row?.state === "failed" && !row.retryable && row.failure === "image_validation"
      && row.name === image.name && row.mime === image.mime && row.bytes === bytes) {
      reason = "image_validation";
    } else if (!original) {
      missing++;
    } else if (original.blocked || original.size > maxOriginalBytes) {
      reason = original.blocked ?? "size_limit";
    } else if (entry.bytes !== null && entry.bytes !== original.size) {
      reason = "size_mismatch";
    } else if (!image || !entry.id || entry.id.length > 256 || !original.size) {
      reason = "image_validation";
    } else if (!storage) {
      reason = "storage_disabled";
    } else if ((!scope || !row) && physicalOriginalBytes(original.size) > remainingBytes) {
      reason = "storage_limit";
    } else if (!scope) {
      remainingBytes -= physicalOriginalBytes(original.size);
      estimated = true;
      additional++;
    } else {
      const reservation = await reserveOriginal(auth, scope, {
        sourceFileId: entry.id, name: image.name, mime: image.mime, bytes: original.size,
      }, storage.limit);
      if ("reason" in reservation) {
        if (reservation.reason === "lease_lost") importError("IMPORT_PHASE_CHANGED");
        if (reservation.reason === "storage_limit" && reservation.remainingBytes !== undefined) {
          remainingBytes = reservation.remainingBytes;
        }
        reason = reservation.reason;
      } else if (reservation.write) {
        const file = reservation.original;
        let hash: string;
        try {
          if (await sharedStorage(auth.db)) await authorizeStorage(auth.db, env, auth.actor, "original", file.id);
          hash = await saveHistoricalOriginal(storage, file, image.format, await original.openStream(),
            () => renewImportLease(auth, scope));
        } catch (error) {
          const failure = error instanceof OriginalImageError ? "image_validation" : error instanceof DeepSeekImportError
            ? "archive_integrity" : "write_failed";
          const retryable = failure === "write_failed";
          if (!await rejectOriginal(auth, scope, file.id, file.objectKey, failure, retryable)) importError("IMPORT_PHASE_CHANGED");
          await flushStorage(auth.db, env, auth.actor.userId);
          if (retryable) importError("IMPORT_ATTACHMENT_RETRY", 503);
          return { pending: true as const };
        }
        if (!await finishOriginal(auth, scope, file.id, file.objectKey, hash)) importError("IMPORT_PHASE_CHANGED");
        return { pending: true as const };
      } else if (reservation.original.state === "failed") {
        const failure = reservation.original.failure;
        reason = failure === "image_validation" || failure === "archive_integrity" ? failure : "write_failed";
      } else {
        downloadId = reservation.original.id;
      }
    }
    if (reason) unsupported++;
    if (downloadId) recovered++;
    if (downloadId || estimated) recoverable++;
    if (entry.path) attachments.set(entry.path, {
      name: entry.name, bytes, status: downloadId ? "available" : reason ? "unsupported" : "missing",
      ...(reason ? { reason } : {}), ...(downloadId ? { downloadId } : {}),
    });
  }
  return { pending: false as const, attachments, missing, unsupported, recoverable, recovered, additional };
}

export async function downloadAttachment(auth: VerifiedImportActor, env: ImportEnvironment, id: string) {
  const row = await readOwnedOriginal(auth, id);
  if (row) {
    const reader = privateOriginalReader(env);
    if (!reader || !row.sha256) importError("IMPORT_STORAGE_UNAVAILABLE", 503);
    return readHistoricalOriginal(reader, { ...row, sha256: row.sha256 });
  }
  const value = await actorQuery(auth, "SELECT a.name,a.mime,a.payload FROM ds_history_import_attachments a"
    + " JOIN conversations c ON c.id=a.conversation_id WHERE a.id=?4 AND c.user_id=?3 AND c.deleted_at IS NULL AND " + liveActor,
  id).first<{ name: string; mime: string; payload: string }>();
  if (!value) importError("IMPORT_NOT_FOUND", 404);
  return new Response(Uint8Array.fromBase64(value.payload), { headers: originalHeaders(value.mime, value.name) });
}
