import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import type { MergeState } from "../server/contracts/ds-account-merge";
import type { EligibilityReason, EligibilityStatus } from "../server/contracts/ds-eligibility";

const explanations: Partial<Record<EligibilityReason, string>> = {
  CLAIM_REQUIRED: "邮箱验证、年龄声明和条款确认均已完成。请点击「申请 DS 准入」完成最后一步。",
  DUPLICATE_EMAIL: "此 DS 邮箱已在多个账户完成验证。请先验证各账户的所有权，再通过合户流程确认保留账户。",
  SECURITY_REVALIDATION_REQUIRED: "账户安全状态已变化。请重新登录并核对相关账户的安全证明。",
  PRIVILEGED_REVIEW_REQUIRED: "此操作涉及管理权限，需由有授权的人员复核。",
  MERGE_REVALIDATION_REQUIRED: "合户结果需要重新核验。请查看合户状态，处理待核验事项后重试。",
  MERGED_SOURCE: "当前账户是已合户的来源账户。请切换到保留账户检查 DS 准入。",
};

const mergeStates: Record<MergeState, string> = {
  PREPARED: "等待执行授权",
  AUTHORIZATION_VERIFIED: "执行授权已核验",
  APPLYING: "正在归档历史",
  VERIFYING: "正在验证归档与对账",
  COMMITTED: "已完成",
  FAILED_RECOVERABLE: "执行暂停，可恢复",
  NEEDS_RECONCILIATION: "等待对账或人工审核",
  COMPENSATING: "正在撤销",
  COMPENSATED: "已撤销",
  CANCELLED: "已取消",
};

function errorMessage(reason: string) {
  if (reason === "SESSION_INVALID" || reason === "AUTHENTICATION_REQUIRED") return "会话已失效，请重新登录。";
  if (reason === "ELIGIBILITY_CONTEXT_CHANGED") return "账户或操作状态已变化，请刷新准入状态后重试。";
  return "暂时无法核查 DS 准入。请刷新状态后重试。";
}

export function DsEligibility({ userId, revision }: { userId: string; revision: number }) {
  const [snapshot, setSnapshot] = useState<EligibilityStatus>();
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const announcement = useRef<HTMLParagraphElement>(null);

  const load = useCallback(async (input?: Record<string, unknown>) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/account/eligibility", {
        method: input ? "POST" : "GET",
        cache: "no-store",
        redirect: "error",
        headers: { "X-DS-CSRF": "1", ...(input ? { "Content-Type": "application/json" } : {}) },
        body: input ? JSON.stringify(input) : undefined,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]),
      });
      if (controller.signal.aborted) return;
      if (!input && response.status === 404) {
        setSnapshot(undefined);
        setVisible(false);
        return;
      }
      const result = await response.json() as EligibilityStatus & { error?: string };
      if (controller.signal.aborted) return;
      setVisible(true);
      if (!response.ok) throw new Error(result.error);
      if (result.userId !== userId) throw new Error("ELIGIBILITY_CONTEXT_CHANGED");
      setSnapshot(result);
      if (input && (document.activeElement === document.body || announcement.current?.parentElement?.contains(document.activeElement))) {
        announcement.current?.focus();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setSnapshot(undefined);
        setError(errorMessage(failure instanceof Error ? failure.message : ""));
      }
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [userId]);

  useEffect(() => {
    function refresh() {
      if (document.visibilityState !== "hidden") void load();
    }
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow", refresh);
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      active.current?.abort();
      active.current = null;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pageshow", refresh);
      window.clearInterval(timer);
    };
  }, [load, revision]);

  const accepted = snapshot && snapshot.acceptedTermsVersion === snapshot.terms.version;
  const needsDeclaration = snapshot && (!snapshot.declared18OrOlder || !accepted);
  const reasons = snapshot?.reasons ?? [];
  const retryRequired = reasons.includes("SECURITY_REVALIDATION_REQUIRED");
  const canClaim = reasons.includes("CLAIM_REQUIRED") || retryRequired;
  const duplicate = reasons.includes("DUPLICATE_EMAIL");
  const merge = snapshot?.merge;
  const ownershipAvailable = snapshot?.ownershipAvailable !== false;
  const messages = reasons.flatMap(reason => {
    if (reason === "DUPLICATE_EMAIL" && !ownershipAvailable) {
      return ["此 DS 邮箱已在多个账户完成验证。请更换 DS 邮箱，或联系 support@thewyj.uk 核对账户。"];
    }
    return explanations[reason] ? [explanations[reason]] : [];
  });
  const status = busy ? "正在核查 DS 准入…" : error ? "DS 准入状态暂不可用"
    : snapshot?.status === "READY" ? "DS 准入条件已满足"
      : snapshot?.status === "ACTION_REQUIRED" ? "需要完成 DS 准入操作" : "当前未获 DS 准入";

  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!snapshot) return;
    const values = new FormData(event.currentTarget);
    if (values.get("adult") !== "on" || values.get("terms") !== "on") return;
    void load({ context: snapshot.context, declared18OrOlder: true, acceptedTermsVersion: snapshot.terms.version });
  }

  if (!visible) return null;

  return <section className="account-settings ds-eligibility-settings" aria-labelledby="ds-eligibility-heading">
    <h3 id="ds-eligibility-heading">DS 准入</h3>
    <p role="status" tabIndex={-1} ref={announcement}><strong>{status}</strong></p>
    {error && <p role="alert">{error}</p>}
    {snapshot && <>
      <dl className="ds-merge-fields">
        <div><dt>DS 邮箱</dt><dd>{snapshot.emailVerified ? "已验证" : "尚未验证"} · <a href="#ds-email">管理 DS 邮箱</a></dd></div>
        <div><dt>18+ 自我声明</dt><dd>{snapshot.declared18OrOlder ? "已声明年满 18 周岁" : "尚未声明"}</dd></div>
        <div><dt>当前 DS 服务条款</dt><dd>{accepted ? "已接受" : "尚未接受"} · <bdi>{snapshot.terms.version}</bdi></dd></div>
      </dl>
      {!!messages.length && <ul className="ds-eligibility-reasons">{messages.map(message => <li key={message}>{message}</li>)}</ul>}
      {duplicate && ownershipAvailable && <p><a href="#ds-ownership">前往账户所有权验证</a> · <a href="#ds-merge-preview">前往合户预览</a></p>}
      {merge && <p>合户{mergeStates[merge.status]} · {merge.role === "retained" ? "当前账户为保留账户"
        : merge.keepUsername ? <>保留账户 <bdi>{merge.keepUsername}</bdi></> : "当前账户为来源账户"}{ownershipAvailable && <> · <a href="/account/merge">查看合户历史</a></>}</p>}
      <details className="ds-eligibility-terms" key={snapshot.terms.version}>
        <summary>阅读当前 DS 服务条款</summary>
        <p tabIndex={0}>{snapshot.terms.text}</p>
        <p>模型开放情况会随接入配置更新，请以<a href="/">聊天页面</a>显示为准。</p>
      </details>
      <p><a href="/privacy">阅读 DS 隐私政策</a></p>
      {needsDeclaration && <form className="account-form" key={snapshot.terms.version} onSubmit={confirm}>
        <label><input type="checkbox" name="adult" disabled={busy} required /> 我声明自己已年满 18 周岁。</label>
        <label><input type="checkbox" name="terms" disabled={busy} required /> 我同意当前 DS 服务条款。</label>
        <div className="account-actions">
          <Button type="submit" disabled={busy}>提交声明和条款确认</Button>
        </div>
      </form>}
      {snapshot.status === "READY" && !busy && <p>可用模型以<a href="/">聊天页面</a>为准。</p>}
    </>}
    <div className="account-actions">
      {snapshot && canClaim && !needsDeclaration && <Button type="button" variant="outlined" disabled={busy}
        onClick={() => void load({ context: snapshot.context })}>{retryRequired ? "重试 DS 准入核验" : "申请 DS 准入"}</Button>}
      <Button type="button" variant="outlined" disabled={busy} onClick={() => void load()}>刷新准入状态</Button>
    </div>
  </section>;
}
