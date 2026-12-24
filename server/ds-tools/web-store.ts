import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import { staffGeneration } from "../ds-chat/quota";
import type { EligibilityActor } from "../ds-eligibility/store";
import type { UnifiedWebPlan, UnifiedWebRequest } from "./web-policy";
import type { WebDocument } from "./web-transport";
import type { ToolResultEnvelope, ToolResultSource } from "./result";

export type WebToolArtifact = ToolResultEnvelope<readonly WebDocument[], Extract<ToolResultSource, { kind: "search" | "link" }>>
  & { searchTopic?: string; searchTimeHint?: string };
export const webResultLifetimeSeconds = (operation: UnifiedWebRequest["operation"]) => operation === "search" ? 10 * 60 : 30 * 60;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

type WebScope = { userId: string; conversationId: string; branchId: string; messageId: string };

const eligibleAttempt = `
  FROM chat_history_attempts a
  JOIN conversations c ON c.id=a.conversation_id AND c.user_id=?3 AND c.deleted_at IS NULL AND c.archived_at IS NULL
  JOIN ds_generation_events e ON e.id=a.id AND e.user_id=c.user_id AND e.purpose='chat'
    AND e.outcome='started' AND e.lease_until>?2 AND e.stop_requested_at IS NULL AND e.attempts=0
  JOIN chat_history_web_evidence w ON w.attempt_id=a.id AND w.requested_mode=?6
  WHERE a.id=?4 AND a.conversation_id=?5 AND a.state='pending'
    AND ${activeDsActor} AND ((e.access_class='staff' AND ${staffGeneration})
      OR (e.access_class IN ('legacy','free') AND json_extract(e.thinking_config_json,'$.platformSponsoredTools')=1)
      OR (e.access_class='legacy' AND json_extract(e.thinking_config_json,'$.walletPaid')=1))
    AND (a.role_ref IS NULL OR EXISTS (SELECT 1 FROM ds_roles role
      WHERE role.id=a.role_ref AND role.user_id=?3 AND role.status='active' AND role.version=a.role_version))
    AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id=?3)
`;

export function activeWebScope(
  db: D1Database, actor: EligibilityActor, requestId: string, conversationId: string, mode: UnifiedWebPlan["mode"],
) {
  return db.prepare(`SELECT c.user_id AS userId,a.conversation_id AS conversationId,
    a.branch_id AS branchId,a.message_id AS messageId ${eligibleAttempt}`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, requestId, conversationId, mode).first<WebScope>();
}

function aad(scope: WebScope, operation: UnifiedWebRequest["operation"], inputDigest: string) {
  return encoder.encode(JSON.stringify(["ds-unified-web-v1", scope.userId, scope.conversationId,
    scope.branchId, scope.messageId, operation, inputDigest]));
}

async function keyFor(apiKey: string) {
  const material = await crypto.subtle.digest("SHA-256", encoder.encode("ds-unified-web-result-key-v1\0" + apiKey));
  return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function webRequestDigest(request: UnifiedWebRequest) {
  const identity = request.operation === "search"
    ? ["ds-web-v2", request.operation, request.query, request.count ?? null, request.needContent === true,
      request.originalQuestion ?? null, request.window ?? null]
    : ["ds-web-v1", request.operation, request.url];
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(identity)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function readWebResult(
  db: D1Database, scope: WebScope, operation: UnifiedWebRequest["operation"], inputDigest: string, apiKey: string,
  operationKey: string, usageOnly = false,
): Promise<WebToolArtifact | null> {
  const key = usageOnly ? "?8||':'||r.attempt_id" : "?8";
  // Usage-only requests key by attempt. Production can sponsor a free tool
  // call through either the unbilled or the tool-charge path.
  const receipt = usageOnly ? `coalesce((SELECT id FROM ds_unbilled_usage tally
    WHERE tally.account_id=r.user_id AND tally.activity=r.operation AND tally.operation_key=(${key})
      AND tally.state='settled'),charge.id)` : "charge.id";
  const row = await db.prepare(`SELECT r.ciphertext,r.nonce,r.created_at AS createdAt,r.expires_at AS expiresAt,${receipt} AS chargeId
    FROM ds_unified_web_results r LEFT JOIN ds_tool_charge_events charge
      ON charge.account_id=r.user_id AND charge.operation=r.operation AND charge.operation_key=(${key}) AND charge.state='settled'
    WHERE r.user_id=?1 AND r.conversation_id=?2 AND r.branch_id=?3 AND r.message_id=?4
      AND r.operation=?5 AND r.input_digest=?6 AND r.expires_at>?7`)
    .bind(scope.userId, scope.conversationId, scope.branchId, scope.messageId, operation, inputDigest, unixTime(), operationKey)
    .first<{ ciphertext: number[]; nonce: number[]; chargeId: string; createdAt: number; expiresAt: number }>();
  if (!row?.chargeId) return null;
  try {
    const plain = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: new Uint8Array(row.nonce), additionalData: aad(scope, operation, inputDigest),
    }, await keyFor(apiKey), new Uint8Array(row.ciphertext));
    const artifact = JSON.parse(decoder.decode(plain)) as WebToolArtifact;
    if (artifact.version !== 1 || artifact.accountId !== scope.userId || artifact.conversationId !== scope.conversationId
      || artifact.tool !== operation || artifact.chargeEventId !== row.chargeId
      || artifact.createdAt !== row.createdAt || artifact.expiresAt !== row.expiresAt || !Array.isArray(artifact.content)) return null;
    return artifact;
  } catch {
    // Credential rotation or a failed integrity check makes the old result stale.
    return null;
  }
}

export async function rememberWebResult(
  db: D1Database, actor: EligibilityActor, requestId: string, scope: WebScope, mode: UnifiedWebPlan["mode"],
  operation: UnifiedWebRequest["operation"], inputDigest: string, apiKey: string, artifact: WebToolArtifact, usageOnly = false,
) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: "AES-GCM", iv: nonce, additionalData: aad(scope, operation, inputDigest),
  }, await keyFor(apiKey), encoder.encode(JSON.stringify(artifact)));
  const now = unixTime();
  const unbilledDispatch = usageOnly ? `OR EXISTS (SELECT 1 FROM ds_unbilled_usage tally WHERE tally.id=?15
    AND tally.account_id=?3 AND tally.activity=?7 AND tally.state='dispatched')` : "";
  // Expiry cleanup runs in an AFTER INSERT trigger. D1's change count also
  // includes those deletions, so identify the authorized row explicitly.
  const savedAttempt = await db.prepare(`INSERT INTO ds_unified_web_results (
    user_id,conversation_id,branch_id,message_id,attempt_id,operation,input_digest,ciphertext,nonce,created_at,expires_at)
    SELECT c.user_id,a.conversation_id,a.branch_id,a.message_id,a.id,?7,?8,?9,?10,?14,?11
    ${eligibleAttempt} AND a.branch_id=?12 AND a.message_id=?13
      AND (EXISTS (SELECT 1 FROM ds_tool_charge_events tally WHERE tally.id=?15 AND tally.account_id=?3
        AND tally.operation=?7 AND tally.state='dispatched') ${unbilledDispatch})
    ON CONFLICT(user_id,conversation_id,branch_id,message_id,operation,input_digest) DO UPDATE SET
      attempt_id=excluded.attempt_id,ciphertext=excluded.ciphertext,nonce=excluded.nonce,
      created_at=excluded.created_at,expires_at=excluded.expires_at
    RETURNING attempt_id`)
    .bind(actor.tokenDigest, now, scope.userId, requestId, scope.conversationId, mode,
      operation, inputDigest, ciphertext, nonce.buffer, artifact.expiresAt, scope.branchId, scope.messageId,
      artifact.createdAt, artifact.chargeEventId).first<string>("attempt_id");
  return savedAttempt === requestId;
}
