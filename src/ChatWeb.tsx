/* Sources panel adapted from DeepSeek Chat Demo (MIT). Copyright (c) 2026 DeepSeek.
 * See /licenses/deepseek-chat-demo.txt.
 */
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  safeWebSourceUrl,
  type SearchPhase, type ChatWebCall, type ChatWebCapability, type ChatWebEvidence, type ChatWebMode,
} from "../server/contracts/ds-tools";
import { Markdown, type MarkdownMarker } from "./Markdown";
import { IconCloseOutline16, IconGlobeLanguageOutline14 } from "./icons";
import { Button } from "./deepseek-ui/Button";
import { IconButton } from "./deepseek-ui/IconButton";
import { SourceCard } from "./deepseek-ui/SourceCard";
import searchPanel from "./deepseek-ui/SearchPanel.module.css";
import { clsx } from "./deepseek-ui/classes";
import { ComposerToggle } from "./deepseek-ui/ComposerControls";

const outcomeMessages: Record<NonNullable<ChatWebEvidence["outcome"]>, string> = {
  no_results: "未找到可核实的网页来源。可补充关键词后再试。",
  unavailable: "暂时无法获取网页来源。",
  timeout: "获取网页来源超时。",
};

export function sourceHostname(url: string) {
  return new URL(url).hostname.replace(/^www\./u, "");
}

export function sourceTitle(title: string | null | undefined, url: string) {
  return title?.trim() && !/^https?:\/\//iu.test(title.trim()) ? title.trim() : sourceHostname(url);
}

export function WebSearchToggle({ capability, value, onChange, disabled }: {
  capability: ChatWebCapability;
  value: ChatWebMode;
  onChange: (mode: ChatWebMode) => void;
  disabled: boolean;
}) {
  const gemini = !capability.platform && capability.protocol === "gemini-stream-generate-content";
  const mode = gemini ? "read" : "search";
  if (!capability.modes.includes(mode)) return null;
  const label = gemini ? "读取链接" : "智能搜索";
  const hint = gemini ? "允许模型读取公开链接" : "需要时搜索或读取公开网页。请勿提交机密链接。";
  return (
    <ComposerToggle className="chat-search-toggle" label={label} hint={hint} icon={<IconGlobeLanguageOutline14 />} pressed={value !== "off"}
      aria-description={hint} disabled={disabled} onClick={() => onChange(value === "off" ? mode : "off")} />
  );
}

export function updateWebCalls(calls: ChatWebCall[], next: ChatWebCall): ChatWebCall[] {
  const previous = calls.find((call) => call.id === next.id);
  if (!previous) return [...calls, next];
  if (next.state === "running" && previous.state !== "running") return calls;
  return calls.map((call) => call.id === next.id ? next : call);
}

const phases: Record<SearchPhase, string> = {
  planning: "正在理解问题…", reviewing: "正在筛选来源…", organizing: "正在整理资料…", generating: "正在生成回答…",
};

export function liveWebStatus(calls: ChatWebCall[] | undefined, phase?: SearchPhase) {
  const running = calls?.filter(call => call.state === "running");
  if (!running?.length) return phase ? phases[phase] : undefined;
  if (running.length > 1) {
    const reads = running.filter(call => call.tool === "read").length;
    return reads === running.length ? `正在读取 ${reads} 个网页…` : reads
      ? `正在搜索 ${running.length - reads} 项并读取 ${reads} 个网页…`
      : `正在搜索 ${running.length} 项公开资料…`;
  }
  if (running.some(call => call.purpose === "verification")) return "正在补充核实…";
  if (running.some(call => call.action === "open_page" || call.action === "find_in_page" || call.action === "read_link")) {
    return "正在查看来源…";
  }
  return "正在搜索…";
}

export function webIssueMessage(evidence: ChatWebEvidence | undefined) {
  if (evidence?.anomalies.includes("historical_sources_only")) return "这次未取得新资料，以下来源来自先前的检索。";
  if (!evidence?.calls.length || evidence.sources.some(source => safeWebSourceUrl(source.url))) return undefined;
  if (evidence.outcome && Object.hasOwn(outcomeMessages, evidence.outcome)) return outcomeMessages[evidence.outcome];
  if (evidence.anomalies.includes("WEB_STANDALONE_EMPTY")) return outcomeMessages.no_results;
  if (evidence.anomalies.includes("WEB_STANDALONE_TIMEOUT")) return outcomeMessages.timeout;
  if (evidence.anomalies.some(code => code === "WEB_STANDALONE_UNAVAILABLE" || code === "WEB_TOOL_RECONCILIATION_REQUIRED")) {
    return outcomeMessages.unavailable;
  }
}

function replySources(answer: string, sources?: ChatWebEvidence["sources"]) {
  if (!sources?.length) return [];
  // Keep source positions in the supplier's original code point coordinate space.
  // DOM/Markdown slicing uses the corresponding UTF-16 offsets.
  const positions = new Set<number>();
  let furthest = 0;
  for (const { range } of sources) {
    if (range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) && range.start >= 0 && range.start < range.end) {
      positions.add(range.start).add(range.end).add(Math.min(range.end, range.start + 160));
      furthest = Math.max(furthest, range.end);
    }
  }
  const offsets = new Map<number, number>();
  let point = 0;
  let offset = 0;
  if (positions.has(0)) offsets.set(0, 0);
  if (furthest) {
    for (const codePoint of answer) {
      offset += codePoint.length;
      point++;
      if (positions.has(point)) offsets.set(point, offset);
      if (point === furthest) break;
    }
  }
  return sources.flatMap((source, index) => {
    const url = safeWebSourceUrl(source.url);
    if (!url) return [];
    const { range } = source;
    const start = range && offsets.get(range.start);
    const end = range && offsets.get(range.end);
    const position = typeof start === "number" && typeof end === "number" && start < end ? { start, end } : null;
    const quoteEnd = range ? offsets.get(Math.min(range.end, range.start + 160)) ?? end : undefined;
    const quote = source.historical ? "历史来源 · " + new Date(source.historical.searchedAt).toLocaleString()
      : position && typeof quoteEnd === "number" ? answer.slice(position.start, quoteEnd) + (quoteEnd < position.end ? "…" : "") : undefined;
    return [{ ...source, number: index + 1, url, position, quote }];
  });
}

function replyCitations(answer: string, sources: ReturnType<typeof replySources>) {
  const markers: MarkdownMarker[] = [];
  const numbered = new Map<number, Omit<MarkdownMarker, "start" | "end" | "replaceText">>();
  for (const { position, range, number, url, title, publishedAt, quote } of sources) {
    const entry = { number, url, title: sourceTitle(title, url), siteName: sourceHostname(url), publishedAt, snippet: quote };
    if (position) markers.push({ ...position, ...entry });
    else if (!range) numbered.set(number, entry);
  }
  if (numbered.size) {
    for (const match of answer.matchAll(/\[(?:citation:)?([1-9]\d*)\]/gu)) {
      const entry = numbered.get(Number(match[1]));
      if (entry) markers.push({ ...entry, start: match.index, end: match.index + match[0].length, replaceText: true });
    }
  }
  return markers;
}

function SourcesPanel({ sources, onClose }: { sources: ReturnType<typeof replySources>; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);

  return <dialog ref={dialog} className={clsx(searchPanel.panel, "chat-source-panel")} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="chat-source-panel-content">
      <header className={searchPanel.header}>
        <div role="heading" aria-level={2} id={titleId} className={searchPanel.title}>来源</div>
        <IconButton icon={<IconCloseOutline16 />} aria-label="关闭来源" size="xl" onClick={onClose} />
      </header>
      <ol className={searchPanel.content} aria-label="引用来源">
        {sources.map(({ number, url, title, publishedAt, quote }) => <li key={number} value={number}>
          <SourceCard className={searchPanel.item} source={{ number, url, title: sourceTitle(title, url),
            siteName: sourceHostname(url), publishedAt, snippet: quote }} />
        </li>)}
      </ol>
    </div>
  </dialog>;
}

export function WebReply({ answer, evidence, progress, issue, onRetry, retryDisabled, active, previous }: {
  answer: string;
  evidence?: ChatWebEvidence;
  progress?: string;
  issue?: string;
  onRetry?: () => void;
  retryDisabled?: boolean;
  active: boolean;
  previous: boolean;
}) {
  const [showSources, setShowSources] = useState(false);
  const sources = useMemo(() => replySources(answer, evidence?.sources), [answer, evidence?.sources]);
  const markers = useMemo(() => replyCitations(answer, sources), [answer, sources]);

  return (
    <>
      {progress ? <p className="chat-tool-status" data-motion-step key={progress} {...(previous ? {} : { role: "status" })}>
        <IconGlobeLanguageOutline14 />{progress}
      </p> : null}
      {answer ? <div className="chat-response-flow">
        <Markdown content={answer} citations={markers.length ? markers : undefined}
          streaming={active} linksDisabled={evidence?.platform} />
      </div> : null}
      {issue ? <div className="chat-web-issue">
        <p className="chat-tool-status" {...(previous ? {} : { role: "status" })}>{issue}</p>
        {onRetry ? <Button variant="outlined" size="m" disabled={retryDisabled} onClick={onRetry}>重试回复</Button> : null}
      </div> : null}
      {sources.length ? (
        <div className="chat-source-actions">
          <button type="button" className="chat-source-summary" aria-label={`来源（${sources.length}）`}
            aria-haspopup="dialog" aria-expanded={showSources} onClick={() => setShowSources(true)}>
            <span className="chat-source-summary-site" aria-hidden="true"><IconGlobeLanguageOutline14 /></span>
            <span>{sources.length} 个网页</span>
          </button>
          {showSources ? <SourcesPanel sources={sources} onClose={() => setShowSources(false)} /> : null}
        </div>
      ) : null}
    </>
  );
}
