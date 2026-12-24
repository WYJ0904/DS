import { requireHistoryActor, HistoryError } from "../ds-history/auth";
import { isId, uuidPattern } from "../ds-history/store";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { downloadAttachment, sessionAttachments } from "./attachments";
import { maxOriginalBytes, originalAttachmentWrites, originalCapacity } from "./attachment-ledger";
import { originalStorage } from "./original-storage";
import type { DeepSeekV3Session } from "./deepseek-v3";
import { DeepSeekImportError } from "./errors";
import { actorQuery, assertWritable, cancelJob, claimJob, confirmJob, createJob, findJob, finishItem,
  finishJob, importError, itemsView, jobsView, jobView, maxMessages, maxSessions, pendingItem, releaseJob,
  recordItemAttachments, requireJobAccess, retryJob, saveScan, scanFailed, type ImportEnvironment, type ItemRow, type JobRow,
  type VerifiedImportActor } from "./job-store";
import { chunkBytes, jsonLimit, r2ArchiveLimit } from "./limits";
import { importDeepSeekSession, inspectDeepSeekSession } from "./persist";
import { openDeepSeekHistoryZip, previewDeepSeekHistorySessionJson } from "./preview";
import { archiveLimit, archiveSource, archiveStorage, canImport, cleanupImportStaging, stageChunk } from "./staging";

export const importPrefix = "/api/history/imports";

function invalid(): never {
  return importError("INVALID_REQUEST", 400);
}

async function loadArchive(auth: VerifiedImportActor, env: ImportEnvironment, job: JobRow) {
  const source = await archiveSource(auth, env, job);
  if (job.format === "json") {
    const session = previewDeepSeekHistorySessionJson(await source.read(0, source.size));
    return { index: [{ id: session.id, title: session.title, messageCount: session.messages.length }],
      session: async () => session, zip: null };
  }
  const zip = await openDeepSeekHistoryZip(source);
  return { index: zip.index, session: (id: string) => zip.readSession(id), zip };
}

function branchCount(session: DeepSeekV3Session) {
  const parents = new Set(session.messages.map(message => message.parentId));
  return Math.max(1, session.messages.filter(message => !parents.has(message.id)).length
    + Number(parents.has(session.currentMessageId)));
}

function safeTitle(title: string | null) {
  return title === null ? null : title.slice(0, 480);
}

function timeRange(session: DeepSeekV3Session) {
  const inserted = Math.floor(Date.parse(session.insertedAt) / 1000);
  const updated = Math.floor(Date.parse(session.updatedAt) / 1000);
  let startAt = Math.min(inserted, updated);
  let endAt = Math.max(inserted, updated);
  for (const message of session.messages) {
    const time = Math.floor(Date.parse(message.insertedAt) / 1000);
    startAt = Math.min(startAt, time);
    endAt = Math.max(endAt, time);
  }
  return { startAt, endAt };
}

async function scan(auth: VerifiedImportActor, env: ImportEnvironment, job: JobRow) {
  const claimed = await claimJob(auth, job, "scanning");
  if (!claimed) return;
  try {
    let source: Awaited<ReturnType<typeof loadArchive>>;
    try {
      source = await loadArchive(auth, env, claimed);
    } catch (error) {
      if (!(error instanceof DeepSeekImportError)) throw error;
      await scanFailed(auth, claimed, error.code);
      return;
    }
    const sessionCount = source.index.length;
    const ordinal = claimed.scan_cursor;
    const checkedPerScan = 4;
    const entryCount = source.zip?.entryCount ?? 0;
    const iterations = Math.max(sessionCount, Math.ceil(entryCount / checkedPerScan));
    const entryStart = ordinal * checkedPerScan;
    if (source.zip && entryStart < entryCount) {
      try {
        await source.zip.validateEntries(entryStart, Math.min(checkedPerScan, entryCount - entryStart));
      } catch (error) {
        if (!(error instanceof DeepSeekImportError)) throw error;
        await scanFailed(auth, claimed, error.code);
        return;
      }
    }
    const entry = source.index[ordinal];
    if (!entry) {
      await saveScan(auth, claimed, sessionCount, iterations);
      return;
    }
    const item: ItemRow = {
      ordinal, sessionId: entry.id, title: safeTitle(entry.title), messageCount: 0, branchCount: 0,
      recoverableAttachments: 0, recoveredAttachments: 0, unrecoveredAttachments: 0,
      missingAttachments: 0, warnings: "[]", startAt: null, endAt: null, status: "invalid", conversationId: null, error: null,
    };
    try {
      const session = await source.session(entry.id);
      const limit = await actorQuery(auth, "SELECT coalesce(sum(message_count),0) AS messages FROM ds_history_import_items"
        + " WHERE job_id=?4", job.id).first<{ messages: number }>();
      if ((limit?.messages ?? 0) + session.messages.length > maxMessages) {
        await scanFailed(auth, claimed, "DEEPSEEK_EXPORT_TOO_LARGE");
        return;
      }
      const files = await sessionAttachments(auth, env, session, source.zip);
      if (files.pending) importError("IMPORT_PHASE_CHANGED");
      const warnings: string[] = [];
      if (entry.messageCount !== null && entry.messageCount !== session.messages.length) warnings.push("DEEPSEEK_INDEX_COUNT_MISMATCH");
      if (session.currentMessageFallback) warnings.push("DEEPSEEK_CURRENT_PATH_INFERRED");
      if (files.missing) warnings.push("DEEPSEEK_ATTACHMENTS_MISSING");
      if (files.unsupported) warnings.push("DEEPSEEK_ATTACHMENTS_UNSUPPORTED");
      if (session.messages.some(message => message.fragments.some(fragment => fragment.status !== "recognized"))) {
        warnings.push("DEEPSEEK_FRAGMENTS_PRESERVED_AS_SOURCE");
      }
      Object.assign(item, {
        title: safeTitle(session.title), messageCount: session.messages.length, branchCount: branchCount(session),
        missingAttachments: files.missing, recoverableAttachments: files.recoverable,
        unrecoveredAttachments: files.missing + files.unsupported, warnings: JSON.stringify(warnings), ...timeRange(session),
      });
      const disposition = await inspectDeepSeekSession(auth.db, auth.actor, session, files.attachments);
      item.status = disposition.wouldSkip && !files.additional ? "duplicate" : "ready";
      item.conversationId = disposition.conversationId;
    } catch (error) {
      if (!(error instanceof DeepSeekImportError)) throw error;
      item.error = error.code;
    }
    await saveScan(auth, claimed, sessionCount, iterations, item);
  } finally {
    await releaseJob(auth, claimed);
  }
}

async function step(auth: VerifiedImportActor, env: ImportEnvironment, job: JobRow) {
  const claimed = await claimJob(auth, job, "importing");
  if (!claimed) return;
  try {
    const item = await pendingItem(auth, claimed);
    if (item) {
      try {
        const source = await loadArchive(auth, env, claimed);
        const session = await source.session(item.sessionId);
        const scope = { id: job.id, lease: claimed.lease, sessionId: item.sessionId };
        const files = await sessionAttachments(auth, env, session, source.zip, scope);
        if (files.pending) return;
        await recordItemAttachments(auth, claimed, item, files);
        const result = await importDeepSeekSession(auth.db, auth.actor, session, {
          job: scope, attachments: files.attachments,
          attachWrites: (conversationId, fence, usedIds) => originalAttachmentWrites(auth.db, scope, conversationId, fence, usedIds),
        });
        await finishItem(auth, claimed, item, result.outcome === "skipped" ? "skipped" : "imported", null, result.conversationId);
      } catch (error) {
        if (!(error instanceof DeepSeekImportError)) throw error;
        if (error.code === "DEEPSEEK_IMPORT_LEASE_LOST") importError("IMPORT_PHASE_CHANGED");
        await finishItem(auth, claimed, item, "failed", error.code);
      }
    }
    await finishJob(auth, claimed);
  } finally {
    await releaseJob(auth, claimed);
  }
}

async function openJob(request: Request, auth: VerifiedImportActor, env: ImportEnvironment) {
  const input = await readJsonObject(request, 1500).catch(() => invalid());
  if (typeof input.name !== "string" || typeof input.size !== "number" || !Number.isSafeInteger(input.size) || input.size < 1) invalid();
  const name = input.name.normalize("NFC").trim();
  if (name.length > 160 || !name || /[\\/\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) invalid();
  const format = /\.zip$/iu.test(name) ? "zip" : /\.json$/iu.test(name) ? "json" : null;
  if (!format) importError("UNSUPPORTED_DEEPSEEK_EXPORT", 415);
  const size = input.size;
  const max = format === "json" ? jsonLimit : archiveLimit(env);
  if (size > max) importError("DEEPSEEK_EXPORT_TOO_LARGE", 413);
  const job = await createJob(auth, name, size, archiveStorage(env), format);
  return apiJson({ job: await jobView(auth, job) }, 201);
}

async function selection(request: Request) {
  const input = await readJsonObject(request, 512 * 1024).catch(() => invalid());
  if (input.sessionIds === null) return null;
  if (!Array.isArray(input.sessionIds) || input.sessionIds.length < 1 || input.sessionIds.length > maxSessions
    || !input.sessionIds.every(isId) || new Set(input.sessionIds).size !== input.sessionIds.length) invalid();
  return input.sessionIds as string[];
}

function scheduleCleanup(env: ImportEnvironment, auth: VerifiedImportActor,
  waitUntil: (promise: Promise<void>) => void, targetId?: string) {
  waitUntil(cleanupImportStaging(auth.db, env.DS_HISTORY_IMPORT_BUCKET, targetId).catch(() => undefined));
}

export async function historyImportRoute(request: Request, env: ImportEnvironment, path: string,
  waitUntil: (promise: Promise<void>) => void) {
  if (!canImport(env)) return apiJson({ error: "IMPORT_DISABLED" }, 501);
  const [, id, operation, argument, ...extra] = path.slice(importPrefix.length).split("/");
  const basePath = path === importPrefix;
  const isRead = basePath ? request.method === "GET" : !operation || operation === "items" || id === "attachments";
  const method = basePath ? "GET, POST" : isRead ? "GET" : operation === "chunks" ? "PUT" : "POST";
  if (!method.split(", ").includes(request.method)) return methodNotAllowed(method);
  try {
    if (extra.length || (!basePath && !id)) invalid();
    const params = new URL(request.url).searchParams;
    if (params.size && (operation !== "items" || params.size !== 1 || !params.has("offset"))) invalid();
    const auth = await requireHistoryActor(request, env);
    await requireJobAccess(auth);
    if (basePath && request.method === "POST") {
      scheduleCleanup(env, auth, waitUntil);
      return await openJob(request, auth, env);
    }
    if (basePath) {
      const storage = originalStorage(env);
      const capacity = await originalCapacity(auth, storage?.limit ?? 0);
      return apiJson({ jobs: await jobsView(auth), maxBytes: archiveLimit(env), maxJsonBytes: jsonLimit, chunkBytes, attachments: {
        enabled: !!storage, maxOriginalBytes, maxPerSession: null, accountLimitBytes: capacity?.accountLimit ?? 0,
        usedBytes: capacity?.accountUsed ?? 0, remainingBytes: capacity?.accountRemaining ?? 0,
      }});
    }
    if (id === "attachments") {
      if (!operation || !uuidPattern.test(operation) || argument) invalid();
      return await downloadAttachment(auth, env, operation);
    }
    if (!uuidPattern.test(id)) invalid();
    if (operation === "items") {
      const offset = params.get("offset") ?? "0";
      if (!/^\d{1,4}$/u.test(offset) || Number(offset) > maxSessions || argument) invalid();
      return apiJson(await itemsView(auth, id, Number(offset)));
    }
    const job = await findJob(auth, id);
    if (operation === "chunks") {
      if (!argument || !/^(0|[1-9]\d{0,3})$/u.test(argument) || Number(argument) >= r2ArchiveLimit / chunkBytes) invalid();
      if (job.phase === "uploading") await stageChunk(auth, env, job, Number(argument), request);
      else assertWritable(job);
    } else {
      if (argument) invalid();
      if (operation === "confirm") {
        await confirmJob(auth, job, await selection(request));
      } else if (operation) {
        if (!await bodyIsEmpty(request)) invalid();
        switch (operation) {
          case "scan": await scan(auth, env, job); break;
          case "step": await step(auth, env, job); break;
          case "cancel": await cancelJob(auth, job); break;
          case "retry": await retryJob(auth, job); break;
          default: return apiJson({ error: "NOT_FOUND" }, 404);
        }
      }
    }
    const latest = await findJob(auth, id);
    if (latest.phase === "complete" || latest.phase === "cancelled") scheduleCleanup(env, auth, waitUntil, id);
    return apiJson({ job: await jobView(auth, latest) });
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    if (error instanceof DeepSeekImportError) {
      return apiJson({ error: error.code }, error.code === "DEEPSEEK_EXPORT_TOO_LARGE" ? 413 : 422);
    }
    return apiJson({ error: "IMPORT_UNAVAILABLE" }, 503);
  }
}
