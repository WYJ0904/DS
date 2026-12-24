import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import type { DsEmailStatus } from "../server/contracts/ds-email";

type Operation = "status" | "request" | "confirm" | "cancel";

const errors: Record<string, string> = {
  DS_EMAIL_VERIFICATION_DISABLED: "当前环境暂停 DS 邮箱验证。",
  DS_EMAIL_INVALID_ADDRESS: "请输入有效的 DS 邮箱地址。",
  DS_EMAIL_ALREADY_VERIFIED: "这个邮箱已经在 DS 验证。",
  DS_EMAIL_ALREADY_IN_USE: "此邮箱已有 DS 准入资格，请使用其他邮箱或登录原账户。",
  DS_EMAIL_RATE_LIMITED: "验证码请求过于频繁，请在冷却结束后重试。",
  DS_EMAIL_WRONG_CODE: "验证码不正确。",
  DS_EMAIL_CODE_EXPIRED: "验证码已过期，请重新发送。",
  DS_EMAIL_ATTEMPTS_EXHAUSTED: "验证次数已用完，请重新发送验证码。",
  DS_EMAIL_SENDING: "邮件正在发送，请稍后再确认。",
  DS_EMAIL_CHALLENGE_CHANGED: "验证请求已变更。请查看当前状态后重试。",
  DS_EMAIL_CONTEXT_CHANGED: "登录状态已变更，请刷新页面。",
  DS_EMAIL_RECIPIENT_RESTRICTED: "当前无法向此邮箱发送验证码。",
  DS_EMAIL_DELIVERY_UNAVAILABLE: "DS 邮件暂时无法发送，请稍后重试。",
  DS_EMAIL_UNAVAILABLE: "DS 邮箱验证暂不可用，请稍后重试。",
  SESSION_INVALID: "会话已失效，请重新登录。",
  AUTHENTICATION_REQUIRED: "请先登录 DS。",
};

export function DsEmailVerification({ userId, onVerified }: { userId: string; onVerified: () => void }) {
  const [snapshot, setSnapshot] = useState<DsEmailStatus | null>(null);
  const [busy, setBusy] = useState<Operation | null>(null);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [time, setTime] = useState(Date.now() / 1000);
  const [retryUntil, setRetryUntil] = useState(0);
  const clockOffset = useRef(0);
  const active = useRef<AbortController | null>(null);

  const perform = useCallback(async (operation: Operation, body?: Record<string, unknown>, context?: string) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(operation);
    if (operation !== "status") {
      setNotice("");
      setError("");
    }

    async function load(action: Operation, input?: Record<string, unknown>) {
      const response = await fetch("/api/ds-email/" + action, {
        method: input ? "POST" : "GET",
        headers: {
          "X-DS-CSRF": "1",
          ...(input ? { "Content-Type": "application/json", "X-DS-Email-Context": context ?? "" } : {}),
        },
        body: input ? JSON.stringify(input) : undefined,
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]),
      });
      return { response, data: await response.json() };
    }

    function showStatus(status: DsEmailStatus) {
      if (status.userId !== userId) {
        setSnapshot(null);
        setEditing(false);
        setNotice("");
        setError(errors.DS_EMAIL_CONTEXT_CHANGED);
        return false;
      }
      clockOffset.current = status.serverTime - Date.now() / 1000;
      setTime(status.serverTime);
      setSnapshot(status);
      return true;
    }

    try {
      const { response, data } = await load(operation, body);
      if (controller.signal.aborted) return;
      if (response.ok) {
        if (!showStatus(data as DsEmailStatus)) return;
        setError("");
        if (operation !== "status") setRetryUntil(0);
        if (operation === "request") setNotice("验证码已提交发送，请查收邮件。");
        if (operation === "confirm") {
          setNotice("DS 邮箱验证成功。");
          onVerified();
        }
        if (operation === "cancel") setNotice("已取消待验证请求。");
        if (operation !== "status") setEditing(false);
        return;
      }

      const reason = typeof data.error === "string" ? data.error : "";
      if (response.status === 401 || reason === "DS_EMAIL_CONTEXT_CHANGED") {
        setSnapshot(null);
        setEditing(false);
        setNotice("");
      }
      setError(errors[reason] ?? "暂时无法完成操作，请检查网络后重试。");
      if (typeof data.retryAfter === "number") setRetryUntil(Date.now() / 1000 + clockOffset.current + data.retryAfter);

      // Reconcile a failed or stale mutation with the current server state.
      if (operation !== "status" && response.status !== 401 && reason !== "DS_EMAIL_CONTEXT_CHANGED") {
        const latest = await load("status");
        if (!controller.signal.aborted && latest.response.ok) showStatus(latest.data as DsEmailStatus);
      }
    } catch {
      if (!controller.signal.aborted) setError("连接失败，请检查网络并刷新验证状态。");
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(null);
      }
    }
  }, [onVerified, userId]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "hidden") void perform("status");
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      active.current?.abort();
      active.current = null;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, [perform]);

  const challenge = snapshot?.challenge;
  const cooldown = Math.max(0, Math.ceil(Math.max(snapshot?.resendAt ?? 0, retryUntil) - time));
  const isExpired = challenge && (challenge.state === "expired" || time >= challenge.expiresAt);
  const isPending = challenge?.state === "pending" && !isExpired;
  const ticking = cooldown > 0 || Boolean(challenge && !isExpired);

  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setTime(Date.now() / 1000 + clockOffset.current), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  function requestCode(email: string) {
    if (snapshot) void perform("request", { email, challengeId: challenge?.id ?? null }, snapshot.context);
  }

  function submitEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    requestCode(String(new FormData(event.currentTarget).get("email") ?? "").trim());
  }

  function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!snapshot || !challenge) return;
    const code = String(new FormData(event.currentTarget).get("code") ?? "").trim();
    event.currentTarget.reset();
    void perform("confirm", { code, challengeId: challenge.id }, snapshot.context);
  }

  return <section id="ds-email" className="account-settings ds-email-settings" aria-labelledby="ds-email-heading" aria-busy={busy !== null}>
    <h3 id="ds-email-heading">DS 邮箱验证</h3>
    {snapshot?.verified && <>
      <p>DS 已验证邮箱 <strong>{snapshot.verified.email}</strong></p>
      <p>验证时间 <time dateTime={snapshot.verified.verifiedAt}>{new Date(snapshot.verified.verifiedAt).toLocaleString("zh-CN")}</time></p>
    </>}
    {snapshot && !snapshot.verified && <p>DS 邮箱尚未验证。</p>}
    {!snapshot && busy === "status" && <p role="status">正在读取 DS 邮箱状态…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {challenge && <>
      <p>待验证邮箱 <strong>{challenge.email}</strong></p>
      {isExpired && <p>验证码已过期。</p>}
      {!isExpired && challenge.state === "exhausted" && <p>验证次数已用完，请重新发送。</p>}
      {!isExpired && challenge.state === "sending" && <p>邮件正在发送。稍后可刷新验证状态。</p>}
      {isPending && <form key={challenge.id} className="account-form" onSubmit={submitCode}>
        <label className="account-field">DS 邮箱验证码
          <input name="code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}"
            maxLength={6} required disabled={busy !== null} aria-describedby="ds-email-attempts" />
        </label>
        <p id="ds-email-attempts">还有 {challenge.attemptsLeft} 次验证机会。</p>
        <div className="account-actions">
          <Button type="submit" disabled={busy !== null}>确认验证码</Button>
        </div>
      </form>}
      <div className="account-actions">
        <Button type="button" variant="outlined" disabled={busy !== null || cooldown > 0}
          onClick={() => requestCode(challenge.email)}>重发验证码</Button>
        <Button type="button" variant="outlined" disabled={busy !== null}
          onClick={() => void perform("cancel", { challengeId: challenge.id }, snapshot?.context)}>取消验证</Button>
      </div>
    </>}
    {snapshot && (editing || (!snapshot.verified && !challenge)) && <form className="account-form" onSubmit={submitEmail}>
      <label className="account-field">DS 邮箱
        <input name="email" type="email" autoComplete="email" maxLength={254} required disabled={busy !== null} />
      </label>
      <div className="account-actions">
        <Button type="submit" disabled={busy !== null || cooldown > 0}>发送验证码</Button>
        {editing && <Button type="button" variant="outlined" disabled={busy !== null}
          onClick={() => setEditing(false)}>取消编辑</Button>}
      </div>
    </form>}
    {cooldown > 0 && (challenge || editing || !snapshot?.verified) && <p>重发冷却剩余 {cooldown} 秒。</p>}
    <div className="account-actions">
      {snapshot && (snapshot.verified || challenge) && !editing && <Button type="button" variant="outlined"
        disabled={busy !== null} onClick={() => setEditing(true)}>{challenge ? "更换待验证邮箱" : "更换 DS 邮箱"}</Button>}
      <Button type="button" variant="outlined" disabled={busy !== null}
        onClick={() => void perform("status")}>刷新验证状态</Button>
    </div>
  </section>;
}
