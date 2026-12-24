import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  HistoryError, historyErrorMessages, historyFetch, historyPath, historyUrlTarget, setHistoryUrl,
  type HistoryAttempt, type HistoryDetail, type HistoryTarget,
} from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";

type PageDirection = "older" | "newer";
export type HistoryAvailability = "checking" | "active" | "disabled" | "unavailable";

export function useHistoryDetail(context: string | undefined, availability: HistoryAvailability, busy: boolean,
  onSessionIssue: (context: string, issue: SessionIssue) => void) {
  const [detail, setDetail] = useState<HistoryDetail>();
  const [target, setTarget] = useState<HistoryTarget>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const latestDetail = useRef<HistoryDetail>();
  const location = useRef<HistoryTarget>();
  const current = useRef<AbortController>();
  const mounted = useRef(false);

  useLayoutEffect(() => { latestDetail.current = detail; }, [detail]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      current.current?.abort();
    };
  }, []);

  const read = useCallback(async (at: HistoryTarget, options: { direction?: PageDirection; cursor?: string; branchId?: string; foreground?: boolean } = {}) => {
    if (!context || !mounted.current) return;
    if (!options.foreground && current.current) return;
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    if (options.foreground) {
      setError(undefined);
      setLoading(true);
    }
    try {
      const data = await (await historyFetch(context, historyPath(at.id, {
        branchId: options.branchId ?? at.branchId,
        around: options.cursor ? undefined : at.messageId,
        attemptId: options.cursor ? undefined : at.attemptId,
        cursor: options.direction === "older" ? options.cursor : undefined,
        newer: options.direction === "newer" ? options.cursor : undefined,
      }), { signal: controller.signal })).json() as HistoryDetail;
      if (controller.signal.aborted || location.current !== at) return;
      setError(undefined);
      setDetail((previous) => {
        if (previous?.conversation.id !== data.conversation.id || previous.branchId !== data.branchId) return data;
        if (options.direction === "older") {
          const have = new Set(previous.messages.map(({ id }) => id));
          return { ...data, messages: [...data.messages.filter(({ id }) => !have.has(id)), ...previous.messages],
            newerCursor: previous.newerCursor };
        }
        if (options.direction === "newer") {
          const have = new Set(previous.messages.map(({ id }) => id));
          return { ...data, messages: [...previous.messages, ...data.messages.filter(({ id }) => !have.has(id))],
            nextCursor: previous.nextCursor };
        }
        const firstOverlap = previous.messages.findIndex(({ id }) => id === data.messages[0]?.id);
        const lastOverlap = previous.messages.findIndex(({ id }) => id === data.messages.at(-1)?.id);
        if (firstOverlap < 0) return data;
        const before = previous.messages.slice(0, firstOverlap);
        const after = at.messageId && lastOverlap >= 0 ? previous.messages.slice(lastOverlap + 1) : [];
        const previousById = new Map(previous.messages.map(message => [message.id, message]));
        const messages = data.messages.map((message) => {
          const old = previousById.get(message.id);
          // Keep attempt pages already loaded behind the latest snapshot.
          if (!old || old.attempts.length <= message.attempts.length) return message;
          const latest = new Set(message.attempts.map(({ id }) => id));
          return { ...message, attempts: [...old.attempts.filter(({ id }) => !latest.has(id)), ...message.attempts],
            attemptCursor: old.attemptCursor };
        });
        return { ...data, messages: [...before, ...messages, ...after],
          nextCursor: before.length ? previous.nextCursor : data.nextCursor,
          newerCursor: after.length ? previous.newerCursor : data.newerCursor };
      });
      return data;
    } catch (failure) {
      if (controller.signal.aborted || location.current !== at) return;
      const code = failure instanceof HistoryError ? failure.message : "NETWORK_ERROR";
      if (isSessionIssue(code)) {
        onSessionIssue(context, code);
        return;
      }
      if (failure instanceof HistoryError && failure.status === 404) setDetail(undefined);
      setError(historyErrorMessages[code] ?? historyErrorMessages.HISTORY_UNAVAILABLE);
    } finally {
      if (current.current === controller) {
        current.current = undefined;
        setLoading(false);
      }
    }
  }, [context, onSessionIssue]);

  const open = useCallback((at: HistoryTarget | undefined, options: { read?: boolean; keepDetail?: boolean } = {}) => {
    current.current?.abort();
    location.current = at;
    setTarget(at);
    setHistoryUrl(at);
    if (!options.keepDetail) setDetail(undefined);
    setError(undefined);
    if (at && options.read !== false) return read(at, { foreground: true });
  }, [read]);

  useEffect(() => {
    // Undo can start the explicit branch check before the sidebar finishes its initial list.
    if (availability === "active" && !location.current) {
      const initial = historyUrlTarget();
      if (initial) void open(initial);
    }
  }, [availability, open]);

  const running = useMemo(() => detail?.messages.some((message) =>
    message.attempts.some(({ state }) => state === "pending" || state === "streaming")), [detail?.messages]);
  useEffect(() => {
    if (availability !== "active" || busy || !target) return;
    const activeTarget = target;
    function refresh() {
      if (document.visibilityState === "visible" && location.current === activeTarget) void read(activeTarget);
    }
    const timer = window.setInterval(refresh, running ? 3000 : 20_000);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [availability, busy, target, running, read]);

  function page(direction: PageDirection) {
    const cursor = direction === "older" ? detail?.nextCursor : detail?.newerCursor;
    if (cursor && detail && target) {
      const at = location.current;
      if (at) return read(at, { direction, cursor, branchId: detail.branchId, foreground: true });
    }
  }

  const refresh = useCallback((foreground = true) => {
    const at = location.current;
    if (at) return read(at, { foreground });
  }, [read]);

  const moreAttempts = useCallback(async (messageId: string) => {
    const at = location.current;
    const detail = latestDetail.current;
    const cursor = detail?.messages.find(({ id }) => id === messageId)?.attemptCursor;
    if (!context || !detail || !at || detail.conversation.id !== at.id || !cursor ||
      (at.branchId && at.branchId !== detail.branchId)) return;
    try {
      const path = historyPath(at.id, { branchId: detail.branchId, attemptsFor: messageId, cursor });
      const page = await (await historyFetch(context, path)).json() as { attempts: HistoryAttempt[]; nextCursor: string | null };
      if (!mounted.current || location.current !== at) return;
      const earlier = page.attempts.reverse();
      setDetail((previous) => previous?.branchId === detail.branchId ? {
        ...previous,
        messages: previous.messages.map((message) => {
          if (message.id !== messageId || message.attemptCursor !== cursor) return message;
          const have = new Set(message.attempts.map(({ id }) => id));
          return { ...message, attempts: [...earlier.filter(({ id }) => !have.has(id)), ...message.attempts],
            attemptCursor: page.nextCursor };
        }),
      } : previous);
    } catch (failure) {
      if (!mounted.current || location.current !== at) return;
      const code = failure instanceof HistoryError ? failure.message : "NETWORK_ERROR";
      if (isSessionIssue(code)) onSessionIssue(context, code);
      else if (latestDetail.current?.branchId === detail.branchId) setError(historyErrorMessages[code] ?? historyErrorMessages.HISTORY_UNAVAILABLE);
    }
  }, [context, onSessionIssue]);
  return { target, detail, loading, error, open, refresh, page, moreAttempts };
}
