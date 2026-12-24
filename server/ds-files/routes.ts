import { libraryPath } from "../contracts/ds-library";
import { libraryRoute } from "./library-routes";
import { assertTemporaryAttachmentScope, isTemporaryAttachmentScope, temporaryAttachmentPath, temporaryAttachmentRoute } from "./temporary";
import { chatFileLimits } from "../contracts/ds-files";
import { GenerationError } from "../ds-chat/providers";
import { task15ToolsAllowed } from "../ds-chat/tool-environment";
import { webToolStaffStatement } from "../ds-chat/web-policy";
import { requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { isId, uuidPattern } from "../ds-history/store";
import { resolveChatModel } from "../ds-models/store";
import { apiJson, bodyIsEmpty, methodNotAllowed } from "../http";
import { boundedBuffer } from "./deepseek";
import { chatUploadPrefix, stagedFilesRoute } from "./staged-routes";
import { deleteConversationFile, fileCapability, listConversationFiles, publicLocalFileBytes, readPublicLocalAttachmentText,
  uploadConversationFile, uploadPublicLocalAttachment, type ChatFileEnvironment } from "./store";
import type { UnifiedAttachmentPorts } from "./unified-provider";
import { claimUploadToolPorts } from "./upload-quote";
import { attachmentUploadAdmissionOpen, sponsoredAttachmentsEnabled } from "./unified-results";

const prefix = "/api/chat/files";
type Authorized = Awaited<ReturnType<typeof requireHistoryActor>>;
type AuthorizeUpload = (verified: Authorized) => Promise<Authorized | Response>;

function invalid(): never {
  throw new GenerationError("INVALID_REQUEST", 400);
}

function uploadReply(result: Awaited<ReturnType<typeof uploadConversationFile>>) {
  if (result.file.status === "failed") return apiJson({ ...result, error: "FILE_UPLOAD_FAILED" }, 422);
  const pending = ["processing", "unknown", "delete_pending"].includes(result.file.status);
  return apiJson(result, pending ? 202 : 200);
}

async function readFileForm(request: Request, local: boolean) {
  const contentType = request.headers.get("Content-Type");
  const length = Number(request.headers.get("Content-Length"));
  const fileLimit = local ? publicLocalFileBytes : chatFileLimits.bytes;
  const multipartLimit = fileLimit + 8_192;
  if (!contentType || contentType.split(";")[0].trim().toLowerCase() !== "multipart/form-data"
    || contentType.length > 512 || !request.body) invalid();
  if (length > multipartLimit) throw new GenerationError("FILE_LIMIT", 413);
  const body = await boundedBuffer(request.body, multipartLimit);
  const form = await new Response(body, { headers: { "Content-Type": contentType } }).formData().catch(() => invalid());
  const id = form.get("id");
  const modelId = form.get("modelId");
  const file = form.get("file");
  if (Array.from(form.keys()).length !== (local ? 2 : 3) || typeof id !== "string" || !uuidPattern.test(id)
    || (local ? modelId !== null : !isId(modelId) || modelId.length > 128) || !(file instanceof File)) invalid();
  if (file.size > fileLimit) throw new GenerationError("FILE_LIMIT", 413);
  return { id, modelId: typeof modelId === "string" ? modelId : null, file };
}

export async function filesRoute(request: Request, env: HistoryEnvironment & ChatFileEnvironment, path: string,
  authorize: AuthorizeUpload, waitUntil?: (promise: Promise<void>) => void, ports?: UnifiedAttachmentPorts) {
  try {
    if (path === temporaryAttachmentPath || path.startsWith(temporaryAttachmentPath + "/")) {
      return await temporaryAttachmentRoute(request, env, path, authorize, waitUntil);
    }
    if (path === libraryPath || path.startsWith(libraryPath + "/")) {
      return await libraryRoute(request, env, path, authorize, waitUntil, ports);
    }
    if (path === chatUploadPrefix || path.startsWith(chatUploadPrefix + "/")) {
      return await stagedFilesRoute(request, env, path, authorize, waitUntil, ports);
    }
    const localUpload = path === prefix + "/local";
    const suffix = path === prefix || localUpload ? null : path.slice(prefix.length + 1);
    const localRead = suffix?.endsWith("/text") === true;
    const fileId = localRead ? suffix!.slice(0, -5) : suffix;
    const methods = localUpload ? ["POST"] : localRead ? ["GET"] : fileId !== null ? ["DELETE"] : ["GET", "POST"];
    if (!methods.includes(request.method)) return methodNotAllowed(methods.join(", "));
    const params = new URL(request.url).searchParams;
    const conversationId = params.get("conversationId");
    if (Array.from(params.keys()).length !== 1 || !isId(conversationId)) invalid();
    if (fileId !== null && !uuidPattern.test(fileId)) invalid();
    const verified = await requireHistoryActor(request, env);
    if (await isTemporaryAttachmentScope(verified.db, conversationId)) {
      await assertTemporaryAttachmentScope(verified.db, verified.actor, conversationId);
      if (request.method === "POST") throw new GenerationError("FILE_DISABLED", 403);
    }
    if (request.method !== "POST") {
      if (!await bodyIsEmpty(request)) invalid();
      if (localRead && fileId) {
        const authorized = await authorize(verified);
        if (authorized instanceof Response) return authorized;
        return apiJson(await readPublicLocalAttachmentText(authorized.db, authorized.actor, env, conversationId, fileId));
      }
      if (!fileId) return apiJson({ files: await listConversationFiles(verified.db, verified.actor, conversationId, env) });
      const deletion = deleteConversationFile(verified.db, verified.actor, env, conversationId, fileId);
      waitUntil?.(deletion.then(() => undefined, () => undefined));
      const file = await deletion;
      return apiJson({ file }, file.status === "delete_pending" ? 202 : 200);
    }

    if (env.DS_CHAT_FILES_ENABLED !== "true" || env.DS_CHAT_HISTORY_ENABLED !== "true"
      || !task15ToolsAllowed(env)) throw new GenerationError("FILE_DISABLED", 403);
    const authorized = await authorize(verified);
    if (authorized instanceof Response) return authorized;
    const { db, actor } = authorized;
    if (localUpload) {
      const { id, file } = await readFileForm(request, true);
      const result = uploadPublicLocalAttachment(db, actor, env, conversationId, id, file.name, await file.arrayBuffer(), request.signal);
      waitUntil?.(result.then(() => undefined, () => undefined));
      return uploadReply(await result);
    }
    const staff = Boolean(await webToolStaffStatement(db, actor.userId).first());
    if (!attachmentUploadAdmissionOpen(env, actor) || !staff && !sponsoredAttachmentsEnabled(env, actor)) {
      throw new GenerationError("FILE_DISABLED", 403);
    }
    const { id, modelId, file: incoming } = await readFileForm(request, false);
    if (!modelId) invalid();
    const model = await resolveChatModel(db, env, actor, modelId);
    if (!model || !fileCapability(model.snapshot, env, staff, ports, actor)) throw new GenerationError("FILE_DISABLED", 403);
    const intakePorts = await claimUploadToolPorts(request, env, db, actor, {
      conversationId, uploadId: id, model, name: incoming.name, bytes: incoming.size,
    }, ports);
    const dispatched = uploadConversationFile(db, actor, env, model, conversationId, id, incoming.name,
      await incoming.arrayBuffer(), request.signal, undefined, intakePorts);
    waitUntil?.(dispatched.then(() => undefined, () => undefined));
    return uploadReply(await dispatched);
  } catch (error) {
    const failure = error instanceof GenerationError ? error : new GenerationError("FILE_UNAVAILABLE", 503);
    return apiJson({ error: failure.code }, failure.status);
  }
}
