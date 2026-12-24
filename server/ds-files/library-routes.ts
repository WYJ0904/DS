import { flushStorage, requireStorageWrite } from "./shared-storage";
import { libraryPath } from "../contracts/ds-library";
import { GenerationError } from "../ds-chat/providers";
import { requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { hasControl, isId, uuidPattern } from "../ds-history/store";
import { resolveChatModel } from "../ds-models/store";
import { apiHeaders, apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { deleteLibraryFile, finishLibraryUpload, hasLibrary, libraryAvailable, listLibrary, openLibrarySource,
  openLibraryUpload, setLibraryPreferences, writeLibraryChunk } from "./library";
import { uploadConversationFile, type ChatFileEnvironment } from "./store";
import { isTemporaryAttachmentScope } from "./temporary";
import type { UnifiedAttachmentPorts } from "./unified-provider";
import { claimUploadToolPorts } from "./upload-quote";
import { unifiedAttachmentsEnabled } from "./unified-results";

type Authorized = Awaited<ReturnType<typeof requireHistoryActor>>;
type Authorize = (verified: Authorized) => Promise<Authorized | Response>;
const invalid = () => new GenerationError("INVALID_REQUEST", 400);

export async function libraryRoute(request: Request, env: HistoryEnvironment & ChatFileEnvironment, path: string, authorize: Authorize,
  waitUntil?: (promise: Promise<void>) => void, ports?: UnifiedAttachmentPorts) {
  const suffix = path.slice(libraryPath.length);
  if (suffix === "/settings") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const { db, actor } = await requireHistoryActor(request, env);
    if (!await hasLibrary(db)) throw new GenerationError("LIBRARY_UNAVAILABLE", 503);
    const { saveChatFiles, ...extra } = await readJsonObject(request, 128).catch(() => { throw invalid(); });
    if (typeof saveChatFiles !== "boolean" || Object.keys(extra).length) throw invalid();
    await requireStorageWrite(db, env, actor);
    await setLibraryPreferences(db, actor, saveChatFiles);
    return apiJson({ saveChatFiles });
  }
  const match = suffix ? suffix.match(/^\/([^/]+)(?:\/(commit|download|attach)|\/chunks\/(0|[1-9][0-9]*))?$/u) : null;
  const [, id, action, part] = match ?? [];
  if (suffix && (!id || !uuidPattern.test(id))) throw new GenerationError("FILE_UNAVAILABLE", 404);
  const methods = !id ? "GET, POST" : action === "download" ? "GET" : action ? "POST" : part !== undefined ? "PUT" : "DELETE";
  if (!methods.split(", ").includes(request.method)) return methodNotAllowed(methods);
  const verified = await requireHistoryActor(request, env);
  const { db, actor } = verified;
  if (!libraryAvailable(env) || !await hasLibrary(db)) throw new GenerationError("LIBRARY_UNAVAILABLE", 503);
  if (action === "attach") await requireStorageWrite(db, env, actor);
  const search = new URL(request.url).searchParams;
  if (!id && request.method === "GET") {
    if (!await bodyIsEmpty(request)) throw invalid();
    if ([...search.keys()].some(key => key !== "q" && key !== "before")) throw invalid();
    const cursor = search.get("before");
    let before = null;
    if (cursor !== null) {
      const [stamp, id, ...extra] = cursor.split(".");
      const time = Number(stamp);
      if (!id || !uuidPattern.test(id) || !Number.isSafeInteger(time) || time <= 0 || extra.length) throw invalid();
      before = { time, id };
    }
    return apiJson(await listLibrary(db, actor, (search.get("q") ?? "").trim(), before, env));
  }
  if (search.size) throw invalid();
  if (!id) {
    const { id, name, bytes, fromChat, ...extra } = await readJsonObject(request, 2048).catch(() => { throw invalid(); });
    if (Object.keys(extra).length || typeof id !== "string" || !uuidPattern.test(id)
      || typeof name !== "string" || !name.trim() || name.length > 120 || hasControl(name) || /[\\/]/u.test(name)
      || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0
      || (fromChat !== undefined && typeof fromChat !== "boolean")) throw invalid();
    return apiJson({ upload: await openLibraryUpload(db, actor, id, name.trim(), bytes, fromChat === true, env) }, 201);
  }
  if (part !== undefined) {
    const index = Number(part);
    if (!Number.isSafeInteger(index) || request.headers.get("Content-Type") !== "application/octet-stream") throw invalid();
    await writeLibraryChunk(db, actor, env, id, index, request);
    return new Response(null, { status: 204, headers: apiHeaders });
  }
  if (action === "attach") {
    const authorized = await authorize(verified);
    if (authorized instanceof Response) return authorized;
    const { conversationId, modelId, attachmentId, ...extra } = await readJsonObject(request, 2048).catch(() => { throw invalid(); });
    if (Object.keys(extra).length || !isId(conversationId) || !isId(modelId) || typeof attachmentId !== "string"
      || !uuidPattern.test(attachmentId)) throw invalid();
    if (await isTemporaryAttachmentScope(db, conversationId)) throw new GenerationError("FILE_DISABLED", 403);
    const model = await resolveChatModel(db, env, actor, modelId);
    if (!model || !unifiedAttachmentsEnabled(env, actor)) throw new GenerationError("FILE_DISABLED", 403);
    const { file, source } = await openLibrarySource(db, actor, env, id);
    const intakePorts = await claimUploadToolPorts(request, env, db, actor, {
      conversationId, uploadId: attachmentId, model, name: file.name, bytes: file.bytes, libraryId: id,
    }, ports);
    const pending = uploadConversationFile(db, actor, env, model, conversationId, attachmentId, file.name, source,
      request.signal, undefined, intakePorts, id);
    waitUntil?.(pending.then(() => undefined, () => undefined));
    const result = await pending;
    if (result.file.status === "failed") return apiJson({ error: "FILE_UPLOAD_FAILED" }, 422);
    return apiJson(result, result.file.status === "ready" ? 200 : 202);
  }
  if (!await bodyIsEmpty(request)) throw invalid();
  if (action === "download") {
    const { file, source } = await openLibrarySource(db, actor, env, id);
    return new Response(source.stream(), { headers: {
      ...apiHeaders, "Content-Type": "application/octet-stream", "Content-Length": String(file.bytes),
      "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/['()*]/gu,
        character => "%" + character.charCodeAt(0).toString(16).toUpperCase()),
    } });
  }
  if (action === "commit") return apiJson({ file: await finishLibraryUpload(db, actor, id, env) });
  await deleteLibraryFile(db, actor, env, id, waitUntil);
  await flushStorage(db, env, actor.userId);
  return new Response(null, { status: 204, headers: apiHeaders });
}
