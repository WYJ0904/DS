import { useEffect, useRef, useState, type FormEvent } from "react";
import type { BusinessWalletAudit } from "../server/contracts/ds-business";
import { Button } from "./deepseek-ui/Button";
import { Select } from "./deepseek-ui/Select";
import { formatFinanceYuan as yuan } from "./finance-amount";
import { useOperationConfirmation } from "./OperationQuoteDialog";

type Send = <T>(path: string, options: { context: string; signal?: AbortSignal; body?: Record<string, unknown> }) => Promise<T>;
const kinds = { funding: "充值", usage: "消费", adjustment: "调整", refund: "退款", reversal: "冲正" };
const time = new Intl.DateTimeFormat("zh-HK", { timeZone: "Asia/Hong_Kong", dateStyle: "short", timeStyle: "medium" });
const directions = [{ value: "credit", label: "增加赠额" }, { value: "debit", label: "收回未用赠额" }] as const;

function walletError(failure: unknown) {
  switch (failure instanceof Error ? failure.message : "") {
    case "RECENT_AUTHENTICATION_REQUIRED": return "请重新登录 DS 后，在五分钟内完成此操作。";
    case "WALLET_GIFT_INSUFFICIENT": return "未使用且未预留的赠额不足。";
    case "WALLET_BALANCE_INSUFFICIENT": return "原资金来源的可用余额不足。";
    case "ACCOUNT_CONTEXT_CHANGED": return "登录会话已切换，请重新打开管理后台。";
    case "ADMIN_REQUIRED":
    case "WALLET_AUDIT_FORBIDDEN":
    case "WALLET_TEST_CREDIT_DENIED":
    case "WALLET_RECONCILIATION_DENIED":
    case "WALLET_ADJUSTMENT_DENIED": return "当前角色或账户状态未授权此操作。";
    case "WALLET_RECONCILIATION_CONFLICT": return "调用或预留状态已变化，请刷新后核对。";
    case "WALLET_ADJUSTMENT_CONFLICT": return "分录状态已改变，请刷新后核对。";
    case "WALLET_TEST_CREDIT_CONFLICT": return "测试额度已审核或账户状态已改变，请刷新钱包核对。";
    default: return "暂时无法完成，请重试。";
  }
}

function GiftForm({ path, context, send, onPosted }: { path: string; context: string; send: Send; onPosted: () => void }) {
  const { confirm, dialog } = useOperationConfirmation();
  const [direction, setDirection] = useState<"credit" | "debit">("credit");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const attempt = useRef<{ fingerprint: string; operationId: string }>();
  const inFlight = useRef<AbortController>();
  useEffect(() => () => inFlight.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const input = String(values.get("amount") ?? "").trim();
    const reason = String(values.get("reason") ?? "").trim();
    if (!/^(0|[1-9]\d{0,8})(?:\.\d{1,2})?$/u.test(input) || !reason || /\p{Cc}/u.test(reason)) {
      setError("请输入人民币金额及调整原因。");
      return;
    }
    const [whole, fraction = ""] = input.split(".");
    const amount = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
    if (amount <= 0n) { setError("请输入大于零的金额。"); return; }
    const action = direction === "credit" ? "增加赠额" : "收回未用赠额";
    if (!await confirm({ kind: "action", title: `确认${action} ${yuan(String(amount))}？`, label: action,
      danger: direction === "debit" }, new AbortController().signal)) return;
    const fingerprint = JSON.stringify([direction, amount.toString(), reason]);
    if (attempt.current?.fingerprint !== fingerprint) attempt.current = { fingerprint, operationId: crypto.randomUUID() };
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await send(path + "/gifts", { context, signal: controller.signal, body: {
        operationId: attempt.current.operationId, direction, amountMicros: amount.toString(), reason,
      } });
      if (controller.signal.aborted) return;
      attempt.current = undefined;
      form.reset();
      onPosted();
      setNotice("赠额调整已入账。");
    } catch (failure) {
      if (!controller.signal.aborted) setError(walletError(failure));
    } finally {
      inFlight.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <form className="account-form" onSubmit={submit}>
    {dialog}
    <Select value={direction} options={[...directions]} ariaLabel="赠额调整方式" onChange={setDirection} disabled={busy} />
    <label className="account-field">金额（人民币）
      <input name="amount" inputMode="decimal" required maxLength={12} disabled={busy} />
    </label>
    <label className="account-field">调整原因
      <input name="reason" required maxLength={500} disabled={busy} />
    </label>
    <div className="account-actions"><Button type="submit" disabled={busy}>{busy ? "正在提交…" : "提交赠额调整"}</Button></div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
  </form>;
}

function UsageCorrectionForm({ path, context, send, row, onPosted }: {
  path: string; context: string; send: Send; row: BusinessWalletAudit["records"][number]; onPosted: () => void;
}) {
  const { confirm, dialog } = useOperationConfirmation();
  const [kind, setKind] = useState<"refund" | "reversal">(row.kind === "refund" ? "reversal" : "refund");
  const [reason, setReason] = useState<"incorrect_debit" | "duplicate_debit">("incorrect_debit");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string }>();
  const attempt = useRef<{ payload: string; operationId: string }>();
  const inFlight = useRef<AbortController>();
  useEffect(() => () => inFlight.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const caseReference = String(fields.get("caseReference") ?? "").trim();
    const amount = String(fields.get("amount") ?? "").trim();
    if (!/^[A-Za-z0-9._:/-]{1,128}$/u.test(caseReference)
      || (kind === "refund" && !/^(0|[1-9]\d{0,8})(?:\.\d{1,6})?$/u.test(amount))) {
      setFeedback({ error: true, message: "请检查审核单号及人民币金额。" });
      return;
    }
    const [whole, fraction = ""] = amount.split(".");
    const micros = kind === "refund" ? BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0")) : 0n;
    if (kind === "refund" && micros <= 0n) {
      setFeedback({ error: true, message: "请输入大于零的退款金额。" });
      return;
    }
    const confirmation = kind === "refund" ? `确认原路退回钱包 ${yuan(String(micros))}？` : "确认冲正此分录的全部金额？";
    if (!await confirm({ kind: "action", title: confirmation, label: kind === "refund" ? "退款" : "冲正",
      danger: true }, new AbortController().signal)) return;
    const body = { kind, caseReference, sourcePostingId: row.id,
      reason: kind === "refund" ? reason : "correction_error",
      ...(kind === "refund" ? { amountMicros: micros.toString() } : {}) };
    const payload = JSON.stringify(body);
    if (attempt.current?.payload !== payload) attempt.current = { payload, operationId: crypto.randomUUID() };
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    setFeedback(undefined);
    try {
      await send(path + "/usage-corrections", { context, signal: controller.signal, body: { ...body, operationId: attempt.current.operationId } });
      if (controller.signal.aborted) return;
      attempt.current = undefined;
      form.reset();
      setFeedback({ error: false, message: "更正已入账。" });
      onPosted();
    } catch (failure) {
      if (!controller.signal.aborted) setFeedback({ error: true, message: walletError(failure) });
    } finally {
      inFlight.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <form className="account-form" onSubmit={submit}>
    {dialog}
    {row.kind === "usage" && <Select value={kind} options={[{ value: "refund", label: "退回钱包" }, { value: "reversal", label: "全额冲正" }]}
      onChange={setKind} ariaLabel="更正方式" disabled={busy} />}
    <label className="account-field">审核单号<input name="caseReference" required maxLength={128} disabled={busy} /></label>
    {kind === "refund" && <>
      <Select value={reason} options={[{ value: "incorrect_debit", label: "错误扣费" }, { value: "duplicate_debit", label: "重复扣费" }]}
        onChange={setReason} ariaLabel="退回钱包原因" disabled={busy} />
      <label className="account-field">金额（人民币）<input name="amount" inputMode="decimal" required maxLength={16} disabled={busy} /></label>
    </>}
    <div className="account-actions"><Button type="submit" disabled={busy}>{busy ? "正在提交…" : "提交更正"}</Button></div>
    {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.message}</p>}
  </form>;
}

type FailedCall = NonNullable<BusinessWalletAudit["failedCalls"]>[number];
type Reconciliation = "customer_waiver" | "supplier_no_charge";

function FailedCallForm({ path, context, send, row, onReleased }: {
  path: string; context: string; send: Send; row: FailedCall; onReleased: () => void;
}) {
  const { confirm, dialog } = useOperationConfirmation();
  const [resolution, setResolution] = useState<Reconciliation>(row.canWaive ? "customer_waiver" : "supplier_no_charge");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const previous = useRef<{ fingerprint: string; operationId: string }>();
  const request = useRef<AbortController>();
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const fields = new FormData(event.currentTarget);
    const caseReference = String(fields.get("caseReference") ?? "").trim();
    const supplierEvidenceSha256 = String(fields.get("supplierEvidenceSha256") ?? "").trim().toLowerCase();
    if (!/^[A-Za-z0-9._:/-]{1,128}$/u.test(caseReference) || (resolution === "supplier_no_charge"
      && !/^[0-9a-f]{64}$/u.test(supplierEvidenceSha256))) {
      setFeedback("请核对审核单号及供应商凭证的 SHA-256。");
      return;
    }
    const waiver = resolution === "customer_waiver";
    const action = waiver ? "豁免用户扣费" : "按供应商无费用凭证释放";
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFeedback("");
    try {
      if (!await confirm({ kind: "action", title: action + "并解除 " + yuan(row.amountMicros) + " 预留？",
        label: "确认释放预留", danger: true }, controller.signal)) return;
      const body = { holdId: row.holdId, callId: row.callId, resolution, caseReference,
        ...(waiver ? {} : { supplierEvidenceSha256 }) };
      const fingerprint = JSON.stringify(body);
      if (previous.current?.fingerprint !== fingerprint) previous.current = { fingerprint, operationId: crypto.randomUUID() };
      await send(path + "/failed-call-reconciliations", { context, signal: controller.signal,
        body: { ...body, operationId: previous.current.operationId } });
      if (!controller.signal.aborted) onReleased();
    } catch (error) {
      if (!controller.signal.aborted) setFeedback(walletError(error));
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <form className="account-form" onSubmit={submit}>
    {dialog}
    {row.canWaive && <Select value={resolution} options={[
      { value: "customer_waiver", label: "豁免用户扣费" }, { value: "supplier_no_charge", label: "供应商确认无费用" },
    ]} onChange={setResolution} ariaLabel="预留处理方式" disabled={busy} />}
    <label className="account-field">审核单号<input name="caseReference" required maxLength={128} disabled={busy} /></label>
    {resolution === "supplier_no_charge"
      ? <label className="account-field">已核验供应商无费用凭证 SHA-256
        <input name="supplierEvidenceSha256" required minLength={64} maxLength={64} disabled={busy} />
      </label>
      : <p>本次解除用户预留，供应商费用继续待核对。</p>}
    <div className="account-actions"><Button type="submit" disabled={busy}>{busy ? "正在处理…" : "释放预留"}</Button></div>
    {feedback && <p role="alert">{feedback}</p>}
  </form>;
}

export function AdminWallet({ id, context, send }: { id: string; context: string; send: Send }) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [releaseNotice, setReleaseNotice] = useState("");
  const [result, setResult] = useState<{ page: number; data?: BusinessWalletAudit; error?: string }>();
  const [testCreditState, setTestCreditState] = useState<{ pending: boolean; message?: string; error?: true }>({ pending: false });
  const testCreditOperation = useRef<string>();
  const testCreditRequest = useRef<AbortController>();
  useEffect(() => () => testCreditRequest.current?.abort(), [id]);
  const path = "users/" + id + "/wallet";
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void send<BusinessWalletAudit>(path + "?page=" + page, { context, signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ page, data });
    }, failure => {
      if (!controller.signal.aborted) setResult({ page, error: walletError(failure) });
    });
    return () => controller.abort();
  }, [open, path, context, send, page, revision]);
  const current = open && result?.page === page ? result : undefined;
  const audit = current?.data;
  const refresh = () => setRevision(value => value + 1);
  const summary = audit?.summary;

  async function approveTestCredit() {
    if (testCreditRequest.current || !audit?.canGrantTestCredit) return;
    const controller = new AbortController();
    testCreditRequest.current = controller;
    testCreditOperation.current ??= crypto.randomUUID();
    setTestCreditState({ pending: true });
    try {
      await send(path + "/test-credit", { context, signal: controller.signal, body: { operationId: testCreditOperation.current } });
      if (controller.signal.aborted) return;
      setTestCreditState({ pending: false, message: "测试额度已入账。" });
      setPage(1);
      refresh();
    } catch (error) {
      if (!controller.signal.aborted) setTestCreditState({ pending: false, error: true, message: walletError(error) });
    } finally {
      testCreditRequest.current = undefined;
    }
  }

  return <section aria-labelledby="ds-admin-wallet-title" className="ds-business-section">
    <div className="account-actions">
      <Button variant="outlined" aria-expanded={open} onClick={() => {
        setResult(undefined);
        setOpen(!open);
      }}>{open ? "收起钱包" : "查看钱包"}</Button>
    </div>
    {open && <>
      <h3 id="ds-admin-wallet-title">钱包</h3>
      {!current && <p role="status">正在读取钱包…</p>}
      {current?.error && <div className="account-actions"><p role="alert">{current.error}</p>
        <Button variant="outlined" onClick={() => { setResult(undefined); refresh(); }}>重试</Button></div>}
      {audit && <>
        {audit.entitlement === "unlimited" && <p>管理员无限额度</p>}
        {summary && <dl className="ds-merge-fields">
          <div><dt>实付余额</dt><dd>{yuan(summary.paidMicros)} · 可用 {yuan(summary.paidAvailableMicros)}</dd></div>
          <div><dt>赠额余额</dt><dd>{yuan(summary.giftMicros)} · 可用 {yuan(summary.giftAvailableMicros)}</dd></div>
          <div><dt>预留金额</dt><dd>{yuan(summary.reservedMicros)}</dd></div>
          {summary.frozenMicros !== "0" && <div><dt>待核对</dt><dd>{yuan(summary.frozenMicros)}</dd></div>}
        </dl>}
        {audit.canAdjust && <GiftForm path={path} context={context} send={send} onPosted={() => { setPage(1); refresh(); }} />}
        {audit.canGrantTestCredit && <details>
          <summary>审核最高档测试额度</summary>
          <p>为此受控账号入账 ¥888 测试实付额度及 ¥112 测试赠额。仅用于 DS 付费验收。</p>
          <Button type="button" disabled={testCreditState.pending} onClick={() => void approveTestCredit()}>
            {testCreditState.pending ? "正在审核…" : "通过测试额度审核"}
          </Button>
        </details>}
        {testCreditState.message && <p role={testCreditState.error ? "alert" : "status"}>{testCreditState.message}</p>}
        {audit.failedCalls && audit.failedCalls.length > 0 && <>
          <h4>失败调用待核对的预留</h4>
          <ul className="ds-admin-list">{audit.failedCalls.map(row => <li key={row.holdId}>
            <details>
              <summary>{row.model ?? row.provider} · {yuan(row.amountMicros)} · {time.format(row.failedAt)}</summary>
              <p>调用编号 <bdi>{row.callId}</bdi></p>
              <FailedCallForm path={path} context={context} send={send} row={row} onReleased={() => {
                setReleaseNotice("预留已释放。");
                refresh();
              }} />
            </details>
          </li>)}</ul>
        </>}
        {releaseNotice && <p role="status">{releaseNotice}</p>}
        {audit.records.length ? <ul className="ds-admin-list">{audit.records.map(row => <li key={row.id}>
          <div>
            <strong>{kinds[row.kind]} · {row.creditAccount === "prepaid_liability" ? "+" : "-"}{yuan(row.amountMicros)}</strong>
            <p>{time.format(row.createdAt)} · 香港时间</p>
            <details>
              <summary>查看分录</summary>
              <dl className="ds-merge-fields">
                <div><dt>分录</dt><dd><bdi>{row.id}</bdi></dd></div>
                {row.paidMicros !== undefined && <div><dt>实付</dt><dd>{yuan(row.paidMicros)}</dd></div>}
                {row.giftMicros !== undefined && <div><dt>赠额</dt><dd>{yuan(row.giftMicros)}</dd></div>}
                {row.orderId && <div><dt>订单</dt><dd><bdi>{row.orderId}</bdi></dd></div>}
                {row.originalPostingId && <div><dt>原分录</dt><dd><bdi>{row.originalPostingId}</bdi></dd></div>}
              </dl>
              {audit.canCorrect && !row.id.startsWith("aeris:") && row.amountMicros !== "0" && (row.kind === "usage" || row.kind === "refund") && <UsageCorrectionForm
                path={path} context={context} send={send} row={row} onPosted={refresh} />}
            </details>
          </div>
        </li>)}</ul> : <p>暂无钱包分录。</p>}
        {(page > 1 || audit.hasMore) && <nav className="account-actions" aria-label="钱包分录分页">
          <Button variant="outlined" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</Button>
          <span>第 {page} 页</span>
          <Button variant="outlined" disabled={!audit.hasMore} onClick={() => setPage(page + 1)}>下一页</Button>
        </nav>}
      </>}
    </>}
  </section>;
}
