import { useId, useRef, useState, type FormEvent } from "react";
import { abuseReportMaxLength, abuseReportPath } from "../server/contracts/ds-abuse-reports";
import { Button } from "./deepseek-ui/Button";
import { Modal } from "./deepseek-ui/Modal";

function ReportDialog({ context, onClose }: { context: string; onClose: () => void }) {
  const hint = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const submitted = useRef<{ description: string; requestId: string }>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const description = input.current?.value.trim();
    if (!description) {
      setError("请描述要举报的问题。");
      input.current?.focus();
      return;
    }
    if (submitted.current?.description !== description) submitted.current = { description, requestId: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      const response = await fetch(abuseReportPath, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-DS-CSRF": "1", "X-DS-Account-Context": context },
        body: JSON.stringify(submitted.current),
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(18_000),
      });
      if (response.ok) setSent(true);
      else if (response.status === 429) setError("举报提交过于频繁，请稍后再试。");
      else if (response.status === 401 || response.status === 409) setError("请刷新账户页面后重试。");
      else setError("举报暂时无法提交，请重试。");
    } catch {
      setError("举报暂时无法提交，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return <Modal title="举报问题" descriptionId={sent ? undefined : hint} initialFocus={input}
    closable={!busy} className="ds-abuse-report-dialog" onClose={() => { if (!busy) onClose(); }}>
    {sent ? <div className="account-form">
      <p role="status">举报已提交。</p>
      <div className="account-actions"><Button type="button" onClick={onClose} autoFocus>完成</Button></div>
    </div> : <form className="account-form" onSubmit={event => void submit(event)}>
      <label className="account-field">问题描述
        <textarea ref={input} aria-describedby={hint} required maxLength={abuseReportMaxLength} rows={5} disabled={busy} />
      </label>
      <p id={hint}>仅填写处理此举报所需的信息。请勿填写密码、验证码或密钥。</p>
      {error ? <p role="alert">{error}</p> : null}
      <div className="account-actions">
        <Button type="submit" disabled={busy}>{busy ? "正在提交…" : "提交举报"}</Button>
      </div>
    </form>}
  </Modal>;
}

export function AbuseReportEntry({ context }: { context: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button type="button" variant="outlined" aria-haspopup="dialog" onClick={() => setOpen(true)}>举报问题</Button>
    {open ? <ReportDialog context={context} onClose={() => setOpen(false)} /> : null}
  </>;
}
