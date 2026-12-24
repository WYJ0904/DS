import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import type { OwnershipAttempt, OwnershipStatus } from "../server/contracts/ds-ownership";

type Operation = "status" | "start" | "verify" | "cancel" | "revoke";
type Mutation =
  | { operation: "start"; body: { username: string; secret: string } }
  | { operation: "verify"; body: { attemptId: string; code: string } }
  | { operation: "cancel"; body: { attemptId: string } }
  | { operation: "revoke"; body: { proofId: string } };

const messages: Record<string, string> = {
  OWNERSHIP_UNAVAILABLE: "暂时无法确认账户所有权，请稍后刷新。",
  OWNERSHIP_BLOCKED: "无法证明该账户的所有权。请核对凭据，或查看人工申诉说明。",
  OWNERSHIP_MFA_FAILED: "Aeris 验证码无效，请输入新的验证码。",
  OWNERSHIP_CHANGED: "验证已变更或失效，请查看当前状态后重试。",
  OWNERSHIP_RATE_LIMITED: "验证请求过于频繁，请稍后重试。",
  OWNERSHIP_EMAIL_REQUIRED: "请先完成 DS 邮箱验证。",
  OWNERSHIP_CONTEXT_CHANGED: "当前登录会话已变更，请刷新账户页。",
  SESSION_INVALID: "会话已失效，请重新登录。",
  AUTHENTICATION_REQUIRED: "请先登录 DS。",
  INVALID_REQUEST: "请检查输入后重试。",
};

const proofLabels = {
  verified: "所有权已验证",
  expired: "证明已过期",
  revoked: "证明已撤销",
  consumed: "证明已使用",
};

const openStates: ReadonlyArray<OwnershipAttempt["state"]> = ["checking_password", "mfa", "checking_mfa"];

function Deadline({ expiresAt }: { expiresAt: number }) {
  const date = new Date(expiresAt * 1000);
  return <time dateTime={date.toISOString()}>{date.toLocaleString("zh-CN", { hour12: false })}</time>;
}

async function requestStatus(signal: AbortSignal, mutation?: Mutation, context?: string) {
  const response = await fetch("/api/ds-ownership/" + (mutation?.operation ?? "status"), {
    method: mutation ? "POST" : "GET",
    cache: "no-store",
    redirect: "error",
    signal,
    headers: {
      "X-DS-CSRF": "1",
      ...(mutation ? { "Content-Type": "application/json", "X-DS-Ownership-Context": context ?? "" } : {}),
    },
    body: mutation && JSON.stringify(mutation.body),
  });
  if (response.status === 204) return null;
  const body = await response.json();
  if (!response.ok) throw new Error(typeof body?.error === "string" ? body.error : "OWNERSHIP_UNAVAILABLE");
  return body as OwnershipStatus;
}

function OwnershipPanel({ userId }: { userId: string }) {
  const [snapshot, setSnapshot] = useState<OwnershipStatus | null>(null);
  const [current, setCurrent] = useState(false);
  const [busy, setBusy] = useState<Operation | null>(null);
  const [editing, setEditing] = useState(false);
  const [now, setNow] = useState(Date.now() / 1000);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const currentContext = useRef<string | null>(null);
  const clockOffset = useRef(0);
  const usernameField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const viewStatus = useRef<HTMLDivElement>(null);

  const perform = useCallback(async (mutation?: Mutation, context?: string) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(mutation ? 32_000 : 18_000)]);
    setBusy(mutation?.operation ?? "status");
    setError("");
    if (mutation) setNotice("");

    function apply(next: OwnershipStatus | null) {
      if (!next || next.userId !== userId) throw new Error("OWNERSHIP_CONTEXT_CHANGED");
      if (currentContext.current !== null && currentContext.current !== next.context) {
        setEditing(false);
        setNotice("");
      }
      currentContext.current = next.context;
      clockOffset.current = next.serverTime - Date.now() / 1000;
      setNow(next.serverTime);
      setSnapshot(next);
      setCurrent(true);
    }

    function onUnavailable(reason: unknown) {
      const code = reason instanceof Error ? reason.message : "";
      if (["OWNERSHIP_CONTEXT_CHANGED", "SESSION_INVALID", "AUTHENTICATION_REQUIRED"].includes(code)) {
        currentContext.current = null;
        setSnapshot(null);
        setEditing(false);
        setNotice("");
      }
      setCurrent(false);
      setError(messages[code] ?? messages.OWNERSHIP_UNAVAILABLE);
    }

    try {
      const next = await requestStatus(signal, mutation, context);
      if (signal.aborted) return;
      if (mutation?.operation === "cancel" || mutation?.operation === "revoke") {
        setNotice(mutation.operation === "cancel" ? "已提交取消请求。" : "已提交撤销请求。");
        if (mutation.operation === "cancel") setEditing(false);
        const latest = await requestStatus(signal);
        if (!signal.aborted) apply(latest);
      } else {
        if (mutation && next?.context !== context) throw new Error("OWNERSHIP_CONTEXT_CHANGED");
        apply(next);
        if (mutation) {
          setEditing(false);
          if (next?.attempt?.state === "verified") setNotice("验证请求已处理，请查看所有权证明。");
        }
      }
    } catch (reason) {
      if (controller.signal.aborted) return;
      onUnavailable(reason);
      // Reconcile a conflict or a denied submission with the server before taking
      // another action. Cancel and revoke can still be requested during an outage.
      if (mutation && currentContext.current !== null && !signal.aborted) {
        try {
          const latest = await requestStatus(signal);
          if (!signal.aborted) apply(latest);
        } catch (refreshError) {
          if (!controller.signal.aborted) onUnavailable(refreshError);
        }
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(null);
      }
    }
  }, [userId]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "hidden") void perform();
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow", refresh);
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      active.current?.abort();
      active.current = null;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [perform]);

  const attempt = snapshot?.attempt;
  const pendingAttempt = attempt && openStates.includes(attempt.state) && attempt.expiresAt > now ? attempt : null;
  const proofs = snapshot?.proofs ?? [];
  const nextDeadline = Math.min(pendingAttempt?.expiresAt ?? Infinity,
    ...proofs.filter(proof => proof.state === "verified" && proof.expiresAt > now).map(proof => proof.expiresAt));
  useEffect(() => {
    if (!Number.isFinite(nextDeadline)) return;
    const timer = window.setTimeout(() => {
      setNow(Math.max(nextDeadline, Date.now() / 1000 + clockOffset.current));
    }, Math.max(0, (nextDeadline - Date.now() / 1000 - clockOffset.current) * 1000));
    return () => window.clearTimeout(timer);
  }, [nextDeadline, now]);

  const showMfa = current && pendingAttempt?.state === "mfa";
  useEffect(() => {
    if (editing) usernameField.current?.focus();
  }, [editing]);

  useEffect(() => {
    if (showMfa) codeField.current?.focus();
  }, [showMfa, pendingAttempt?.id]);

  useEffect(() => {
    if (notice) viewStatus.current?.focus();
  }, [notice]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    if (showMfa && pendingAttempt) {
      const code = String(fields.get("code") ?? "").trim();
      form.reset();
      void perform({ operation: "verify", body: { attemptId: pendingAttempt.id, code } }, snapshot?.context);
    } else if (editing && current && snapshot?.emailVerified) {
      const username = String(fields.get("username") ?? "").trim();
      const secret = String(fields.get("secret") ?? "");
      const password = form.elements.namedItem("secret");
      if (password instanceof HTMLInputElement) password.value = "";
      void perform({ operation: "start", body: { username, secret } }, snapshot.context);
    } else {
      form.reset();
    }
  }

  return <div className="account-settings ds-ownership-panel">
    <p>当前登录的 Aeris 账户已确认。</p>
    <p>如果你还控制使用同一邮箱的 Aeris 账户，请逐个验证。每个账户都需要自己的密码和已启用的双重验证。</p>
    {(notice || error || (busy === "status" && !snapshot)) && <div ref={viewStatus} tabIndex={-1}>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {busy === "status" && !snapshot && <p role="status">正在读取所有权验证状态…</p>}
    </div>}
    {snapshot && current && !snapshot.emailVerified && <p>请先完成 <a href="#ds-email-heading">DS 邮箱验证</a>。</p>}
    {pendingAttempt && <div className="account-settings">
      {current && <p>当前验证有效至 <Deadline expiresAt={pendingAttempt.expiresAt} />。</p>}
      {current && pendingAttempt.state !== "mfa" && <p role="status">正在检查凭据，请稍后刷新状态。</p>}
      {showMfa && <form key={pendingAttempt.id} className="account-form" method="post" onSubmit={submit}>
        <label className="account-field" htmlFor="ds-ownership-code">
          {pendingAttempt.method === "email" ? "Aeris 双重验证邮件验证码" : "Aeris 验证器验证码"}
          <input id="ds-ownership-code" name="code" ref={codeField} inputMode="numeric"
            autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required disabled={busy !== null} />
        </label>
        <div className="account-actions">
          <Button type="submit" disabled={busy !== null}>确认验证</Button>
        </div>
      </form>}
      <div className="account-actions">
        <Button type="button" variant="outlined" disabled={busy !== null}
          onClick={() => void perform({ operation: "cancel", body: { attemptId: pendingAttempt.id } }, snapshot?.context)}>
          取消验证
        </Button>
      </div>
    </div>}
    {current && attempt && !pendingAttempt && <>
      {(attempt.state === "expired" || openStates.includes(attempt.state)) && <p>上次验证已过期，请重新开始。</p>}
      {attempt.state === "cancelled" && <p>上次验证已取消。</p>}
      {attempt.state === "blocked" && !error && <p>上次验证未完成。可重新验证或查看人工申诉说明。</p>}
    </>}
    {current && snapshot?.emailVerified && !pendingAttempt && (editing
      ? <form className="account-form" method="post" onSubmit={submit}>
        <label className="account-field" htmlFor="ds-ownership-username">另一个 Aeris 账号名
          <input id="ds-ownership-username" name="username" ref={usernameField} maxLength={40}
            autoComplete="section-ds-ownership username" autoCapitalize="none" spellCheck={false} required disabled={busy !== null} />
        </label>
        <label className="account-field" htmlFor="ds-ownership-password">另一个 Aeris 账户的密码
          <input id="ds-ownership-password" name="secret" type="password" maxLength={256}
            autoComplete="section-ds-ownership current-password" required disabled={busy !== null} />
        </label>
        <div className="account-actions">
          <Button type="submit" disabled={busy !== null}>开始验证</Button>
          <Button type="button" variant="outlined" disabled={busy !== null} onClick={() => setEditing(false)}>取消填写</Button>
        </div>
      </form>
      : <div className="account-actions">
        <Button type="button" variant="outlined" disabled={busy !== null}
          onClick={() => { setNotice(""); setError(""); setEditing(true); }}>添加另一个 Aeris 账户</Button>
      </div>)}
    {proofs.length > 0 && <section aria-label="本次会话的所有权证明">
      <h3>所有权证明</h3>
      <ul className="ds-ownership-proofs">
        {proofs.map(proof => {
          const state = proof.state === "verified" && proof.expiresAt <= now ? "expired" : proof.state;
          const confirmed = current && state === "verified";
          return <li key={proof.id}>
            <div>
              {confirmed && proof.label && <strong><bdi>{proof.label}</bdi></strong>}
              <p>{state === "verified" && !current ? "暂时无法确认状态" : proofLabels[state]}</p>
              {confirmed && <p>有效至 <Deadline expiresAt={proof.expiresAt} />。</p>}
              {state === "expired" && <p>到期时间 <Deadline expiresAt={proof.expiresAt} /></p>}
            </div>
            {state === "verified" && <Button type="button" variant="outlined" disabled={busy !== null}
              onClick={() => void perform({ operation: "revoke", body: { proofId: proof.id } }, snapshot?.context)}>
              撤销证明
            </Button>}
          </li>;
        })}
      </ul>
    </section>}
    <details className="ds-ownership-help">
      <summary>无法证明账户时如何申诉</summary>
      <p>无法完成凭据或双重验证的账户会保持阻断。若凭据已遗失或刚通过找回流程重设密码，请通过 support@thewyj.uk 联系支持。提供当前登录的 Aeris 账号名和验证时间，请勿发送密码、验证码或恢复码。</p>
    </details>
    <div className="account-actions">
      <Button type="button" variant="outlined" disabled={busy !== null}
        onClick={() => void perform()}>刷新所有权状态</Button>
    </div>
  </div>;
}

export function DsOwnership({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  return <details id="ds-ownership" className="ds-ownership-settings" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>账户所有权验证</summary>
    {open && <OwnershipPanel userId={userId} />}
  </details>;
}
