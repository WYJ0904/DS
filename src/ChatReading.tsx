import { useEffect, useState, type RefObject } from "react";
import type { Turn } from "./chat-session";

// Empty built-in roles only. The scene is decorative; the invitation and role selector carry the meaning.
export function RoleScene({ roleId }: { roleId: string }) {
  if (!["writing", "coding", "general"].includes(roleId)) return null;
  return <svg className="role-scene" aria-hidden="true" viewBox="0 0 200 90" fill="none">
    <circle cx="122" cy="36" r="28" fill="#e69058" />
    <path d="M11 60q20 0 34-16l14 7 29-24 34 27 35-17 32 23" fill="currentColor" opacity=".24" />
    <path d="M5 61h190M28 68h46m9 0h64m10 0h16M64 76h50m12 0h29M86 82h33"
      stroke="currentColor" strokeLinecap="round" strokeWidth="1.7" opacity=".56" />
    {roleId === "writing" ? <g fill="currentColor">
      <path d="m52 34 55 20 67-42-38 46H75z" />
      <path d="m52 34 50 5 72-27-67 42z" fill="var(--dsw-alias-bg-layer-2)" stroke="currentColor" />
      <path d="M102 39l5 15 67-42z" />
    </g> : roleId === "coding" ? <g stroke="currentColor">
      <path d="M34 59h136M55 58q44-55 92 0M72 58V24m62 34V24M40 57l32-33q30 30 62 0l32 33" strokeWidth="3" />
      <path d="M82 32v26m10-19v19m10-17v17m10-19v19m10-25v25" />
    </g> : <g fill="currentColor">
      <path d="M31 60q22-2 32-17l13 8 15-11 28 14q20-7 29-3l31 9zM80 56l21 15 22-15z" />
      <path d="M101 12v42H76z" /><path d="M105 25v29h16z" fill="var(--dsw-alias-bg-layer-2)" />
      <path d="M37 22q7-1 10 4 2-7 12-8m90 6q5-2 10 2 3-7 11-7" stroke="currentColor" strokeWidth="2" fill="none" />
    </g>}
  </svg>;
}

export function ReadingOutline({ pane, busy, turns }: {
  pane: RefObject<HTMLDivElement>; busy: boolean; turns: readonly Turn[];
}) {
  const [sections, setSections] = useState<HTMLElement[]>([]);
  const [closed, setClosed] = useState(false);
  useEffect(() => {
    const scroll = pane.current;
    if (busy || closed || !scroll) return;
    function measure() {
      const answers = scroll && scroll.clientWidth >= 1080
        ? scroll.querySelectorAll<HTMLElement>(".assistant-message .ds-markdown") : undefined;
      const answer = answers?.item(answers.length - 1);
      const headings = answer && (answer.textContent?.length ?? 0) >= 600
        ? Array.from(answer.querySelectorAll<HTMLElement>(":scope > :is(h1,h2,h3)")) : [];
      setSections(headings.length >= 3 ? headings : []);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    // Long replies can finish parsing on the Markdown worker after the stream ends.
    const formatting = new MutationObserver(measure);
    formatting.observe(scroll, { subtree: true, attributes: true, attributeFilter: ["data-formatting"] });
    return () => { observer.disconnect(); formatting.disconnect(); };
  }, [pane, busy, turns, closed]);
  if (closed || busy || !sections.length) return null;
  return <nav className="reading-outline" aria-label="回答目录">
    <button type="button" onClick={() => { setClosed(true); pane.current?.focus({ preventScroll: true }); }}>收起目录</button>
    {sections.map((heading, i) => <button key={i} type="button" onClick={() => {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: "start" });
    }}>{heading.textContent}</button>)}
  </nav>;
}
