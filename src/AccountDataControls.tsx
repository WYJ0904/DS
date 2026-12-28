import { useEffect, useId, useRef, useState } from "react";
import { Button } from "./deepseek-ui/Button";
import { Modal } from "./deepseek-ui/Modal";
import { SettingCell } from "./deepseek-ui/SettingsDialog";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { HistoryError } from "./chat-history-api";

function aerisSite(origin: string | undefined) {
  if (typeof origin !== "string") return null;
  // The production identity issuer remains stable when the website moves.
  if (origin === "https://thewyj.uk") return "https://aeris.thewyj.uk/";
  try {
    const url = new URL(origin);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    return url.origin === origin && (url.protocol === "https:" || loopback && url.protocol === "http:") ? url.href : null;
  } catch {
    return null;
  }
}

export function AccountDataControls({ context, aerisOrigin, onSessionIssue, admissionPending = false }: {
  context: string;
  aerisOrigin?: string;
  admissionPending?: boolean;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const active = useRef<AbortController>();
  const cancel = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();
  const [exporting, setExporting] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [confirm, setConfirm] = useState(false);
  const aeris = aerisSite(aerisOrigin);
  useEffect(() => () => active.current?.abort(), [context]);

  async function download() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setExporting(true);
    setFeedback(undefined);
    try {
      const { exportAccountArchive } = await import("./account-export");
      const blob = await exportAccountArchive(context, controller.signal, admissionPending);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "DS-账户数据.zip";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setFeedback({ text: "已开始下载。" });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof HistoryError && isSessionIssue(error.message)) onSessionIssue(context, error.message);
      else {
        const code = error instanceof Error ? error.message : "";
        const text = code === "ZIP32_ARCHIVE_LIMIT" ? "导出超过单个文件限制。请从聊天管理和资料空间分开导出。"
          : code === "HISTORY_LOCKED" ? "当前账户暂时无法导出。请在账户中心核对合户状态。" : "暂时无法导出，请重试。";
        setFeedback({ text, error: true });
      }
    } finally {
      if (active.current === controller) active.current = undefined;
      if (!controller.signal.aborted) setExporting(false);
    }
  }

  return <>
    <SettingCell label="导出账户数据" status={feedback?.text} error={feedback?.error} action={exporting
      ? <Button variant="outlined" size="m" onClick={() => {
        active.current?.abort();
        active.current = undefined;
        setExporting(false);
      }}>取消导出</Button>
      : <Button variant="outlined" size="m" onClick={() => void download()}>导出</Button>} />
    {exporting ? <span className="sr-only" role="status">正在准备导出。</span> : null}
    <section className="account-danger" aria-label="不可逆操作">
      <SettingCell label="永久注销账户" action={<Button variant="outlined" size="m" onClick={() => setConfirm(true)}>查看注销流程</Button>} />
    </section>
    {confirm ? <Modal title="前往 Aeris 注销账户" descriptionId={descriptionId} initialFocus={cancel}
      onClose={() => setConfirm(false)} footer={<>
        <Button ref={cancel} variant="outlined" onClick={() => setConfirm(false)}>取消</Button>
        <Button variant="outlined" disabled={!aeris} onClick={() => {
          if (!aeris) return;
          window.open(aeris, "_blank", "noopener,noreferrer");
          setConfirm(false);
        }}>打开 Aeris</Button>
      </>}>
      <p id={descriptionId}>在 Aeris 的账户设置中确认注销。此操作无法撤销，也会影响使用该账户登录的服务。建议先下载要保留的聊天、记忆和文件。DS 会保留必须留存的财务及审计记录。</p>
    </Modal> : null}
  </>;
}
