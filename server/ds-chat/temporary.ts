import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import type { EligibilityActor } from "../ds-eligibility/store";
import { staffGeneration } from "./quota";

export function pendingTemporaryChat(db: D1Database, actor: EligibilityActor, requestId: string, tools = false) {
  return db.prepare(`SELECT user_id AS userId FROM ds_generation_events e
    WHERE e.id=?4 AND e.user_id=?3 AND e.purpose='chat' AND e.outcome='started'
      AND e.lease_until>?2 AND e.stop_requested_at IS NULL AND e.attempts=0 AND ${activeDsActor}
      AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)
      AND (?5=0 OR e.access_class='staff' AND ${staffGeneration}
        OR json_extract(e.thinking_config_json,'$.platformSponsoredTools')=1)`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, requestId, Number(tools)).first<{ userId: string }>();
}

export async function temporaryFilesReady(db: D1Database, actor: EligibilityActor, scopeId: string, ids: readonly string[]) {
  const count = await db.prepare(`SELECT count(*) AS count FROM chat_history_files WHERE user_id=?1 AND conversation_id=?2
    AND state='ready' AND expiry_unverified=0 AND expires_at>unixepoch() AND id IN (SELECT value FROM json_each(?3))`)
    .bind(actor.userId, scopeId, JSON.stringify(ids)).first<number>("count");
  return count === ids.length;
}
