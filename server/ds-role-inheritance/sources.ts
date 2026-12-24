import { roleInheritanceLimits, type InheritanceSource } from "../contracts/ds-role-inheritance";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { owner, query } from "../ds-history/store";
import { afterHistoryPrivacyBoundary, conversationAllowsMemoryAutomation } from "../ds-history-retrieval/privacy";
import { hasUntrustedMemoryInstruction, isExtractionCandidate, isTemporaryMemoryEvidence } from "../ds-intelligent-memory/evidence";

export interface SelectedSource extends InheritanceSource {
  branchId: string;
  importRevision: number;
}

interface SourceText {
  messageId: string;
  attemptId: string | null;
  author: "user" | "assistant";
  text: string;
  createdAt: string;
  position: number;
}

export interface InheritanceExcerpt extends SourceText {
  source: SelectedSource;
  quoteId: number;
}

const encoder = new TextEncoder();
const pageSize = 20;
const sourceRole = "coalesce(c.role_ref,c.role_key,'general')";
const excerptCharacters = 440;
const boundaries = afterHistoryPrivacyBoundary("c.user_id", sourceRole, "c.id", "m.created_at");
const relevance = /称呼|叫我|风格|口吻|语气|说话|表达|回复|陪伴|朋友|约好|约定|聊天|倾听|角色|扮演|设定|性格|希望你|请你|喜欢|习惯|长期|以前|经历|\b(?:call me|nickname|tone|style|talk|speak|chat|reply|respond|listen|friend|character|roleplay|we agreed|prefer|usually|i am|i was)\b/iu;
const secret = /(?:sk-(?:proj-)?[a-z\d_-]{12,}|\b(?:bearer\s+[a-z\d_.-]{10,}|[a-z\d._%+-]+@[a-z\d.-]+\.[a-z]{2,})\b|\d{9,}|(?:密码|身份证号|银行卡号|access token|api key|password)\s*[:：=])/iu;

// Missing settings are the legacy state. Application defaults never supersede an explicit opt-out.
export const profileInheritanceAllowed = (user: string) => `NOT EXISTS (
  SELECT 1 FROM ds_profile_memory_settings WHERE user_id=${user} AND enabled=0
)`;

export const roleInheritanceAllowed = (user: string, ref: string) => `NOT EXISTS (
  SELECT 1 FROM ds_role_memory_settings WHERE user_id=${user} AND role_ref=${ref} AND enabled=0
)`;

function availableSource(conversation = "c") {
  return `${conversation}.deleted_at IS NULL AND ${conversation}.archived_at IS NULL
    AND ${conversation}.active_branch_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM ds_temporary_attachment_scopes t WHERE t.conversation_id=${conversation}.id)
    AND ${profileInheritanceAllowed(`${conversation}.user_id`)}
    AND ${roleInheritanceAllowed(`${conversation}.user_id`, sourceRole)}
    AND ${conversationAllowsMemoryAutomation(`${conversation}.user_id`, `${conversation}.id`)}
    AND NOT EXISTS (SELECT 1 FROM ds_history_retrieval_settings retrieval WHERE retrieval.user_id=${conversation}.user_id
      AND retrieval.role_ref=${sourceRole} AND retrieval.mode='off')`;
}

const sourceColumns = "c.id AS conversationId,c.title,c.updated_at AS updatedAt";
const sourceMetadata = sourceColumns + ",c.active_branch_id AS branchId,s.revision AS importRevision";
export const importedChat = `FROM ds_deepseek_source_sessions s
  JOIN conversations c ON c.id=s.conversation_id AND c.user_id=s.user_id WHERE ${owner} AND ${availableSource()}`;
export const importedBranches = `FROM ds_deepseek_source_sessions s
  JOIN conversations c ON c.id=s.conversation_id AND c.user_id=s.user_id
  JOIN ds_deepseek_source_branches importedBranch ON importedBranch.conversation_id=c.id
  WHERE ${owner} AND ${availableSource()}`;

export function selectedSourcesValid(run = "j") {
  const legacy = `(SELECT count(*) FROM ds_role_inheritance_sources pick
    JOIN ds_deepseek_source_sessions imported ON imported.conversation_id=pick.conversation_id
      AND imported.user_id=${run}.user_id AND imported.revision=pick.import_revision
    JOIN conversations c ON c.id=imported.conversation_id AND c.user_id=imported.user_id AND c.active_branch_id=pick.branch_id
    WHERE pick.run_id=${run}.id AND ${availableSource()})`;
  const batched = `(SELECT count(*) FROM ds_role_inheritance_branch_work work
    JOIN ds_role_inheritance_sources pick ON pick.run_id=work.run_id AND pick.conversation_id=work.conversation_id
    JOIN ds_deepseek_source_sessions imported ON imported.conversation_id=pick.conversation_id
      AND imported.user_id=${run}.user_id AND imported.revision=pick.import_revision
    JOIN ds_deepseek_source_branches b ON b.conversation_id=work.conversation_id AND b.native_branch_id=work.branch_id
    JOIN conversations c ON c.id=imported.conversation_id AND c.user_id=imported.user_id
    WHERE pick.run_id=${run}.id AND ${availableSource()})`;
  return `(CASE WHEN ${run}.execution='legacy' THEN ${legacy} ELSE ${batched} END)=${run}.source_count`;
}

export async function listInheritanceSources(db: D1Database, actor: EligibilityActor, offset: number) {
  const { results } = await query(db, actor, `SELECT ${sourceColumns} ${importedChat}
    ORDER BY c.updated_at DESC,c.id DESC LIMIT ?4 OFFSET ?5`, pageSize + 1, offset).all<InheritanceSource>();
  return { sources: results.slice(0, pageSize), nextOffset: results.length > pageSize ? offset + pageSize : null,
    limits: roleInheritanceLimits };
}

export async function readSelectedSources(db: D1Database, actor: EligibilityActor, conversationIds: string[]) {
  const { results } = await query(db, actor, `SELECT ${sourceMetadata} ${importedChat}
    AND c.id IN (SELECT value FROM json_each(?4)) ORDER BY c.id`, JSON.stringify(conversationIds)).all<SelectedSource>();
  if (results.length !== conversationIds.length) throw new HistoryError("INHERITANCE_SOURCE_UNAVAILABLE", 409);
  return results;
}

export async function readRunSources(db: D1Database, actor: EligibilityActor, id: string) {
  const { results } = await query(db, actor, `SELECT ${sourceMetadata} ${importedChat}
    AND EXISTS (SELECT 1 FROM ds_role_inheritance_sources pick JOIN ds_role_inheritance_runs j ON j.id=pick.run_id
      WHERE j.id=?4 AND j.user_id=?3 AND pick.conversation_id=c.id)
    ORDER BY c.id`, id).all<SelectedSource>();
  return results;
}

function safeExcerpt(content: string, author: SourceText["author"], full = false) {
  return content.split(/[\r\n]+/u).flatMap(line => {
    const text = line.trim();
    if (!text || secret.test(text) || /https?:\/\/|^(?:```|<|\{|\[)/iu.test(text) || hasUntrustedMemoryInstruction(text)
      || isTemporaryMemoryEvidence(text) || (!full && author === "user" && !isExtractionCandidate(text) && !relevance.test(text))) return [];
    return [full ? text : Array.from(text).slice(0, excerptCharacters).join("")];
  }).join("\n").slice(0, full ? undefined : excerptCharacters).trim();
}

export async function readInheritanceExcerpts(db: D1Database, actor: EligibilityActor, sources: SelectedSource[]) {
  const rows = await db.batch(sources.map(source => query(db, actor, `
    WITH turns AS MATERIALIZED (
      SELECT bm.position,m.id AS messageId,m.created_at AS createdAt,
        substr(m.content,1,4400) AS userText,bm.branch_id
      FROM chat_history_branch_messages bm
      JOIN conversations c ON c.id=bm.conversation_id AND c.active_branch_id=bm.branch_id
      JOIN chat_messages m ON m.conversation_id=c.id AND m.id=bm.message_id
      JOIN ds_deepseek_source_messages imported ON imported.conversation_id=c.id AND imported.native_message_id=m.id
        AND imported.native_attempt_id IS NULL AND imported.context_eligible=1
      WHERE ${owner} AND ${availableSource()} AND ${boundaries} AND m.role='user'
        AND c.id=?4 AND bm.branch_id=?5 AND julianday(m.created_at) IS NOT NULL
      ORDER BY bm.position DESC LIMIT ?6
    ), replies AS MATERIALIZED (
      SELECT t.position,t.messageId,a.created_at AS createdAt,a.id AS attemptId,substr(a.answer,1,4400) AS text
      FROM turns t
      JOIN chat_history_branch_attempts ba ON ba.branch_id=t.branch_id AND ba.message_id=t.messageId
        AND ba.position=(SELECT max(latest.position) FROM chat_history_branch_attempts latest
          WHERE latest.branch_id=t.branch_id AND latest.message_id=t.messageId)
      JOIN chat_history_attempts a ON a.id=ba.attempt_id AND a.state='done'
      JOIN ds_deepseek_source_messages imported ON imported.native_attempt_id=a.id AND imported.context_eligible=1
    )
    SELECT messageId,NULL AS attemptId,'user' AS author,userText AS text,createdAt,position FROM turns
    UNION ALL SELECT messageId,attemptId,'assistant',text,createdAt,position FROM replies
    ORDER BY position DESC,author DESC
    `, source.conversationId, source.branchId, roleInheritanceLimits.messagesPerConversation)));
  const excerpts: InheritanceExcerpt[] = [];
  let usedBytes = 2;
  for (const [index, row] of rows.entries()) {
    const source = sources[index];
    if (!source) continue;
    const candidates = (row.results as unknown as SourceText[]).flatMap(item => {
      const text = safeExcerpt(item.text, item.author);
      return text ? [{ ...item, text }] : [];
    });
    const hasUserSignal = candidates.some(candidate => candidate.author === "user");
    if (!hasUserSignal) throw new HistoryError("INHERITANCE_NO_RELEVANT_TEXT", 409);
    let sourceBytes = Math.floor(roleInheritanceLimits.inputBytes / sources.length) - 3;
    const selected: InheritanceExcerpt[] = [];
    for (const item of candidates) {
      const slice = { ...item, source, quoteId: excerpts.length + selected.length + 1 };
      const bytes = encoder.encode(JSON.stringify(providerExcerpt(slice))).length + 1;
      if (bytes > sourceBytes || bytes + usedBytes > roleInheritanceLimits.inputBytes) continue;
      // Only use assistant samples paired with a relevant, selected user turn.
      if (slice.author === "assistant"
        && !selected.some(previous => previous.position === slice.position && previous.author === "user")) continue;
      sourceBytes -= bytes;
      usedBytes += bytes;
      selected.push(slice);
    }
    excerpts.push(...selected);
  }
  if (!excerpts.length) throw new HistoryError("INHERITANCE_NO_RELEVANT_TEXT", 409);
  return excerpts;
}

function providerExcerpt({ author, quoteId, createdAt, text }: InheritanceExcerpt) {
  return { id: quoteId, speaker: author, date: createdAt.slice(0, 10), text };
}

export function inheritanceModelInput(excerpts: InheritanceExcerpt[]) {
  return JSON.stringify(excerpts.map(providerExcerpt));
}

export interface InheritanceCursor {
  position: number;
  kind: 0 | 1;
  offset: number;
}

export interface InheritanceBatchSource extends SelectedSource, InheritanceCursor {
  runId?: string;
  throughPosition: number;
}

const sourcePageRows = 12;
const segmentCharacters = 6_000;
const batchInputBytes = 48_000;
const processedUserTurn = `EXISTS(SELECT 1 FROM ds_role_inheritance_branch_work prior
  JOIN chat_history_branch_messages seen ON seen.branch_id=prior.branch_id AND seen.message_id=m.id
    AND seen.position<=prior.through_position
  WHERE prior.run_id=?9 AND prior.conversation_id=c.id AND prior.processed=1)`;
const processedAssistantTurn = `EXISTS(SELECT 1 FROM ds_role_inheritance_branch_work prior
  JOIN chat_history_branch_messages seen ON seen.branch_id=prior.branch_id AND seen.message_id=t.messageId
    AND seen.position<=prior.through_position
  JOIN chat_history_branch_attempts reply ON reply.branch_id=prior.branch_id AND reply.attempt_id=a.id
    AND reply.position=(SELECT max(choice.position) FROM chat_history_branch_attempts choice
      WHERE choice.branch_id=prior.branch_id AND choice.message_id=seen.message_id)
  WHERE prior.run_id=?9 AND prior.conversation_id=?4 AND prior.processed=1)`;

export async function readInheritanceBatch(db: D1Database, actor: EligibilityActor, source: InheritanceBatchSource) {
  const { results } = await query(db, actor, `
    WITH turns AS MATERIALIZED (
      SELECT bm.position,m.id AS messageId,m.created_at AS createdAt,
        CASE WHEN ${processedUserTurn} THEN '' ELSE m.content END AS userText,bm.branch_id
      FROM chat_history_branch_messages bm
      JOIN conversations c ON c.id=bm.conversation_id
      JOIN chat_messages m ON m.conversation_id=c.id AND m.id=bm.message_id
      JOIN ds_deepseek_source_messages imported ON imported.conversation_id=c.id AND imported.native_message_id=m.id
        AND imported.native_attempt_id IS NULL AND imported.context_eligible=1
      WHERE ${owner} AND ${availableSource()} AND ${boundaries} AND m.role='user'
        AND c.id=?4 AND bm.branch_id=?5 AND bm.position BETWEEN ?6 AND ?7 AND julianday(m.created_at) IS NOT NULL
      ORDER BY bm.position LIMIT ?8
    )
    SELECT messageId,NULL AS attemptId,'user' AS author,userText AS text,createdAt,position,0 AS kind FROM turns
    UNION ALL
    SELECT t.messageId,a.id,'assistant',a.answer,a.created_at,t.position,1 AS kind FROM turns t
    JOIN chat_history_branch_attempts ba ON ba.branch_id=t.branch_id AND ba.message_id=t.messageId
      AND ba.position=(SELECT max(latest.position) FROM chat_history_branch_attempts latest
        WHERE latest.branch_id=t.branch_id AND latest.message_id=t.messageId)
    JOIN chat_history_attempts a ON a.id=ba.attempt_id AND a.state='done'
    JOIN ds_deepseek_source_messages imported ON imported.native_attempt_id=a.id AND imported.context_eligible=1
    WHERE NOT (${processedAssistantTurn})
    ORDER BY position,kind`, source.conversationId, source.branchId, source.position, source.throughPosition,
  sourcePageRows, source.runId ?? null).all<SourceText & { kind: 0 | 1 }>();
  const excerpts: InheritanceExcerpt[] = [];
  let usedBytes = 2;
  let cursor: InheritanceCursor = source;
  for (const row of results) {
    if (row.position === cursor.position && row.kind < cursor.kind) continue;
    const text = safeExcerpt(row.text, row.author, true);
    let offset = row.position === cursor.position && row.kind === cursor.kind ? cursor.offset : 0;
    while (offset < text.length) {
      let end = Math.min(text.length, offset + segmentCharacters);
      const trailing = text.charCodeAt(end - 1);
      if (end < text.length && trailing >= 0xd800 && trailing <= 0xdbff) end--;
      const excerpt = { ...row, source, quoteId: excerpts.length + 1, text: text.slice(offset, end) };
      const size = encoder.encode(JSON.stringify(providerExcerpt(excerpt))).length + 1;
      if (usedBytes + size > batchInputBytes) return { cursor, excerpts, finished: false };
      excerpts.push(excerpt);
      usedBytes += size;
      offset = end;
      cursor = { position: row.position, kind: row.kind, offset };
    }
    cursor = row.kind === 0 ? { position: row.position, kind: 1, offset: 0 }
      : { position: row.position + 1, kind: 0, offset: 0 };
  }
  const last = results.at(-1);
  if (last) cursor = { position: last.position + 1, kind: 0, offset: 0 };
  return { cursor, excerpts, finished: !last || cursor.position > source.throughPosition
    || results.filter(row => row.kind === 0).length < sourcePageRows };
}
