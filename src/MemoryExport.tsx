import { useEffect, useRef, useState } from "react";
import { Button } from "./deepseek-ui/Button";
import { HistoryError, historyFetch } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";

type MemoryScope = { layer: "profile" } | { layer: "role"; roleRef: string }
  | { layer: "conversation"; conversationId: string; branchId: string };

const filenames = { profile: "DS-用户记忆.json", role: "DS-角色记忆.json", conversation: "DS-会话记忆.json" };

async function memoryDownload(context: string, path: string, scope: MemoryScope, signal: AbortSignal) {
  const [endpoint, query] = path.split("?", 2);
  const params = new URLSearchParams(query);
  const pieces: BlobPart[] = [JSON.stringify({ version: 1, ...scope, exportedAt: new Date().toISOString() }).slice(0, -1), ',"memories":['];
  let separator = "";
  let offset = 0;
  for (;;) {
    if (offset) params.set("offset", String(offset));
    const response = await historyFetch(context, endpoint + (params.size ? "?" + params : ""), { signal });
    const { memories, nextOffset } = await response.json() as { memories: unknown[]; nextOffset?: number };
    if (memories.length) {
      pieces.push(new Blob([separator + JSON.stringify(memories).slice(1, -1)]));
      separator = ",";
    }
    if (nextOffset === undefined) break;
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) throw new HistoryError("MEMORY_UNAVAILABLE", 503);
    offset = nextOffset;
  }
  pieces.push("]}\n");
  return new Blob(pieces, { type: "application/json;charset=utf-8" });
}

export function MemoryExport({ context, path, scope, disabled, onSessionIssue }: {
  context: string;
  path: string;
  scope: MemoryScope;
  disabled: boolean;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const active = useRef<AbortController>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => () => active.current?.abort(), [context, path]);

  async function download() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      const blob = await memoryDownload(context, path, scope, controller.signal);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filenames[scope.layer];
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof HistoryError && isSessionIssue(error.message)) onSessionIssue(context, error.message);
      else setFailed(true);
    } finally {
      active.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <>
    <Button type="button" variant="outlined" disabled={disabled || busy} onClick={() => void download()}>
      {busy ? "正在导出…" : "导出记忆"}
    </Button>
    {failed ? <p className="memory-error" role="alert">暂时无法导出记忆。请重试。</p> : null}
  </>;
}
