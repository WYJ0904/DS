import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "./deepseek-ui/Button";
import { AbuseReportEntry } from "./AbuseReportEntry";
import type { SessionStatus } from "../server/contracts/identity";
import { AerisAccountSettings } from "./AerisAccountSettings";
import { DsEmailVerification } from "./DsEmailVerification";
import { DsEligibility } from "./DsEligibility";
import { DsOwnership } from "./DsOwnership";
import { DsOwnershipReview } from "./DsOwnershipReview";
import { DsMergePreview } from "./DsMergePreview";
import { MergeEntry } from "./DsAccountMerge";
import { NativeLogin } from "./NativeLogin";
import type { SessionIssue } from "./chat-session";
import { notifySessionChanged, sessionChangeChannel, writeSessionCookie } from "./account-api";
import type { ReadAccountProfile } from "./account-prefetch";

type AccountState = SessionStatus
  | { status: "loading" | "expired" }
  | { status: "unavailable"; canLogout: boolean };

const activityEvents = ["click", "keydown", "beforeinput", "touchstart", "wheel"];
const activityInterval = 5_000;

export const accountStatusLabel: Record<AccountState["status"], string> = {
  loading: "正在检查登录状态",
  unavailable: "登录暂不可用",
  signed_out: "未登录",
  expired: "会话已失效",
  authenticated: "已通过 Aeris 登录",
};

export function useAccountState(preserveChatOnConnectionError = false) {
  const [session, setSession] = useState<AccountState>({ status: "loading" });
  const [refreshVersion, setRefreshVersion] = useState(0);
  const current = useRef<AbortController>();
  const acceptedSession = useRef<Extract<SessionStatus, { status: "authenticated" }>>();
  const recheckSession = useRef<(deadline?: boolean) => void>();
  const hadSession = useRef(false);
  const preserveChat = useRef(preserveChatOnConnectionError);
  useEffect(() => {
    preserveChat.current = preserveChatOnConnectionError;
    recheckSession.current?.();
  }, [preserveChatOnConnectionError]);
  const retry = useCallback(() => setRefreshVersion((version) => version + 1), []);

  const invalidate = useCallback((context: string, issue: SessionIssue) => {
    if (acceptedSession.current?.accountContext !== context) return;
    acceptedSession.current = undefined;
    current.current?.abort();
    setSession((previous) => {
      if (previous.status !== "authenticated" || previous.accountContext !== context) return previous;
      return issue === "ACCOUNT_CONTEXT_CHANGED" ? { status: "loading" } : { status: "expired" };
    });
    setRefreshVersion((version) => version + 1);
  }, []);

  useEffect(() => {
    const sessionChannel = typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel(sessionChangeChannel);
    let activeRenewal: AbortController | undefined;
    let deferredStatusCheck: "foreground" | "deadline" | undefined;
    let pendingContext: string | undefined;
    let pendingTimer: number | undefined;
    let lastRequestAt = -activityInterval;

    function clearPendingActivity() {
      window.clearTimeout(pendingTimer);
      pendingTimer = undefined;
      pendingContext = undefined;
    }

    function connectionUnavailable(canLogout: boolean) {
      const known = acceptedSession.current;
      if (known && known.expiresAt * 1000 <= Date.now()) {
        acceptedSession.current = undefined;
        setSession({ status: "expired" });
        return;
      }
      if (!preserveChat.current) acceptedSession.current = undefined;
      setSession((previous) => preserveChat.current &&
        (previous.status === "authenticated" || previous.status === "expired")
        ? previous
        : { status: "unavailable", canLogout });
    }

    async function check(activityContext?: string, deadline = false) {
      if (!deadline && document.visibilityState !== "visible") return;
      if (!activityContext && activeRenewal && !activeRenewal.signal.aborted) {
        if (deadline || !deferredStatusCheck) deferredStatusCheck = deadline ? "deadline" : "foreground";
        return;
      }
      const previousExpiry = acceptedSession.current?.expiresAt;
      current.current?.abort();
      const controller = new AbortController();
      current.current = controller;
      if (activityContext) activeRenewal = controller;
      let accountChanged = false;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]);
        const send = () => fetch(activityContext ? "/api/auth/session/activity" : "/api/auth/session", {
          ...(activityContext ? {
            method: "POST",
            headers: { "X-DS-CSRF": "1", "X-DS-Account-Context": activityContext },
          } : {}),
          cache: "no-store", redirect: "error", signal,
        });
        const response = await (activityContext ? writeSessionCookie(() => {
          if (document.visibilityState !== "visible" || acceptedSession.current?.accountContext !== activityContext) {
            controller.abort();
            signal.throwIfAborted();
          }
          return send();
        }, signal) : send());
        if (controller.signal.aborted) return;
        if (activityContext && (response.status === 401 || response.status === 409)) {
          // Another tab can replace the cookie while this request is in flight.
          // Confirm the current browser session before changing the UI.
          clearPendingActivity();
          accountChanged = true;
          return;
        }
        if (response.status === 401) {
          acceptedSession.current = undefined;
          hadSession.current = true;
          setSession({ status: "expired" });
          return;
        }
        if (response.status === 503) {
          if (activityContext) return;
          const { error } = await response.json() as { error?: string };
          if (!controller.signal.aborted) connectionUnavailable(error === "SESSION_CHECK_UNAVAILABLE");
          return;
        }
        if (!response.ok) throw new Error("Session status unavailable");
        const result = await response.json() as SessionStatus;
        if (controller.signal.aborted) return;
        if (activityContext && (result.status !== "authenticated" || result.accountContext !== activityContext)) return;
        acceptedSession.current = result.status === "authenticated" ? result : undefined;
        if (result.status === "authenticated") hadSession.current = true;
        setSession(hadSession.current && result.status === "signed_out" ? { status: "expired" } : result);
        if (activityContext && result.status === "authenticated" && result.expiresAt !== previousExpiry) {
          sessionChannel?.postMessage("activity");
        }
      } catch {
        if (!controller.signal.aborted && !activityContext) connectionUnavailable(hadSession.current);
      } finally {
        if (activityContext && activeRenewal === controller) {
          activeRenewal = undefined;
          const nextCheck = deferredStatusCheck;
          deferredStatusCheck = undefined;
          if (!controller.signal.aborted) {
            if (nextCheck || accountChanged) void check(undefined, nextCheck === "deadline");
            else flushActivity();
          }
        } else if (!activityContext && !controller.signal.aborted) {
          flushActivity();
        }
      }
    }

    function flushActivity() {
      if (activeRenewal || !pendingContext) return;
      if (document.visibilityState !== "visible" || acceptedSession.current?.accountContext !== pendingContext) {
        clearPendingActivity();
        return;
      }
      const wait = activityInterval - (performance.now() - lastRequestAt);
      if (wait > 0) {
        pendingTimer ??= window.setTimeout(() => {
          pendingTimer = undefined;
          flushActivity();
        }, wait);
        return;
      }
      const context = pendingContext;
      clearPendingActivity();
      lastRequestAt = performance.now();
      void check(context);
    }

    function onActivity(event: Event) {
      const active = acceptedSession.current;
      if (!active || !event.isTrusted || document.visibilityState !== "visible"
        || (event instanceof KeyboardEvent && event.repeat)
        || (event.type === "beforeinput" && event.target !== document.activeElement)) return;
      pendingContext = active.accountContext;
      flushActivity();
    }

    const recheck = () => void check();
    recheckSession.current = (deadline) => void check(undefined, deadline);
    const recheckVisibility = () => {
      if (document.visibilityState !== "visible") clearPendingActivity();
      else recheck();
    };
    if (sessionChannel) sessionChannel.onmessage = (event) => {
      if (event.data === "activity") {
        // The periodic status check will pick up most renewals. Verify promptly
        // if the other tab renewed near this tab's last known deadline.
        const known = acceptedSession.current;
        if (known && known.expiresAt * 1000 - Date.now() <= 60_000) recheck();
        return;
      }
      if (event.data !== "changed") return;
      clearPendingActivity();
      acceptedSession.current = undefined;
      current.current?.abort();
      setSession({ status: "loading" });
      recheck();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        clearPendingActivity();
        acceptedSession.current = undefined;
        current.current?.abort();
        setSession({ status: "loading" });
      }
      recheck();
    };
    recheck();
    for (const event of activityEvents) document.addEventListener(event, onActivity, { capture: true, passive: true });
    document.addEventListener("visibilitychange", recheckVisibility);
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", recheck);
    window.addEventListener("online", recheck);
    const timer = window.setInterval(recheck, 60_000);
    return () => {
      current.current?.abort();
      clearPendingActivity();
      recheckSession.current = undefined;
      for (const event of activityEvents) document.removeEventListener(event, onActivity, true);
      document.removeEventListener("visibilitychange", recheckVisibility);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("focus", recheck);
      window.removeEventListener("online", recheck);
      sessionChannel?.close();
      window.clearInterval(timer);
    };
  }, [refreshVersion]);

  const expiresAt = session.status === "authenticated" ? session.expiresAt : null;
  useEffect(() => {
    if (expiresAt === null) return;
    const timer = window.setTimeout(() => recheckSession.current?.(true), Math.max(0, expiresAt * 1000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);

  return { session, invalidate, retry };
}

export function useAdminEntry(accountContext: string | undefined) {
  const [verifiedContext, setVerifiedContext] = useState<string>();
  useEffect(() => {
    setVerifiedContext(undefined);
    if (!accountContext) return;
    const headers = { "X-DS-CSRF": "1", "X-DS-Account-Context": accountContext };
    let current: AbortController | undefined;

    async function refresh() {
      current?.abort();
      setVerifiedContext(undefined);
      if (document.visibilityState === "hidden") return;
      const controller = new AbortController();
      current = controller;
      try {
        const response = await fetch("/api/admin/session", {
          cache: "no-store",
          redirect: "error",
          headers,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]),
        });
        if (!response.ok) return;
        const { role } = await response.json() as { role?: unknown };
        if (!controller.signal.aborted && (role === "admin" || role === "super_admin")) {
          setVerifiedContext(accountContext);
        }
      } catch {
        // Only successful checks may reveal the entry.
      }
    }

    const recheck = () => void refresh();
    recheck();
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("pageshow", recheck);
    window.addEventListener("focus", recheck);
    const timer = window.setInterval(recheck, 60_000);
    return () => {
      current?.abort();
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("pageshow", recheck);
      window.removeEventListener("focus", recheck);
      window.clearInterval(timer);
    };
  }, [accountContext]);
  return accountContext !== undefined && verifiedContext === accountContext;
}

export function AccountPanel({ session, showAdmin, readProfile, onSessionTransition, onRetry }: {
  session: AccountState;
  showAdmin: boolean;
  readProfile: ReadAccountProfile;
  onSessionTransition: (changing: boolean) => void;
  onRetry: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [notice, setNotice] = useState("");
  const [eligibilityRevision, setEligibilityRevision] = useState(0);
  const refreshEligibility = useCallback(() => setEligibilityRevision(previous => previous + 1), []);
  const signedIn = session.status === "authenticated";
  const showOwnership = signedIn && session.ownershipAvailable !== false;
  const canLogout = signedIn || (session.status === "unavailable" && session.canLogout);

  function switchAccount(changing: boolean) {
    setSwitching(changing);
    onSessionTransition(changing);
  }

  async function signOut() {
    onSessionTransition(true);
    setBusy(true);
    setNotice("");
    try {
      const signal = AbortSignal.timeout(18_000);
      const response = await writeSessionCookie(() => fetch("/api/auth/logout", {
        method: "POST",
        cache: "no-store",
        headers: { "X-DS-CSRF": "1" },
        signal,
      }), signal);
      if (!response.ok) throw new Error("Authentication request failed");
      notifySessionChanged();
      window.location.replace("/account");
    } catch {
      setNotice("退出未确认，请重试。");
      setBusy(false);
      onSessionTransition(switching);
    }
  }

  return (
    <div className="placeholder-panel account-panel">
      <h2>Aeris 统一身份</h2>
      <p role="status">
        {busy ? "正在退出 DS…" : accountStatusLabel[session.status]}
      </p>
      {session.status === "unavailable" && <p>{canLogout ? "暂时无法确认当前会话。" : "当前环境的 Aeris 登录暂不可用。"}</p>}
      {session.status === "unavailable" && <div className="account-actions">
        <Button type="button" variant="outlined" onClick={onRetry}>重试账户会话</Button>
      </div>}
      {session.status === "expired" && <p>请重新登录以恢复会话。</p>}

      {notice && <p role="alert">{notice}</p>}
      {session.status === "loading" && <div aria-busy="true" className="account-skeleton">
        {["Aeris 账户资料与安全", "DS 使用资格", "DS 邮箱"].map(section => <section key={section} className="settings-section">
          <h2>{section}</h2>
          <div className="skeleton-line" aria-hidden="true" />
          <div className="skeleton-line" aria-hidden="true" />
        </section>)}
      </div>}
      {(!signedIn || switching) && session.status !== "unavailable" && session.status !== "loading" &&
        <NativeLogin switching={switching} cancel={() => switchAccount(false)} />}
      {signedIn && !switching && !busy && <AerisAccountSettings key={session.accountContext}
        context={session.accountContext} readProfile={readProfile} onSecurityChange={refreshEligibility} />}
      {signedIn && !switching && !busy && <DsEligibility key={"ds-eligibility:" + session.userId}
        userId={session.userId} revision={eligibilityRevision} />}
      {signedIn && !switching && !busy && <DsEmailVerification key={"ds-email:" + session.userId}
        userId={session.userId} onVerified={refreshEligibility} />}
      {showOwnership && !switching && !busy && <DsOwnership key={"ds-ownership:" + session.userId} userId={session.userId} />}
      {showOwnership && !switching && !busy && <DsOwnershipReview key={"ownership-review-" + session.userId} userId={session.userId} />}
      {showOwnership && !switching && !busy && <DsMergePreview key={"merge-preview-" + session.userId} userId={session.userId} />}
      {showOwnership && !switching && !busy && <MergeEntry key={"merge-execution-" + session.userId} userId={session.userId} />}
      <div className="account-actions">
        {signedIn && !busy && !switching && showAdmin && <a className="account-action account-admin-link" href="/admin">管理后台</a>}
        {signedIn && !busy && !switching && <AbuseReportEntry key={session.accountContext} context={session.accountContext} />}
        {signedIn && !switching && <Button variant="outlined" type="button" disabled={busy}
          onClick={() => switchAccount(true)}>切换账户</Button>}
        {canLogout && (
          <Button variant="outlined" type="button" disabled={busy} onClick={() => void signOut()}>
            退出 DS
          </Button>
        )}
      </div>
      <p><a href="mailto:support@thewyj.uk">联系账户支持</a></p>
    </div>
  );
}
