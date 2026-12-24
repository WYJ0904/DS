import { useCallback, useEffect, useMemo } from "react";
import { setting } from "./account-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";

export interface AccountProfile {
  username: string;
  revision: string;
  registered_at?: string;
  username_editable: boolean;
}

export type ReadAccountProfile = (fresh?: boolean) => Promise<AccountProfile>;

interface ProfileCache {
  context: string;
  controller: AbortController;
  record?: { value: AccountProfile; expires: number };
  pending?: Promise<AccountProfile>;
}

export function useAccountProfile(context: string | undefined, onInvalid: (context: string, issue: SessionIssue) => void) {
  const scope = useMemo<ProfileCache | undefined>(() => context ? { context, controller: new AbortController() } : undefined, [context]);
  const read = useCallback<ReadAccountProfile>((fresh = false) => {
    if (!scope || scope.controller.signal.aborted) return Promise.reject(new Error("SESSION_INVALID"));
    if (scope.pending) return scope.pending;
    if (!fresh && scope.record && scope.record.expires > Date.now()) return Promise.resolve(scope.record.value);
    const signal = AbortSignal.any([scope.controller.signal, AbortSignal.timeout(18_000)]);
    const request = setting(scope.context, "profile", {}, signal).then(data => {
      signal.throwIfAborted();
      if (typeof data.username !== "string" || typeof data.revision !== "string" ||
        typeof data.username_editable !== "boolean") throw new Error("AUTH_UNAVAILABLE");
      const value: AccountProfile = { username: data.username, revision: data.revision,
        registered_at: typeof data.registered_at === "string" ? data.registered_at : undefined,
        username_editable: data.username_editable };
      scope.record = { value, expires: Date.now() + 30_000 };
      return value;
    }).catch((error: unknown) => {
      const code = error instanceof Error ? error.message.toUpperCase() : "";
      if (!scope.controller.signal.aborted && isSessionIssue(code)) onInvalid(scope.context, code);
      throw error;
    }).finally(() => {
      if (scope.pending === request) scope.pending = undefined;
    });
    scope.pending = request;
    return request;
  }, [scope, onInvalid]);

  useEffect(() => {
    if (!scope) return;
    const timer = window.setTimeout(() => { void read().catch(() => undefined); }, 350);
    return () => {
      window.clearTimeout(timer);
      scope.controller.abort();
      scope.record = undefined;
    };
  }, [scope, read]);

  return read;
}
