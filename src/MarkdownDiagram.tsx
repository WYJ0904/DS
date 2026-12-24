/* Adapted from DeepSeek Chat Demo (MIT). Copyright (c) 2026 DeepSeek.
 * See /licenses/deepseek-chat-demo.txt.
 */
import { memo, useEffect, useState } from "react";
import mermaid from "mermaid";

let rendering: Promise<unknown> = Promise.resolve();
let diagramId = 0;

function renderDiagram(code: string, dark: boolean, signal: AbortSignal) {
  const result = rendering.then(async () => {
    signal.throwIfAborted();
    mermaid.initialize({
      theme: dark ? "dark" : "default",
      securityLevel: "strict",
      htmlLabels: false,
      startOnLoad: false,
      suppressErrorRendering: true,
      secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "htmlLabels"],
    });
    const { svg } = await mermaid.render("ds-diagram-" + ++diagramId, code.replace(/<((?:img|image)\s+)/giu, "&lt;$1"));
    signal.throwIfAborted();
    return svg;
  });
  rendering = result.catch(() => undefined);
  return result;
}

export default memo(function MarkdownDiagram({ code }: { code: string }) {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark");
  const [result, setResult] = useState<{ code: string; dark: boolean; url?: string }>();

  useEffect(() => {
    const documentRoot = document.documentElement;
    const observer = new MutationObserver(() => setDark(documentRoot.dataset.theme === "dark"));
    observer.observe(documentRoot, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    void renderDiagram(code, dark, controller.signal).then(svg => {
      if (controller.signal.aborted) return;
      // Loading as an image keeps links and scripts inactive in the returned SVG.
      url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
      setResult({ code, dark, url });
    }, () => {
      if (!controller.signal.aborted) setResult({ code, dark });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [code, dark]);

  const current = result?.code === code && result.dark === dark ? result : undefined;
  return current?.url ? <div className="md-mermaid-diagram"><img src={current.url} alt="Mermaid 图表" /></div>
    : <p className="md-mermaid-status" role="status">{current ? "无法显示图表。可查看代码。" : "正在绘制图表…"}</p>;
});
