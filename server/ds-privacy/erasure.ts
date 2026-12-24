import type { ImportEnvironment } from "../ds-history-import/job-store";
import { eraseSupplierFiles, type ChatFileEnvironment } from "../ds-files/store";
import { hasInheritanceSchema } from "../ds-role-inheritance/store";
import { reconcileWalletErasureCloseouts } from "../ds-wallet/store";

export type AccountErasureEnvironment = ChatFileEnvironment & ImportEnvironment & {
  DS_ACCOUNT_ERASURE_SECRET?: string;
  DS_TASK73_LIFECYCLE?: string;
  DS_TASK73_AUTOMATIC?: string;
};

interface ErasureEvent {
  id: string;
  issuer: string;
  subject: string;
  deletedAt: string;
}

interface Receipt {
  id: string;
  userId: string | null;
  occurredAt: string;
  completedAt: number | null;
}

const registered = `SELECT user_id FROM ds_account_erasures
  WHERE id=?1 AND issuer=?2 AND subject=?3 AND occurred_at=?4 AND completed_at IS NULL`;
const ownedTables = [
  "ds_admin_profiles", "ds_email_send_events", "ds_email_challenges", "ds_ownership_attempts",
  "ds_profile_memory_clear_tokens", "ds_role_memory_clear_tokens", "ds_conversation_memory_clear_tokens",
  "ds_context_summaries", "ds_conversation_memory_summaries", "ds_intelligent_memory_proposals", "ds_intelligent_memory_facts",
  "ds_profile_memories", "ds_role_memories", "ds_conversation_memories", "memory_entries", "ds_profile_memory_exclusions",
  "ds_profile_memory_settings", "ds_context_compression_settings", "ds_conversation_memory_settings", "ds_role_memory_settings",
  "ds_memory_automation_settings", "ds_memory_automation_cursors", "ds_history_retrieval_settings", "ds_history_retrieval_boundaries",
  "ds_history_index_backfill", "ds_history_retrieval_runs", "ds_default_roles", "ds_role_invalidations",
  "ds_history_originals", "ds_history_import_jobs", "ds_attachment_ocr_archives", "chat_file_uploads",
  "ds_library_capacity_grants", "ds_library_preferences",
] as const;

async function sealAccount(db: D1Database, event: ErasureEvent) {
  const forEvent = (sql: string) => db.prepare(sql).bind(event.id, event.issuer, event.subject, event.deletedAt);
  await db.batch([
    forEvent(`INSERT INTO ds_account_erasures(id,issuer,subject,user_id,occurred_at)
      VALUES(?1,?2,?3,(SELECT user_id FROM aeris_identities WHERE issuer=?2 AND subject=?3),?4)
      ON CONFLICT DO NOTHING`),
    forEvent(`UPDATE users SET status='suspended',verified_email=NULL,email_verified_at=NULL WHERE id=(${registered})`),
    forEvent(`DELETE FROM ds_login_transactions WHERE
      browser_session_digest IN (SELECT token_digest FROM ds_sessions WHERE user_id=(${registered}))
      OR replace_session_digest IN (SELECT token_digest FROM ds_sessions WHERE user_id=(${registered}))`),
    forEvent(`UPDATE ds_sessions SET revoked_at=max(unixepoch(),created_at)
      WHERE user_id=(${registered}) AND revoked_at IS NULL`),
    forEvent(`DELETE FROM ds_sessions WHERE user_id=(${registered})`),
    forEvent(`UPDATE ds_generation_events SET stop_requested_at=coalesce(stop_requested_at,unixepoch())
      WHERE user_id=(${registered}) AND outcome='started'`),
    forEvent(`UPDATE ds_intelligent_memory_tasks
      SET cancel_requested=1,revision=revision+1,updated_at=unixepoch()*1000,
      status=CASE WHEN status IN ('pending','authorization_required') THEN 'canceled' ELSE status END,
      reason=CASE WHEN status IN ('pending','authorization_required') THEN 'account_erased' ELSE reason END
      WHERE account_id=(${registered}) AND status IN ('pending','authorization_required','budget_reserved','dispatched') AND cancel_requested=0`),
    forEvent(`UPDATE ds_age_attestation SET revoked_at=unixepoch() WHERE user_id=(${registered}) AND revoked_at IS NULL`),
    forEvent(`UPDATE ds_voice_production_consents SET revoked_at=max(unixepoch(),granted_at)
      WHERE user_id=(${registered}) AND revoked_at IS NULL`),
  ]);
  return db.prepare(`SELECT id,user_id AS userId,occurred_at AS occurredAt,completed_at AS completedAt
    FROM ds_account_erasures WHERE issuer=? AND subject=?`).bind(event.issuer, event.subject).first<Receipt>();
}

async function drainStorage(db: D1Database, env: AccountErasureEnvironment, accountId: string) {
  const sources = [
    `SELECT ?1,'files',c.object_key,0 FROM chat_file_upload_chunks c JOIN chat_file_uploads u ON u.id=c.upload_id WHERE u.user_id=?1`,
    `SELECT ?1,'files',c.object_key,0 FROM ds_library_chunks c JOIN ds_library_files f ON f.id=c.file_id WHERE f.user_id=?1`,
    `SELECT ?1,'files',r.object_key,0 FROM ds_library_renditions r JOIN ds_library_files f ON f.id=r.file_id WHERE f.user_id=?1`,
    `SELECT ?1,'files',CASE scope WHEN 'library' THEN 'ds-personal-library-ocr/v1/' ELSE 'ds-chat-file-staging/v1/ocr/' END || id || '/',1
      FROM ds_attachment_ocr_archives WHERE user_id=?1`,
    `SELECT ?1,'import',c.object_key,0 FROM ds_history_import_chunks c JOIN ds_history_import_jobs j ON j.id=c.job_id
      WHERE j.user_id=?1 AND c.object_key IS NOT NULL`,
    `SELECT ?1,'originals',object_key,0 FROM ds_history_originals WHERE user_id=?1`,
  ];
  await db.batch(sources.map(source => db.prepare(
    "INSERT OR IGNORE INTO ds_account_erasure_objects(account_id,bucket,object_key,is_prefix) " + source,
  ).bind(accountId)));
  const bindings = { files: env.DS_CHAT_FILE_STAGING, import: env.DS_HISTORY_IMPORT_BUCKET, originals: env.DS_HISTORY_IMPORT_ORIGINAL_BUCKET };
  const { results } = await db.prepare(`SELECT bucket,object_key AS objectKey,is_prefix AS isPrefix
    FROM ds_account_erasure_objects WHERE account_id=? AND removed_at IS NULL ORDER BY bucket,object_key LIMIT 256`).bind(accountId)
    .all<{ bucket: keyof typeof bindings; objectKey: string; isPrefix: number }>();
  const acknowledged: string[] = [];
  for (const kind of ["files", "import", "originals"] as const) {
    const objects = results.filter(row => row.bucket === kind);
    if (!objects.length) continue;
    const bucket = bindings[kind];
    if (!bucket) return false;
    const keys = objects.filter(row => !row.isPrefix).map(row => row.objectKey);
    if (keys.length) await bucket.delete(keys);
    for (const { objectKey } of objects.filter(row => row.isPrefix).slice(0, 4)) {
      const page = await bucket.list({ prefix: objectKey, limit: 128 });
      if (page.objects.length) await bucket.delete(page.objects.map(object => object.key));
      if (!page.truncated) keys.push(objectKey);
    }
    acknowledged.push(...keys.map(key => JSON.stringify([kind, key])));
  }
  // Keep acknowledged rows until the D1 source records are purged or a retry
  // would keep re-enqueueing the same first page.
  await db.prepare(`UPDATE ds_account_erasure_objects SET removed_at=unixepoch()
    WHERE account_id=?1 AND json_array(bucket,object_key) IN (SELECT value FROM json_each(?2))`)
    .bind(accountId, JSON.stringify(acknowledged)).run();
  return await db.prepare("SELECT 1 FROM ds_account_erasure_objects WHERE account_id=? AND removed_at IS NULL LIMIT 1")
    .bind(accountId).first() === null;
}

async function purgeAccount(db: D1Database, receipt: Receipt & { userId: string }, supplierComplete: boolean) {
  const { userId, id } = receipt;
  const remove = (sql: string) => db.prepare(sql).bind(userId);
  const inheritance = await hasInheritanceSchema(db);
  await db.batch([
    ...ownedTables.map(table => remove(`DELETE FROM ${table} WHERE user_id=?`)),
    ...(inheritance ? [remove("DELETE FROM ds_role_inheritance_runs WHERE user_id=?")] : []),
    remove(`DELETE FROM ds_library_attachment_links
      WHERE file_id IN (SELECT id FROM ds_library_files WHERE user_id=?)`),
    remove("DELETE FROM ds_library_files WHERE user_id=?"),
    remove("DELETE FROM ds_eligibility_emails WHERE owner_user_id=?"),
    remove("UPDATE ds_admin_events SET previous_value=NULL,new_value=NULL WHERE user_id=? AND action='profile' AND (previous_value IS NOT NULL OR new_value IS NOT NULL)"),
    remove("DELETE FROM ds_consumer_quotes WHERE account_id=?"),
    remove(`DELETE FROM ds_account_merge_history WHERE source_user_id=?1
      OR merge_id IN (SELECT id FROM ds_account_merges WHERE keep_user_id=?1)`),
    remove("UPDATE ds_account_merge_members SET label='已注销',verified_email='',email_verified_at='' WHERE user_id=?"),
    remove("DELETE FROM chat_history_branches WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id=?)"),
    remove("DELETE FROM chat_messages WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id=?)"),
    ...["chat_history_file_text", "ds_unified_attachment_results", "ds_unified_attachment_vision_results"].map(table =>
      remove(`DELETE FROM ${table} WHERE file_id IN (SELECT id FROM chat_history_files WHERE user_id=?)`)),
    remove(`DELETE FROM chat_history_files WHERE user_id=? AND
      (state IN ('failed','deleted','expired') OR (expiry_unverified=0 AND expires_at<=unixepoch()))`),
    remove(`DELETE FROM conversations WHERE user_id=?
      AND NOT EXISTS(SELECT 1 FROM chat_history_files f WHERE f.conversation_id=conversations.id)`),
    // Supplier retries need a foreign-key parent, not the user's chat title or branch.
    remove(`UPDATE conversations SET title='已注销',last_history_request_id=NULL,active_branch_id=NULL
      WHERE user_id=? AND (title<>'已注销' OR last_history_request_id IS NOT NULL OR active_branch_id IS NOT NULL)`),
    remove("DELETE FROM ds_role_versions WHERE role_id IN (SELECT id FROM ds_roles WHERE user_id=?)"),
    remove("DELETE FROM ds_roles WHERE user_id=?"),
    remove("DELETE FROM ds_history_index_documents WHERE user_id=?"),
    remove("DELETE FROM ds_history_index_dirty WHERE user_id=?"),
    remove("DELETE FROM ds_account_erasure_objects WHERE account_id=?"),
    ...(supplierComplete ? [db.prepare(`UPDATE ds_account_erasures SET completed_at=unixepoch()
      WHERE id=? AND completed_at IS NULL AND NOT EXISTS(SELECT 1 FROM chat_history_files WHERE user_id=?)`).bind(id, userId)] : []),
  ]);
}

export async function eraseAccount(db: D1Database, env: AccountErasureEnvironment, event: ErasureEvent) {
  const receipt = await sealAccount(db, event);
  if (!receipt || receipt.id !== event.id || receipt.occurredAt !== event.deletedAt) return "conflict";
  if (receipt.userId) await reconcileWalletErasureCloseouts(db, receipt.userId);
  if (receipt.completedAt !== null) return true;
  if (!receipt.userId) {
    await db.prepare("UPDATE ds_account_erasures SET completed_at=unixepoch() WHERE id=?").bind(event.id).run();
    return true;
  }
  const account = receipt.userId;
  // Give already dispatched work time to persist its billing and supplier
  // acknowledgements. The closed account cannot acquire a new session.
  const inFlight = await db.prepare(`SELECT 1 WHERE EXISTS(
    SELECT 1 FROM ds_generation_events WHERE user_id=?1 AND outcome='started' AND lease_until>unixepoch()
    UNION ALL SELECT 1 FROM chat_file_uploads WHERE user_id=?1 AND state='processing' AND lease_until>unixepoch()
    UNION ALL SELECT 1 FROM ds_history_import_jobs WHERE user_id=?1 AND lease_until>unixepoch()
    UNION ALL SELECT 1 FROM ds_account_merge_locks l JOIN ds_account_merges m ON m.id=l.merge_id
      WHERE l.user_id=?1 AND m.state NOT IN ('COMMITTED','COMPENSATED','CANCELLED')
  )`).bind(account).first();
  if (inFlight) return false;
  const [storageComplete, supplierComplete] = await Promise.all([
    drainStorage(db, env, account), eraseSupplierFiles(db, env, account),
  ]);
  if (!storageComplete) return false;
  await purgeAccount(db, { ...receipt, userId: account }, supplierComplete);
  return Boolean(await db.prepare("SELECT 1 FROM ds_account_erasures WHERE id=? AND completed_at IS NOT NULL")
    .bind(event.id).first());
}
