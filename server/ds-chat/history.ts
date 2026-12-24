import { activeDsActor } from "../auth/store";
import { digest, unixTime } from "../auth/tokens";
import type { ModelMessage } from "../contracts/chat";
import type { HistoryGenerationReceipt } from "../contracts/ds-history";
import { isBuiltinRoleRef } from "../contracts/ds-roles";
import { isChatWebMode, type ChatWebMode } from "../contracts/ds-tools";
import { chatStorageTextBytes, thinkingRequestShape, type ChatFinish, type ChatPersona } from "../contracts/task11-chat";
import type { EligibilityActor } from "../ds-eligibility/store";
import { createContextBudget, type ContextBudget } from "../ds-context/budget";
import { estimateContextTokens } from "../ds-context/tokens";
import { attemptFileWrites } from "../ds-files/store";
import { hasImportedHistory } from "../ds-history/imported";
import { hasWebHistory, isId, owner, query, uuidPattern } from "../ds-history/store";
import type { ResolvedModel } from "../ds-models/store";
import { resolveRole } from "../ds-roles/store";
import { readDeepSeekReplay } from "./deepseek-web";
import { GenerationError, type GenerationEvidence } from "./providers";
import { finishGenerationStatement, type GenerationConfiguration } from "./usage";

export const requestIdPattern = uuidPattern;
const requestFields = new Set(["requestId", "modelId", "persona", "thinking", "retryOf", "webMode", "searchEnabled", "attachmentIds", "history", "timeZone"]);
const historyFields = new Set(["conversationId", "branchId", "revision", "mode", "messageId", "prompt"]);
const encoder = new TextEncoder();
const replayBytes = 128 * 1024;
const replayLifetime = 24 * 3600;

export function parseHistoryGeneration(body: Record<string, unknown>, personas: Record<ChatPersona, string>) {
  const { requestId, modelId, persona, thinking, retryOf, webMode, searchEnabled, history, attachmentIds } = body;
  if (Object.keys(body).some(key => !requestFields.has(key))
    || typeof requestId !== "string" || !requestIdPattern.test(requestId)
    || typeof modelId !== "string" || !modelId.length || modelId.length > 128
    || typeof persona !== "string" || !Object.hasOwn(personas, persona)
    || !history || typeof history !== "object" || Array.isArray(history)
    || Object.keys(history).some(key => !historyFields.has(key))
    || (webMode !== undefined && !isChatWebMode(webMode))
    || (searchEnabled !== undefined && (typeof searchEnabled !== "boolean" || webMode !== undefined))) {
    throw new GenerationError("INVALID_REQUEST", 400);
  }
  const { conversationId, branchId, revision, mode, messageId, prompt } = history as Record<string, unknown>;
  if (!isId(conversationId) || !isId(branchId)
    || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1
    || (mode !== "send" && mode !== "edit" && mode !== "retry")
    || (mode === "send" ? messageId !== undefined : !isId(messageId))
    || (mode === "retry" ? prompt !== undefined : (typeof prompt !== "string" || !prompt.trim()))
    || (retryOf !== undefined && (mode !== "retry" || typeof retryOf !== "string" || !requestIdPattern.test(retryOf)
      || retryOf === requestId))) {
    throw new GenerationError("INVALID_REQUEST", 400);
  }
  if (thinking !== undefined && !thinkingRequestShape(thinking)) {
    throw new GenerationError("THINKING_UNSUPPORTED", 400);
  }
  if (attachmentIds !== undefined && (!Array.isArray(attachmentIds)
    || attachmentIds.some(id => typeof id !== "string" || !uuidPattern.test(id))
    || new Set(attachmentIds).size !== attachmentIds.length)) {
    throw new GenerationError("INVALID_REQUEST", 400);
  }
  // The browser time zone is a request-local hint. History stores neither it nor the injected clock.
  return {
    requestId, modelId, persona: persona as ChatPersona, thinking, retryOf, webMode, searchEnabled,
    attachmentIds: (attachmentIds ?? []) as string[],
    conversationId, branchId, revision, mode, messageId: messageId as string | undefined, prompt: prompt as string | undefined,
  };
}

type HistoryGeneration = ReturnType<typeof parseHistoryGeneration>;
type UsageOutcome = Parameters<typeof finishGenerationStatement>[2];

export function historyRequestHash(input: HistoryGeneration, adminToolSelfTest = false) {
  const thinking = input.thinking;
  const choice = thinkingRequestShape(thinking)
    ? [thinking.choice, thinking.version, ...(thinking.mode === undefined ? [] : [thinking.mode])] : thinking;
  return digest(JSON.stringify([
    input.modelId, input.persona, choice, input.retryOf, input.conversationId, input.branchId,
    input.revision, input.mode, input.messageId, input.prompt,
    ...(input.webMode && input.webMode !== "off" ? [input.webMode] : []),
    ...(input.attachmentIds.length ? [input.attachmentIds] : []),
    ...(input.searchEnabled === undefined ? [] : [{ searchEnabled: input.searchEnabled }]),
    ...(adminToolSelfTest ? ["admin-real-tool-self-test-v1"] : []),
  ]));
}

export async function historyReceipt(db: D1Database, actor: EligibilityActor, requestId: string, hash: string) {
  const row = await db.prepare(`SELECT a.request_hash AS hash,a.conversation_id AS conversationId,
    a.branch_id AS branchId,a.message_id AS messageId,c.revision,a.context_omitted AS contextOmitted
    FROM chat_history_attempts a JOIN conversations c ON c.id=a.conversation_id
    WHERE a.id=?4 AND c.deleted_at IS NULL AND ${owner}`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, requestId).first<HistoryGenerationReceipt & { hash: string }>();
  if (!row) return null;
  const { hash: savedHash, ...history } = row;
  if (savedHash !== hash) throw new GenerationError("IDEMPOTENCY_CONFLICT", 409);
  if (await hasWebHistory(db)) {
    const omitted = await query(db, actor, `SELECT we.context_omitted AS omitted
      FROM chat_history_web_evidence we JOIN chat_history_attempts a ON a.id=we.attempt_id
      JOIN conversations c ON c.id=a.conversation_id
      WHERE a.id=?4 AND c.deleted_at IS NULL AND ${owner}`, requestId).first<number>("omitted");
    if (omitted === 1) history.webContextOmitted = true;
  }
  return { duplicate: true, history };
}

export async function historyTarget(db: D1Database, actor: EligibilityActor, input: HistoryGeneration) {
  const branch = await db.prepare(`SELECT c.revision,c.archived_at AS archivedAt,c.role_ref AS roleRef,c.role_key AS roleKey,
    EXISTS (SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id=c.user_id) AS locked,
    coalesce((SELECT max(position) FROM chat_history_branch_messages WHERE branch_id=b.id),0) AS tail
    FROM chat_history_branches b JOIN conversations c ON c.id=b.conversation_id
    WHERE b.id=?4 AND c.id=?5 AND c.user_id=?3 AND c.deleted_at IS NULL AND ${activeDsActor}`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, input.branchId, input.conversationId)
    .first<{ revision: number; archivedAt: string | null; locked: number; tail: number; roleRef: string | null; roleKey: string }>();
  if (!branch) throw new GenerationError("HISTORY_NOT_FOUND", 404);
  if (branch.locked || branch.archivedAt) throw new GenerationError("HISTORY_READ_ONLY", 409);
  if (branch.revision !== input.revision) throw new GenerationError("HISTORY_CONFLICT", 409);

  const custom = branch.roleRef !== null && uuidPattern.test(branch.roleRef);
  const role = custom ? await resolveRole(db, actor, branch.roleRef) : null;
  if (custom && role?.status !== "active") {
    throw new GenerationError("ROLE_UNAVAILABLE", 409);
  }
  const persona: ChatPersona = role ? "general" : isBuiltinRoleRef(branch.roleRef) ? branch.roleRef
    : isBuiltinRoleRef(branch.roleKey) ? branch.roleKey : input.persona;
  const binding = { role, persona };

  if (input.mode === "send") {
    return {
      ...binding,
      branchId: input.branchId, messageId: input.requestId, position: branch.tail + 1,
      copyThrough: null, retryOf: undefined, prompt: input.prompt!,
    };
  }

  const target = await db.prepare(`SELECT p.position,m.content AS prompt,
    EXISTS (SELECT 1 FROM chat_history_branch_messages following JOIN chat_messages fm ON fm.id=following.message_id
      WHERE following.branch_id=p.branch_id AND following.position>p.position AND fm.role='user') AS hasLaterTurn,
    EXISTS (SELECT 1 FROM chat_history_branch_messages next JOIN chat_messages nm ON nm.id=next.message_id
      WHERE next.branch_id=p.branch_id AND next.position=p.position+1 AND nm.role='assistant') AS hasLegacyAnswer,
    (SELECT attempt_id FROM chat_history_branch_attempts WHERE branch_id=p.branch_id AND message_id=p.message_id
      AND (?3 IS NULL OR attempt_id=?3) ORDER BY position DESC LIMIT 1) AS retryOf
    FROM chat_history_branch_messages p JOIN chat_messages m ON m.id=p.message_id
    WHERE p.branch_id=?1 AND p.message_id=?2 AND m.role='user'`)
    .bind(input.branchId, input.messageId, input.mode === "retry" ? input.retryOf ?? null : null)
    .first<{ position: number; prompt: string; hasLaterTurn: number; hasLegacyAnswer: number; retryOf: string | null }>();
  if (!target) throw new GenerationError("HISTORY_NOT_FOUND", 404);
  if (input.mode === "edit") {
    return {
      ...binding,
      branchId: input.requestId, messageId: input.requestId, position: target.position,
      copyThrough: target.position - 1, retryOf: undefined, prompt: input.prompt!,
    };
  }
  if (input.retryOf && !target.retryOf) throw new GenerationError("RETRY_TARGET_UNAVAILABLE", 409);
  return {
    ...binding,
    branchId: target.hasLaterTurn ? input.requestId : input.branchId, messageId: input.messageId!,
    position: target.position, copyThrough: target.hasLaterTurn ? target.position + target.hasLegacyAnswer : null,
    retryOf: target.retryOf ?? undefined, prompt: target.prompt,
  };
}

type HistoryTarget = Awaited<ReturnType<typeof historyTarget>>;

async function replayKey(model: ResolvedModel) {
  const raw = await crypto.subtle.digest("SHA-256", encoder.encode("ds-deepseek-web-replay-v1\0" + model.apiKey));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function replayScope(model: ResolvedModel, userId: string, attemptId: string) {
  return encoder.encode(JSON.stringify([attemptId, userId, model.id, model.externalId, model.credentialRevision]));
}

async function historyContext(
  db: D1Database, originalBranch: string, target: HistoryTarget, instruction: string,
  budget: ContextBudget, fileContextBytes: number, fileContextTokens: number, standaloneContextBytes: number,
) {
  const messages: ModelMessage[] = [{ role: "user", content: target.prompt }];
  const system: ModelMessage = { role: "system", content: instruction };
  if (encoder.encode(target.prompt).length > chatStorageTextBytes) throw new GenerationError("INPUT_LIMIT", 400);
  const framing = budget.limits.provider === "openai" ? 160 : 32;
  const measureText = (text: string) => budget.limits.provider === "openai" || budget.wireInputBound
    ? encoder.encode(JSON.stringify(text)).length : estimateContextTokens(text);
  let tokens = measureText(system.content) + measureText(target.prompt) + 2 * framing + standaloneContextBytes;
  const available = budget.inputTokens - fileContextTokens;
  let remainingBytes = budget.maxBodyBytes - fileContextBytes - standaloneContextBytes
    - encoder.encode(system.content).length - encoder.encode(target.prompt).length;
  // This is a read batch, never a limit on the number of turns carried.
  const pageSize = 32;
  const source = await hasImportedHistory(db);
  const eligibleUser = source ? `NOT EXISTS (
    SELECT 1 FROM ds_deepseek_source_messages sm WHERE sm.native_message_id=m.id
      AND sm.native_attempt_id IS NULL AND sm.context_eligible=0)` : "1";
  const eligibleAttempt = source ? `NOT EXISTS (
    SELECT 1 FROM ds_deepseek_source_messages sm WHERE sm.native_attempt_id=prior.id AND sm.context_eligible=0)` : "1";
  const page = db.prepare(`WITH recent AS (SELECT b.position,CASE WHEN ${eligibleUser} THEN m.content ELSE '' END AS prompt,
    a.id AS attemptId,
    coalesce(a.answer, CASE WHEN legacy.role='assistant' THEN legacy.content END) AS answer
  FROM chat_history_branch_messages b JOIN chat_messages m ON m.id=b.message_id
  LEFT JOIN chat_history_attempts a ON a.id=(
    SELECT p.attempt_id FROM chat_history_branch_attempts p JOIN chat_history_attempts prior ON prior.id=p.attempt_id
    WHERE p.branch_id=b.branch_id AND p.message_id=b.message_id
      AND prior.state IN ('done','length') AND length(trim(prior.answer))>0 AND ${eligibleAttempt}
    ORDER BY p.position DESC LIMIT 1
  )
  LEFT JOIN chat_history_branch_messages next ON next.branch_id=b.branch_id AND next.position=b.position+1
  LEFT JOIN chat_messages legacy ON legacy.id=next.message_id
    WHERE b.branch_id=?1 AND b.position<?2 AND m.role='user' ORDER BY b.position DESC LIMIT ?3
  ), measured AS (
    SELECT *,sum(coalesce(octet_length(prompt),0)+coalesce(octet_length(answer),0)+24)
      OVER (ORDER BY position DESC) AS size FROM recent
  )
  SELECT position,attemptId,CASE WHEN size<=?4 THEN prompt END AS prompt,
    CASE WHEN size<=?4 THEN answer END AS answer
  FROM measured ORDER BY position DESC`);
  const priorAttempts: (string | null)[] = [];
  const priorPositions: number[] = [];
  const priorMessages: ModelMessage[] = [];
  let cursor = target.position;
  let scanned = 0;
  let omitted = false;
  for (;;) {
    const { results } = await page.bind(originalBranch, cursor, pageSize, Math.max(0, remainingBytes))
      .all<{ position: number; prompt: string | null; answer: string | null; attemptId: string | null }>();
    for (const { position, prompt, answer, attemptId } of results) {
      scanned++;
      cursor = position;
      if (prompt === null) { omitted = true; break; }
      if (!prompt.trim() || !answer?.trim()) continue;
      const pairBytes = encoder.encode(prompt).length + encoder.encode(answer).length + 24;
      const pairTokens = measureText(prompt) + measureText(answer) + 2 * framing;
      if (tokens + pairTokens > available || pairBytes > remainingBytes) { omitted = true; break; }
      priorMessages.push({ role: "assistant", content: answer }, { role: "user", content: prompt });
      priorAttempts.push(attemptId);
      priorPositions.push(position);
      tokens += pairTokens;
      remainingBytes -= pairBytes;
    }
    if (omitted || results.length < pageSize) break;
  }
  const older = omitted ? await db.prepare(`SELECT count(*) FROM chat_history_branch_messages b JOIN chat_messages m
    ON m.id=b.message_id WHERE b.branch_id=?1 AND b.position<?2 AND m.role='user'`)
    .bind(originalBranch, cursor).first<number>("count(*)") ?? 0 : 0;
  return { messages: [system, ...priorMessages.reverse(), ...messages], omitted: scanned + older - priorAttempts.length,
    priorAttempts: priorAttempts.reverse(), priorPositions: priorPositions.reverse() };
}

async function priorWebContext(
  db: D1Database, actor: EligibilityActor, input: HistoryGeneration, destinationBranch: string,
  model: ResolvedModel, webMode: ChatWebMode, priorAttempts: (string | null)[], providerFileIds: readonly string[],
) {
  if (!priorAttempts.some(Boolean)) return {};
  // A fork may inherit answer text and citations. Private page context stays on
  // its originating branch, including while constructing a new fork.
  const allowReplay = destinationBranch === input.branchId && model.provider === "deepseek" && model.externalId === "deepseek-flash"
    && (webMode === "read" || webMode === "search_and_read");
  const { results } = await query(db, actor, `SELECT at.key AS pairIndex,r.ciphertext,r.nonce,a.id
    FROM json_each(?6) at
    JOIN chat_history_attempts a ON a.id=at.value
    JOIN chat_history_branch_attempts ba ON ba.attempt_id=a.id AND ba.branch_id=?5
    JOIN conversations c ON c.id=a.conversation_id
    JOIN chat_history_web_evidence we ON we.attempt_id=a.id
    LEFT JOIN chat_history_web_replay r ON ?9=1 AND a.branch_id=?5 AND r.attempt_id=a.id AND r.conversation_id=c.id
      AND r.user_id=?3 AND r.model_id=?7 AND r.external_id='deepseek-flash'
      AND r.credential_revision=?8 AND r.expires_at>?2
    WHERE ${owner} AND c.id=?4 AND c.deleted_at IS NULL AND c.archived_at IS NULL AND EXISTS (
      SELECT 1 FROM json_each(we.public_json,'$.calls') e
      WHERE e.value->>'$.action'='read_link' AND e.value->>'$.state'='completed'
    )
    ORDER BY at.key DESC`, input.conversationId, input.branchId, JSON.stringify(priorAttempts),
  model.id, model.credentialRevision, Number(allowReplay))
    .all<{ pairIndex: number; ciphertext: number[] | null; nonce: number[] | null; id: string }>();
  const replay = new Map<number, string>();
  let remainingBytes = replayBytes;
  const key = results.some(row => row.ciphertext !== null) ? await replayKey(model) : null;
  const identifiers = [model.apiKey, ...providerFileIds];
  for (const row of results) {
    if (!key || !row.ciphertext || !row.nonce || replay.size === 2 || row.ciphertext.length - 16 > remainingBytes) continue;
    try {
      const plaintext = await crypto.subtle.decrypt({
        name: "AES-GCM", iv: new Uint8Array(row.nonce), additionalData: replayScope(model, actor.userId, row.id),
      }, key, new Uint8Array(row.ciphertext));
      const payload = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(plaintext);
      if (!readDeepSeekReplay(payload, identifiers)) continue;
      replay.set(2 * row.pairIndex + 2, payload);
      remainingBytes -= plaintext.byteLength;
    } catch {
      // The answer stays available if the prior private context cannot be decrypted.
    }
  }
  return { webReplay: replay.size ? replay : undefined, webContextOmitted: replay.size < results.length };
}

export async function prepareHistoryGeneration(
  db: D1Database, actor: EligibilityActor, input: HistoryGeneration, target: HistoryTarget, hash: string,
  instruction: string, model: ResolvedModel, configuration: GenerationConfiguration,
  providerFileIds: readonly string[] = [], fileContextBytes = 0, standaloneContextBytes = 0,
  budget = createContextBudget(model, { outputTokens: configuration.outputTokenCap, inlineFileTokens: fileContextBytes }),
  fileContextTokens = fileContextBytes, nativeWebReplay = true,
) {
  const { conversationId, requestId, revision } = input;
  const { branchId, messageId, position } = target;
  const { messages, omitted, priorAttempts, priorPositions } = await historyContext(db, input.branchId, target, instruction, budget,
    fileContextBytes, fileContextTokens, standaloneContextBytes);
  const webMode = configuration.webMode;
  if (webMode && webMode !== "off" && !await hasWebHistory(db)) throw new GenerationError("HISTORY_SAVE_FAILED", 503);
  const web = nativeWebReplay && webMode && webMode !== "off"
    ? await priorWebContext(db, actor, input, branchId, model, webMode, priorAttempts, providerFileIds) : {};
  const history: HistoryGenerationReceipt = {
    conversationId, branchId, messageId, revision: revision + 1, contextOmitted: omitted,
    ...(web.webContextOmitted ? { webContextOmitted: true } : {}),
  };
  // reserveGeneration executes this immediately after its conditional event insert
  // on the same D1 transaction. Only that insert can establish this write fence.
  const writes = [
    db.prepare(`UPDATE conversations SET
      revision=revision+1,last_history_request_id=?1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
      role_key=CASE WHEN role_ref IS NULL THEN ?5 ELSE role_key END,
      title=CASE WHEN title_custom=0 AND title='新对话'
        AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE conversation_id=?2)
        AND NOT EXISTS (SELECT 1 FROM chat_history_branches WHERE id='legacy:'||?2)
        THEN ?6 ELSE title END
      WHERE id=?2 AND revision=?3 AND user_id=?4 AND changes()=1
        AND EXISTS (SELECT 1 FROM ds_generation_events WHERE id=?1 AND user_id=?4) RETURNING id`)
      .bind(requestId, conversationId, revision, actor.userId, target.persona,
        Array.from(target.prompt.replace(/\s+/gu, " ").trim()).slice(0, 60).join("")),
  ];
  const fence = `EXISTS (SELECT 1 FROM conversations WHERE last_history_request_id=?1 AND id=?2 AND revision=?3 AND user_id=?4)
    AND NOT EXISTS (SELECT 1 FROM chat_history_attempts WHERE id=?1)`;
  const keys = [requestId, conversationId, history.revision, actor.userId] as const;
  if (target.copyThrough !== null) {
    writes.push(
      db.prepare(`INSERT INTO chat_history_branches(id,conversation_id,parent_branch_id,fork_message_id)
        SELECT ?1,?2,?5,?6 WHERE ${fence}`).bind(...keys, input.branchId, input.messageId),
      db.prepare(`INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position)
        SELECT ?1,?2,message_id,position FROM chat_history_branch_messages
        WHERE branch_id=?5 AND position<=?6 AND ${fence}`).bind(...keys, input.branchId, target.copyThrough),
      db.prepare(`INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position)
        SELECT ?1,p.message_id,p.attempt_id,p.position FROM chat_history_branch_attempts p
        JOIN chat_history_branch_messages copied ON copied.branch_id=?1 AND copied.message_id=p.message_id
        WHERE p.branch_id=?5 AND ${fence}`).bind(...keys, input.branchId),
    );
  }
  if (input.mode !== "retry") {
    writes.push(
      db.prepare(`INSERT INTO chat_messages(id,conversation_id,role,content)
        SELECT ?1,?2,'user',?5 WHERE ${fence}`).bind(...keys, target.prompt),
      db.prepare(`INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position)
        SELECT ?5,?2,?1,?6 WHERE ${fence}`).bind(...keys, branchId, position),
    );
  }
  if (input.mode === "edit") {
    writes.push(db.prepare(`INSERT INTO chat_history_invalidations(user_id,conversation_id,message_id,kind)
      SELECT ?4,?2,?5,'fork' WHERE ${fence}`).bind(...keys, input.messageId));
  }
  const roleStamp = target.role ? { id: target.role.id, version: target.role.version } : undefined;
  writes.push(
    db.prepare(`UPDATE conversations SET active_branch_id=?5 WHERE id=?2 AND ${fence}`).bind(...keys, branchId),
    db.prepare(`INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,retry_of,
      request_hash,model_json,persona,thinking_json,context_omitted${roleStamp ? ",role_ref,role_version" : ""})
      SELECT ?1,?2,?5,?6,?7,?8,?9,?10,?11,?12${roleStamp ? ",?13,?14" : ""} WHERE ${fence}`)
      .bind(...keys, branchId, messageId, target.retryOf ?? null, hash, JSON.stringify(model.snapshot),
        target.persona, JSON.stringify(configuration.selection), omitted, ...(roleStamp ? [roleStamp.id, roleStamp.version] : [])),
    db.prepare(`INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position)
      SELECT ?1,?2,?3,coalesce((SELECT max(position) FROM chat_history_branch_attempts
        WHERE branch_id=?1 AND message_id=?2),0)+1 WHERE changes()=1`).bind(branchId, messageId, requestId),
  );
  if (webMode && webMode !== "off") {
    writes.push(db.prepare(`INSERT INTO chat_history_web_evidence(attempt_id,requested_mode,context_omitted)
      SELECT ?1,?2,?3 WHERE changes()=1`).bind(requestId, webMode, Number(web.webContextOmitted === true)));
  }
  writes.push(...attemptFileWrites(db, requestId, input.attachmentIds));
  const importedRetry = target.retryOf && await hasImportedHistory(db) && await db.prepare(
    "SELECT 1 FROM ds_deepseek_source_messages WHERE conversation_id=? AND native_attempt_id=?",
  ).bind(conversationId, target.retryOf).first();
  return { history, messages, priorPositions, webReplay: web.webReplay, retryOf: importedRetry ? undefined : target.retryOf,
    reservation: { conversationId, revision, role: roleStamp, writes, expectedLastChanges: input.attachmentIds.length || 1 } };
}

export function historyStream(db: D1Database, actor: EligibilityActor, id: string, model?: ResolvedModel) {
  let answer = "";
  let thinking = "";
  let checkpointLength = 0;
  let acceptedAt: string | null = null;
  const active = `id=?1 AND state IN ('pending','streaming') AND NOT EXISTS (
    SELECT 1 FROM ds_account_merge_locks WHERE user_id=?2
  ) AND EXISTS (
    SELECT 1 FROM conversations c WHERE c.id=chat_history_attempts.conversation_id AND c.user_id=?2
  ) AND EXISTS (
    SELECT 1 FROM ds_generation_events WHERE id=?1 AND user_id=?2 AND outcome='started'
  )`;
  return {
    async recordContextOmission(pairs: number, webOmitted: boolean) {
      const write = db.prepare(`UPDATE chat_history_attempts SET context_omitted=context_omitted+?3
        WHERE ${active}`).bind(id, actor.userId, pairs);
      const result = webOmitted ? (await db.batch([write, db.prepare(`UPDATE chat_history_web_evidence SET context_omitted=1
        WHERE attempt_id=?1 AND changes()=1`).bind(id)]))[0] : await write.run();
      if (result.meta.changes !== 1) throw new GenerationError("HISTORY_SAVE_FAILED", 503);
    },
    async accepted() {
      acceptedAt = new Date().toISOString();
      const result = await db.prepare(`UPDATE chat_history_attempts SET state='streaming',
        upstream_accepted_at=?3,updated_at=?3 WHERE ${active}`).bind(id, actor.userId, acceptedAt).run().catch(() => null);
      if (result?.meta.changes !== 1) throw new GenerationError("HISTORY_SAVE_FAILED", 503);
    },
    append(channel: "answer" | "thinking", text: string) {
      if (channel === "answer") answer += text;
      else thinking += text;
    },
    async readStop() {
      const read = db.prepare("SELECT stop_requested_at AS stop FROM ds_generation_events WHERE id=?").bind(id);
      const length = answer.length + thinking.length;
      if (length === checkpointLength) return (await read.first<{ stop: number | null }>())?.stop;
      // A periodic stop check and an incremental checkpoint share one D1 call.
      // Finalization and reconciliation can only win once against the active predicate.
      const [requested, saved] = await db.batch<{ stop: number | null }>([
        read,
        db.prepare(`UPDATE chat_history_attempts SET answer=?3,thinking=?4,
          updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE ${active}`).bind(id, actor.userId, answer, thinking),
      ]);
      if (saved.meta.changes === 1) checkpointLength = length;
      return requested.results[0]?.stop;
    },
    async finish(outcome: UsageOutcome, code: string | null, evidence: GenerationEvidence, reason: ChatFinish | null) {
      const state = reason === "length" || code === "PROVIDER_OUTPUT_LIMIT" ? "length"
        : outcome === "completed" ? "done" : outcome === "timed_out" ? "timeout"
        : code === "PROVIDER_STREAM_INTERRUPTED" ? "interrupted" : outcome === "canceled" ? "stopped" : "failed";
      const stopped = "EXISTS (SELECT 1 FROM ds_generation_events WHERE id=?1 AND stop_requested_at IS NOT NULL)";
      const toolWrites: D1PreparedStatement[] = [];
      if (evidence.web) {
        const complete = state === "done" || state === "length" || evidence.platformWeb === true && evidence.web.complete;
        const full = JSON.stringify(evidence.web);
        const partial = JSON.stringify({ ...evidence.web, sources: [], complete: false, outcome: undefined });
        toolWrites.push(db.prepare(`UPDATE chat_history_web_evidence
          SET public_json=CASE WHEN ${stopped} OR ?3=0 THEN ?4 ELSE ?5 END
          WHERE attempt_id=?1 AND EXISTS (SELECT 1 FROM chat_history_attempts WHERE ${active})`)
          .bind(id, actor.userId, Number(complete), partial, full));
        if (state === "done" && model?.provider === "deepseek" && model.externalId === "deepseek-flash" && evidence.webReplay) {
          const payload = encoder.encode(evidence.webReplay);
          if (payload.byteLength <= replayBytes) {
            const nonce = crypto.getRandomValues(new Uint8Array(12));
            const ciphertext = await crypto.subtle.encrypt({
              name: "AES-GCM", iv: nonce, additionalData: replayScope(model, actor.userId, id),
            }, await replayKey(model), payload);
            toolWrites.push(db.prepare(`INSERT INTO chat_history_web_replay(attempt_id,conversation_id,user_id,model_id,
              external_id,credential_revision,ciphertext,nonce,expires_at)
              SELECT ?1,conversation_id,?2,?3,?4,?5,?6,?7,unixepoch()+?8 FROM chat_history_attempts
              WHERE ${active} AND NOT ${stopped} AND EXISTS (
                SELECT 1 FROM conversations c WHERE c.id=chat_history_attempts.conversation_id AND c.deleted_at IS NULL
              )`).bind(id, actor.userId, model.id, model.externalId, model.credentialRevision, ciphertext, nonce.buffer,
            replayLifetime));
          }
        }
      }
      for (let retry = 0; retry < 2; retry++) {
        try {
          const writes = await db.batch<{ state: string }>([
            ...toolWrites,
            db.prepare(`UPDATE chat_history_attempts SET
              state=CASE WHEN ${stopped} THEN 'stopped' ELSE ?3 END,answer=?4,thinking=?5,
              error_code=CASE WHEN ${stopped} THEN 'GENERATION_CANCELED' ELSE ?6 END,
              upstream_accepted_at=coalesce(upstream_accepted_at,?7),
              updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE ${active} RETURNING state`)
              .bind(id, actor.userId, state, answer, thinking, code, acceptedAt),
            finishGenerationStatement(db, id, outcome, code, evidence, reason, true),
          ]);
          const terminal = writes[toolWrites.length]?.results[0]?.state
            ?? await db.prepare("SELECT state FROM chat_history_attempts WHERE id=?").bind(id).first<string>("state");
          if (terminal && terminal !== "pending" && terminal !== "streaming" && terminal !== "uncertain") {
            return terminal;
          }
        } catch {
          // Reapply the terminal write if D1 disconnected. A previous successful
          // terminal result survives the pending/streaming predicate.
        }
      }
      throw new GenerationError("HISTORY_SAVE_FAILED", 503);
    },
  };
}
