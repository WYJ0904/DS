import { useEffect, useState, type FormEvent } from "react";
import type { EligibilityStatus } from "../server/contracts/ds-eligibility";
import type { SessionStatus } from "../server/contracts/identity";
import type { SessionIssue } from "./chat-session";
import { AccountDataControls } from "./AccountDataControls";
import { AdmissionAgreement } from "./AdmissionAgreement";
import { DsEmailVerification } from "./DsEmailVerification";
import { NativeLogin } from "./NativeLogin";
import { notifySessionChanged, writeSessionCookie } from "./account-api";
import { Button } from "./deepseek-ui/Button";
import "./admission.css";

async function currentAdmission(signal: AbortSignal, input?: Record<string, unknown>) {
  const response = await fetch("/api/account/eligibility", {
    method: input ? "POST" : "GET", cache: "no-store", redirect: "error",
    headers: { "X-DS-CSRF": "1", ...(input ? { "Content-Type": "application/json" } : {}) },
    body: input ? JSON.stringify(input) : undefined, signal,
  });
  if (!response.ok) throw new Error(response.status === 401 ? "SESSION_INVALID" : "ELIGIBILITY_UNAVAILABLE");
  return await response.json() as EligibilityStatus;
}

export function Admission({ session, onReady, onSessionIssue }: {
  session: Extract<SessionStatus, { status: "authenticated" }>;
  onReady: () => void;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const [eligibility, setEligibility] = useState<EligibilityStatus>();
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [replaceEmail, setReplaceEmail] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]);
    async function load() {
      try {
        let result = await currentAdmission(signal);
        if (result.userId !== session.userId) {
          onSessionIssue(session.accountContext, "ACCOUNT_CONTEXT_CHANGED");
          return;
        }
        const agreed = result.declared18OrOlder && result.terms.version === result.acceptedTermsVersion;
        if ((result.reasons.length === 1 && result.reasons[0] === "CLAIM_REQUIRED") || (result.aerisEmailAvailable && agreed)) {
          result = await currentAdmission(signal, { context: result.context });
        }
        if (controller.signal.aborted) return;
        if (result.status === "READY") onReady();
        else setEligibility(result);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof Error && error.message === "SESSION_INVALID") onSessionIssue(session.accountContext, "SESSION_INVALID");
        else setNotice("暂时无法核对账户状态，请重试。");
      }
    }
    void load();
    return () => controller.abort();
  }, [onReady, onSessionIssue, refresh, session.accountContext, session.userId]);

  function reload() {
    setNotice("");
    setRefresh(value => value + 1);
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!eligibility || new FormData(event.currentTarget).get("terms_accepted") !== "on") return;
    setBusy(true);
    setNotice("");
    try {
      const result = await currentAdmission(AbortSignal.timeout(18_000), {
        context: eligibility.context, declared18OrOlder: true, acceptedTermsVersion: eligibility.terms.version,
      });
      if (result.userId !== session.userId) {
        onSessionIssue(session.accountContext, "ACCOUNT_CONTEXT_CHANGED");
        return;
      }
      if (result.status === "READY") {
        notifySessionChanged();
        onReady();
      } else setEligibility(result);
    } catch (error) {
      if (error instanceof Error && error.message === "SESSION_INVALID") onSessionIssue(session.accountContext, "SESSION_INVALID");
      else setNotice("确认未完成，请重试。");
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    setBusy(true);
    try {
      const signal = AbortSignal.timeout(18_000);
      const response = await writeSessionCookie(() => fetch("/api/auth/logout", {
        method: "POST", cache: "no-store", headers: { "X-DS-CSRF": "1" }, signal,
      }), signal);
      if (!response.ok) throw new Error("logout");
      notifySessionChanged();
      window.location.replace("/account");
    } catch {
      setNotice("退出未确认，请重试。");
    } finally {
      setBusy(false);
    }
  }

  const emailReady = eligibility && (eligibility.emailVerified || eligibility.aerisEmailAvailable);
  const awaitingAgreement = eligibility && (!eligibility.declared18OrOlder || eligibility.acceptedTermsVersion !== eligibility.terms.version);
  const duplicate = eligibility?.reasons.includes("DUPLICATE_EMAIL");
  return <main className="admission-page" aria-labelledby="admission-title">
    <section className="admission-page-content">
      <h1 id="admission-title">{switching ? "切换账户" : "完成 DS 准入"}</h1>
      {switching ? <NativeLogin switching cancel={() => setSwitching(false)} authenticatedDestination={window.location.href} /> : <>
        {notice && <p role="alert">{notice} <Button variant="outlined" onClick={reload}>重试</Button></p>}
        {!eligibility && !notice && <p role="status">正在核对账户状态…</p>}
        {eligibility && (!emailReady || replaceEmail) && <DsEmailVerification userId={session.userId} onVerified={() => {
          setReplaceEmail(false);
          reload();
        }} />}
        {duplicate && <p>当前邮箱需要核对。<Button variant="outlined" onClick={() => setReplaceEmail(true)}>更换 DS 邮箱</Button></p>}
        {eligibility?.status === "BLOCKED" && !duplicate && <p role="status">账户需要安全复核，请联系 DS 支持。</p>}
        {emailReady && eligibility.status !== "BLOCKED" && awaitingAgreement && <form className="account-form" onSubmit={event => void confirm(event)}>
          {eligibility.aerisEmailAvailable && <p role="status">已核实 Aeris 的邮箱验证。</p>}
          <AdmissionAgreement />
          <Button type="submit" disabled={busy}>{busy ? "正在确认…" : "确认并继续"}</Button>
        </form>}
        <div className="account-actions">
          <Button variant="outlined" disabled={busy} onClick={() => setSwitching(true)}>切换账户</Button>
          <Button variant="outlined" disabled={busy} onClick={() => void signOut()}>退出 DS</Button>
        </div>
        <details>
          <summary>账户数据和支持</summary>
          <AccountDataControls context={session.accountContext} aerisOrigin={session.aerisOrigin} admissionPending onSessionIssue={onSessionIssue} />
          <a href="mailto:support@thewyj.uk">联系 DS 支持</a>
        </details>
      </>}
    </section>
  </main>;
}
