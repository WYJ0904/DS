import { base64Url, unixTime } from "../auth/tokens";
import { chatUploadChunkBytes, type ChatUploadView } from "../contracts/ds-files";
import { builtinRoleRefs } from "../contracts/ds-roles";
import { GenerationError } from "../ds-chat/providers";
import type { EligibilityActor } from "../ds-eligibility/store";
import { hasControl, isId, owner, query, uuidPattern } from "../ds-history/store";
import { chatUploadAvailable, type ChatFileSource, type ChatUploadEnvironment } from "./source";
import { attachmentUploadAdmissionOpen, sponsoredAttachmentsEnabled, type UnifiedAttachmentEnvironment } from "./unified-results";

export { chatUploadAvailable } from "./source";

interface OpenUpload {
  id: string;
  conversationId: string;
  modelId: string;
  modelRevision: number;
  credentialRevision: number;
  name: string;
  bytes: number;
}

export interface ChatUploadRecord extends OpenUpload {
  receivedBytes: number;
  nextChunk: number;
  state: ChatUploadView["state"];
  expiresAt: number;
  resultFileId: string | null;
}

type ChunkRecord = { hash: string; objectKey: string; bytes: number };
export const chatFileStagingPrefix = "ds-chat-file-staging/v1/";
const stageLifetime = 3_600;
const receiptLifetime = 86_400;
const chunkLease = 150;
const dispatchLease = 480;
const cleanLease = 120;
const maxStagingFileBytes = 100 * chatUploadChunkBytes;
const base64UrlSha256Pattern = /^[A-Za-z0-9_-]{43}$/u;
const encryptedChunkOverhead = 28;
const encoder = new TextEncoder();
const uploadFields = "u.id,u.conversation_id AS conversationId,u.model_id AS modelId,u.model_revision AS modelRevision,"
  + "u.credential_revision AS credentialRevision,u.name,u.bytes,u.received_bytes AS receivedBytes,"
  + "u.next_chunk AS nextChunk,u.state,u.expires_at AS expiresAt,u.result_file_id AS resultFileId";
const staff = "EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role IN ('admin','super_admin'))";
const activeConversation = "c.archived_at IS NULL AND c.deleted_at IS NULL AND (c.role_ref IS NULL OR c.role_ref IN ("
  + builtinRoleRefs.map(role => "'" + role + "'").join(",") + ")"
  + " OR EXISTS (SELECT 1 FROM ds_roles r WHERE r.id=c.role_ref AND r.user_id=?3 AND r.status='active'))";
function ownerScope(write: boolean, sponsored: boolean) {
  return "EXISTS (SELECT 1 FROM conversations c WHERE c.id=?4 AND " + owner + (sponsored ? "" : " AND " + staff)
    + (write ? " AND " + activeConversation : "") + ")";
}
const withSponsoredUpload = (env: UnifiedAttachmentEnvironment | undefined, actor: EligibilityActor) =>
  Boolean(env && sponsoredAttachmentsEnabled(env, actor));
const requireStageAdmission = (env: UnifiedAttachmentEnvironment, actor: EligibilityActor) => {
  if (!attachmentUploadAdmissionOpen(env, actor)) throw new GenerationError("FILE_DISABLED", 403);
};
const currentModel = (model: string, revision: string, credential: string) =>
  "EXISTS (SELECT 1 FROM ds_models m JOIN ds_model_connections p ON p.provider=m.provider"
  + " WHERE m.id=" + model + " AND m.revision=" + revision + " AND p.credential_revision=" + credential
  + " AND m.enabled=1 AND m.available=1 AND m.removed=0 AND p.state='enabled')";
const activeUpload = "id=?5 AND conversation_id=?4 AND user_id=?3 AND expires_at>?2";
const currentUpload = currentModel("chat_file_uploads.model_id", "chat_file_uploads.model_revision", "chat_file_uploads.credential_revision");

function storage(env: ChatUploadEnvironment) {
  if (!chatUploadAvailable(env) || !env.DS_CHAT_FILE_STAGING || !env.DS_CHAT_FILE_STAGING_KEY) {
    throw new GenerationError("FILE_DISABLED", 403);
  }
  return { bucket: env.DS_CHAT_FILE_STAGING, secret: env.DS_CHAT_FILE_STAGING_KEY };
}

export function chatUploadView({ id, bytes, receivedBytes, nextChunk, state, expiresAt }: ChatUploadRecord): ChatUploadView {
  return {
    id, bytes, receivedBytes, nextChunk, chunkBytes: chatUploadChunkBytes,
    state: expiresAt <= unixTime() && (state === "uploading" || state === "processing") ? "expired" : state,
    expiresAt,
  };
}

async function findChatUpload(db: D1Database, actor: EligibilityActor, conversationId: string, id: string,
  env?: UnifiedAttachmentEnvironment) {
  return query(db, actor, "SELECT " + uploadFields + " FROM chat_file_uploads u WHERE u.id=?5 AND u.conversation_id=?4"
    + " AND u.user_id=?3 AND " + ownerScope(false, withSponsoredUpload(env, actor)), conversationId, id).first<ChatUploadRecord>();
}

export async function getChatUpload(db: D1Database, actor: EligibilityActor, conversationId: string, id: string,
  env?: UnifiedAttachmentEnvironment) {
  const row = await findChatUpload(db, actor, conversationId, id, env);
  if (!row) throw new GenerationError("FILE_UNAVAILABLE", 404);
  return row;
}

function sameUpload(current: ChatUploadRecord, expected: OpenUpload) {
  if (current.modelId !== expected.modelId || current.modelRevision !== expected.modelRevision
    || current.credentialRevision !== expected.credentialRevision || current.name !== expected.name || current.bytes !== expected.bytes) {
    throw new GenerationError("IDEMPOTENCY_CONFLICT", 409);
  }
  return chatUploadView(current);
}

export async function openChatUpload(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment, input: OpenUpload) {
  requireStageAdmission(env, actor);
  const { bucket } = storage(env);
  const { id, conversationId, modelId, modelRevision, credentialRevision, name, bytes } = input;
  if (!uuidPattern.test(id) || !isId(conversationId) || !isId(modelId) || modelId.length > 128
    || !name.trim() || hasControl(name) || name.length > 120 || /[\\/]/u.test(name)
    || !Number.isSafeInteger(modelRevision) || modelRevision < 1
    || !Number.isSafeInteger(credentialRevision) || credentialRevision < 1
    || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > maxStagingFileBytes) {
    throw new GenerationError("INVALID_REQUEST", 400);
  }
  const existing = await findChatUpload(db, actor, conversationId, id, env);
  if (existing) return sameUpload(existing, input);

  const authorized = ownerScope(true, withSponsoredUpload(env, actor));
  const scope = await query(db, actor, "SELECT 1 WHERE " + authorized, conversationId).first();
  if (!scope) throw new GenerationError("FILE_UNAVAILABLE", 404);
  // Bound opportunistic cleanup also protects an isolated binding without Cron.
  await cleanupChatUploads(db, bucket).catch(() => undefined);
  const reservedBytes = bytes + encryptedChunkOverhead * Math.ceil(bytes / chatUploadChunkBytes);
  const applied = await query(db, actor, "INSERT INTO chat_file_uploads"
    + "(id,conversation_id,user_id,model_id,model_revision,credential_revision,name,bytes,reserved_bytes,created_at,expires_at)"
    + " SELECT ?5,?4,?3,?6,?7,?8,?9,?10,?11,?2,?2+?12 WHERE " + authorized
    + " AND " + currentModel("?6", "?7", "?8")
    + " AND NOT EXISTS (SELECT 1 FROM chat_history_files WHERE id=?5)"
    + " ON CONFLICT(id) DO NOTHING", conversationId, id, modelId, modelRevision, credentialRevision, name, bytes,
  reservedBytes, stageLifetime).run();
  const saved = await findChatUpload(db, actor, conversationId, id, env);
  if (saved) return sameUpload(saved, input);
  if (applied.meta.changes !== 1) throw new GenerationError("FILE_LIMIT", 429);
  throw new GenerationError("FILE_UNAVAILABLE", 404);
}

const chunkSize = (upload: ChatUploadRecord, index: number) =>
  Math.min(chatUploadChunkBytes, upload.bytes - index * chatUploadChunkBytes);
const chunkScope = (id: string, index: number) => chatFileStagingPrefix + id + "/" + index + "/";
const chunkAad = (upload: ChatUploadRecord, index: number) =>
  encoder.encode(JSON.stringify([upload.id, upload.conversationId, upload.modelId, upload.credentialRevision, index]));

async function chunkKey(secret: string, upload: ChatUploadRecord) {
  const decoded = Uint8Array.from(atob(secret.replaceAll("-", "+").replaceAll("_", "/")), letter => letter.charCodeAt(0));
  if (base64Url(decoded) !== secret) throw new GenerationError("FILE_DISABLED", 403);
  const master = await crypto.subtle.importKey("raw", decoded, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: encoder.encode(upload.id), info: encoder.encode(chatFileStagingPrefix),
  }, master, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function encryptChunk(key: CryptoKey, upload: ChatUploadRecord, index: number, plain: Uint8Array<ArrayBuffer>) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: chunkAad(upload, index) }, key, plain);
  const result = new Uint8Array(encrypted.byteLength + iv.length);
  result.set(iv);
  result.set(new Uint8Array(encrypted), iv.length);
  return result;
}

const digest = async (content: Uint8Array<ArrayBuffer>) => base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", content)));

async function decryptChunk(bucket: R2Bucket, key: CryptoKey, upload: ChatUploadRecord, index: number, chunk: ChunkRecord) {
  if (chunk.bytes !== chunkSize(upload, index) || !chunk.objectKey.startsWith(chunkScope(upload.id, index))) {
    throw new GenerationError("FILE_UNAVAILABLE", 503);
  }
  const object = await bucket.get(chunk.objectKey);
  if (!object || object.size !== chunk.bytes + encryptedChunkOverhead) {
    await object?.body.cancel().catch(() => undefined);
    throw new GenerationError("FILE_UNAVAILABLE", 503);
  }
  const encrypted = new Uint8Array(await object.arrayBuffer());
  const plain = new Uint8Array(await crypto.subtle.decrypt({
    name: "AES-GCM", iv: encrypted.subarray(0, 12), additionalData: chunkAad(upload, index),
  }, key, encrypted.subarray(12)));
  if (plain.length !== chunk.bytes || await digest(plain) !== chunk.hash) throw new GenerationError("FILE_CHUNK_CONFLICT", 409);
  return plain;
}

async function readUploadChunk(request: Request, size: number) {
  const check = request.headers.get("X-DS-Chunk-SHA256");
  if (!check || !base64UrlSha256Pattern.test(check) || request.headers.get("Content-Type")?.toLowerCase() !== "application/octet-stream"
    || !request.body || (request.headers.has("Content-Length") && Number(request.headers.get("Content-Length")) !== size)) {
    throw new GenerationError("INVALID_REQUEST", 400);
  }
  const reader = request.body.getReader();
  const timeout = AbortSignal.any([request.signal, AbortSignal.timeout(90_000)]);
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  const buffer = new Uint8Array(size);
  let received = 0;
  timeout.addEventListener("abort", cancel, { once: true });
  try {
    while (!timeout.aborted) {
      const part = await reader.read();
      if (part.done) break;
      if (received + part.value.byteLength > size) {
        await reader.cancel();
        throw new GenerationError("FILE_LIMIT", 413);
      }
      buffer.set(part.value, received);
      received += part.value.byteLength;
    }
  } finally {
    timeout.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  if (timeout.aborted || received !== size) throw new GenerationError("FILE_UPLOAD_INCOMPLETE", 409);
  const hash = await digest(buffer);
  if (hash !== check) throw new GenerationError("FILE_CHUNK_CONFLICT", 409);
  return { buffer, hash };
}

function checkUploadState(upload: ChatUploadRecord) {
  const { state } = chatUploadView(upload);
  if (state === "expired") throw new GenerationError("FILE_UPLOAD_EXPIRED", 410);
  if (state === "canceled") throw new GenerationError("FILE_UPLOAD_CANCELED", 409);
  return state;
}

export async function releaseChatUpload(db: D1Database, id: string, lease: string) {
  await db.prepare("UPDATE chat_file_uploads SET lease_token=NULL,lease_until=0,"
    + " state=CASE WHEN state='processing' AND NOT EXISTS (SELECT 1 FROM chat_history_files WHERE id=?1)"
    + " THEN 'uploading' ELSE state END WHERE id=?1 AND lease_token=?2")
    .bind(id, lease).run();
}

export async function putChatUploadChunk(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment,
  conversationId: string, id: string, index: number, request: Request) {
  requireStageAdmission(env, actor);
  const { bucket, secret } = storage(env);
  const upload = await getChatUpload(db, actor, conversationId, id, env);
  const sponsored = withSponsoredUpload(env, actor);
  const state = checkUploadState(upload);
  const size = chunkSize(upload, index);
  if (!Number.isSafeInteger(index) || index < 0 || size < 1 || index > upload.nextChunk) {
    throw new GenerationError("FILE_UPLOAD_INCOMPLETE", 409);
  }

  if (index < upload.nextChunk) {
    if (state === "complete") return chatUploadView(upload);
    const { hash } = await readUploadChunk(request, size);
    const recorded = await query(db, actor, "SELECT part.hash FROM chat_file_upload_chunks part JOIN chat_file_uploads u"
      + " ON u.id=part.upload_id WHERE u.id=?5 AND u.conversation_id=?4 AND u.user_id=?3 AND part.part=?6"
      + " AND part.committed=1 AND " + ownerScope(false, sponsored), conversationId, id, index).first<string>("hash");
    if (recorded !== hash) throw new GenerationError("FILE_CHUNK_CONFLICT", 409);
    return chatUploadView(await getChatUpload(db, actor, conversationId, id, env));
  }

  const lease = crypto.randomUUID();
  const claim = await query(db, actor, "UPDATE chat_file_uploads SET lease_token=?7,lease_until=?2+?8 WHERE " + activeUpload
    + " AND state='uploading' AND next_chunk=?6 AND lease_until<=?2 AND " + ownerScope(true, sponsored) + " AND " + currentUpload
    + " RETURNING id", conversationId, id, index, lease, chunkLease).first();
  if (!claim) {
    checkUploadState(await getChatUpload(db, actor, conversationId, id, env));
    throw new GenerationError("FILE_UPLOAD_BUSY", 409);
  }

  try {
    const { buffer, hash } = await readUploadChunk(request, size);
    const putGuard = "EXISTS (SELECT 1 FROM chat_file_uploads WHERE " + activeUpload
      + " AND state='uploading' AND next_chunk=?6 AND lease_token=?7 AND lease_until>?2 AND " + currentUpload + ") AND " + ownerScope(true, sponsored);
    const objectKey = chunkScope(id, index) + lease;
    await query(db, actor, "INSERT INTO chat_file_upload_chunks(upload_id,part,bytes,hash,object_key)"
      + " SELECT ?5,?6,?8,?9,?10 WHERE " + putGuard + " ON CONFLICT(upload_id,part) DO NOTHING",
    conversationId, id, index, lease, size, hash, objectKey).run();
    const chunk = await query(db, actor, "SELECT hash,bytes,object_key AS objectKey FROM chat_file_upload_chunks"
      + " WHERE upload_id=?5 AND part=?6 AND committed=0 AND " + putGuard, conversationId, id, index, lease).first<ChunkRecord>();
    if (!chunk) throw new GenerationError("FILE_UPLOAD_CANCELED", 409);
    if (chunk.hash !== hash || chunk.bytes !== size) throw new GenerationError("FILE_CHUNK_CONFLICT", 409);
    const key = await chunkKey(secret, upload);
    const body = await encryptChunk(key, upload, index, buffer);
    const stored = await bucket.put(chunk.objectKey, body, {
      onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/octet-stream" },
    });
    if (!stored) await decryptChunk(bucket, key, upload, index, chunk);
    else if (stored.size !== body.length) throw new GenerationError("FILE_UNAVAILABLE", 503);
    const updates = await db.batch([
      query(db, actor, "UPDATE chat_file_upload_chunks SET committed=1"
        + " WHERE upload_id=?5 AND part=?6 AND committed=0 AND " + putGuard, conversationId, id, index, lease),
      query(db, actor, "UPDATE chat_file_uploads SET next_chunk=next_chunk+1,received_bytes=received_bytes+?8"
        + " WHERE " + activeUpload + " AND state='uploading' AND next_chunk=?6 AND lease_token=?7 AND lease_until>?2"
        + " AND changes()=1", conversationId, id, index, lease, size),
    ]);
    if (updates[1].meta.changes !== 1) throw new GenerationError("FILE_UPLOAD_CANCELED", 409);
    return chatUploadView(await getChatUpload(db, actor, conversationId, id, env));
  } finally {
    await releaseChatUpload(db, id, lease);
  }
}

export function isChatUploadClaimCurrent(db: D1Database, actor: EligibilityActor, upload: ChatUploadRecord, lease: string,
  env?: UnifiedAttachmentEnvironment) {
  if (env && !attachmentUploadAdmissionOpen(env, actor)) return Promise.resolve(false);
  return query(db, actor, "SELECT 1 FROM chat_file_uploads WHERE " + activeUpload + " AND state='processing'"
    + " AND lease_token=?6 AND lease_until>?2 AND " + ownerScope(true, withSponsoredUpload(env, actor)) + " AND " + currentUpload,
  upload.conversationId, upload.id, lease).first().then(Boolean);
}

async function fileSource(target: ReturnType<typeof storage>, upload: ChatUploadRecord,
  readPart: (index: number) => Promise<ChunkRecord | null>): Promise<ChatFileSource> {
  const key = await chunkKey(target.secret, upload);
  async function part(index: number) {
    const chunk = await readPart(index);
    if (!chunk) throw new GenerationError("FILE_UPLOAD_CANCELED", 409);
    return decryptChunk(target.bucket, key, upload, index, chunk);
  }
  return {
    bytes: upload.bytes,
    stream() {
      let index = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (index >= upload.nextChunk) {
            controller.close();
            return;
          }
          controller.enqueue(await part(index++));
        },
      });
    },
    async read(offset, length) {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0
        || offset + length > upload.bytes || length > 8 * chatUploadChunkBytes) {
        throw new GenerationError("FILE_LIMIT", 413);
      }
      const result = new Uint8Array(length);
      for (let position = 0; position < length;) {
        const absolute = offset + position;
        const bytes = await part(Math.floor(absolute / chatUploadChunkBytes));
        const start = absolute % chatUploadChunkBytes;
        const slice = bytes.subarray(start, start + length - position);
        result.set(slice, position);
        position += slice.length;
      }
      return result;
    },
  };
}

function uploadSource(db: D1Database, actor: EligibilityActor, target: ReturnType<typeof storage>,
  upload: ChatUploadRecord, lease: string, sponsored: boolean) {
  return fileSource(target, upload, index => query(db, actor, "SELECT part.hash,part.bytes,part.object_key AS objectKey"
    + " FROM chat_file_upload_chunks part JOIN chat_file_uploads u ON u.id=part.upload_id"
    + " WHERE u.id=?5 AND u.conversation_id=?4 AND u.user_id=?3 AND u.expires_at>?2 AND u.state='processing'"
    + " AND u.lease_token=?6 AND u.lease_until>?2 AND part.part=?7 AND committed=1 AND " + ownerScope(true, sponsored)
    + " AND " + currentModel("u.model_id", "u.model_revision", "u.credential_revision"),
  upload.conversationId, upload.id, lease, index).first<ChunkRecord>());
}

const retainedImageScope = (sponsored: boolean) => "u.result_file_id=f.id AND u.user_id=?3 AND f.user_id=?3"
  + " AND u.conversation_id=?4 AND f.conversation_id=?4 AND u.state='complete' AND u.reserved_bytes>0"
  + " AND f.state='ready' AND f.expires_at=u.expires_at AND u.expires_at>?2 AND " + ownerScope(true, sponsored);
const retainedImageJoin = " FROM ds_unified_attachment_sources s JOIN chat_file_uploads u ON u.id=s.upload_id"
  + " JOIN chat_history_files f ON f.id=s.file_id";

export function hasRetainedImage(db: D1Database, actor: EligibilityActor, conversationId: string, fileId: string,
  env?: UnifiedAttachmentEnvironment) {
  return query(db, actor, "SELECT 1" + retainedImageJoin + " WHERE f.id=?5 AND f.kind='image' AND " + retainedImageScope(withSponsoredUpload(env, actor)),
    conversationId, fileId).first().then(Boolean);
}

async function openRetainedSource(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment,
  conversationId: string, fileId: string, kind: "image" | "text") {
  const owned = retainedImageScope(withSponsoredUpload(env, actor));
  const upload = await query(db, actor, "SELECT " + uploadFields + retainedImageJoin
    + " WHERE f.id=?5 AND f.kind=?6 AND " + owned, conversationId, fileId, kind).first<ChatUploadRecord>();
  if (!upload) return null;
  const target = storage(env);
  return fileSource(target, upload, index => query(db, actor, "SELECT part.hash,part.bytes,part.object_key AS objectKey"
    + retainedImageJoin + " JOIN chat_file_upload_chunks part ON part.upload_id=u.id"
    + " WHERE f.id=?5 AND part.part=?6 AND part.committed=1 AND " + owned,
  conversationId, fileId, index).first<ChunkRecord>());
}

export async function openRetainedImage(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment,
  conversationId: string, fileId: string) {
  const source = await openRetainedSource(db, actor, env, conversationId, fileId, "image");
  if (!source) throw new GenerationError("FILE_UNAVAILABLE", 409);
  return source;
}

export function openRetainedText(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment,
  conversationId: string, fileId: string) {
  return openRetainedSource(db, actor, env, conversationId, fileId, "text");
}

export async function claimChatUpload(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment,
  conversationId: string, id: string) {
  requireStageAdmission(env, actor);
  const target = storage(env);
  const upload = await getChatUpload(db, actor, conversationId, id, env);
  const sponsored = withSponsoredUpload(env, actor);
  const state = checkUploadState(upload);
  if (state === "complete") return null;
  if (upload.receivedBytes !== upload.bytes) throw new GenerationError("FILE_UPLOAD_INCOMPLETE", 409);
  const lease = crypto.randomUUID();
  const claimed = await query(db, actor, "UPDATE chat_file_uploads SET state='processing',lease_token=?6,lease_until=?2+?7 WHERE "
    + activeUpload + " AND state IN ('uploading','processing') AND received_bytes=bytes AND lease_until<=?2"
    + " AND NOT EXISTS (SELECT 1 FROM chat_history_files WHERE id=?5)"
    + " AND " + ownerScope(true, sponsored) + " AND " + currentUpload
    + " RETURNING id", conversationId, id, lease, dispatchLease).first();
  if (!claimed) return null;
  try {
    return { upload: { ...upload, state: "processing" as const }, lease, source: await uploadSource(db, actor, target, upload, lease, sponsored) };
  } catch (error) {
    await releaseChatUpload(db, id, lease);
    throw error;
  }
}

export async function finishChatUpload(db: D1Database, env: ChatUploadEnvironment, id: string, lease: string, resultFileId?: string) {
  await db.prepare("UPDATE chat_file_uploads SET state=CASE WHEN state='processing' THEN 'complete' ELSE state END,"
    + " result_file_id=CASE WHEN state='processing' THEN ?3 ELSE result_file_id END,lease_token=NULL,lease_until=0"
    + " WHERE id=?1 AND lease_token=?2 AND state IN ('processing','canceled')")
    .bind(id, lease, resultFileId ?? null).run();
  if (env.DS_CHAT_FILE_STAGING) await cleanupChatUploads(db, env.DS_CHAT_FILE_STAGING, id).catch(() => undefined);
}

export async function cancelChatUpload(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment, conversationId: string, id: string) {
  await getChatUpload(db, actor, conversationId, id, env);
  await query(db, actor, "UPDATE chat_file_uploads SET state=CASE WHEN expires_at>?2 THEN 'canceled' ELSE 'expired' END"
    + " WHERE id=?5 AND conversation_id=?4 AND user_id=?3 AND state IN ('uploading','processing') AND " + ownerScope(false, withSponsoredUpload(env, actor)),
  conversationId, id).run();
  if (env.DS_CHAT_FILE_STAGING) await cleanupChatUploads(db, env.DS_CHAT_FILE_STAGING, id).catch(() => undefined);
  return chatUploadView(await getChatUpload(db, actor, conversationId, id, env));
}

export async function cleanupChatUploads(db: D1Database, bucket: R2Bucket, target?: string) {
  const terminal = "state IN ('expired','canceled','complete')";
  const supportsRetained = Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_unified_attachment_sources'").first());
  const retained = supportsRetained
    ? " AND NOT EXISTS (SELECT 1 FROM ds_unified_attachment_sources s JOIN chat_history_files f ON f.id=s.file_id"
      + " WHERE s.upload_id=chat_file_uploads.id AND f.state='ready' AND f.expires_at=chat_file_uploads.expires_at"
      + " AND f.expires_at>unixepoch())" : "";
  const { results } = await db.prepare("SELECT id FROM chat_file_uploads WHERE reserved_bytes>0 AND lease_until<=unixepoch()"
    + " AND (expires_at<=unixepoch() OR " + terminal + ")" + retained
    + " AND (?1 IS NULL OR id=?1) ORDER BY expires_at,id LIMIT 4")
    .bind(target ?? null).all<{ id: string }>();
  for (const { id } of results) {
    const lease = crypto.randomUUID();
    const claim = await db.prepare("UPDATE chat_file_uploads SET lease_token=?2,lease_until=unixepoch()+?3,"
      + " state=CASE WHEN " + terminal + " THEN state ELSE 'expired' END WHERE id=?1 AND reserved_bytes>0"
      + " AND lease_until<=unixepoch() AND (expires_at<=unixepoch() OR " + terminal + ")" + retained + " RETURNING id")
      .bind(id, lease, cleanLease).first();
    if (!claim) continue;
    try {
      const { results: objects } = await db.prepare("SELECT part,object_key AS objectKey FROM chat_file_upload_chunks WHERE upload_id=?")
        .bind(id).all<{ part: number; objectKey: string }>();
      if (objects.some(row => !uuidPattern.test(id) || !row.objectKey.startsWith(chunkScope(id, row.part)))) {
        throw new Error("Attachment staging cleanup scope mismatch");
      }
      if (objects.length) await bucket.delete(objects.map(row => row.objectKey));
      await db.batch([
        ...(supportsRetained ? [db.prepare("DELETE FROM ds_unified_attachment_sources WHERE upload_id=?1 AND EXISTS"
          + " (SELECT 1 FROM chat_file_uploads WHERE id=?1 AND lease_token=?2 AND " + terminal + ")").bind(id, lease)] : []),
        db.prepare("DELETE FROM chat_file_upload_chunks WHERE upload_id=?1 AND EXISTS"
          + " (SELECT 1 FROM chat_file_uploads WHERE id=?1 AND lease_token=?2 AND " + terminal + ")").bind(id, lease),
        db.prepare("UPDATE chat_file_uploads SET reserved_bytes=0 WHERE id=?1 AND lease_token=?2 AND " + terminal).bind(id, lease),
      ]);
    } finally {
      await releaseChatUpload(db, id, lease);
    }
  }
  await db.prepare("DELETE FROM chat_file_uploads WHERE id IN (SELECT id FROM chat_file_uploads"
    + " WHERE reserved_bytes=0 AND lease_until=0 AND " + terminal + " AND created_at<=unixepoch()-?1"
    + " ORDER BY created_at LIMIT 20)").bind(receiptLifetime).run();
}
