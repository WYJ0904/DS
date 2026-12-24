import { useEffect, useState } from "react";
import type { AbuseReportPage } from "../server/contracts/ds-abuse-reports";
import { Button } from "./deepseek-ui/Button";

type Send = <T>(path: string, options: {
  context: string;
  signal?: AbortSignal;
  body?: Record<string, unknown>;
}) => Promise<T>;

const time = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

export function AbuseReportsAdmin({ context, send }: { context: string; send: Send }) {
  const [resolved, setResolved] = useState(false);
  const [page, setPage] = useState(1);
  const [list, setList] = useState<AbuseReportPage>();
  const [pendingId, setPendingId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setList(undefined);
    setError("");
    const params = new URLSearchParams({ state: resolved ? "resolved" : "open", page: String(page) });
    void send<AbuseReportPage>("abuse-reports?" + params, { context, signal: controller.signal })
      .then(setList).catch(() => { if (!controller.signal.aborted) setError("暂时无法读取举报。"); });
    return () => controller.abort();
  }, [context, page, reload, resolved, send]);

  function changeState(next: boolean) {
    setResolved(next);
    setNotice("");
    setPage(1);
  }

  async function resolveReport(id: string) {
    setPendingId(id);
    setError("");
    setNotice("");
    try {
      await send("abuse-reports", { context, body: { id } });
      setNotice("已标记为处理完毕。");
      setReload(value => value + 1);
    } catch {
      setError("暂时无法更新举报，请重试。");
    } finally {
      setPendingId("");
    }
  }

  return <section className="placeholder-panel ds-admin-panel" aria-label="举报管理">
    <div className="account-actions">
      <Button type="button" variant={resolved ? "outlined" : "primary"} aria-pressed={!resolved}
        disabled={!!pendingId} onClick={() => changeState(false)}>待处理</Button>
      <Button type="button" variant={resolved ? "primary" : "outlined"} aria-pressed={resolved}
        disabled={!!pendingId} onClick={() => changeState(true)}>已处理</Button>
    </div>
    {error ? <p role="alert">{error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {!list && !error ? <p role="status">正在读取举报…</p> : null}
    {list && list.reports.length === 0 ? <p>暂无举报。</p> : null}
    {list && list.reports.length > 0 ? <ul className="ds-admin-list">
      {list.reports.map(report => <li key={report.id}>
        <div>
          <p className="ds-abuse-report-description">{report.description}</p>
          <p>提交于 {time.format(report.createdAt * 1000)}{report.reporterId && <> · <bdi>{report.reporterId}</bdi></>}</p>
          {report.resolvedAt !== null ? <p>处理于 {time.format(report.resolvedAt * 1000)}{report.resolvedBy && <> · <bdi>{report.resolvedBy}</bdi></>}</p> : null}
        </div>
        {report.resolvedAt === null ? <Button type="button" variant="outlined" disabled={!!pendingId}
          onClick={() => void resolveReport(report.id)}>{pendingId === report.id ? "正在处理…" : "标记为已处理"}</Button> : null}
      </li>)}
    </ul> : null}
    {list && (page > 1 || list.hasMore) ? <nav className="account-actions" aria-label="举报分页">
      <Button type="button" variant="outlined" disabled={page <= 1 || !!pendingId} onClick={() => setPage(value => value - 1)}>上一页</Button>
      <span>第 {page} 页</span>
      <Button type="button" variant="outlined" disabled={!list.hasMore || !!pendingId} onClick={() => setPage(value => value + 1)}>下一页</Button>
    </nav> : null}
  </section>;
}
