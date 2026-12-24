import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import type { OwnershipReviewStatus, ReviewState } from "../server/contracts/ds-ownership-review";

const labels: Record<ReviewState, string> = {
  UNDER_REVIEW: "待人工审核",
  MORE_EVIDENCE_REQUIRED: "需要补充证据",
  DENIED: "审核已拒绝",
  APPROVED_FOR_REAUTH: "已批准重新认证",
  EXPIRED: "申请或重新认证资格已过期",
  REVOKED: "申请或资格已撤销",
  CLOSED: "复核已结束",
};

const errors: Record<string, string> = {
  OWNERSHIP_CONTEXT_CHANGED: "当前登录已经改变，请重新打开账户中心。",
  SESSION_INVALID: "当前会话已失效，请重新登录。",
  OWNERSHIP_MFA_FAILED: "Aeris 验证码无效。请输入新的验证码。",
  OWNERSHIP_CHANGED: "验证状态已改变，请刷新后重试。",
  OWNERSHIP_EMAIL_REQUIRED: "请先完成 DS 邮箱验证。",
  OWNERSHIP_BLOCKED: "当前凭据或安全状态无法完成验证。请核对凭据或联系支持。",
  OWNERSHIP_RATE_LIMITED: "当前有其他验证请求或操作过于频繁，请稍后重试。",
};

type Operation = "status" | "start" | "verify" | "cancel" | "cancel-attempt" | "evidence" | "reauth";

async function request(operation: Operation, signal: AbortSignal, context?: string, input?: Record<string, unknown>) {
  const result = await fetch("/api/ds-ownership-review/" + operation, {
    method: input ? "POST" : "GET",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    headers: {
      "X-DS-CSRF": "1",
      ...(input ? { "Content-Type": "application/json", "X-DS-Review-Context": context ?? "" } : {}),
    },
    body: input ? JSON.stringify(input) : undefined,
  });
  if (result.status === 204) return null;
  const data = await result.json() as OwnershipReviewStatus & { error?: string };
  if (!result.ok) throw new Error(data.error ?? "OWNERSHIP_REVIEW_UNAVAILABLE");
  return data;
}

function ReviewPanel({ userId }: { userId: string }) {
  const [state, setState] = useState<OwnershipReviewStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState<string | null | undefined>(undefined);
  const active = useRef<AbortController | null>(null);

  const run = useCallback(async (operation: Operation = "status", context?: string, input?: Record<string, unknown>) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);

    function commit(data: OwnershipReviewStatus | null) {
      if (controller.signal.aborted) return;
      if (!data || data.userId !== userId) throw new Error("OWNERSHIP_CONTEXT_CHANGED");
      setState(data);
    }

    try {
      const data = await request(operation, controller.signal, context, input);
      commit(data ?? await request("status", controller.signal));
      if (controller.signal.aborted) return;
      if (operation !== "status") setSelection(undefined);
      setError("");
    } catch (failure) {
      if (controller.signal.aborted) return;
      const key = failure instanceof Error ? failure.message : "";
      setError(errors[key] ?? "暂时无法读取复核状态。请稍后刷新。");
      if (operation !== "status" && key !== "OWNERSHIP_CONTEXT_CHANGED" && key !== "SESSION_INVALID") {
        try {
          commit(await request("status", controller.signal));
        } catch {
          if (!controller.signal.aborted) setState(null);
        }
      } else {
        setState(null);
      }
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [userId]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "hidden") void run();
    };
    refresh();
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, 30000);
    return () => {
      active.current?.abort();
      active.current = null;
      window.clearInterval(timer);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [run]);

  function submit(event: FormEvent<HTMLFormElement>, op: Operation, fields: Record<string, unknown> = {}) {
    event.preventDefault();
    if (!state || busy) return;
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    form.reset();
    void run(op, state.context, { ...values, ...fields });
  }

  const attempt = state?.attempt;
  const waitingForMfa = attempt?.state === "mfa";
  const attemptActive = waitingForMfa || attempt?.state === "checking_password" || attempt?.state === "checking_mfa";
  const approved = selection === null || state?.reviews.some(review => review.id === selection && review.state === "APPROVED_FOR_REAUTH"
    && (review.approvalExpiresAt ?? 0) > Date.now() / 1000);

  return <div className="account-settings ds-ownership-panel" aria-busy={busy}>
    <p>如果另一账户经过密码找回，请先验证该账户的密码和已启用的双重验证，再提交复核。审核批准后仍需重新认证。</p>
    {!state && busy && <p role="status">正在读取复核申请…</p>}
    {error && <p role="alert">{error}</p>}
    {state && !state.emailVerified && <p>请先完成 DS 邮箱验证。</p>}
    {state?.emailVerified && !attemptActive && <Button type="button" variant="outlined"
      disabled={busy} onClick={() => setSelection(null)}>申请人工复核</Button>}
    {state?.emailVerified && !attemptActive && selection !== undefined && approved && (
      <form className="account-form" aria-label={selection ? "重新认证目标账户" : "申请所有权复核"}
        onSubmit={event => submit(event, selection ? "reauth" : "start", selection ? { reviewId: selection } : {})}>
        <label className="account-field">目标 Aeris 账号名
          <input name="username" autoComplete="section-ds-review username" autoCapitalize="none" maxLength={40} required disabled={busy} />
        </label>
        <label className="account-field">目标 Aeris 密码
          <input name="secret" type="password" autoComplete="section-ds-review current-password" maxLength={256} required disabled={busy} />
        </label>
        <div className="account-actions">
          <Button type="submit" disabled={busy}>{selection ? "开始重新认证" : "验证目标账户"}</Button>
          <Button type="button" variant="outlined" disabled={busy} onClick={() => setSelection(undefined)}>关闭表单</Button>
        </div>
      </form>
    )}
    {waitingForMfa && <form className="account-form" onSubmit={event => submit(event, "verify", { attemptId: attempt.id })}>
      <label className="account-field">{attempt.method === "totp" ? "目标账户的验证器验证码" : "目标账户的 Aeris MFA 邮件验证码"}
        <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required disabled={busy} />
      </label>
      <Button type="submit" disabled={busy}>完成双重验证</Button>
    </form>}
    {state && attemptActive && attempt && <Button type="button" variant="outlined" disabled={busy}
      onClick={() => void run("cancel-attempt", state.context, { attemptId: attempt.id })}>取消本次验证</Button>}

    {state && state.reviews.length > 0 && <section aria-labelledby="ds-review-cases">
      <h4 id="ds-review-cases">我的复核申请</h4>
      <ul className="ds-ownership-proofs">
        {state.reviews.map(review => <li key={review.id}>
          <div>
            <p role="status">{labels[review.state]}</p>
            <p>工单号 <code style={{ overflowWrap: "anywhere" }}>{review.id}</code></p>
            {review.state === "APPROVED_FOR_REAUTH" && review.approvalExpiresAt && <p>
              重新认证有效至 <time dateTime={new Date(review.approvalExpiresAt * 1000).toISOString()}>
                {new Date(review.approvalExpiresAt * 1000).toLocaleString("zh-CN")}
              </time>。完成独立认证后请刷新所有权证明。
            </p>}
            {review.state === "MORE_EVIDENCE_REQUIRED" && <form className="account-form"
              onSubmit={event => submit(event, "evidence", { reviewId: review.id })}>
              <label className="account-field">支持团队提供的证据引用
                <input name="evidenceRef" spellCheck={false} pattern="SUP-[A-F0-9]{16,64}" maxLength={68} required disabled={busy} />
              </label>
              <Button type="submit" disabled={busy}>提交引用</Button>
            </form>}
            <div className="account-actions">
              {review.state === "APPROVED_FOR_REAUTH" && <Button type="button" variant="outlined"
                disabled={busy || attemptActive} onClick={() => setSelection(review.id)}>重新认证</Button>}
              {(["UNDER_REVIEW", "MORE_EVIDENCE_REQUIRED", "APPROVED_FOR_REAUTH"] as ReviewState[]).includes(review.state) && (
                <Button type="button" variant="outlined" disabled={busy}
                  onClick={() => void run("cancel", state.context, { reviewId: review.id })}>撤销申请</Button>
              )}
            </div>
          </div>
        </li>)}
      </ul>
    </section>}
    <p>如需申诉，请联系 support@thewyj.uk 并提供工单号。请勿发送密码、验证码、恢复码或支付凭据。</p>
    <Button type="button" variant="outlined" disabled={busy} onClick={() => void run()}>刷新复核状态</Button>
  </div>;
}

export function DsOwnershipReview({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  return <details className="ds-ownership-settings" id="ds-ownership-review" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>密码找回后的账户复核</summary>
    {open && <ReviewPanel userId={userId} />}
  </details>;
}
