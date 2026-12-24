import { libraryResultPrefix } from "./library";
import type { EligibilityActor } from "../ds-eligibility/store";
import { query } from "../ds-history/store";
import { modelMasterEncryptionKey } from "../ds-models/credentials";
import type { UnifiedAttachmentEnvironment, UnifiedAttachmentResult } from "./unified-results";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const associatedData = (id: string, contentHash: string) => encoder.encode(JSON.stringify(["ds-library-rendition", id, contentHash]));

export async function readLibraryRendition(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment, id: string,
  contentHash: string) {
  const rendition = await query(db, actor, `SELECT r.object_key AS objectKey,r.key_version AS keyVersion,r.bytes
    FROM ds_library_renditions r JOIN ds_library_files f ON f.id=r.file_id
    WHERE f.id=?4 AND f.user_id=?3 AND f.state='ready' AND ?1 IS NOT NULL AND ?2>0`, id)
    .first<{ objectKey: string; keyVersion: number; bytes: number }>();
  if (!rendition || !env.DS_CHAT_FILE_STAGING) return null;
  const object = await env.DS_CHAT_FILE_STAGING.get(rendition.objectKey);
  if (!object || object.size !== rendition.bytes) return null;
  const encrypted = new Uint8Array(await object.arrayBuffer());
  const { key } = await modelMasterEncryptionKey(env, rendition.keyVersion);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: encrypted.subarray(0, 12),
    additionalData: associatedData(id, contentHash) }, key, encrypted.subarray(12));
  return JSON.parse(decoder.decode(decrypted)) as UnifiedAttachmentResult;
}

export async function saveLibraryRendition(db: D1Database, actor: EligibilityActor, env: UnifiedAttachmentEnvironment, id: string,
  contentHash: string, result: UnifiedAttachmentResult, encryption: Awaited<ReturnType<typeof modelMasterEncryptionKey>>) {
  if (result.mode === "vision" || !env.DS_CHAT_FILE_STAGING) return;
  const bucket = env.DS_CHAT_FILE_STAGING;
  const objectKey = libraryResultPrefix + id + "/" + crypto.randomUUID();
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(result));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: associatedData(id, contentHash) },
    encryption.key, plaintext);
  const bytes = await new Blob([nonce, ciphertext]).arrayBuffer();
  await bucket.put(objectKey, bytes);
  const saved = await db.prepare(`INSERT INTO ds_library_renditions(file_id,object_key,key_version,bytes)
    SELECT ?1,?3,?4,?5 WHERE EXISTS (SELECT 1 FROM ds_library_files WHERE id=?1 AND user_id=?2 AND state='ready')
    ON CONFLICT DO NOTHING RETURNING object_key`).bind(id, actor.userId, objectKey, encryption.keyVersion, bytes.byteLength)
    .first<string>("object_key");
  if (!saved) await bucket.delete(objectKey);
}
