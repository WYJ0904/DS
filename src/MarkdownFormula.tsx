/* DeepSeek Chat Demo MathFormula.tsx @ cdf9617c (MIT). Copyright (c) 2026 DeepSeek.
 * See /licenses/deepseek-chat-demo.txt.
 */
import { memo, useLayoutEffect, useMemo, useRef } from "react";
import katex from "katex";
import "katex/contrib/mhchem";
import "katex/dist/katex.min.css";

const KATEX_WRAPPER = {
  inline: ['<span class="katex">', "</span>"],
  display: ['<span class="katex-display"><span class="katex">', "</span></span>"],
} as const;

export default memo(function MarkdownFormula({ value, inline, loading }: {
  value: string; inline: boolean; loading: boolean;
}) {
  const previous = useRef<string>();
  const html = useMemo(() => {
    try {
      const [prefix, suffix] = KATEX_WRAPPER[inline ? "inline" : "display"];
      return katex.renderToString(value, { displayMode: !inline, throwOnError: true, strict: false, trust: false })
        .slice(prefix.length, -suffix.length);
    } catch {
      return undefined;
    }
  }, [value, inline]);
  useLayoutEffect(() => { if (html !== undefined) previous.current = html; }, [html]);

  const rendered = html ?? (loading ? previous.current : undefined);
  const className = inline ? "md-math-inline" : "md-math-block";
  if (rendered === undefined) return <span className={className}>{value}</span>;
  if (inline) return <span className="md-math-inline katex" dangerouslySetInnerHTML={{ __html: rendered }} />;
  return <span className="md-math-block katex-display ds-markdown-math">
    <span className="katex" dangerouslySetInnerHTML={{ __html: rendered }} />
  </span>;
});
