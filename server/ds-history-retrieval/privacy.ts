/** A known source must postdate every privacy boundary that applies to it. */
export function afterHistoryPrivacyBoundary(userId: string, roleRef: string, conversationId: string, sourceAt: string) {
  return `NOT EXISTS (SELECT 1 FROM ds_history_retrieval_boundaries cutoff
    WHERE cutoff.user_id=${userId} AND ((cutoff.scope='profile' AND cutoff.scope_key='')
      OR (cutoff.scope='role' AND cutoff.scope_key=${roleRef})
      OR (cutoff.scope='conversation' AND cutoff.scope_key=${conversationId}))
      AND julianday(${sourceAt})<=julianday(cutoff.through))`;
}

/** A disabled conversation with a privacy cutoff is treated as deliberately paused. */
export function conversationAllowsMemoryAutomation(userId: string, conversationId: string) {
  return `NOT EXISTS (SELECT 1 FROM ds_conversation_memory_settings s
    JOIN ds_history_retrieval_boundaries cutoff ON cutoff.user_id=s.user_id
      AND cutoff.scope='conversation' AND cutoff.scope_key=s.conversation_id
    WHERE s.user_id=${userId} AND s.conversation_id=${conversationId} AND s.enabled=0)`;
}

export function conversationSummaryPrivacy(summary: string, roleRef: string) {
  return `NOT EXISTS (SELECT 1 FROM json_each(${summary}.evidence_json) evidence
    LEFT JOIN chat_messages source ON source.id=evidence.value->>'$.messageId' AND source.conversation_id=${summary}.conversation_id
    WHERE source.id IS NULL OR NOT (${afterHistoryPrivacyBoundary(`${summary}.user_id`, roleRef, `${summary}.conversation_id`, "source.created_at")}))`;
}
