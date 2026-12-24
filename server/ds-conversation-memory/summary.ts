import type { ConversationMemoryScope } from "../contracts/ds-conversation-memory";
import type { EligibilityActor } from "../ds-eligibility/store";
import { hasImportedHistory } from "../ds-history/imported";
import { afterHistoryPrivacyBoundary } from "../ds-history-retrieval/privacy";
import { conflict, scoped, selected } from "./store";

export async function rebuildConversationMemorySummary(db: D1Database, actor: EligibilityActor, scope: ConversationMemoryScope) {
  const imported = await hasImportedHistory(db);
  const blockedMessage = imported ? `AND NOT EXISTS (
    SELECT 1 FROM ds_deepseek_source_messages im WHERE im.native_message_id=bm.message_id
      AND im.native_attempt_id IS NULL AND im.context_eligible=0
  )` : "";
  const blockedAttempt = imported ? `AND NOT EXISTS (
    SELECT 1 FROM ds_deepseek_source_messages ia WHERE ia.native_attempt_id=a.id AND ia.context_eligible=0
  )` : "";
  const result = await scoped(db, actor, scope, `WITH ${selected},
    recent AS (
      SELECT bm.message_id,bm.position,substr(trim(m.content),1,42) AS prompt,
        (SELECT ba.attempt_id FROM chat_history_branch_attempts ba
          WHERE ba.branch_id=s.branchId AND ba.message_id=m.id ORDER BY ba.position DESC LIMIT 1) AS choice
      FROM selected s JOIN chat_history_branch_messages bm ON bm.branch_id=s.branchId
      JOIN chat_messages m ON m.id=bm.message_id
      WHERE m.role='user' AND length(trim(m.content))>0 ${blockedMessage}
        AND ${afterHistoryPrivacyBoundary("s.user_id", "s.roleRef", "s.id", "m.created_at")}
      ORDER BY bm.position DESC LIMIT 4
    ),
    excerpt AS (
      SELECT r.message_id,r.position,r.prompt,r.choice,a.id AS attempt_id,substr(trim(a.answer),1,42) AS answer
      FROM recent r LEFT JOIN chat_history_attempts a ON a.id=r.choice AND a.state IN ('done','length') ${blockedAttempt}
    ),
    compiled AS (
      SELECT coalesce(group_concat('· ' || prompt || coalesce(' → ' || nullif(answer,''),''),char(10) ORDER BY position),'') AS content,
        (SELECT json_object('messageId',message_id,'attemptId',attempt_id,'position',position,
          'fromPosition',(SELECT min(position) FROM excerpt)) FROM excerpt ORDER BY position DESC LIMIT 1) AS coverage,
        json_group_array(json_object('messageId',message_id,'position',position,'prompt',prompt,
          'choice',choice,'attemptId',attempt_id,'answer',answer) ORDER BY position) AS evidence
      FROM excerpt
    )
    INSERT INTO ds_conversation_memory_summaries
      (conversation_id,branch_id,user_id,revision,history_revision,memory_revision,coverage_json,evidence_json,content)
    SELECT s.id,s.branchId,s.user_id,
      coalesce((SELECT max(revision) FROM ds_conversation_memory_summaries WHERE conversation_id=s.id AND branch_id=s.branchId),0)+1,
      s.historyRevision,s.revision,coalesce(c.coverage,'null'),c.evidence,c.content
    FROM selected s CROSS JOIN compiled c RETURNING conversation_id`).first();
  if (!result) throw conflict();
}
