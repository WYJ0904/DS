import { useEffect, useRef, useState } from "react";
import { Button } from "./deepseek-ui/Button";
import { Select } from "./deepseek-ui/Select";
import { executionStatement, executionStatementVersion, type AerisMergeReceipt, type MergeHistoryItem,
  type MergeHistoryText, type MergeState, type MergeStatus, type MergeView } from "../server/contracts/ds-account-merge";
import type { MergePreviewStatus } from "../server/contracts/ds-merge-preview";
import { AttemptFiles } from "./ChatFiles";
import { conflictLabels, DsMergeFinance, type MergeSubmit } from "./DsMergeFinance";

const states: Record<MergeState, string> = {
  PREPARED: "预览已确认，等待执行授权", AUTHORIZATION_VERIFIED: "执行授权已核验", APPLYING: "正在归档历史",
  VERIFYING: "正在验证归档与对账", COMMITTED: "本次合户已完成", FAILED_RECOVERABLE: "执行暂停，可恢复",
  NEEDS_RECONCILIATION: "等待对账或人工审核", COMPENSATING: "正在撤销本次合户",
  COMPENSATED: "合户已撤销", CANCELLED: "执行前已取消",
};
const explanations: Record<string, string> = {
  NOT_FOUND: "当前账户无法使用隔离合户。",
  MERGE_AUTHORIZATION_CHANGED: "执行授权、会话或来源已变化。请在账户中心重新核验证明和预览。",
  PRIVILEGED_REVIEW_REQUIRED: "涉及管理员或超级管理员，需完成权限继任审核。",
  privileged_review_required: "账户权限已变化，合户已暂停。",
  MERGE_FINANCE_CONSENT_REQUIRED: "各账户所有者须分别同意本次财务对账。",
  DS_WALLET_MERGE_CONSENT_REQUIRED: "请来源账户在「财务授权与审核」中确认 DS 钱包合户。",
  DS_WALLET_MERGE_RECONCILIATION_REQUIRED: "撤销合户后可用余额将不足，请先核对消费和预留金额。",
  merge09_authority_or_consent_changed: "财务授权或来源证明已失效。可重新授权，或撤销此次合户。",
  merge09_finance_review_required: "请等待有审核权限的人员处理财务冲突，再继续执行。",
  merge09_fresh_signin_required: "请用此账户重新登录，再授权对账或进行审核。",
  merge09_scope_denied: "当前账户没有本次操作所需权限。",
  merge09_data_changed: "原始账本已变化，请撤销本次合户并重新预览。",
  MERGE_VERIFIED_TEST_ACCOUNTS_REQUIRED: "参与合户的测试账户均需完成 DS 邮箱验证。",
  MERGE_ACCOUNT_ALREADY_CLAIMED: "至少一个账户已被其他合户占用。",
  MERGE_HISTORY_SCOPE_LIMIT: "归档超出本次可核验范围。",
  MERGE_HISTORY_GENERATION_IN_PROGRESS: "参与账户仍有正在生成的回复，请等待生成结束后重试合户。",
  MERGE_FILES_PENDING_DELETE: "来源账户还有文件等待供应商清理。请在该账户删除文件，确认清理后再重试合户。",
  merge09_scope_limit: "对账数据超出本次可核验范围。",
  MERGE_COMPENSATION_RETRY_REQUIRED: "撤销尚未完成。请使用同一合户编号重试。",
  MERGE_FINAL_VERIFICATION_FAILED: "最终核验未通过，正在撤销本次合户。",
  AERIS_BRIDGE_UNAVAILABLE: "Aeris 暂时无法连接，可使用同一合户编号重试。",
};
const labels: Record<string, string> = {
  conversation: "会话", message: "消息", profile: "用户画像", role: "角色记忆", conversation_memory: "会话记忆",
  branch: "会话分支", branch_message: "分支消息关系", attempt: "生成尝试", branch_attempt: "分支生成关系",
  role_definition: "角色定义", role_version: "角色设定版本", role_default: "来源默认角色",
};
const message = (code: string) => explanations[code] ?? "操作暂未完成，请刷新状态后重试。";
const time = (seconds: number) => new Date(seconds * 1000).toLocaleString("zh-CN");
const key = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const closed = new Set(["COMMITTED", "COMPENSATING", "COMPENSATED", "CANCELLED"]);

async function read<T>(path: string, signal: AbortSignal, body?: Record<string, unknown>, context?: string) {
  const response = await fetch(path, {
    method: body ? "POST" : "GET", redirect: "error", cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
    headers: { "X-DS-CSRF": "1", ...(body ? { "Content-Type": "application/json",
      "X-DS-Account-Merge-Context": context ?? "" } : {}) },
    body: body && JSON.stringify(body),
  });
  const data = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? "MERGE_UNAVAILABLE");
  return data;
}
const request = <T,>(op: string, signal: AbortSignal, body?: Record<string, unknown>, context?: string) =>
  read<T>("/api/ds-account-merge/" + op, signal, body, context);

export function MergeEntry({ userId }: { userId: string }) {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void request<MergeStatus>("status", controller.signal).then(data => {
      if (!controller.signal.aborted) setEnabled(data.userId === userId);
    }).catch(() => {});
    return () => controller.abort();
  }, [userId]);
  return enabled ? <p><a href="/account/merge">合户执行与状态</a></p> : null;
}

function History({ id, submit, busy }: { id: string; submit: MergeSubmit; busy: boolean }) {
  const [page, setPage] = useState(-1);
  const [result, setResult] = useState<{ items: MergeHistoryItem[]; more: boolean }>();
  const [record, setRecord] = useState<{ item: MergeHistoryItem; text: string; next: number; files?: MergeHistoryText["files"] }>();
  const load = (next: number) => {
    void submit<typeof result>("history", { id, page: next }).then(data => {
      setPage(next); setResult(data); setRecord(undefined);
    }).catch(() => {});
  };
  const text = (item: MergeHistoryItem, offset: number) => {
    void submit<MergeHistoryText>("history-text", { id, kind: item.kind, record: item.originalId, offset }).then(data => {
      setRecord({ item, text: (offset ? record?.text ?? "" : "") + data.text, next: offset + Array.from(data.text).length,
        files: offset ? record?.files : data.files });
    }).catch(() => {});
  };
  return <section>
    <h3>只读历史归档</h3>
    {page < 0 ? <Button type="button" variant="outlined" disabled={busy} onClick={() => load(0)}>读取归档</Button> : <>
      {result?.items.length === 0 && <p>本次没有归档记录。</p>}
      {result?.items.map(item => <article className="ds-merge-account" key={item.kind + ":" + item.originalId}>
        <h4>{labels[item.kind]} · <bdi>{item.source}</bdi></h4>
        <p>原记录 <bdi>{item.originalId}</bdi>{item.conversationId && <> · 会话 <bdi>{item.conversationId}</bdi></>}</p>
        <p className="merge-record-text">{item.text}</p>
        {(item.length > 1200 || item.kind === "attempt") && <Button type="button" variant="outlined" disabled={busy}
          onClick={() => text(item, 0)}>{item.kind === "attempt" ? "查看生成记录" : "打开全文"}</Button>}
      </article>)}
      {page > 0 && <Button type="button" variant="outlined" disabled={busy} onClick={() => load(page - 1)}>上一页</Button>}
      {result?.more && <Button type="button" variant="outlined" disabled={busy} onClick={() => load(page + 1)}>下一页</Button>}
    </>}
    {record && <article className="ds-merge-account" aria-label="归档全文">
      <p className="merge-record-text">{record.text}</p>
      <AttemptFiles files={record.files} />
      {record.next < record.item.length && <Button type="button" variant="outlined" disabled={busy}
        onClick={() => text(record.item, record.next)}>继续读取全文</Button>}
    </article>}
  </section>;
}

export function DsAccountMerge({ userId }: { userId: string }) {
  const [status, setStatus] = useState<MergeStatus | null>(null);
  const [preview, setPreview] = useState<MergePreviewStatus["plan"]>(null);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [finance, setFinance] = useState<AerisMergeReceipt | null>(null);
  const [closing, setClosing] = useState<"cancel" | "rollback" | null>(null);
  const client = useRef(new Map<string, string>());
  const active = useRef<AbortController | null>(null);

  async function run<T>(action: (signal: AbortSignal) => Promise<T>) {
    if (active.current) throw new Error("BUSY");
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    try { return await action(controller.signal); }
    catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "MERGE_UNAVAILABLE");
      throw failure;
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }
  async function refresh(signal: AbortSignal) {
    const state = await request<MergeStatus>("status", signal);
    if (state.userId !== userId) throw new Error("MERGE_AUTHORIZATION_CHANGED");
    setStatus(state);
    const next = await read<MergePreviewStatus>("/api/ds-merge-preview/status", signal).catch(() => null);
    setPreview(next?.userId === userId ? next.plan : null);
  }
  useEffect(() => {
    void run(refresh).catch(() => {});
    return () => { active.current?.abort(); active.current = null; };
  }, [userId]);

  const job = status?.jobs.find(row => row.id === selected) ?? status?.jobs[0];
  const submit: MergeSubmit = (op, input) => run(signal => request(op, signal, input, status?.context));
  const mutate = (operation: string, input: Record<string, unknown>) => {
    void submit<{ job: MergeView }>(operation, input).then(({ job: next }) => {
      setStatus(previous => previous && { ...previous, jobs: [next, ...previous.jobs.filter(item => item.id !== next.id)] });
      setSelected(next.id); setFinance(null);
    }).catch(() => {});
  };
  const confirmed = preview?.state === "CONFIRMED" && !preview.confirmationBlocked;
  const prepare = (renew = false) => {
    if (!preview) return;
    if (!client.current.has(preview.id)) client.current.set(preview.id, key());
    mutate(renew ? "renew" : "prepare", { planId: preview.id, snapshotVersion: preview.snapshotVersion,
      ...(renew ? { id: job?.id } : { clientKey: client.current.get(preview.id) }) });
  };

  return <div className="placeholder-panel merge-execution">
    {error && <p role="alert">{message(error)}</p>}
    {!status && !error && <p role="status">正在读取合户状态…</p>}
    {status && <>
      <div className="account-actions">
        <Button type="button" variant="outlined" disabled={busy} onClick={() => void run(refresh).catch(() => {})}>刷新合户状态</Button>
        {confirmed && !status.jobs.some(row => row.previewId === preview.id) &&
          <Button type="button" variant="outlined" disabled={busy} onClick={() => prepare()}>为已确认预览准备执行</Button>}
      </div>
      {!confirmed && !job && <p>请在账户中心完成独立所有权验证和预览确认。</p>}
      {status.jobs.length > 1 && <div className="account-field">
        <span>合户记录</span>
        <Select ariaLabel="合户记录" value={job?.id ?? ""} disabled={busy}
          options={status.jobs.map(row => ({ value: row.id, label: row.target + " · " + states[row.state] + " · " + row.id.slice(0, 8) }))}
          onChange={id => { setSelected(id); setFinance(null); setClosing(null); }} />
      </div>}
      {job && <article key={job.id}>
        <h2 aria-live="polite">{states[job.state]}</h2>
        <dl className="ds-merge-fields">
          <div><dt>合户编号</dt><dd><code>{job.id}</code></dd></div>
          <div><dt>保留账户</dt><dd><bdi>{job.target}</bdi></dd></div>
          <div><dt>来源账户</dt><dd>{job.sources.map(source => <span className="ds-merge-source" key={source}><bdi>{source}</bdi></span>)}</dd></div>
          <div><dt>配置来源</dt><dd><bdi>{job.config}</bdi></dd></div>
          <div><dt>聊天与记忆</dt><dd>{job.archive ? Object.entries(job.archive).map(([name, count]) =>
            <span className="ds-merge-source" key={name}>{labels[name]} {count} 条</span>) : "等待归档"}</dd></div>
        </dl>
        {job.reason && <p role="status">{message(job.reason)}</p>}
        {job.initiatedByYou && !closed.has(job.state) && <>
          <p>请各账户所有者用自己的登录会话输入同一合户编号，分别授权本次对账。</p>
          <Button type="button" variant="outlined" disabled={busy} onClick={() => {
            void submit<AerisMergeReceipt>("finance-status", { id: job.id }).then(setFinance).catch(() => {});
          }}>核对财务授权</Button>
          {finance && <p role="status">{finance.allConsented ? "全部财务授权有效。" : "仍有账户需要授权或续期。"}</p>}
          {job.challenge ? <form className="account-form" key={job.challenge.id} onSubmit={event => {
            event.preventDefault();
            mutate("execute", { id: job.id, version: job.version, authorizationId: job.challenge?.id,
              statementVersion: executionStatementVersion, confirmed: true });
          }}>
            <p>{executionStatement}</p>
            <p>本次授权有效至 {time(job.challenge.expiresAt)}。</p>
            <label><input type="checkbox" required /> 我确认执行本次合户。</label>
            <Button type="submit" disabled={busy}>{job.challenge.accepted ? "继续执行合户" : "确认并执行合户"}</Button>
          </form> : <Button type="button" variant="outlined" onClick={() => prepare(true)} disabled={busy || !confirmed}>
            使用已确认预览重新授权
          </Button>}
        </>}
        {job.aeris?.finance && <section>
          <h3>财务对账</h3>
          <p>原交易 {job.aeris.finance.originals} 条，确认重复 {job.aeris.finance.duplicates} 条，独立有效记录 {job.aeris.finance.distinct} 条。</p>
          {!!job.aeris.conflicts.length && <ul>{job.aeris.conflicts.map(item =>
            <li key={item.id}>{conflictLabels[item.kind] ?? item.kind} · {item.state === "REVIEWED" ? "审核完成，分别保留" : "待人工审核"}</li>)}</ul>}
        </section>}
        {job.state === "COMMITTED" && job.aeris?.membership && <section>
          <h3>Aeris 会员保留结果</h3>
          <p>已保留 {job.aeris.membership.originalGrants} 项来源权益记录，其中 {job.aeris.membership.archived} 项仅归档。</p>
          {!!job.aeris.membership.coverage.length && <ul>{job.aeris.membership.coverage.map(item =>
            <li key={item.code}>{item.code} · {item.expiresAt ? new Date(item.expiresAt).toLocaleString("zh-CN") : "永久"}</li>)}</ul>}
        </section>}
        {job.retainedByYou && job.state === "COMMITTED" && <History id={job.id} submit={submit} busy={busy} />}
        <details className="ds-merge-account">
          <summary>执行审计</summary>
          <ol>{job.audit.map((entry, index) =>
            <li key={index}>{time(entry.occurredAt)} · {states[entry.state]}{entry.reason ? " · " + message(entry.reason) : ""}</li>)}</ol>
          {job.aeris?.digest && <p>Aeris 对账摘要 <code>{job.aeris.digest}</code></p>}
        </details>
        {job.initiatedByYou && !["COMPENSATED", "CANCELLED"].includes(job.state) &&
          <Button type="button" variant="outlined" disabled={busy} onClick={() =>
            setClosing(job.state === "PREPARED" || job.compensationIsCancellation ? "cancel" : "rollback")}>
            {job.state === "PREPARED" ? "取消执行" : job.state === "COMPENSATING" ? "继续撤销" : "撤销本次合户"}
          </Button>}
        {closing && <form className="account-form" onSubmit={event => {
          event.preventDefault(); setClosing(null); mutate(closing, { id: job.id, confirmed: true });
        }}>
          <label><input type="checkbox" required /> 我确认{closing === "cancel" ? "取消此次执行" : "停止共享本次合户归档并执行补偿"}。</label>
          <Button type="submit" disabled={busy}>确认{closing === "cancel" ? "取消" : "撤销"}</Button>
        </form>}
      </article>}
      <DsMergeFinance submit={submit} busy={busy} />
    </>}
  </div>;
}
