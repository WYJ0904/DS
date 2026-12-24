import { readAdminRole } from "../ds-admin/actor";
import { videoEvidenceLimits } from "../contracts/ds-video";
import { GenerationError } from "../ds-chat/providers";
import { requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { isId, uuidPattern } from "../ds-history/store";
import { resolveChatModel } from "../ds-models/store";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { identifyChatFileName } from "./formats";
import { requireStorageWrite } from "./shared-storage";
import { readLibraryFile } from "./library";
import { assertTemporaryAttachmentScope, isTemporaryAttachmentScope } from "./temporary";
import { cancelChatUpload, chatUploadAvailable, chatUploadView, claimChatUpload, finishChatUpload, getChatUpload, openChatUpload,
  putChatUploadChunk, releaseChatUpload } from "./staging";
import { deleteConversationFile, fileFormats, fileTransportLimits, hasStagedChatFiles,
  readConversationFile, uploadConversationFile, type ChatFileEnvironment } from "./store";
import type { UnifiedAttachmentPorts } from "./unified-provider";
import { claimUploadToolPorts } from "./upload-quote";
import { stagedVideoName, videoCaptureAvailable } from "./video-upload";
import { attachmentUploadAdmissionOpen, sponsoredAttachmentsEnabled, unifiedAttachmentsEnabled } from "./unified-results";

export const chatUploadPrefix = "/api/chat/files/uploads";
type Authorized = Awaited<ReturnType<typeof requireHistoryActor>>;

const invalid = () => new GenerationError("INVALID_REQUEST", 400);
const unavailable = () => new GenerationError("FILE_UNAVAILABLE", 404);

export async function stagedFilesRoute(request: Request, env: HistoryEnvironment & ChatFileEnvironment, path: string,
  authorize: (verified: Authorized) => Promise<Authorized | Response>, waitUntil?: (promise: Promise<void>) => void,
  ports?: UnifiedAttachmentPorts) {
  const params = new URL(request.url).searchParams;
  const conversationId = params.get("conversationId");
  const libraryId = params.get("libraryId");
  if (params.size !== (libraryId ? 2 : 1) || !isId(conversationId) || libraryId && !uuidPattern.test(libraryId)) throw invalid();
  const suffix = path.slice(chatUploadPrefix.length);
  const variant = suffix.match(/^\/([^/]+)(?:\/(commit)|\/chunks\/(0|[1-9][0-9]{0,2}))?$/u);
  const [, id, commit, part] = variant ?? [];
  if (suffix && (!id || !uuidPattern.test(id))) throw unavailable();
  if (libraryId && !commit) throw invalid();
  const { method } = request;
  if (!id || commit) {
    if (method !== "POST") return methodNotAllowed("POST");
  } else if (part !== undefined) {
    if (method !== "PUT") return methodNotAllowed("PUT");
  } else if (method !== "GET" && method !== "DELETE") return methodNotAllowed("GET, DELETE");

  const verified = await requireHistoryActor(request, env);
  const { db, actor } = verified;
  if (await isTemporaryAttachmentScope(db, conversationId)) {
    await assertTemporaryAttachmentScope(db, actor, conversationId);
    if (libraryId || method !== "GET" && method !== "DELETE" && !unifiedAttachmentsEnabled(env, actor)) throw unavailable();
  }
  if (!await hasStagedChatFiles(db)) throw unavailable();
  let staff = false;
  if (!id || commit || part !== undefined) {
    staff = Boolean(await readAdminRole(db, actor));
    if (!chatUploadAvailable(env) || !attachmentUploadAdmissionOpen(env, actor)
      || !staff && !sponsoredAttachmentsEnabled(env, actor)) throw new GenerationError("FILE_DISABLED", 403);
    if (!id || commit) {
      const allowed = await authorize(verified);
      if (allowed instanceof Response) return allowed;
    }
  }

  if (!id) {
    const data = await readJsonObject(request, 2048).catch(() => { throw invalid(); });
    const { id: uploadId, name, modelId, bytes } = data;
    if (Object.keys(data).length !== 4 || typeof uploadId !== "string" || !uuidPattern.test(uploadId)
      || typeof name !== "string" || !isId(modelId) || modelId.length > 128
      || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1) throw invalid();
    const video = videoCaptureAvailable(env, actor) ? stagedVideoName(name) : undefined;
    const normalized = video ? undefined : identifyChatFileName(name);
    const model = await resolveChatModel(db, env, actor, modelId);
    if (!model) throw new GenerationError("FILE_DISABLED", 403);
    const formats = fileFormats(model.snapshot, env, staff, ports, actor);
    const { chunkBytes, maxBytesByFormat } = fileTransportLimits(model, formats, env, true, ports, actor);
    if (!chunkBytes || !formats.length) throw new GenerationError("FILE_DISABLED", 403);
    const maximum = video ? videoEvidenceLimits.wireBytes : maxBytesByFormat[normalized!.format];
    if (!maximum) throw new GenerationError("FILE_FORMAT_UNSUPPORTED", 415);
    if (bytes > maximum) throw new GenerationError("FILE_LIMIT", 413);
    const upload = await openChatUpload(db, actor, env, {
      id: uploadId, conversationId, modelId, modelRevision: model.revision, credentialRevision: model.credentialRevision,
      name: video?.name ?? normalized!.name, bytes,
    });
    return apiJson({ upload }, 201);
  }

  if (part !== undefined) {
    const upload = await putChatUploadChunk(db, actor, env, conversationId, id, Number(part), request);
    return apiJson({ upload });
  }
  if (!await bodyIsEmpty(request)) throw invalid();
  if (method === "DELETE") {
    const upload = await cancelChatUpload(db, actor, env, conversationId, id);
    const previous = await readConversationFile(db, actor, conversationId, id);
    const file = previous ? await deleteConversationFile(db, actor, env, conversationId, id) : null;
    return apiJson({ upload, ...(file ? { file } : {}) });
  }

  const status = async () => {
    const record = await getChatUpload(db, actor, conversationId, id, env);
    const file = await readConversationFile(db, actor, conversationId, record.resultFileId ?? id);
    const upload = chatUploadView(record);
    const pending = file && ["processing", "unknown", "delete_pending"].includes(file.status);
    return apiJson({ upload, ...(file ? { file } : {}) }, upload.state === "processing" || pending ? 202 : 200);
  };
  if (!commit) return status();
  const record = await getChatUpload(db, actor, conversationId, id, env);
  if (record.state === "complete" || record.state === "canceled" || await readConversationFile(db, actor, conversationId, id)) {
    return status();
  }
  const model = await resolveChatModel(db, env, actor, record.modelId);
  if (!model || model.revision !== record.modelRevision || model.credentialRevision !== record.credentialRevision
    || !fileFormats(model.snapshot, env, staff, ports, actor).length) throw new GenerationError("FILE_DISABLED", 403);
  if (libraryId) {
    await requireStorageWrite(db, env, actor);
    const source = await readLibraryFile(db, actor, libraryId);
    if (source.name !== record.name || !stagedVideoName(source.name)) throw invalid();
  }
  const intakePorts = await claimUploadToolPorts(request, env, db, actor, {
    conversationId, uploadId: id, model, name: record.name, bytes: record.bytes, libraryId: libraryId ?? undefined,
  }, ports);
  const claimed = await claimChatUpload(db, actor, env, conversationId, id);
  if (!claimed) return status();
  const uploading = (async () => {
    try {
      const { file } = await uploadConversationFile(db, actor, env, model, conversationId, id, claimed.upload.name,
        claimed.source, request.signal, claimed.lease, intakePorts, libraryId ?? undefined);
      await finishChatUpload(db, env, id, claimed.lease, file.id);
      if (file.status === "failed") {
        return apiJson({ upload: chatUploadView(await getChatUpload(db, actor, conversationId, id, env)),
          file, error: "FILE_UPLOAD_FAILED" }, 422);
      }
      return status();
    } catch (error) {
      const existing = await readConversationFile(db, actor, conversationId, id);
      if (existing) await finishChatUpload(db, env, id, claimed.lease, existing.id);
      else await releaseChatUpload(db, id, claimed.lease);
      throw error;
    }
  })();
  waitUntil?.(uploading.then(() => undefined, () => undefined));
  return uploading;
}
