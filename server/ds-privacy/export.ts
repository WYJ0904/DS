import { activeDsActor } from "../auth/store";
import { GenerationError } from "../ds-chat/providers";
import { requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { decodeCursor, encodeCursor, query } from "../ds-history/store";
import { paymentObject } from "../ds-recharge/objects";
import { orderKey } from "../ds-recharge/store";
import type { RechargeEnvironment } from "../ds-recharge/routes";
import { hasInheritanceSchema, inheritanceLive } from "../ds-role-inheritance/store";
import { walletReadAllowed } from "../ds-wallet/eligibility";
import { apiJson, bodyIsEmpty, methodNotAllowed } from "../http";

const pageSize = 24;
const pageTextBytes = 1_048_576;
const contentDatasets = new Set(["legacyMemory", "profileMemory", "roleMemory", "conversationMemory", "roleInheritance", "reports"]);
const datasets = {
  account: `SELECT u.rowid AS position,u.id AS id,u.verified_email AS verifiedEmail,u.email_verified_at AS emailVerifiedAt,
    u.created_at AS createdAt,a.terms_version AS termsVersion,a.confirmed_at AS termsAcceptedAt,
    (SELECT z.granted_at FROM ds_voice_production_consents z WHERE z.user_id=u.id AND z.revoked_at IS NULL) AS voiceGrantedAt,
    (SELECT d.role_ref FROM ds_default_roles d WHERE d.user_id=u.id) AS defaultRole
    FROM users u LEFT JOIN ds_age_attestation a ON a.user_id=u.id AND a.revoked_at IS NULL WHERE u.id=?3`,
  chats: `SELECT c.rowid AS position,c.id,c.title,c.role_ref AS role,c.created_at AS createdAt,c.archived_at AS archivedAt
    FROM conversations c WHERE c.user_id=?3 AND c.deleted_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM ds_temporary_attachment_scopes t WHERE t.conversation_id=c.id)`,
  roles: `SELECT v.rowid AS position,r.id,r.status,v.version,v.created_at AS createdAt,v.settings_json AS settings
    FROM ds_role_versions v JOIN ds_roles r ON r.id=v.role_id WHERE r.user_id=?3 AND r.status<>'deleted'`,
  roleInheritance: `SELECT j.rowid AS position,j.id,j.status,j.target_role_id AS role,j.result_role_id AS resultRole,
    j.created_at AS createdAt,j.updated_at AS updatedAt,j.applied_json AS applied,
    CASE WHEN j.status='review' AND ${inheritanceLive} THEN j.suggestions_json END AS content
    FROM ds_role_inheritance_runs j WHERE j.user_id=?3`,
  profileMemory: `SELECT m.rowid AS position,m.id,m.category,m.content,m.source_type AS sourceType,m.authorized,m.visibility,
    m.user_confirmed AS userConfirmed,m.sensitive,m.created_at AS createdAt,m.updated_at AS updatedAt,
    m.role_ref AS role,coalesce(m.source_conversation_id,f.source_conversation_id) AS sourceConversationId,
    coalesce(m.source_message_id,f.source_message_id) AS sourceMessageId,
    f.valid_from AS validFrom,f.valid_until AS validUntil,f.status AS factStatus,f.nature
    FROM ds_profile_memories m LEFT JOIN ds_intelligent_memory_facts f ON f.layer='profile' AND f.memory_id=m.id AND f.user_id=m.user_id WHERE m.user_id=?3 AND m.deleted_at IS NULL`,
  roleMemory: `SELECT m.rowid AS position,m.id,m.role_ref AS role,m.role_version AS roleVersion,m.category,m.content,
    m.source_type AS sourceType,m.user_confirmed AS userConfirmed,m.authorized,m.created_at AS createdAt,m.updated_at AS updatedAt,
    m.event_at AS eventAt,coalesce(m.source_conversation_id,f.source_conversation_id) AS sourceConversationId,
    coalesce(m.source_branch_id,f.source_branch_id) AS sourceBranchId,coalesce(m.source_message_id,f.source_message_id) AS sourceMessageId,
    f.valid_from AS validFrom,f.valid_until AS validUntil,f.status AS factStatus,f.nature
    FROM ds_role_memories m LEFT JOIN ds_intelligent_memory_facts f ON f.layer='role' AND f.memory_id=m.id AND f.user_id=m.user_id WHERE m.user_id=?3 AND m.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM ds_roles r WHERE r.id=m.role_ref AND (r.user_id<>?3 OR r.status='deleted'))`,
  conversationMemory: `SELECT m.rowid AS position,m.id,m.conversation_id AS conversationId,m.branch_id AS branchId,m.category,
    m.content,m.source_type AS sourceType,m.authorized,m.user_confirmed AS userConfirmed,m.created_at AS createdAt,m.updated_at AS updatedAt,
    m.event_at AS eventAt,m.source_message_id AS sourceMessageId,m.source_attempt_id AS sourceAttemptId,
    m.source_history_revision AS sourceHistoryRevision,f.valid_from AS validFrom,f.valid_until AS validUntil,f.status AS factStatus,f.nature
    FROM ds_conversation_memories m JOIN conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id
    LEFT JOIN ds_intelligent_memory_facts f ON f.layer='conversation' AND f.memory_id=m.id AND f.user_id=m.user_id
    WHERE m.user_id=?3 AND m.deleted_at IS NULL AND c.deleted_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM ds_temporary_attachment_scopes t WHERE t.conversation_id=c.id)`,
  legacyMemory: `SELECT m.rowid AS position,m.id,m.scope,m.role_key AS role,m.conversation_id AS conversationId,m.content,m.updated_at AS updatedAt
    FROM memory_entries m WHERE m.user_id=?3 AND (m.conversation_id IS NULL OR EXISTS(
    SELECT 1 FROM conversations c WHERE c.id=m.conversation_id AND c.user_id=?3 AND c.deleted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM ds_temporary_attachment_scopes t WHERE t.conversation_id=c.id)))`,
  libraryFiles: `SELECT f.rowid AS position,f.id,f.name,f.bytes,f.saved_at AS savedAt
    FROM ds_library_files f WHERE f.user_id=?3 AND f.state='ready'`,
  originals: `SELECT o.rowid AS position,o.id,o.name,o.mime,o.bytes,o.conversation_id AS conversationId
    FROM ds_history_originals o JOIN conversations c ON c.id=o.conversation_id AND c.user_id=o.user_id
    WHERE o.user_id=?3 AND o.state='ready' AND c.deleted_at IS NULL`,
  reports: `SELECT r.rowid AS position,r.id,r.description AS content,r.created_at AS createdAt,r.resolved_at AS resolvedAt
    FROM ds_abuse_reports r WHERE r.reporter_user_id=?3`,
  rechargeOrders: `SELECT o.rowid AS position,o.id,o.provider,CAST(o.amount_micros AS TEXT) AS paidMicros,
    CAST(o.gift_bonus_micros AS TEXT) AS giftMicros,h.state,o.created_at AS createdAt,f.expires_at AS expiresAt,
    f.matching_code AS matchingCode,f.matching_reported_at AS matchingReportedAt,f.payment_reference AS paymentReference,
    f.paid_at AS paidAt,f.payment_submitted_at AS submittedAt,f.cancelled_at AS cancelledAt,
    f.dispute_reason AS disputeReason,f.dispute_note AS disputeNote,f.disputed_at AS disputedAt,
    f.resolution,f.resolved_at AS resolvedAt,(f.payment_evidence_key IS NOT NULL) AS evidenceAttached
    FROM ds_wallet_orders o JOIN ds_wallet_order_history h ON h.id=o.id JOIN ds_recharge_order_flow f ON f.order_id=o.id
    WHERE o.user_id=?3 AND ${walletReadAllowed}`,
  rechargeReferences: `SELECT h.id AS position,h.order_id AS orderId,h.previous_reference AS previousReference,h.corrected_at AS correctedAt
    FROM ds_recharge_reference_history h JOIN ds_wallet_orders o ON o.id=h.order_id WHERE o.user_id=?3 AND ${walletReadAllowed}`,
  walletPostings: `SELECT p.rowid AS position,p.id,p.kind,CAST(p.amount_micros AS TEXT) AS amountMicros,
    CAST(p.amount_micros-p.gift_micros AS TEXT) AS paidMicros,CAST(p.gift_micros AS TEXT) AS giftMicros,
    CASE WHEN p.credit_account='prepaid_liability' THEN 'credit' ELSE 'debit' END AS direction,
    p.source_posting_id AS originalPostingId,p.created_at AS createdAt
    FROM ds_wallet_postings p WHERE p.user_id IN(SELECT user_id FROM ds_wallet_owners WHERE owner_id=?3) AND ${walletReadAllowed}`,
  walletActions: `SELECT a.seq position,o.id operationId,o.order_id orderId,o.business,o.quote_id quoteId,
    a.state,CAST(a.amount AS TEXT) amountMicros,CAST(min(o.gift,a.amount) AS TEXT) giftMicros,
    CAST(o.credit AS TEXT) creditMicros,a.created_at createdAt
    FROM ds_wallet_operations o JOIN ds_wallet_actions a ON a.operation_id=o.id
    WHERE o.user_id IN(SELECT user_id FROM ds_wallet_owners WHERE owner_id=?3) AND ${walletReadAllowed}`,
  legacyOriginals: `SELECT o.rowid AS position,o.id,o.name,o.mime,o.conversation_id AS conversationId
    FROM ds_history_import_attachments o JOIN conversations c ON c.id=o.conversation_id
    WHERE c.user_id=?3 AND c.deleted_at IS NULL`,
} as const;

function hasDataset(value: string): value is keyof typeof datasets {
  return Object.hasOwn(datasets, value);
}

export async function accountExportRoute(request: Request, env: HistoryEnvironment) {
  if (request.method !== "GET") return methodNotAllowed("GET");
  try {
    const { searchParams } = new URL(request.url);
    const dataset = searchParams.get("dataset") ?? "account";
    if (!hasDataset(dataset) || !await bodyIsEmpty(request) || [...searchParams].some(([key]) =>
      (key !== "dataset" && key !== "cursor") || searchParams.getAll(key).length !== 1)) {
      return apiJson({ error: "INVALID_REQUEST" }, 400);
    }
    const cursor = searchParams.get("cursor");
    const decoded = decodeCursor(cursor, "account-export", dataset);
    const after = decoded?.[0] ?? 0;
    if (cursor !== null && (decoded?.length !== 1 || typeof after !== "number" || !Number.isSafeInteger(after) || after < 1)) {
      return apiJson({ error: "INVALID_REQUEST" }, 400);
    }
    const { db, actor } = await requireHistoryActor(request, env);
    if (dataset === "roleInheritance" && !await hasInheritanceSchema(db)) return apiJson({ items: [], nextCursor: null });
    const textBytes = dataset === "roles" ? "octet_length(settings)"
      : contentDatasets.has(dataset) ? "coalesce(octet_length(content),0)" : "0";
    const { results: rows } = await query(db, actor, `WITH access AS MATERIALIZED (
        SELECT NOT EXISTS(SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3) AS unlocked WHERE ${activeDsActor}
      ), source AS NOT MATERIALIZED (${datasets[dataset]}),
      candidates AS MATERIALIZED (
        SELECT position,512+${textBytes} AS bytes FROM source WHERE position>?4 AND (SELECT unlocked FROM access)
        ORDER BY position LIMIT ?5+1
      ), measured AS MATERIALIZED (
        SELECT position,row_number() OVER (ORDER BY position) AS ordinal,
          sum(bytes) OVER (ORDER BY position ROWS UNBOUNDED PRECEDING) AS total_bytes FROM candidates
      ), selected AS MATERIALIZED (
        SELECT position FROM measured WHERE ordinal=1 OR (ordinal<=?5 AND total_bytes<=?6)
      ), export_page AS MATERIALIZED (
        SELECT source.* FROM source JOIN selected USING(position)
      )
      SELECT export_page.*,access.unlocked,(SELECT count(*) FROM candidates) > (SELECT count(*) FROM selected) AS more
      FROM access LEFT JOIN export_page ON access.unlocked ORDER BY export_page.position`,
    after as number, pageSize, pageTextBytes).all<Record<string, unknown> & { position: number | null; unlocked: number; more: number }>();
    if (!rows.length) return apiJson({ error: "SESSION_INVALID" }, 401);
    if (rows[0].unlocked !== 1) return apiJson({ error: "HISTORY_LOCKED" }, 409);
    const items = rows.flatMap(({ position, unlocked: _unlocked, more: _more, ...record }) => position === null ? [] : [record]);
    const last = rows.at(-1);
    return apiJson({ items, nextCursor: last?.more && last.position !== null ? encodeCursor("account-export", dataset, last.position) : null });
  } catch (error) {
    if (error instanceof GenerationError) return apiJson({ error: error.code }, error.status);
    return apiJson({ error: "ACCOUNT_EXPORT_UNAVAILABLE" }, 503);
  }
}

export async function accountRechargeEvidenceRoute(request: Request, env: HistoryEnvironment & RechargeEnvironment) {
  if (request.method !== "GET") return methodNotAllowed("GET");
  const { searchParams } = new URL(request.url);
  const id = searchParams.get("orderId");
  if (searchParams.size !== 1 || !orderKey(id) || !await bodyIsEmpty(request)) return apiJson({ error: "INVALID_REQUEST" }, 400);
  try {
    const { db, actor } = await requireHistoryActor(request, env);
    const bucket = env.DS_CHAT_FILE_STAGING;
    const keyForOrder = () => query(db, actor, `SELECT f.payment_evidence_key FROM ds_recharge_order_flow f
      JOIN ds_wallet_orders o ON o.id=f.order_id WHERE o.id=?4 AND o.user_id=?3
      AND ${activeDsActor} AND ${walletReadAllowed}`, id).first<string>("payment_evidence_key");
    const key = await keyForOrder();
    const mode = env.DS_ENV === "production" ? "collection" : "synthetic";
    if (bucket && key?.startsWith("recharge/" + mode + "/evidence/" + id + "/")) {
      const evidence = await paymentObject(bucket, key);
      if (evidence) {
        if (await keyForOrder() === key) return evidence;
        await evidence.body?.cancel();
      }
    }
    return apiJson({ error: "NOT_FOUND" }, 404);
  } catch (error) {
    if (error instanceof GenerationError) return apiJson({ error: error.code }, error.status);
    return apiJson({ error: "ACCOUNT_EXPORT_UNAVAILABLE" }, 503);
  }
}
