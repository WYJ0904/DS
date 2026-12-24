import { unixTime } from "../auth/tokens";
import { GenerationError } from "../ds-chat/providers";
import type { EligibilityActor } from "../ds-eligibility/store";
import { requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { owner, query, uuidPattern } from "../ds-history/store";
import { apiHeaders, apiJson, bodyIsEmpty, methodNotAllowed } from "../http";
import { cleanupChatUploads } from "./staging";
import { chatUploadAvailable, type ChatUploadEnvironment } from "./source";

export const temporaryAttachmentPath = "/api/chat/files/temporary";
const lifetime = 3_600;
const unavailable = () => new GenerationError("FILE_UNAVAILABLE", 404);

export async function hasTemporaryAttachmentScopes(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_temporary_attachment_scopes'").first());
}

export async function isTemporaryAttachmentScope(db: D1Database, id: string) {
  return await hasTemporaryAttachmentScopes(db) && Boolean(await db.prepare(
    "SELECT 1 FROM ds_temporary_attachment_scopes WHERE conversation_id=?",
  ).bind(id).first());
}

export async function assertTemporaryAttachmentScope(db: D1Database, actor: EligibilityActor, id: string) {
  if (!uuidPattern.test(id) || !await hasTemporaryAttachmentScopes(db)) throw unavailable();
  const result = await query(db, actor, `SELECT 1 FROM ds_temporary_attachment_scopes s JOIN conversations c ON c.id=s.conversation_id
    WHERE ${owner} AND c.id=?4 AND s.expires_at>?2 AND c.deleted_at IS NULL AND c.archived_at IS NULL`, id).first();
  if (!result) throw unavailable();
}

export async function createTemporaryAttachmentScope(db: D1Database, actor: EligibilityActor) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const [created, marked] = await db.batch([
    query(db, actor, `INSERT INTO conversations(id,user_id,title,role_key,role_ref,created_at,updated_at)
      SELECT ?4,c.user_id,'新对话','general','general',?5,?5 FROM (SELECT ?3 AS user_id) c WHERE ${owner} RETURNING id`, id, now),
    db.prepare("INSERT INTO ds_temporary_attachment_scopes(conversation_id,expires_at) VALUES(?,?)").bind(id, unixTime() + lifetime),
  ]);
  if (!created.results.length || marked.meta.changes !== 1) throw unavailable();
  return id;
}

export async function closeTemporaryAttachmentScope(db: D1Database, actor: EligibilityActor, id: string) {
  const result = await query(db, actor, `UPDATE ds_temporary_attachment_scopes SET expires_at=?2
    WHERE conversation_id=?4 AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=?4 AND ${owner}) RETURNING conversation_id`, id)
    .first<string>("conversation_id");
  if (!result) throw unavailable();
}

export async function maintainTemporaryAttachmentScopes(db: D1Database, bucket: R2Bucket, target?: string) {
  if (!await hasTemporaryAttachmentScopes(db)) return;
  const now = unixTime();
  const scopes = await db.prepare(`SELECT conversation_id AS id FROM ds_temporary_attachment_scopes WHERE expires_at<=?1 AND (?2 IS NULL OR conversation_id=?2)
    ORDER BY expires_at,conversation_id LIMIT 24`).bind(now, target ?? null).all<{ id: string }>();
  for (const { id } of scopes.results) {
    // Keep the tombstone until staging releases any in-flight provider upload.
    const notLeased = "NOT EXISTS (SELECT 1 FROM chat_file_uploads WHERE conversation_id=?1 AND lease_until>?2)";
    const results = await db.batch([
      db.prepare(`UPDATE chat_history_files SET state='expired',provider_id=NULL WHERE conversation_id=?1
        AND model_id='ds-platform-tools-v1' AND state IN ('processing','ready','unknown') AND ${notLeased}`).bind(id, now),
      db.prepare(`UPDATE chat_file_uploads SET state='canceled',result_file_id=NULL
        WHERE conversation_id=?1 AND state IN ('uploading','processing','complete') AND ${notLeased}`).bind(id, now),
      db.prepare(`DELETE FROM conversations WHERE id=?1 AND ${notLeased}`).bind(id, now),
    ]);
    if (results[2].meta.changes) {
      const stored = await db.prepare("SELECT id FROM chat_file_uploads WHERE conversation_id=? AND reserved_bytes>0")
        .bind(id).all<{ id: string }>();
      for (const file of stored.results) await cleanupChatUploads(db, bucket, file.id);
    }
  }
}

type Authorized = Awaited<ReturnType<typeof requireHistoryActor>>;
type Authorize = (verified: Authorized) => Promise<Authorized | Response>;
export interface TemporaryAttachmentEnvironment extends ChatUploadEnvironment {
  DS_TEMPORARY_CHAT_ENABLED?: string;
}

export async function temporaryAttachmentRoute(request: Request, env: HistoryEnvironment & TemporaryAttachmentEnvironment,
  path: string, authorize: Authorize, waitUntil?: (promise: Promise<void>) => void) {
  const id = path === temporaryAttachmentPath ? null : path.slice(temporaryAttachmentPath.length + 1);
  if (id !== null && !uuidPattern.test(id)) throw unavailable();
  const allowedMethod = id === null ? "POST" : "DELETE";
  if (request.method !== allowedMethod) return methodNotAllowed(allowedMethod);
  if (new URL(request.url).search || !await bodyIsEmpty(request)) throw new GenerationError("INVALID_REQUEST", 400);
  const verified = await requireHistoryActor(request, env);
  const { db, actor } = verified;
  if (!await hasTemporaryAttachmentScopes(db)) throw unavailable();
  if (id === null) {
    if (env.DS_TEMPORARY_CHAT_ENABLED !== "true" || !chatUploadAvailable(env)) throw unavailable();
    const admitted = await authorize(verified);
    if (admitted instanceof Response) return admitted;
    return apiJson({ scopeId: await createTemporaryAttachmentScope(db, actor) }, 201);
  }
  await closeTemporaryAttachmentScope(db, actor, id);
  if (env.DS_CHAT_FILE_STAGING) {
    const cleanup = maintainTemporaryAttachmentScopes(db, env.DS_CHAT_FILE_STAGING, id);
    if (waitUntil) waitUntil(cleanup.catch(() => undefined));
    else await cleanup;
  }
  return new Response(null, { status: 204, headers: apiHeaders });
}
