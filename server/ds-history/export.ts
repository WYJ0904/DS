import { HISTORY_SCHEMA_VERSION, type HistoryAttempt, type HistoryConversation } from "../contracts/ds-history";
import { safeWebSourceUrl } from "../contracts/ds-tools";
import type { EligibilityActor } from "../ds-eligibility/store";
import { apiHeaders } from "../http";
import { HistoryError } from "./auth";
import { importedAttemptJoin, importedDisplay, importedField, importedMessageJoin } from "./imported";
import {
  attemptFields, attemptTools, decodeCursor, encodeCursor, fileEvidenceJson, isId, owner, query, readConversation, viewAttempt,
  roleEvidenceFields, webEvidenceField, webEvidenceJoin,
} from "./store";

const exportPageRows = 400;
const exportPageBytes = 1_048_576;
const streamPageBudget = 40;
type Format = "json" | "markdown";

const buckets = {
  branches: {
    fields: "b.id,b.parent_branch_id AS parentBranchId,b.fork_message_id AS forkMessageId,b.created_at AS createdAt",
    join: "JOIN chat_history_branches b ON b.conversation_id=c.id",
    key: ["b.id"],
    bytes: "512",
  },
  messages: {
    fields: "m.id,m.role,m.content,m.created_at AS createdAt",
    join: "JOIN chat_messages m ON m.conversation_id=c.id",
    key: ["m.id"],
    bytes: "512+octet_length(m.content)",
  },
  attempts: {
    fields: attemptFields + ",a.branch_id AS branchId,a.message_id AS messageId",
    join: "JOIN chat_history_attempts a ON a.conversation_id=c.id",
    key: ["a.id"],
    bytes: "512+octet_length(a.answer)+octet_length(a.thinking)+octet_length(a.model_json)+octet_length(a.thinking_json)",
  },
  branchMessages: {
    fields: "bm.branch_id AS branchId,bm.message_id AS messageId,bm.position",
    join: "JOIN chat_history_branch_messages bm ON bm.conversation_id=c.id",
    key: ["bm.branch_id", "bm.message_id"],
    bytes: "512",
  },
  branchAttempts: {
    fields: "ba.branch_id AS branchId,ba.message_id AS messageId,ba.attempt_id AS attemptId,ba.position",
    join: "JOIN chat_history_branches b ON b.conversation_id=c.id JOIN chat_history_branch_attempts ba ON ba.branch_id=b.id",
    key: ["b.id", "ba.message_id", "ba.position"],
    bytes: "512",
  },
};

type Bucket = keyof typeof buckets;
type Boundary = (string | number)[];
const sections = Object.keys(buckets) as Bucket[];

type AttemptTools = Awaited<ReturnType<typeof attemptTools>>;
type ExportBudget = { remaining: number; tools: AttemptTools };

function bucketFields(bucket: Bucket, tools: AttemptTools) {
  const { fields, bytes, join, key } = buckets[bucket];
  if (bucket !== "attempts" && bucket !== "messages") return buckets[bucket];
  const imported = tools.imported ? importedField + ",im.source_order AS sourceOrder,im.original_json AS originalJson" : "";
  const importedBytes = tools.imported ? "+coalesce(octet_length(im.original_json)+octet_length(im.display_json),0)" : "";
  if (bucket === "messages") return { fields: fields + imported, bytes: bytes + importedBytes, key,
    join: join + (tools.imported ? importedMessageJoin : "") };
  return {
    fields: fields + (tools.web ? webEvidenceField : "") + (tools.files ? ", " + fileEvidenceJson + " AS filesJson" : "")
      + (tools.roles ? roleEvidenceFields : "") + imported,
    join: join + (tools.web ? webEvidenceJoin : "") + (tools.imported ? importedAttemptJoin : ""), key,
    bytes: bytes + (tools.web ? "+coalesce(octet_length(we.public_json),0)" : "")
      + (tools.files ? "+octet_length(" + fileEvidenceJson + ")" : "")
      + (tools.roles ? "+CASE WHEN a.role_ref IS NOT NULL THEN 512 ELSE 0 END" : "") + importedBytes,
  };
}

export function isExportBucket(bucket: string): bucket is Bucket {
  return Object.hasOwn(buckets, bucket);
}

interface ExportRow extends Record<string, unknown> {
  model?: HistoryAttempt["model"];
  roleName?: string;
  roleVersion?: number;
  roleRef?: string;
  thinkingSelection?: HistoryAttempt["thinkingSelection"];
  web?: HistoryAttempt["web"];
  files?: HistoryAttempt["files"];
  imported?: HistoryAttempt["imported"] & { sourceOrder?: number; original?: unknown };
}

const permitted = "WITH permitted AS (SELECT c.id,c.user_id FROM conversations c WHERE " +
  owner + " AND c.id=?4 AND c.revision=?5 AND c.deleted_at IS NULL)";

function exceedsStreamBudget(counts: { rows: number; bytes: number }[]) {
  let pages = 0;
  for (const { rows, bytes } of counts) {
    // A row-limited page takes all 400 entries. When a page stops on bytes,
    // its size plus the next page's size exceeds the byte budget.
    const rowPages = Math.max(1, Math.ceil(rows / exportPageRows));
    pages += rowPages + (bytes > exportPageBytes ? Math.ceil(2 * bytes / exportPageBytes) : 0);
  }
  return pages > streamPageBudget;
}

async function checkStreamBudget(db: D1Database, actor: EligibilityActor, conversation: HistoryConversation, tools: AttemptTools) {
  const summaries = await db.batch<{ rows: number; bytes: number }>(sections.map(bucket => {
    const { join, bytes } = bucketFields(bucket, tools);
    return query(db, actor, permitted + " SELECT count(*) AS rows,coalesce(sum(bytes),0) AS bytes FROM (" +
      "SELECT " + bytes + " AS bytes FROM permitted c " + join + " LIMIT ?6)",
    conversation.id, conversation.revision, streamPageBudget * exportPageRows + 1);
  }));
  if (exceedsStreamBudget(summaries.flatMap(result => result.results))) {
    throw new HistoryError("HISTORY_EXPORT_USE_PAGES", 413);
  }
}

async function readExportPage(db: D1Database, actor: EligibilityActor, conversation: HistoryConversation,
  bucket: Bucket, boundary: Boundary, tools: AttemptTools) {
  const { fields, join, key, bytes } = bucketFields(bucket, tools);
  const order = key.join(",");
  const seekKeys = key.map((_field, i) => "seek" + i);
  const cursorFields = key.map((field, i) => field + " AS " + seekKeys[i]).join(",");
  const seek = boundary.length ? " WHERE " + (key.length === 1 ? key[0] + ">?8" :
    "(" + order + ")>(" + key.map((_field, i) => "?" + (i + 8)).join(",") + ")") : "";
  const joinSelected = key.map((field, i) => field + "=selected." + seekKeys[i]).join(" AND ");
  // Select stable IDs and lengths before reading bodies. A single legacy record
  // can exceed the page target and still fit on its own within D1's row limit.
  const { results } = await query(db, actor, permitted + ", candidates AS MATERIALIZED (" +
    "SELECT " + cursorFields + "," + bytes + " AS row_bytes FROM permitted c " + join + seek +
    " ORDER BY " + order + " LIMIT ?6), measured AS MATERIALIZED (SELECT *,sum(row_bytes) OVER win AS total_bytes," +
    "row_number() OVER win AS ordinal FROM candidates WINDOW win AS (ORDER BY " + seekKeys.join(",") +
    " ROWS UNBOUNDED PRECEDING)), selected AS MATERIALIZED (" +
    "SELECT " + seekKeys.join(",") + " FROM measured WHERE ordinal=1 OR (ordinal<?6 AND total_bytes<=?7)), " +
    "page AS (SELECT " + fields + "," + cursorFields + " FROM permitted c " + join + " JOIN selected ON " + joinSelected +
    ") SELECT page.*,(SELECT count(*) FROM candidates)>(SELECT count(*) FROM selected) AS more " +
    "FROM permitted LEFT JOIN page ON true ORDER BY " + seekKeys.map(field => "page." + field).join(","),
  conversation.id, conversation.revision, exportPageRows + 1, exportPageBytes, ...boundary)
    .all<Record<string, string | number | null>>();
  if (!results.length) throw new HistoryError("HISTORY_REVISION_CONFLICT", 409);
  const items: ExportRow[] = [];
  let next: Boundary | null = null;
  for (const { more, importedJson, originalJson, sourceOrder, ...row } of results) {
    if (row.seek0 === null) break;
    if (more) next = seekKeys.map(field => row[field] as string | number);
    seekKeys.forEach(field => { delete row[field]; });
    const imported = typeof importedJson === "string" ? importedDisplay(importedJson) : undefined;
    const source = imported && typeof originalJson === "string"
      ? { ...imported, sourceOrder: Number(sourceOrder), original: JSON.parse(originalJson) } : undefined;
    const item = bucket === "attempts"
      ? { ...viewAttempt({ ...row, importedJson } as unknown as Parameters<typeof viewAttempt>[0]) } : row;
    items.push({ ...item, ...(source ? { imported: source } : {}) });
  }
  return { items, next };
}

async function* exportRows(db: D1Database, actor: EligibilityActor, conversation: HistoryConversation,
  bucket: Bucket, budget: ExportBudget): AsyncGenerator<ExportRow> {
  let boundary: Boundary | null = [];
  do {
    if (budget.remaining-- <= 0) throw new HistoryError("HISTORY_EXPORT_USE_PAGES", 413);
    const page = await readExportPage(db, actor, conversation, bucket, boundary, budget.tools);
    yield* page.items;
    boundary = page.next;
  } while (boundary);
}

async function readExportConversation(db: D1Database, actor: EligibilityActor, id: string) {
  const conversation = await readConversation(db, actor, id);
  if (conversation.imported) {
    const json = await query(db, actor, "SELECT s.original_json AS original FROM ds_deepseek_source_sessions s " +
      "JOIN conversations c ON c.id=s.conversation_id WHERE " + owner +
      " AND c.id=?4 AND c.revision=?5 AND c.deleted_at IS NULL", id, conversation.revision).first<string>("original");
    if (json === null) throw new HistoryError("HISTORY_REVISION_CONFLICT", 409);
    conversation.imported.original = JSON.parse(json);
  }
  return conversation;
}

export async function exportConversationPage(db: D1Database, actor: EligibilityActor, id: string, bucket: Bucket, cursor: string | null) {
  const conversation = await readExportConversation(db, actor, id);
  const scope = ["export", id, bucket];
  const decoded = decodeCursor(cursor, ...scope);
  const [revision, ...boundary] = decoded ?? [];
  if (decoded) {
    const key = buckets[bucket].key;
    if (!Number.isSafeInteger(revision) || Number(revision) < 1 || boundary.length !== key.length
      || boundary.some((field, index) => key[index] === "ba.position"
        ? !Number.isSafeInteger(field) || Number(field) < 1 : !isId(field))) {
      throw new HistoryError("INVALID_REQUEST", 400);
    }
    if (revision !== conversation.revision) throw new HistoryError("HISTORY_REVISION_CONFLICT", 409);
  }
  const page = await readExportPage(db, actor, conversation, bucket, boundary as Boundary,
    bucket === "attempts" ? await attemptTools(db) : { web: false, files: false, roles: false, imported: !!conversation.imported });
  return {
    schema_version: HISTORY_SCHEMA_VERSION, conversation, bucket, items: page.items,
    nextCursor: page.next ? encodeCursor(...scope, conversation.revision, ...page.next) : null,
  };
}

async function* jsonExport(db: D1Database, actor: EligibilityActor, conversation: HistoryConversation,
  budget: ExportBudget) {
  yield '{"schema_version":' + HISTORY_SCHEMA_VERSION + ',"conversation":' + JSON.stringify(conversation);
  for (const bucket of sections) {
    yield ',"' + bucket + '":[';
    let separator = "";
    for await (const row of exportRows(db, actor, conversation, bucket, budget)) {
      yield separator + JSON.stringify(row);
      separator = ",";
    }
    yield "]";
  }
  yield "}\n";
}

function oneLine(value: unknown) {
  return [...String(value ?? "")].map((char) => char.charCodeAt(0) < 32 ? " " : char).join("");
}

function markdownText(value: unknown) {
  return oneLine(value).replace(/[\\`*_{}[\]()<>#+.!|~&=-]/gu, "\\$&");
}

async function* markdownExport(db: D1Database, actor: EligibilityActor, conversation: HistoryConversation,
  budget: ExportBudget) {
  yield "# " + oneLine(conversation.title) + "\n\n"
    + "- 会话 ID `" + conversation.id + "`\n- 角色 " + oneLine(conversation.role?.name ?? conversation.roleKey)
    + "\n- 建立于 " + conversation.createdAt + "\n- 当前分支 `" + conversation.activeBranchId + "`\n\n";
  const sections: { bucket: Bucket; label: string }[] = [
    { bucket: "branches", label: "分支" }, { bucket: "branchMessages", label: "分支消息顺序" },
    { bucket: "messages", label: "原始消息" }, { bucket: "attempts", label: "生成与重试" },
    { bucket: "branchAttempts", label: "各分支可见的生成与重试" },
  ];
  for (const { bucket, label } of sections) {
    yield "## " + label + "\n\n";
    for await (const row of exportRows(db, actor, conversation, bucket, budget)) {
      if (row.imported) {
        const source = row.imported;
        yield "### " + (bucket === "attempts" ? "助手" : "用户") + " · DeepSeek 导入 · " + row.id + "\n\n" +
          "- 来源消息 " + source.messageId + (source.parentMessageId === null ? "" : " · 父消息 " + source.parentMessageId) +
          "\n- 原始状态 " + markdownText(source.status) + "\n- " + row.createdAt + "\n";
        if (row.branchId && row.messageId) yield "- 分支 " + row.branchId + "\n- 消息 " + row.messageId + "\n";
        for (const file of source.attachments ?? []) {
          yield "- 附件 " + [file.name, file.bytes === null ? "大小未知" : file.bytes + " 字节", file.status]
            .map(markdownText).join(" · ") + "\n";
        }
        for (const sourceLink of source.sources ?? []) {
          const url = safeWebSourceUrl(sourceLink.url);
          if (!url) continue;
          const href = url.replaceAll("<", "%3C").replaceAll(">", "%3E").replaceAll("\\", "%5C");
          yield "- 历史来源 " + markdownText(sourceLink.title || url) + " · <" + href + ">" +
            (sourceLink.snippet ? " · " + markdownText(sourceLink.snippet) : "") + "\n";
        }
        yield "\n" + (row.thinking ? "#### 公开思考\n\n" + row.thinking + "\n\n" : "") +
          (row.answer ?? row.content ?? "") + "\n\n";
      } else if (row.model && row.thinkingSelection) {
        yield "### " + row.state + " · " + oneLine(row.model.name) + " · " + row.id + "\n\n"
          + "- 消息 " + row.messageId + "\n- 分支 " + row.branchId + "\n- 原尝试 " + (row.retryOf ?? "首次")
          + "\n- 型号 " + oneLine(row.model.externalId)
          + "\n- 思考设置 " + oneLine(row.thinkingSelection.choice) + "\n- " + row.createdAt
          + (row.errorCode ? "\n- 状态代码 " + row.errorCode : "") + "\n";
        if (row.roleName && row.roleVersion && row.roleRef) {
          yield "- 角色 " + oneLine(row.roleName) + " · 版本 " + row.roleVersion + " · `" + row.roleRef + "`\n";
        }
        if (row.webMode) yield "- 请求联网模式 " + markdownText(row.webMode) + "\n";
        if (row.webContextOmitted) yield "- 先前网页仅保留回复文本\n";
        for (const file of row.files ?? []) {
          yield "- 附件 " + [file.name, file.format, file.bytes + " 字节", file.status, file.billingStatus]
            .map(markdownText).join(" · ") + "\n";
        }
        if (row.web) {
          const { calls, sources, usage, complete, anomalies, billing } = row.web;
          yield "\n#### 联网工具与来源\n\n- 最终证据 " + (complete ? "已收到" : "未完整收到")
            + "\n- 搜索 " + (usage.search ?? "未报告") + " · 网页读取 " + (usage.fetch ?? "未报告")
            + " · 图片搜索 " + (usage.imageSearch ?? "未报告") + "\n";
          if (usage.toolInputTokens !== undefined) yield "- 工具输入 Token " + (usage.toolInputTokens ?? "未报告") + "\n";
          if (billing) yield "- 费用记录 " + markdownText(billing.category) + " · " + markdownText(billing.status) + "\n";
          for (const call of calls) {
            yield "- " + [call.action, call.state, call.id, call.error].filter(Boolean).map(markdownText).join(" · ") + "\n";
          }
          for (const source of sources) {
            const url = safeWebSourceUrl(source.url);
            if (!url) continue;
            const href = url.replaceAll("<", "%3C").replaceAll(">", "%3E").replaceAll("\\", "%5C");
            yield "- " + markdownText(source.title || url) + " · <" + href + ">"
              + (source.publishedAt ? " · 发布 " + markdownText(source.publishedAt) : "")
              + (source.range ? " · Unicode 码点 [" + source.range.start + ", " + source.range.end + ")" : " · 无有效位置") + "\n";
          }
          for (const anomaly of anomalies) yield "- 证据异常 " + markdownText(anomaly) + "\n";
        }
        yield "\n" + (row.thinking ? "#### 公开思考\n\n" + row.thinking + "\n\n" : "") + row.answer + "\n\n";
      } else if ("content" in row) {
        yield "### " + (row.role === "user" ? "用户" : "助手") + " · " + row.id + "\n\n"
          + row.createdAt + "\n\n" + row.content + "\n\n";
      } else if ("attemptId" in row) {
        yield "- " + row.branchId + " / " + row.messageId + " / " + row.position + " · " + row.attemptId + "\n";
      } else if ("position" in row) {
        yield "- " + row.branchId + " / " + row.position + " · " + row.messageId + "\n";
      } else {
        yield "- " + row.id + " · " + row.createdAt + (row.parentBranchId ? " · 自 " + row.parentBranchId
          + " 分叉于消息 " + row.forkMessageId : " · 原对话") + "\n";
      }
    }
    yield "\n";
  }
}

export async function exportConversation(db: D1Database, actor: EligibilityActor, id: string, format: Format) {
  const conversation = await readExportConversation(db, actor, id);
  const tools = await attemptTools(db);
  await checkStreamBudget(db, actor, conversation, tools);
  const budget = { remaining: streamPageBudget, tools };
  const iterator = format === "json" ? jsonExport(db, actor, conversation, budget) : markdownExport(db, actor, conversation, budget);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
    async cancel() { await iterator.return(undefined); },
  });
  const extension = format === "json" ? "json" : "md";
  return new Response(stream, { headers: {
    ...apiHeaders, "Content-Type": (format === "json" ? "application/json" : "text/markdown") + "; charset=utf-8",
    "Content-Disposition": 'attachment; filename="ds-history.' + extension + '"',
  } });
}
