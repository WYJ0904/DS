import { activeDsActor } from "../auth/store";
import { digest } from "../auth/tokens";
import type { HistoryAttemptState, HistoryImportedAttachment, HistoryImportedMessage } from "../contracts/ds-history";
import { safeWebSourceUrl } from "../contracts/ds-tools";
import type { EligibilityActor } from "../ds-eligibility/store";
import { owner, query } from "../ds-history/store";
import type { DeepSeekV3Message, DeepSeekV3Session } from "./deepseek-v3";
import { DeepSeekImportError } from "./errors";

const encoder = new TextEncoder();
const storedMessageBytes = 1_500_000;
const renderedMessageBytes = 1_000_000;
const maxBranchMemberships = 24_000;
const maxStoredBranches = 1024;
const maxStoredNodes = 12_000;
const sqlArgumentTarget = 250_000;
const states: Record<DeepSeekV3Message["status"], HistoryAttemptState> = {
  WIP: "interrupted", FINISHED: "done", CONTENT_FILTER: "failed", FAILED: "failed",
  INCOMPLETE: "interrupted", CONTEXT_LENGTH_EXCEEDED: "length", TIMEOUT: "timeout",
};
const liveActor = activeDsActor.replace("?2", "max(?2,unixepoch())") +
  " AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
const pendingJob = "EXISTS (SELECT 1 FROM ds_history_import_jobs j JOIN ds_history_import_items item ON item.job_id=j.id " +
  "WHERE j.id=?8 AND j.user_id=?3 AND j.phase='importing' AND j.lease=?9 " +
  "AND j.lease_until>unixepoch() AND j.expires_at>unixepoch() AND item.source_session_id=?6 AND item.status='pending' AND item.selected=1)";
const writeFence = "EXISTS (SELECT 1 FROM ds_deepseek_source_sessions s WHERE s.conversation_id=?1 AND s.write_token=?2)";

type Bindings = (string | number | null)[];
type ImportOptions = {
  job?: { id: string; lease: string };
  attachments?: ReadonlyMap<string, HistoryImportedAttachment>;
  attachWrites?: (conversationId: string, fence: { sql: string; bindings: Bindings }, usedIds: ReadonlySet<string>) => D1PreparedStatement[];
};

type StoredSession = { id: string; revision: number; deletedAt: string | null };
type StoredNode = { sourceId: number; id: string; attemptId: string | null; fingerprint: string; attachments: string | null };
type Branch = { id: string; tip: number; parent: string | null; fork: string | null; stamp: string };
type Node = {
  role: "USER" | "ASSISTANT"; sourceId: number; parent: number | null; order: number; id: string;
  attemptId: string | null; fingerprint: string; original: string; stamp: string;
  body: string; thinking: string; eligible: number; display: string; status: HistoryAttemptState;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function originalNode(message: DeepSeekV3Message) {
  return {
    id: message.id, parent_id: message.parentId, role: message.role, status: message.status,
    thinking_enabled: message.thinkingEnabled, search_enabled: message.searchEnabled,
    accumulated_token_usage: message.accumulatedTokenUsage, inserted_at: message.insertedAt,
    fragments: message.fragments.map(fragment => fragment.raw),
  };
}

function canonicalJson(value: unknown) {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const fields = item as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map(key => [key, fields[key]]));
  });
}

function displayMessage(message: DeepSeekV3Message, supplied?: ImportOptions["attachments"]) {
  const body: string[] = [];
  const thinking: string[] = [];
  const sources: NonNullable<HistoryImportedMessage["sources"]> = [];
  const attachments: HistoryImportedAttachment[] = [];
  const visited = new Set<string>();
  let template = false;
  let risk = false;
  let invalidBody = false;
  function addSource(value: unknown) {
    const data = record(value);
    const url = safeWebSourceUrl(data.url ?? data.source_page_url);
    if (!url || visited.has(url) || sources.length >= 24) return;
    visited.add(url);
    const title = typeof data.title === "string" ? data.title.slice(0, 512) : "";
    const snippet = typeof data.snippet === "string" ? data.snippet.slice(0, 1024) : undefined;
    sources.push({ url, title, ...(snippet ? { snippet } : {}) });
  }
  for (const fragment of message.fragments) {
    if (fragment.type === "CONTENT_RISK") risk = true;
    if (fragment.type === "TEMPLATE_RESPONSE") template = true;
    if (fragment.status !== "recognized") {
      if (fragment.type === "RESPONSE" || fragment.type === "REQUEST") invalidBody = true;
      continue;
    }
    const data = record(fragment.raw);
    if (typeof data.content === "string") {
      if ((message.role === "USER" && fragment.type === "REQUEST")
        || (message.role === "ASSISTANT" && (fragment.type === "RESPONSE" || fragment.type === "TEMPLATE_RESPONSE"))) {
        body.push(data.content);
      }
      if (fragment.type === "THINK") thinking.push(data.content);
    }
    if (fragment.type === "TOOL_OPEN") addSource(data);
    if ((fragment.type === "TOOL_SEARCH" || fragment.type === "TOOL_IMAGE_SEARCH" || fragment.type === "READ_LINK")
      && Array.isArray(data.results)) {
      for (const item of data.results) addSource(item);
    }
    if (fragment.type !== "FILE" || !Array.isArray(data.files)) continue;
    for (const value of data.files) {
      const file = record(value);
      if (typeof file.file_name !== "string") continue;
      const original = typeof file.export_path === "string" ? supplied?.get(file.export_path) : undefined;
      attachments.push(original ?? { name: file.file_name.slice(0, 256),
        bytes: typeof file.file_size === "number" ? file.file_size : null, status: "missing" });
    }
  }
  const text = body.join("");
  const reasoning = thinking.join("");
  if (encoder.encode(text).byteLength + encoder.encode(reasoning).byteLength > renderedMessageBytes) {
    throw new DeepSeekImportError("DEEPSEEK_PERSISTENCE_LIMIT");
  }
  const contextEligible = message.status === "FINISHED" && !template && !risk && !invalidBody && Boolean(text.trim());
  const display: HistoryImportedMessage = {
    source: "deepseek", messageId: message.id, parentMessageId: message.parentId, status: message.status,
    contextEligible, ...(template ? { template: true } : {}),
    ...(sources.length ? { sources } : {}), ...(attachments.length ? { attachments } : {}),
  };
  return { text, reasoning, contextEligible, display };
}

function nativeTime(value: string) {
  return new Date(value).toISOString();
}

export { hasImportedHistory } from "../ds-history/imported";

async function existingSource(db: D1Database, actor: EligibilityActor, sourceId: string, readAttachments: boolean) {
  const session = await query(db, actor, "SELECT s.conversation_id AS id,s.revision,c.deleted_at AS deletedAt " +
    "FROM ds_deepseek_source_sessions s JOIN conversations c ON c.id=s.conversation_id AND c.user_id=s.user_id " +
    "WHERE " + owner + " AND s.source_session_id=?4", sourceId).first<StoredSession>();
  if (!session) return { session: null, nodes: new Map<number, StoredNode>(), branches: new Map<number, string>() };
  const [nodeResult, branchResult] = await db.batch([
    query(db, actor, "SELECT n.source_message_id AS sourceId,n.native_message_id AS id,n.native_attempt_id AS attemptId," +
      "n.fingerprint,CASE WHEN ?5=1 THEN json_extract(n.display_json,'$.attachments') END AS attachments " +
      "FROM ds_deepseek_source_messages n JOIN conversations c ON c.id=n.conversation_id " +
      "WHERE " + owner + " AND c.id=?4", session.id, Number(readAttachments)),
    query(db, actor, "SELECT b.source_tip_id AS tip,b.native_branch_id AS id FROM ds_deepseek_source_branches b " +
      "JOIN conversations c ON c.id=b.conversation_id WHERE " + owner + " AND c.id=?4", session.id),
  ]);
  return {
    session, nodes: new Map((nodeResult.results as StoredNode[]).map(row => [row.sourceId, row])),
    branches: new Map((branchResult.results as Pick<Branch, "id" | "tip">[]).map(row => [row.tip, row.id])),
  };
}

async function inspect(db: D1Database, actor: EligibilityActor, session: DeepSeekV3Session, attachments?: ImportOptions["attachments"]) {
  const original = JSON.stringify({
    source: "deepseek", export_format_version: 3, id: session.id, title: session.title, pinned: session.pinned,
    inserted_at: session.insertedAt, updated_at: session.updatedAt, current_message_id: session.currentMessageId,
    ...(session.currentMessageFallback ? { current_message_fallback: true } : {}),
  });
  if (encoder.encode(original).byteLength > storedMessageBytes) throw new DeepSeekImportError("DEEPSEEK_PERSISTENCE_LIMIT");
  const hasOriginals = !!attachments && [...attachments.values()].some(file => file.status === "available");
  const existing = await existingSource(db, actor, session.id, hasOriginals);
  const nodes = new Map<number, Node>();
  const newNodes: Node[] = [];
  const fileUpdates: { sourceId: number; display: string }[] = [];
  const parentIds = new Set<number>();
  // Bound simultaneous WebCrypto calls while retaining source order independent of wall-clock timestamps.
  for (let offset = 0; offset < session.messages.length; offset += 64) {
    const pending = await Promise.all(session.messages.slice(offset, offset + 64).map(async message => {
      const original = canonicalJson(originalNode(message));
      if (encoder.encode(original).byteLength > storedMessageBytes) throw new DeepSeekImportError("DEEPSEEK_PERSISTENCE_LIMIT");
      return { message, original, fingerprint: await digest(original) };
    }));
    for (const { message, original, fingerprint } of pending) {
      const prior = existing.nodes.get(message.id);
      if (prior && prior.fingerprint !== fingerprint) throw new DeepSeekImportError("DEEPSEEK_SOURCE_CONFLICT");
      const parent = message.parentId === null ? undefined : nodes.get(message.parentId);
      if (message.parentId !== null) parentIds.add(message.parentId);
      const user = message.role === "USER";
      const { text, reasoning, display, contextEligible } = displayMessage(message, attachments);
      const node: Node = {
        role: message.role, sourceId: message.id, parent: message.parentId,
        order: message.sourceOrder,
        id: prior?.id ?? (user ? crypto.randomUUID() : parent!.id),
        attemptId: user ? null : prior?.attemptId ?? crypto.randomUUID(),
        fingerprint, original, stamp: nativeTime(message.insertedAt), body: text, thinking: reasoning,
        display: JSON.stringify(display), eligible: contextEligible ? 1 : 0, status: states[message.status],
      };
      nodes.set(message.id, node);
      if (!prior) newNodes.push(node);
      if (prior && attachments && display.attachments?.some(file => file.status === "available")) {
        const previous: HistoryImportedAttachment[] = prior.attachments ? JSON.parse(prior.attachments) : [];
        display.attachments = display.attachments.map((file, index) =>
          previous[index]?.status === "available" ? previous[index] : file);
        if (JSON.stringify(display.attachments) !== prior.attachments) {
          fileUpdates.push({ sourceId: message.id, display: JSON.stringify(display) });
        }
      }
    }
  }

  const tips = new Set<number>([session.currentPath.at(-1) ?? -1]);
  for (const id of nodes.keys()) if (!parentIds.has(id)) tips.add(id);
  const origins = new Map<number, string>();
  const newBranches: Branch[] = [];
  const messages: { branch: string; id: string; position: number }[] = [];
  const attempts: { branch: string; id: string; attempt: string }[] = [];
  // The first native branch is the exported current path. Each terminal path
  // then gets its own snapshot without duplicating the underlying nodes.
  for (const [tip, branch] of existing.branches) {
    for (let node = nodes.get(tip); node && !origins.has(node.sourceId); node = nodes.get(node.parent ?? -1)) {
      origins.set(node.sourceId, branch);
    }
  }
  for (const tip of tips) {
    if (existing.branches.has(tip)) continue;
    const id = crypto.randomUUID();
    const path: Node[] = [];
    let parent: string | null = null;
    let fork: string | null = null;
    for (let node = nodes.get(tip); node; node = nodes.get(node.parent ?? -1)) {
      path.push(node);
      const origin = origins.get(node.sourceId);
      if (origin && !parent) {
        parent = origin;
        fork = node.id;
      }
      if (!origin) origins.set(node.sourceId, id);
      if (messages.length + attempts.length + path.length > maxBranchMemberships) {
        throw new DeepSeekImportError("DEEPSEEK_PERSISTENCE_LIMIT");
      }
    }
    newBranches.push({ id, tip, parent, fork, stamp: path[0]?.stamp ?? nativeTime(session.insertedAt) });
    let position = 0;
    for (const node of path.reverse()) {
      if (node.attemptId) attempts.push({ branch: id, id: node.id, attempt: node.attemptId });
      else messages.push({ branch: id, id: node.id, position: ++position });
    }
  }
  if (existing.nodes.size + newNodes.length > maxStoredNodes || existing.branches.size + newBranches.length > maxStoredBranches) {
    throw new DeepSeekImportError("DEEPSEEK_PERSISTENCE_LIMIT");
  }
  const wouldSkip = !!existing.session && !newBranches.length && !newNodes.length && !fileUpdates.length;
  if (existing.session?.deletedAt && !wouldSkip) throw new DeepSeekImportError("DEEPSEEK_HISTORY_TRASHED");
  return { existing: existing.session, original, origins, newNodes, newBranches, messages, attempts, fileUpdates, wouldSkip };
}

export async function inspectDeepSeekSession(db: D1Database, actor: EligibilityActor, session: DeepSeekV3Session,
  attachments?: ImportOptions["attachments"]) {
  const plan = await inspect(db, actor, session, attachments);
  return {
    wouldSkip: plan.wouldSkip, conversationId: plan.existing?.deletedAt ? null : plan.existing?.id ?? null,
    appendedMessages: plan.newNodes.length, appendedBranches: plan.newBranches.length,
  };
}

function packedRows<T>(rows: readonly T[], statement: (json: string) => D1PreparedStatement) {
  const batches: D1PreparedStatement[] = [];
  let items: string[] = [];
  let size = 2;
  for (const row of rows) {
    const json = JSON.stringify(row);
    const bytes = encoder.encode(json).byteLength + 1;
    if (bytes > 1_900_000) throw new DeepSeekImportError("DEEPSEEK_PERSISTENCE_LIMIT");
    if (items.length && size + bytes > sqlArgumentTarget) {
      batches.push(statement("[" + items.join(",") + "]"));
      items = [];
      size = 2;
    }
    items.push(json);
    size += bytes;
  }
  if (items.length) batches.push(statement("[" + items.join(",") + "]"));
  return batches;
}

function ownedJob(options: ImportOptions) {
  return liveActor + (options.job ? " AND " + pendingJob : "");
}

function checkpoint(db: D1Database, actor: EligibilityActor, options: ImportOptions, conversationId: string,
  sourceId: string, outcome: "imported" | "skipped", permitted: string, token: string | null = null) {
  return query(db, actor, "UPDATE ds_history_import_items SET status=?5,error=NULL,conversation_id=(" +
    "SELECT id FROM conversations WHERE id=?4 AND deleted_at IS NULL) " +
    "WHERE job_id=?8 AND source_session_id=?6 AND status='pending' AND " + ownedJob(options) +
    " AND " + permitted + " AND (?7 IS NULL OR length(?7)=36) RETURNING status",
  conversationId, outcome, sourceId, token, options.job!.id, options.job!.lease);
}

async function commit(db: D1Database, actor: EligibilityActor, session: DeepSeekV3Session,
  plan: Awaited<ReturnType<typeof inspect>>, options: ImportOptions) {
  const conversationId = plan.existing?.id ?? crypto.randomUUID();
  const token = crypto.randomUUID();
  const wasImported = !!plan.existing;
  if (plan.wouldSkip) {
    const permitted = "EXISTS (SELECT 1 FROM ds_deepseek_source_sessions s WHERE " +
      "s.conversation_id=?4 AND s.user_id=?3 AND s.source_session_id=?6)";
    if (options.job) {
      const updated = await checkpoint(db, actor, options, conversationId, session.id, "skipped", permitted).first();
      return updated ? { conversationId: plan.existing?.deletedAt ? null : conversationId } : null;
    }
    const allowed = await query(db, actor, "SELECT 1 WHERE " + liveActor + " AND " + permitted +
      " AND ?5 IS NULL", conversationId, null, session.id).first();
    return allowed ? { conversationId: plan.existing?.deletedAt ? null : conversationId } : null;
  }

  const { original } = plan;
  const keys = [conversationId, token] satisfies Bindings;
  const job = options.job ? [options.job.id, options.job.lease] : [];
  const title = Array.from((session.title ?? "").replace(/\p{Cc}/gu, " ").trim()).slice(0, 120).join("")
    || "DeepSeek 导入对话";
  const statements = wasImported ? [
    query(db, actor, "UPDATE ds_deepseek_source_sessions AS s SET write_token=?5 " +
      "WHERE s.conversation_id=?4 AND s.user_id=?3 AND s.source_session_id=?6 AND s.revision=?7 " +
      "AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=?4 AND c.user_id=?3 AND c.deleted_at IS NULL) AND " +
      ownedJob(options), conversationId, token, session.id, plan.existing!.revision, ...job),
  ] : [
    query(db, actor, "INSERT INTO conversations(id,user_id,title,role_key,role_ref,title_custom,pinned,created_at,updated_at) " +
      "SELECT ?4,?3,?7,'general','general',1,?10,?11,?12 WHERE " + ownedJob(options) +
      " AND NOT EXISTS (SELECT 1 FROM ds_deepseek_source_sessions WHERE user_id=?3 AND source_session_id=?6)" +
      " AND ?5 IS NULL",
    conversationId, null, session.id, title, ...(options.job ? job : [null, null]), Number(session.pinned === true),
    nativeTime(session.insertedAt), nativeTime(session.updatedAt)),
    db.prepare("INSERT INTO ds_deepseek_source_sessions(conversation_id,user_id,source_session_id,original_json,write_token) " +
      "SELECT ?1,?2,?3,?4,?5 WHERE changes()=1").bind(conversationId, actor.userId, session.id, original, token),
  ];
  const insertRows = <T>(rows: readonly T[], sql: string) => packedRows(rows, json => db.prepare(sql +
    " FROM json_each(?3) n WHERE " + writeFence).bind(...keys, json));
  statements.push(
    ...insertRows(plan.newNodes.filter(node => !node.attemptId).map(({ id, body, stamp }) => ({ id, body, stamp })),
      "INSERT INTO chat_messages(id,conversation_id,role,content,created_at) " +
      "SELECT n.value->>'$.id',?1,'user',n.value->>'$.body',n.value->>'$.stamp'"),
    ...insertRows(plan.newBranches,
      "INSERT INTO chat_history_branches(id,conversation_id,parent_branch_id,fork_message_id,created_at) " +
      "SELECT n.value->>'$.id',?1,n.value->>'$.parent',n.value->>'$.fork',n.value->>'$.stamp'"),
    ...insertRows(plan.newNodes.filter(node => node.attemptId).map(({ sourceId, id, attemptId, fingerprint: hash, body, thinking, status, stamp }) =>
      ({ id, attemptId, hash, body, thinking, status, stamp, branch: plan.origins.get(sourceId) })),
      "INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,persona,thinking_json," +
        "state,answer,thinking,created_at,updated_at) SELECT n.value->>'$.attemptId',?1,n.value->>'$.branch',n.value->>'$.id'," +
        "n.value->>'$.hash','{}','general','{}',n.value->>'$.status',n.value->>'$.body',n.value->>'$.thinking'," +
        "n.value->>'$.stamp',n.value->>'$.stamp'"),
    ...insertRows(plan.messages,
      "INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) " +
      "SELECT n.value->>'$.branch',?1,n.value->>'$.id',n.value->>'$.position'"),
    ...insertRows(plan.attempts,
      "INSERT INTO chat_history_branch_attempts(branch_id,message_id,attempt_id,position) " +
      "SELECT n.value->>'$.branch',n.value->>'$.id',n.value->>'$.attempt',1"),
    ...insertRows(plan.newNodes.map(({ sourceId, parent, order, id, attemptId, fingerprint, original: raw, display, eligible }) =>
      ({ sourceId, parent, order, id, attemptId, fingerprint, raw: JSON.parse(raw), display: JSON.parse(display), eligible })),
      "INSERT INTO ds_deepseek_source_messages(conversation_id,source_message_id,parent_source_id,source_order," +
        "native_message_id,native_attempt_id,fingerprint,original_json,display_json,context_eligible) " +
        "SELECT ?1,n.value->>'$.sourceId',n.value->>'$.parent',n.value->>'$.order',n.value->>'$.id',n.value->>'$.attemptId'," +
        "n.value->>'$.fingerprint',n.value->'$.raw',n.value->'$.display',n.value->>'$.eligible'"),
    ...insertRows(plan.newBranches,
      "INSERT INTO ds_deepseek_source_branches(conversation_id,source_tip_id,native_branch_id) " +
      "SELECT ?1,n.value->>'$.tip',n.value->>'$.id'"),
    ...packedRows(plan.fileUpdates, json => db.prepare("UPDATE ds_deepseek_source_messages AS s SET display_json=n.value->>'$.display' " +
      "FROM json_each(?3) n WHERE s.conversation_id=?1 AND s.source_message_id=n.value->>'$.sourceId' AND " +
      writeFence).bind(...keys, json)),
    wasImported
      ? db.prepare("UPDATE conversations SET revision=revision+1 WHERE id=?1 AND " + writeFence).bind(...keys)
      : db.prepare("UPDATE conversations SET active_branch_id=?3 WHERE id=?1 AND " + writeFence).bind(...keys, plan.newBranches[0].id),
  );
  if (options.attachWrites) {
    const referenced = new Set<string>();
    for (const { display } of [...plan.newNodes, ...plan.fileUpdates]) {
      const message: HistoryImportedMessage = JSON.parse(display);
      for (const file of message.attachments ?? []) if (file.downloadId) referenced.add(file.downloadId);
    }
    statements.push(...options.attachWrites(conversationId, { sql: writeFence, bindings: keys }, referenced));
  }
  if (options.job) {
    statements.push(checkpoint(db, actor, options, conversationId, session.id, "imported",
      "EXISTS (SELECT 1 FROM ds_deepseek_source_sessions s WHERE s.conversation_id=?4 AND s.write_token=?7)", token));
    // If a lease/identity expired during the batch, deliberately fail the
    // transaction instead of publishing history without its checkpoint.
    statements.push(db.prepare("UPDATE ds_deepseek_source_sessions SET revision=CASE WHEN changes()=1 THEN revision ELSE -1 END " +
      "WHERE conversation_id=?1 AND " + writeFence).bind(...keys));
  }
  statements.push(db.prepare("UPDATE ds_deepseek_source_sessions SET write_token=NULL,revision=revision+1,original_json=?3 " +
    "WHERE conversation_id=?1 AND write_token=?2 RETURNING conversation_id").bind(...keys, original));
  const saved = (await db.batch(statements)).at(-1)?.results.length;
  return saved ? { conversationId } : null;
}

export async function importDeepSeekSession(db: D1Database, actor: EligibilityActor, session: DeepSeekV3Session,
  options: ImportOptions = {}) {
  // A competing upload may win the account/source uniqueness claim. Re-read
  // its mapping and compare the same source fingerprints before trying again.
  for (let attempt = 0; attempt < 3; attempt++) {
    const plan = await inspect(db, actor, session, options.attachments);
    const saved = await commit(db, actor, session, plan, options);
    if (!saved) continue;
    const users = session.messages.filter(node => node.role === "USER").length;
    return {
      conversationId: saved.conversationId,
      outcome: plan.wouldSkip ? "skipped" as const : plan.existing ? "updated" as const : "imported" as const,
      messages: session.messages.length, users, assistants: session.messages.length - users, branches: plan.newBranches.length,
    };
  }
  throw new DeepSeekImportError("DEEPSEEK_IMPORT_LEASE_LOST");
}
