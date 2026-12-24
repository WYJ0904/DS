/* Adapted from DeepSeek Chat Demo's Markdown, MarkdownAstRenderer and CodeBlock
 * (MIT). Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { Fragment, lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Definition, Nodes, Parent, Root } from "mdast";
import { safeWebSourceUrl } from "../server/contracts/ds-tools";
import { parseMarkdown } from "./markdown-parser";
import { HoverCard } from "./deepseek-ui/HoverCard";
import { SourceCard, type SourceCardData } from "./deepseek-ui/SourceCard";

const CodeBlock = lazy(() => import("./MarkdownCodeBlock"));
const MarkdownFormula = lazy(() => import("./MarkdownFormula"));

function TableScroll({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const box = frame.current!;
    const observer = new ResizeObserver(() => setWide(box.scrollWidth > box.clientWidth + 1));
    observer.observe(box);
    if (box.firstElementChild) observer.observe(box.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return <>
    {wide ? <small className="table-hint">左右滚动查看完整表格</small> : null}
    <div ref={frame} className="md-table-scroll" role="region" aria-label="表格" tabIndex={0}>{children}</div>
  </>;
}

export interface MarkdownMarker extends SourceCardData {
  start: number;
  end: number;
  number: number;
  replaceText?: true;
}

interface MarkdownAnnotations {
  content: string;
  markers: MarkdownMarker[];
}

interface RenderOptions {
  definitions: ReadonlyMap<string, Definition>;
  annotations?: MarkdownAnnotations;
  linksDisabled?: boolean;
  streaming: boolean;
}

function renderText(node: Extract<Nodes, { type: "text" }>, annotations?: MarkdownAnnotations) {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (!annotations || start === undefined || end === undefined || annotations.content.slice(start, end) !== node.value) {
    return node.value;
  }
  const candidates = annotations.markers.filter((marker) => marker.start >= start && marker.end <= end);
  if (!candidates.length) return node.value;
  // Raw Markdown offsets equal the rendered offsets only for literal text.
  // Do not split a grapheme to accommodate a provider's code point boundary.
  const segments = new Intl.Segmenter().segment(node.value);
  const markers = candidates
    .filter((marker) => marker.end === end || segments.containing(marker.end - start)?.index === marker.end - start)
    .map((marker) => {
      const at = marker.end - start;
      if (marker.replaceText) return { ...marker, display: at };
      // Position the badge after terminal punctuation while keeping the stored source range intact.
      const punctuation = /^[，。！？；：、”’）】.,!?;:)\]”]+/u.exec(node.value.slice(at));
      const display = at + (punctuation?.[0].length ?? 0);
      return { ...marker, display: display === node.value.length || segments.containing(display)?.index === display ? display : at };
    }).sort((left, right) => left.display - right.display || left.number - right.number);
  if (!markers.length) return node.value;
  let offset = 0;
  const parts = markers.map((marker) => {
    const beforeMarker = marker.replaceText ? marker.start - start : marker.display;
    if (beforeMarker < offset) return null;
    const text = node.value.slice(offset, beforeMarker);
    offset = marker.display;
    return (
      <Fragment key={marker.number + ":" + marker.start + ":" + marker.end}>
        {text}
        <HoverCard renderTrigger={({ domRef, domProps }) => (
          <a ref={domRef} className="chat-source-marker" aria-label={`查看来源 ${marker.number}`}
            href={marker.url} target="_blank" rel="noopener noreferrer" {...domProps}>{marker.number}</a>
        )}><SourceCard source={marker} /></HoverCard>
      </Fragment>
    );
  });
  return <>{parts}{node.value.slice(offset)}</>;
}

function renderChildren(node: Parent, options: RenderOptions): ReactNode {
  return node.children.map((child, index) => (
    <Fragment key={child.position?.start.offset ?? index}>{renderNode(child, options)}</Fragment>
  ));
}

function renderNode(node: Nodes, options: RenderOptions): ReactNode {
  switch (node.type) {
    case "root":
      return renderChildren(node, options);
    case "text":
      return renderText(node, options.annotations);
    case "html":
      return node.value;
    case "paragraph":
      return <p>{renderChildren(node, options)}</p>;
    case "heading": {
      const Heading = (["h2", "h3", "h4", "h5", "h6", "h6"] as const)[node.depth - 1];
      return <Heading>{renderChildren(node, options)}</Heading>;
    }
    case "emphasis":
      return <em>{renderChildren(node, options)}</em>;
    case "strong":
      return <strong>{renderChildren(node, options)}</strong>;
    case "inlineCode":
      return <code>{node.value}</code>;
    case "code":
      return <Suspense fallback={<div className="md-code-block"><pre><code>{node.value}</code></pre></div>}>
        <CodeBlock code={node.value} infostring={node.lang || "文本"} loading={options.streaming} />
      </Suspense>;
    case "math":
    case "inlineMath": {
      const inline = node.type === "inlineMath";
      return <Suspense fallback={<span className={inline ? "md-math-inline" : "md-math-block"}>{node.value}</span>}>
        <MarkdownFormula value={node.value} inline={inline} loading={options.streaming} />
      </Suspense>;
    }
    case "list": {
      const List = node.ordered ? "ol" : "ul";
      return <List start={node.ordered ? node.start ?? undefined : undefined}>{renderChildren(node, options)}</List>;
    }
    case "listItem":
      return <li>{renderChildren(node, options)}</li>;
    case "blockquote":
      return <blockquote>{renderChildren(node, options)}</blockquote>;
    case "break":
      return <br />;
    case "thematicBreak":
      return <hr />;
    case "table": {
      const [header, ...rows] = node.children;
      return <TableScroll>
        <table>
          {header ? <thead><tr>{header.children.map((cell, index) => (
            <th key={index} scope="col" data-align={node.align?.[index] ?? undefined}>{renderChildren(cell, options)}</th>
          ))}</tr></thead> : null}
          <tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.children.map((cell, index) => (
            <td key={index} data-align={node.align?.[index] ?? undefined}>{renderChildren(cell, options)}</td>
          ))}</tr>)}</tbody>
        </table>
      </TableScroll>;
    }
    case "link":
    case "linkReference": {
      const target = node.type === "link" ? node : options.definitions.get(node.identifier);
      const url = safeWebSourceUrl(target?.url);
      if (!url || options.linksDisabled) return renderChildren(node, options);
      // Interactive source markers must not be nested inside another link.
      return <a href={url} target="_blank" rel="noopener noreferrer" title={target?.title ?? undefined}>
        {renderChildren(node, { ...options, annotations: undefined })}
      </a>;
    }
    case "image":
    case "imageReference":
      return node.alt;
    default:
      return null;
  }
}

const MarkdownAst = memo(function MarkdownAst({ ast, annotations, linksDisabled, streaming }: {
  ast: Root; annotations?: MarkdownAnnotations; linksDisabled?: boolean; streaming: boolean;
}) {
  const definitions = useMemo(() => {
    const definitions = new Map<string, Definition>();
    function collect(parent: Parent) {
      for (const child of parent.children) {
        if (child.type === "definition" && !definitions.has(child.identifier)) definitions.set(child.identifier, child);
        else if ("children" in child) collect(child);
      }
    }
    collect(ast);
    return definitions;
  }, [ast]);
  return <>{renderNode(ast, { definitions, annotations, linksDisabled, streaming })}</>;
});

interface ParsedMarkdown {
  content: string;
  ast: Root;
}

function useStreamMarkdown(content: string, streaming: boolean) {
  const [started, setStarted] = useState(false);
  const [failed, setFailed] = useState(false);
  const [document, setDocument] = useState<ParsedMarkdown>();
  const latest = useRef(content);
  const lastSynchronous = useRef<ParsedMarkdown>();
  const queue = useRef<() => void>();
  const useWorker = !failed && typeof Worker !== "undefined" && (started || (streaming && content.length >= 4096));
  const immediate = useMemo(() => useWorker ? undefined : { content, ast: parseMarkdown(content) }, [useWorker, content]);
  useLayoutEffect(() => {
    latest.current = content;
    if (immediate) lastSynchronous.current = immediate;
    queue.current?.();
  }, [content, immediate]);

  useEffect(() => {
    if (!useWorker) return;
    let worker: Worker;
    try {
      worker = new Worker(new URL("./markdown-worker.ts", import.meta.url), { type: "module" });
    } catch {
      setFailed(true);
      return;
    }
    let requested: string | undefined;
    let timer: number | undefined;
    let parsing = false;
    function schedule() {
      if (parsing || timer !== undefined || requested === latest.current) return;
      // Keep one parse in flight and replace the visible document in one
      // commit, so formatting does not move a separately rendered raw tail.
      timer = window.setTimeout(() => {
        timer = undefined;
        requested = latest.current;
        parsing = true;
        worker.postMessage(requested);
      }, 96);
    }
    worker.onmessage = ({ data }: MessageEvent<Root>) => {
      if (requested === undefined) return;
      setDocument({ content: requested, ast: data });
      parsing = false;
      schedule();
    };
    worker.onerror = () => setFailed(true);
    queue.current = schedule;
    setStarted(true);
    schedule();
    return () => {
      queue.current = undefined;
      window.clearTimeout(timer);
      worker.terminate();
    };
  }, [useWorker]);

  return useWorker ? document ?? lastSynchronous.current : immediate;
}

export const Markdown = memo(function Markdown({ content, citations, streaming = false, linksDisabled }: {
  content: string;
  citations?: MarkdownMarker[];
  streaming?: boolean;
  linksDisabled?: boolean;
}) {
  const parsed = useStreamMarkdown(content, streaming);
  const prefix = parsed && content.startsWith(parsed.content) ? parsed : undefined;
  const parts = useMemo(() => prefix && citations?.length
    ? { content: prefix.content, markers: citations } : undefined, [prefix, citations]);
  return <div className="ds-markdown" data-formatting={prefix?.content !== content || undefined}>
    {prefix ? <MarkdownAst ast={prefix.ast} annotations={parts} linksDisabled={linksDisabled} streaming={streaming} />
      : <div className="chat-markdown-pending">{content}</div>}
  </div>;
});
