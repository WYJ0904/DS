/* Message actions adapted from DeepSeek Chat Demo (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { memo, useEffect, useRef, useState } from "react";
import type { HistoryImportedAttachment, HistoryImportedMessage } from "../server/contracts/ds-history";
import type { HistoryRetrievalReference } from "../server/contracts/ds-history-retrieval";
import { safeWebSourceUrl } from "../server/contracts/ds-tools";
import { AttemptFiles } from "./ChatFiles";
import { liveWebStatus, sourceHostname, sourceTitle, webIssueMessage, WebReply } from "./ChatWeb";
import { HistoryError, historyFetch, historyTargetFragment, timestampDate, type HistoryTarget } from "./chat-history-api";
import { retrievalSourceLabels, retrievalTarget } from "./history-retrieval-api";
import { errorMessages, generationErrorText, isPromptTooLong, isSessionIssue, type Attempt, type AttemptState, type SessionIssue, type Turn } from "./chat-session";
import { formatImportBytes, importApi } from "./history-import-api";
import { Markdown } from "./Markdown";
import { thinkingChoiceLabel } from "./ModelPicker";
import { VoiceReplyAction } from "./VoicePlayback";
import { IconCheckOutline16, IconCopyOutline16, IconEditOutline16, IconRefreshOutline16 } from "./icons";
import { IconButton } from "./deepseek-ui/IconButton";

const stateLabels: Record<AttemptState, string> = {
  sending: "正在发送…",
  waiting: "正在生成…",
  thinking: "正在思考…",
  writing: "正在输出…",
  stopping: "正在停止…",
  done: "已完成",
  length: "回复未能完整显示。",
  stopped: "已停止生成。",
  interrupted: "连接中断。",
  timeout: "回复超时。",
  uncertain: "回复未能完成。",
  error: "生成失败",
};

function CopyActionButton({ text, label, copiedLabel }: { text: string; label: string; copiedLabel: string }) {
  const [copied, setCopied] = useState(false);
  const [status, setStatus] = useState("");
  const timerRef = useRef<number>();

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  async function handleCopy() {
    window.clearTimeout(timerRef.current);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setStatus("已复制");
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        setStatus("");
      }, 1500);
    } catch {
      setCopied(false);
      setStatus("复制失败，可手动选择");
    }
  }

  return (
    <>
      <IconButton icon={copied ? <IconCheckOutline16 /> : <IconCopyOutline16 />}
        className="msg-icon-action" tooltip={copied ? copiedLabel : label} onClick={() => void handleCopy()} />
      {status ? <span role="status" className={copied ? "sr-only" : "msg-action-status"}>{status}</span> : null}
    </>
  );
}

const MessageTime = memo(function MessageTime({ value }: { value: string | number }) {
  const date = timestampDate(value);
  if (!Number.isFinite(date.valueOf())) return null;
  return <time className="chat-message-time" dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
});

const importStatus: Record<string, string> = {
  WIP: "导出时尚未结束", FINISHED: "已完成", CONTENT_FILTER: "内容已过滤", FAILED: "失败",
  INCOMPLETE: "未完成", CONTEXT_LENGTH_EXCEEDED: "超过上下文限制", TIMEOUT: "超时",
};

interface SourceAccess {
  context?: string;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}

const attachmentFailureLabels: Record<string, string> = {
  storage_disabled: "导入时未开放原件存储",
  size_limit: "原件超过导入时的单张大小上限",
  compression_limit: "原件的 ZIP 压缩比超出安全限制",
  size_mismatch: "原件大小与导出记录不一致",
  session_limit: "超出每个会话可保留的原件数量",
  storage_limit: "原件存储额度已满",
  archive_integrity: "原件未通过归档完整性校验",
  image_validation: "原件未通过支持的图片格式和安全校验",
  source_conflict: "原件与同一来源的已保存版本不同",
  retry_limit: "校验或写入多次中断，原件未恢复",
  write_failed: "原件未能完整写入存储",
};

function ImportedAttachment({ file, context, onSessionIssue }: SourceAccess & { file: HistoryImportedAttachment }) {
  const available = file.status === "available" && context && file.downloadId;
  const retryable = file.status === "unsupported" && (file.reason === "retry_limit" || file.reason === "write_failed");
  const request = useRef<AbortController>();
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (!available || !context || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setDownloading(true);
    setError("");
    try {
      const response = await historyFetch(context, importApi + "/attachments/" + encodeURIComponent(available),
        { signal: controller.signal }, 5 * 60_000);
      const blob = await response.blob();
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.download = file.name.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120) || "DeepSeek 附件";
      link.href = url;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof HistoryError && isSessionIssue(failure.message)) onSessionIssue(context, failure.message);
        else setError("暂时无法下载原件，请稍后重试。");
      }
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) setDownloading(false);
    }
  }

  return <li>
    {file.name}{file.bytes !== null ? ` · ${formatImportBytes(file.bytes)}` : ""} · {file.status === "missing" ? "原件未包含在导出中"
      : file.status === "unsupported" ? (file.reason && attachmentFailureLabels[file.reason]) || "原件未恢复" : "已保存原件"}
    {available ? <button type="button" className="msg-action-btn" disabled={downloading} onClick={() => void download()}
      aria-label={"下载原件 " + file.name}>{downloading ? "正在读取…" : "下载原件"}</button> : null}
    {retryable ? <a href="/settings/history">重试导入</a> : null}
    {error ? <small role="alert" className="chat-error">{error}</small> : null}
  </li>;
}

function ImportedMetadata({ imported, context, onSessionIssue }: SourceAccess & { imported: HistoryImportedMessage }) {
  const sources = imported.sources ?? [];
  const attachments = imported.attachments ?? [];
  return <>
    {attachments.length ? <ul className="chat-attempt-files" aria-label="DeepSeek 历史附件">
      {attachments.map((file, index) => <ImportedAttachment key={index} file={file} context={context} onSessionIssue={onSessionIssue} />)}
    </ul> : null}
    {sources.length ? <details className="chat-sources">
      <summary>来源（{sources.length}）</summary>
      <ol>{sources.map((source, index) => {
        const url = safeWebSourceUrl(source.url);
        return <li key={index}>
          {url ? <a href={url} target="_blank" rel="noopener noreferrer">
            <span>{sourceTitle(source.title, url)}</span><small>{sourceHostname(url)}</small>
          </a> : <span>{source.title || "来源链接不可用"}</span>}
          {source.snippet ? <q>{source.snippet}</q> : null}
        </li>;
      })}</ol>
    </details> : null}
  </>;
}

function finishedWebIssue(attempt: Attempt) {
  return !attempt.error && (attempt.state === "done" || attempt.state === "length") ? webIssueMessage(attempt.web) : undefined;
}

const ReplyContent = memo(function ReplyContent({ attempt, previous, stopping, context, onSessionIssue, onWebRetry, retryDisabled }: SourceAccess & {
  attempt: Attempt;
  previous?: boolean;
  stopping?: boolean;
  onWebRetry?: () => void;
  retryDisabled?: boolean;
}) {
  const { model, thinkingChoice, answer, thinking, error, imported } = attempt;
  if (imported) return <>
    {imported.status !== "FINISHED" ? <p className="chat-reply-status">{importStatus[imported.status] ?? "导入的回复未完成"}</p> : null}
    {thinking ? <details className="reply-area">
      <summary className="reply-title-btn">思考内容</summary>
      <p className="chat-thinking">{thinking}</p>
    </details> : null}
    {answer ? <Markdown content={answer} /> : null}
    <ImportedMetadata imported={imported} context={context} onSessionIssue={onSessionIssue} />
    {attempt.createdAt !== undefined ? <details className="chat-reply-detail"><summary>回复详情</summary>
      <MessageTime value={attempt.createdAt} />
    </details> : null}
  </>;
  if (!model || !thinkingChoice) return null;
  const state = stopping ? "stopping" : attempt.state;
  const status = state === "length" && !answer.trim() ? "未生成回复，请重试。" : stateLabels[state];
  const active = ["sending", "waiting", "thinking", "writing", "stopping"].includes(state);
  const progress = active && state !== "stopping"
    ? liveWebStatus(attempt.liveWebCalls, answer ? undefined : attempt.searchPhase) : undefined;
  return (
    <>
      <AttemptFiles files={attempt.files} />
      {thinking ? (
        <details className="reply-area">
          <summary className="reply-title-btn">{active && !answer ? "正在思考…" : model.provider === "openai" ? "思考摘要" : "思考过程"}</summary>
          <p className="chat-thinking">{thinking}</p>
        </details>
      ) : null}
      <WebReply answer={answer} evidence={attempt.web} progress={progress} issue={finishedWebIssue(attempt)}
        onRetry={onWebRetry} retryDisabled={retryDisabled} active={active} previous={Boolean(previous)} />
      {error ? (
        <p className="chat-error" {...(previous ? {} : { role: "alert" })}>
          {generationErrorText(error, attempt.retryAfter, model.provider) ?? "生成失败，请稍后重试。"}{" "}
          {error === "CLAIM_REQUIRED" || error === "ELIGIBILITY_REQUIRED" ? <a href="/account">打开账户中心</a> : null}
        </p>
      ) : !progress && (!active || state === "stopping" || !answer && !thinking) ? (
        <p className={state === "done" ? "sr-only" : "chat-reply-status"} {...(previous ? {} : { role: "status" })}>
          {status}
        </p>
      ) : null}
      {!active ? <details className="chat-reply-detail">
        <summary>回复详情</summary>
        <p className="chat-model-name">
          <strong>{model.name}</strong>
          {thinkingChoice !== "off" && thinkingChoice !== "default" ? <span>{thinkingChoiceLabel(thinkingChoice)}</span> : null}
          {attempt.roleName ? <span>{attempt.roleName}</span> : null}
        </p>
        {attempt.createdAt !== undefined ? <MessageTime value={attempt.createdAt} /> : null}
        {attempt.web?.platform ? <>
          {attempt.web.searchScope ? <p>
            已核实 {attempt.web.searchScope.verifiedCandidates} 个网页，来自 {attempt.web.searchScope.sourceHosts} 个站点
            {attempt.web.searchScope.events !== undefined ? `，归为 ${attempt.web.searchScope.events} 件新闻` : ""}
            {attempt.web.anomalies.includes("search_coverage_limited") ? "，覆盖有限" : ""}
          </p> : null}
          {attempt.web.searchScope?.window ? <p>{attempt.web.searchScope.window.from} 至 {attempt.web.searchScope.window.through}
            {" · "}{attempt.web.searchScope.window.timeZone}</p> : null}
          {attempt.web.calls.map(call => <p key={call.id}>
            {call.tool === "search" ? "搜索" : "读取"} {call.search?.query ?? (call.url && safeWebSourceUrl(call.url) ? call.url : "")}
            {" · "}{call.state === "completed" ? "完成" : state === "stopped" ? "已停止" : "未完成"}
            {call.search?.received != null ? ` · 返回 ${call.search.received} 条` : ""}
            {call.search?.accepted != null ? ` · 采用 ${call.search.accepted} 条` : ""}
          </p>)}
        </> : null}
      </details> : null}
    </>
  );
});

interface EditForm {
  text: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

function EditPrompt({ text, onChange, onSubmit, onCancel, disabled }: EditForm & { disabled: boolean }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const tooLong = isPromptTooLong(text.trim());
  useEffect(() => { field.current?.focus(); }, []);
  return (
    <form className="chat-edit" onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
      <label htmlFor="chat-edit-draft">编辑消息</label>
      <textarea id="chat-edit-draft" rows={4} ref={field} value={text} aria-invalid={tooLong}
        onChange={(event) => onChange(event.target.value)} />
      {tooLong ? <p role="status">{errorMessages.INPUT_LIMIT}</p> : null}
      <div className="chat-edit-actions">
        <button type="button" className="msg-action-btn" onClick={onCancel}>取消编辑</button>
        <button type="submit" className="msg-action-btn" disabled={disabled || !text.trim() || tooLong}>发送到新分支</button>
      </div>
    </form>
  );
}

function ReplyHistoryReferences({ items, onOpen }: {
  items: readonly HistoryRetrievalReference[];
  onOpen: (target: HistoryTarget) => void;
}) {
  return <ul className="chat-history-references" aria-label="历史参考来源">
    {items.map(item => {
      const target = retrievalTarget(item);
      const label = "[" + item.id + "] " + retrievalSourceLabels[item.source.kind] + " · " + item.title;
      return <li key={item.id}>{target ? <a href={"/" + historyTargetFragment(target)} title={label} onClick={event => {
        if (event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        onOpen(target);
      }}>{label}</a> : <span>{label}</span>}</li>;
    })}
  </ul>;
}

export const ChatReply = memo(function ChatReply({
  turn, edit, onEdit, onRetry, busy, ready, stopping, highlighted, highlightedAttempt, onMoreAttempts, onOpenReference,
  voiceEnabled, context, onSessionIssue,
}: SourceAccess & {
  turn: Turn;
  edit?: EditForm;
  onEdit: (turn: Turn) => void;
  onRetry: (turn: Turn) => void;
  busy: boolean;
  ready: boolean;
  stopping: boolean;
  highlighted?: boolean;
  highlightedAttempt?: string;
  voiceEnabled?: boolean;
  onMoreAttempts?: (messageId: string) => void;
  onOpenReference: (target: HistoryTarget) => void;
}) {
  const attempt = turn.attempts.at(-1);
  const hasWebRetry = Boolean(attempt && finishedWebIssue(attempt));
  const previousHighlighted = Boolean(highlightedAttempt && attempt?.id !== highlightedAttempt);
  const editButton = useRef<HTMLButtonElement>(null);
  if (turn.legacyAssistant) return (
    <article className="assistant-message chat-legacy-reply" data-chat-message={turn.id} data-highlighted={highlighted || undefined}
      tabIndex={-1} aria-label="历史助手回复">
      {turn.createdAt !== undefined ? <details className="chat-reply-detail"><summary>消息详情</summary>
        <MessageTime value={turn.createdAt} /></details> : null}
      <Markdown content={turn.prompt} />
      {voiceEnabled ? <VoiceReplyAction id={"legacy:" + turn.id} text={turn.prompt} /> : null}
    </article>
  );
  return (
    <div data-chat-message={turn.id} data-highlighted={highlighted && !highlightedAttempt || undefined} tabIndex={-1}>
      <article className="user-message" aria-label="你的消息">
        {edit ? (
          <EditPrompt {...edit} disabled={busy || !ready} onCancel={() => {
            edit.onCancel();
            window.requestAnimationFrame(() => editButton.current?.focus());
          }} />
        ) : <div className="user-bubble">{turn.imported ? <Markdown content={turn.prompt} /> : turn.prompt}</div>}
        {!edit && turn.imported ? <ImportedMetadata imported={turn.imported} context={context} onSessionIssue={onSessionIssue} /> : null}
        {!edit ? (
          <div className="message-bottom">
            {turn.createdAt !== undefined ? <details className="chat-reply-detail"><summary>消息详情</summary>
              <MessageTime value={turn.createdAt} />
              {turn.imported ? <p>来源 · DeepSeek 历史消息</p> : null}</details> : null}
            <CopyActionButton text={turn.prompt} label="复制我的消息" copiedLabel="已复制我的消息" />
            <IconButton ref={editButton} icon={<IconEditOutline16 />} className="msg-icon-action" tooltip="编辑我的消息"
              disabled={busy || !ready} onClick={() => onEdit(turn)} />
          </div>
        ) : null}
      </article>
      {attempt ? <article className="assistant-message" data-state={attempt.state}
        data-chat-attempt={attempt.id} data-highlighted={attempt.id === highlightedAttempt || undefined} tabIndex={attempt.id === highlightedAttempt ? -1 : undefined}
        aria-label={attempt.imported ? "DeepSeek 历史回复" : attempt.model?.name + " 的回复"}>
        <ReplyContent attempt={attempt} stopping={stopping} context={context} onSessionIssue={onSessionIssue}
          onWebRetry={hasWebRetry ? () => onRetry(turn) : undefined} retryDisabled={busy || !ready} />
        {!busy && attempt.historyReferences?.length ? <ReplyHistoryReferences items={attempt.historyReferences} onOpen={onOpenReference} /> : null}
        <div className="assistant-bottom chat-reply-actions">
          {attempt.answer && !["sending", "waiting", "thinking", "writing", "stopping"].includes(attempt.state) ? (
            <>
              <CopyActionButton text={attempt.answer} label={attempt.imported ? "复制历史回复" : "复制模型回复"}
                copiedLabel={attempt.imported ? "已复制历史回复" : "已复制模型回复"} />
              {voiceEnabled ? <VoiceReplyAction id={attempt.id} text={attempt.answer} /> : null}
            </>
          ) : null}
          {!hasWebRetry ? <IconButton icon={<IconRefreshOutline16 />} className="msg-icon-action" tooltip="重新生成"
            onClick={() => onRetry(turn)} disabled={busy || !ready} /> : null}
        </div>
        {turn.attempts.length > 1 || turn.attemptCursor ? (
          <details className="chat-attempts" open={previousHighlighted || undefined}>
            <summary>{turn.attemptCursor ? "此前的回复尝试" : "此前的回复尝试（" + (turn.attempts.length - 1) + "）"}</summary>
            {turn.attemptCursor && onMoreAttempts ? <button type="button" className="history-control" disabled={busy}
              onClick={() => onMoreAttempts(turn.id)}>加载更早的尝试</button> : null}
            {turn.attempts.slice(0, -1).map((earlier, index) => (
              <section className="chat-earlier-reply" key={earlier.id} aria-label={`尝试 ${index + 1}`}
                data-chat-attempt={earlier.id} data-highlighted={earlier.id === highlightedAttempt || undefined}
                tabIndex={earlier.id === highlightedAttempt ? -1 : undefined}>
                <ReplyContent attempt={earlier} previous context={context} onSessionIssue={onSessionIssue} />
                {!busy && earlier.historyReferences?.length ? <ReplyHistoryReferences items={earlier.historyReferences} onOpen={onOpenReference} /> : null}
                {earlier.answer ? <>
                  <CopyActionButton text={earlier.answer} label="复制此前的回复" copiedLabel="已复制此前的回复" />
                  {voiceEnabled ? <VoiceReplyAction id={earlier.id} text={earlier.answer} /> : null}
                </> : null}
              </section>
            ))}
          </details>
        ) : null}
      </article> : null}
    </div>
  );
});
