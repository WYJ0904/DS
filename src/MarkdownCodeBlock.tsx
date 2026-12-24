/* DeepSeek Chat Demo CodeBlock.tsx @ cdf9617c (MIT). Copyright (c) 2026 DeepSeek.
 * See /licenses/deepseek-chat-demo.txt.
 */
import { lazy, memo, Suspense, useEffect, useMemo, useReducer, useRef, useState } from "react";
import Prism from "prismjs";
import { IconCheckOutline16, IconCopyOutline16 } from "./icons";
import { getHighlightLang, isHighlightLoaded, loadHighlight } from "./markdown-highlight";
import styles from "./MarkdownCodeBlock.module.css";
import "./markdown-highlight.css";

const MermaidDiagram = lazy(() => import("./MarkdownDiagram"));

function CodeInfoRow({ code, infostring, showDiagram, onToggleDiagram }: {
  code: string; infostring: string; showDiagram: boolean; onToggleDiagram?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState("");
  const reset = useRef<number>();
  useEffect(() => () => window.clearTimeout(reset.current), []);

  async function copy() {
    window.clearTimeout(reset.current);
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setFeedback("已复制");
      reset.current = window.setTimeout(() => {
        setCopied(false);
        setFeedback("");
      }, 1500);
    } catch {
      setCopied(false);
      setFeedback("复制失败，可手动选择");
    }
  }

  return <div className={styles.container}>
    {onToggleDiagram ? <div className="md-code-block-switch" role="group" aria-label="Mermaid 显示方式">
      <button type="button" className={styles.button} aria-pressed={showDiagram}
        onClick={() => !showDiagram && onToggleDiagram()}>图表</button>
      <button type="button" className={styles.button} aria-pressed={!showDiagram}
        onClick={() => showDiagram && onToggleDiagram()}>代码</button>
    </div> : <span className={styles.name}>{infostring}</span>}
    <span className={copied ? "sr-only" : "copy-problem"} role="status">{feedback}</span>
    <button type="button" className={styles.button} aria-label={copied ? "已复制代码" : `复制 ${infostring} 代码`}
      onClick={() => void copy()}>
      {copied ? <IconCheckOutline16 /> : <IconCopyOutline16 />}
      <span>{copied ? "已复制" : "复制"}</span>
    </button>
  </div>;
}

/** The streaming state only defers Mermaid rendering. Prism highlights each parsed code update. */
export default memo(function CodeBlock({ code, infostring, loading = false }: {
  code: string; infostring: string; loading?: boolean;
}) {
  const isMermaid = infostring.toLowerCase() === "mermaid";
  const [showDiagram, setShowDiagram] = useState(true);
  const rerender = useReducer((n: number) => n + 1, 0)[1];
  const lang = getHighlightLang(infostring.toLowerCase());
  const loaded = lang !== null && isHighlightLoaded(lang);
  useEffect(() => {
    if (lang === null || loaded) return;
    let unmounted = false;
    void loadHighlight(lang).then(() => {
      if (!unmounted) rerender();
    }, () => undefined);
    return () => { unmounted = true; };
  }, [lang, loaded, rerender]);
  const renderedHtml = useMemo(() => {
    const name = lang !== null && loaded ? lang : "plaintext";
    return Prism.highlight(code, Prism.languages[name], name);
  }, [code, lang, loaded]);

  return <div className="md-code-block">
    <div className="md-code-block-banner">
      <CodeInfoRow code={code} infostring={infostring} showDiagram={showDiagram}
        onToggleDiagram={isMermaid ? () => setShowDiagram(show => !show) : undefined} />
    </div>
    {isMermaid && showDiagram && !loading ? <Suspense fallback={<p className="md-mermaid-status" role="status">正在绘制图表…</p>}>
      <MermaidDiagram code={code} />
    </Suspense> : <pre tabIndex={0} aria-label={`${infostring} 代码块`}>
      <code className={loaded ? `language-${lang}` : undefined} dangerouslySetInnerHTML={{ __html: renderedHtml }} />
    </pre>}
  </div>;
});
