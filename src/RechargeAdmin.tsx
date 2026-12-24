import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { CollectionProvider } from "../server/contracts/billing";
import type { AdminRechargeOrder, AdminRechargePage, RechargeChannel, RechargeMode, TestReceivingRecord } from "../server/contracts/ds-recharge";
import { Button } from "./deepseek-ui/Button";
import { Modal } from "./deepseek-ui/Modal";
import { Select } from "./deepseek-ui/Select";
import { RechargeImage } from "./recharge-image";
import "./recharge-admin.css";

type Send = <T>(path: string, options: {
  context: string; body?: Record<string, unknown>; signal?: AbortSignal;
}) => Promise<T>;
type Access = { context: string; send: Send };
type Status = AdminRechargeOrder["status"];
type ReviewAction = "confirm" | "confirm_personal_statement" | "reject" | "resolve_dispute";
const emptyFilters = { accountId: "", orderId: "", amount: "", from: "", to: "" };

const providerLabels: Record<CollectionProvider, string> = { wechat_pay: "微信支付", alipay: "支付宝" };
const statusLabels: Record<Status, string> = {
  pending_review: "待审核", pending_payment: "待支付", confirmed: "已到账", rejected: "已驳回",
  cancelled: "已取消", expired: "已超时", disputed: "争议处理中",
};
const disputeLabels = { wrong_payment: "错付", duplicate_payment: "重复付款", late_payment: "超时付款", other: "其他" };
const statusOptions = [{ value: "all", label: "全部状态" }, ...Object.entries(statusLabels).map(([value, label]) => ({ value, label }))];
const providerOptions = [
  { value: "", label: "全部渠道" }, { value: "wechat_pay", label: providerLabels.wechat_pay }, { value: "alipay", label: providerLabels.alipay },
];
const qrOptions = [{ value: "a", label: "测试码 A" }, { value: "b", label: "测试码 B" }] as const;
const resolutionOptions = [{ value: "resolved", label: "处理完毕" }, { value: "refund_required", label: "转退款复核" }] as const;
const date = new Intl.DateTimeFormat("zh-HK", { timeZone: "Asia/Hong_Kong", dateStyle: "medium", timeStyle: "short", hour12: false });
const yuan = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY", currencyDisplay: "narrowSymbol" });
const amount = (minorUnits: number) => yuan.format(minorUnits / 100);

function parseMinorUnits(value: string) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/u.exec(value.trim());
  if (!match) return null;
  const fen = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(fen) && fen > 0 ? fen : null;
}

function describe(failure: unknown) {
  switch (failure instanceof Error ? failure.message : "") {
    case "ACCOUNT_CONTEXT_CHANGED": return "登录账户已切换，请重新打开管理后台。";
    case "ADMIN_REQUIRED":
    case "BILLING_RECONCILE_REQUIRED":
    case "RECENT_AUTHENTICATION_REQUIRED": return "请重新登录后，在五分钟内完成本操作。";
    case "RECHARGE_UNAVAILABLE": return "当前无法使用充值审核。";
    case "INVALID_REQUEST": return "请检查填写的内容。";
    case "RECHARGE_ORDER_NOT_FOUND": return "找不到该订单。";
    case "RECHARGE_ORDER_REVIEW_HELD": return "此订单暂不可核销或更改，请保留收款记录供核查。";
    case "RECHARGE_CHANNEL_UNAVAILABLE": return "此渠道当前不可用。";
    case "RECHARGE_CONFLICT": return "订单或渠道状态已变化，请返回列表重新查询。";
    case "RECHARGE_RECEIPT_UNVERIFIED": return "到账记录核验未通过，请重新查询。";
    default: return "操作暂时无法完成，请重试。";
  }
}

function ReviewDialog({ action, order, receipt, context, send, close, updated, mode }: Access & {
  mode: RechargeMode; action: ReviewAction; order: AdminRechargeOrder; receipt: TestReceivingRecord | null | undefined;
  close: () => void; updated: (order: AdminRechargeOrder) => void;
}) {
  const formId = useId();
  const [reason, setReason] = useState("");
  const [outcome, setOutcome] = useState<"resolved" | "refund_required">("resolved");
  const [statement, setStatement] = useState({ reference: "", amount: "", receivedAt: "", memo: "", checked: false });
  const statementInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const personal = action === "confirm_personal_statement";
  const needsMemo = order.provider === "wechat_pay" && !order.payment;
  const title = { confirm: mode === "collection" ? "确认到账" : "确认测试到账", confirm_personal_statement: "核对个人账单",
    reject: "驳回充值申请", resolve_dispute: "处理争议" }[action];
  const submitLabel = { confirm: "确认", confirm_personal_statement: "确认入账", reject: "确认驳回",
    resolve_dispute: "保存处理结果" }[action];
  const ready = personal
    ? statement.checked && !!statement.reference.trim() && !!statement.amount.trim() && !!statement.receivedAt
      && (!needsMemo || !!statement.memo.trim())
    : action === "confirm" ? !!receipt : !!reason.trim();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !ready) return;
    setError("");
    const orderId = order.id;
    let body: Record<string, unknown>;
    if (personal) {
      const transactionReference = statement.reference.trim();
      const statementAmountFen = parseMinorUnits(statement.amount);
      const statementReceivedAt = Date.parse(statement.receivedAt + "+08:00");
      const statementPaymentMemo = order.provider === "wechat_pay" ? statement.memo.trim() || null : null;
      if (statementAmountFen !== order.amount.minorUnits) {
        setError("到账金额须与订单应付金额一致。");
        return;
      }
      if (!Number.isSafeInteger(statementReceivedAt) || statementReceivedAt > Date.now()) {
        setError("请填写有效的实际到账时间。");
        return;
      }
      if (order.payment && transactionReference !== order.payment.transactionReference) {
        setError("到账流水号与用户提交的流水号不一致。");
        return;
      }
      if (needsMemo && (!order.reportedMatchingCode || statementPaymentMemo !== order.matchingCode)) {
        setError("到账备注与订单的微信匹配码不一致。");
        return;
      }
      body = { action: "confirm", orderId, transactionReference, confirmPersonalStatement: true,
        statementAmountFen, statementReceivedAt, statementPaymentMemo };
    } else {
      body = action === "confirm" ? { action, orderId, transactionReference: receipt?.transactionReference }
        : action === "reject" ? { action, orderId, reason: reason.trim() } : { action, orderId, outcome, note: reason.trim() };
    }
    setBusy(true);
    try {
      const result = await send<{ order: AdminRechargeOrder }>("recharge", { context, body });
      updated(result.order);
      close();
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Modal title={title} className="ds-recharge-admin-dialog" initialFocus={personal ? statementInput : undefined}
    closable={!busy} onClose={() => { if (!busy) close(); }} footer={<>
    <Button type="button" variant="outlined" disabled={busy} onClick={close}>取消</Button>
    <Button type="submit" form={formId} variant={action === "reject" ? "danger" : "primary"} disabled={busy || !ready}>
      {busy ? "处理中…" : submitLabel}
    </Button>
  </>}>
    <form id={formId} className="account-form" onSubmit={event => void submit(event)}>
      {action === "confirm" && receipt ? <p>{providerLabels[receipt.provider]} · {amount(receipt.minorUnits)}</p> : null}
      {personal && <>
        <label className="account-field">到账流水号
          <input ref={statementInput} required maxLength={128} value={statement.reference} disabled={busy}
            onChange={event => setStatement({ ...statement, reference: event.target.value })} />
        </label>
        <label className="account-field">实收金额（元）
          <input required inputMode="decimal" maxLength={16} value={statement.amount} disabled={busy}
            onChange={event => setStatement({ ...statement, amount: event.target.value })} />
        </label>
        <label className="account-field">到账时间（香港时间）
          <input required type="datetime-local" step={1} value={statement.receivedAt} disabled={busy}
            onChange={event => setStatement({ ...statement, receivedAt: event.target.value })} />
        </label>
        {needsMemo && <label className="account-field">微信账单备注中的匹配码
          <input required inputMode="numeric" maxLength={6} value={statement.memo} disabled={busy}
            onChange={event => setStatement({ ...statement, memo: event.target.value })} />
        </label>}
        <label className="ds-recharge-checkbox">
          <input type="checkbox" required checked={statement.checked} disabled={busy}
            onChange={event => setStatement({ ...statement, checked: event.target.checked })} />
          我已在本人{providerLabels[order.provider]}账单中核对并确认到账
        </label>
      </>}
      {action === "resolve_dispute" && <>
        <span>处理结果</span>
        <Select ariaLabel="处理结果" options={resolutionOptions} value={outcome} onChange={setOutcome} disabled={busy} />
        {outcome === "refund_required" && <p>仅记录退款复核申请。</p>}
      </>}
      {(action === "reject" || action === "resolve_dispute") && <label className="account-field">
        {action === "reject" ? "驳回原因" : "处理说明"}
        <textarea rows={3} required maxLength={500} value={reason} disabled={busy} onChange={event => setReason(event.target.value)} />
      </label>}
      {error && <p role="alert">{error}</p>}
    </form>
  </Modal>;
}

function OrderDetails({ order: initial, context, send, back, mode, personalStatementEnabled }: Access & {
  order: AdminRechargeOrder; back: () => void; mode: RechargeMode; personalStatementEnabled: boolean;
}) {
  const [order, setOrder] = useState(initial);
  const [showEvidence, setShowEvidence] = useState(false);
  const [transactionReference, setReference] = useState(initial.payment?.transactionReference ?? "");
  const [receipt, setReceipt] = useState<TestReceivingRecord | null>();
  const [action, setAction] = useState<ReviewAction>();
  const [lookupBusy, setLookupBusy] = useState(false);
  const [requestBusy, setRequestBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  const focusAfterDecision = useRef(false);
  const reviewPending = !order.review && !order.resolution && (order.status === "pending_review" || order.status === "disputed");
  const matches = !!receipt && receipt.matchedOrderId === order.id && receipt.provider === order.provider
    && receipt.minorUnits === order.amount.minorUnits;
  useEffect(() => { title.current?.focus(); }, []);
  useEffect(() => {
    if (action || !focusAfterDecision.current) return;
    focusAfterDecision.current = false;
    title.current?.focus();
  }, [action]);

  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lookupBusy || !transactionReference.trim()) return;
    setReceipt(undefined);
    setError("");
    setLookupBusy(true);
    try {
      const reference = transactionReference.trim();
      const result = mode === "legacy"
        ? await send<{ receipt: TestReceivingRecord | null }>("recharge?" + new URLSearchParams({
          receiptRef: reference, provider: order.provider,
        }), { context })
        : await send<{ receipt: TestReceivingRecord | null }>("recharge", {
          context, body: { action: "lookup_receipt", provider: order.provider, transactionReference: reference },
        });
      setReceipt(result.receipt);
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setLookupBusy(false);
    }
  }

  async function requestEvidence() {
    if (requestBusy) return;
    setRequestBusy(true);
    setError("");
    try {
      const result = await send<{ order: AdminRechargeOrder }>("recharge", {
        context, body: { action: "request_evidence", orderId: order.id },
      });
      setOrder(result.order);
      setNotice("已请用户补交付款信息。");
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setRequestBusy(false);
    }
  }

  return <section className="placeholder-panel ds-admin-panel ds-recharge-admin" aria-labelledby="recharge-order-heading">
    <div className="account-actions"><Button type="button" variant="outlined" onClick={back}>返回订单列表</Button></div>
    <h2 id="recharge-order-heading" ref={title} tabIndex={-1}>{mode === "collection" ? "订单详情" : "测试订单详情"}</h2>
    <dl className="ds-merge-fields">
      <div><dt>订单号</dt><dd><bdi>{order.id}</bdi></dd></div>
      <div><dt>账户 ID</dt><dd><bdi>{order.accountId}</bdi></dd></div>
      <div><dt>应付金额</dt><dd>{amount(order.amount.minorUnits)}</dd></div>
      <div><dt>渠道</dt><dd>{providerLabels[order.provider]}</dd></div>
      <div><dt>状态</dt><dd>{statusLabels[order.status]}</dd></div>
      <div><dt>创建时间</dt><dd>{date.format(order.createdAt)}</dd></div>
      {order.expiresAt !== null && <div><dt>到期时间</dt><dd>{date.format(order.expiresAt)}</dd></div>}
      {order.matchingCode && <div><dt>微信匹配码</dt><dd>{order.matchingCode}</dd></div>}
      {order.giftMinorUnits > 0 && <div><dt>赠额</dt><dd>{amount(order.giftMinorUnits)}</dd></div>}
      {order.payment && <>
        <div><dt>用户提交的流水号</dt><dd><bdi>{order.payment.transactionReference}</bdi></dd></div>
        <div><dt>用户填写的付款时间</dt><dd>{date.format(order.payment.paidAt)}</dd></div>
      </>}
      {order.dispute && <div><dt>{disputeLabels[order.dispute.reason]}</dt><dd>{order.dispute.note}</dd></div>}
    </dl>
    {order.hasPaymentEvidence && <div className="recharge-evidence">
      <Button variant="outlined" aria-expanded={showEvidence} onClick={() => setShowEvidence(value => !value)}>
        {showEvidence ? "收起付款截图" : "查看付款截图"}
      </Button>
      {showEvidence && <RechargeImage orderId={order.id} context={context} image="payment_evidence" staff alt="付款截图" width={240} />}
    </div>}
    {notice && <p role="status">{notice}</p>}
    {reviewPending && <>
      <form className="account-form ds-admin-search" onSubmit={event => void lookup(event)}>
        <label className="account-field">收款流水号
          <input required value={transactionReference} maxLength={128} disabled={lookupBusy}
            onChange={event => { setReference(event.target.value); setReceipt(undefined); setError(""); }} />
        </label>
        <Button type="submit" disabled={lookupBusy || !transactionReference.trim()}>{lookupBusy ? "查询中…" : "查询到账记录"}</Button>
      </form>
      {error && <p role="alert">{error}</p>}
      {receipt === null && <p role="status">收款记录中没有这笔流水。</p>}
      {receipt && <dl className="ds-merge-fields" aria-label="到账记录">
        <div><dt>到账金额</dt><dd>{amount(receipt.minorUnits)}</dd></div>
        <div><dt>到账时间</dt><dd>{date.format(receipt.receivedAt)}</dd></div>
        <div><dt>匹配订单</dt><dd><bdi>{receipt.matchedOrderId}</bdi></dd></div>
      </dl>}
      {receipt && !matches && <p role="status">收款记录与本订单不匹配。</p>}
      {!order.reviewAvailable && <p role="status">此订单暂不可核销或更改，可查询到账记录。</p>}
      {order.reviewAvailable && <div className="account-actions">
        {matches && <Button type="button" onClick={() => setAction("confirm")}>确认到账</Button>}
        {!matches && personalStatementEnabled && (order.payment || (order.provider === "wechat_pay" && order.reportedMatchingCode))
          && <Button type="button" onClick={() => setAction("confirm_personal_statement")}>按个人账单核销</Button>}
        {!matches && order.reportedMatchingCode && !order.hasPaymentEvidence && !order.requiresPaymentEvidence
          && <Button type="button" variant="outlined" disabled={requestBusy} onClick={() => void requestEvidence()}>
            {requestBusy ? "正在提交…" : "请用户补交付款信息"}
          </Button>}
        <Button type="button" variant="dangerOutlined" onClick={() => setAction("reject")}>驳回</Button>
      </div>}
    </>}
    {order.reviewAvailable && order.dispute && !order.resolution && <div className="account-actions">
      <Button type="button" variant="outlined" onClick={() => setAction("resolve_dispute")}>处理争议</Button>
    </div>}
    {(order.paymentSubmittedAt || order.cancelledAt || order.disputedAt || order.review || order.resolution) && <>
      <h3>审核记录</h3>
      <dl className="ds-merge-fields">
        {order.paymentSubmittedAt ? <div><dt>提交付款资料</dt><dd>{date.format(order.paymentSubmittedAt)}</dd></div> : null}
        {order.cancelledAt ? <div><dt>取消订单</dt><dd>{date.format(order.cancelledAt)}</dd></div> : null}
        {order.disputedAt ? <div><dt>提交争议</dt><dd>{date.format(order.disputedAt)}</dd></div> : null}
        {order.review && <>
          {order.status === "disputed" && <div><dt>到账审核</dt><dd>{order.rejectionReason ? "已驳回" : "已到账"}</dd></div>}
          <div><dt>审核人</dt><dd><bdi>{order.review.reviewerId}</bdi></dd></div>
          <div><dt>审核时间</dt><dd>{date.format(order.review.reviewedAt)}</dd></div>
          {order.review.receivedAt !== null && <div><dt>到账时间</dt><dd>{date.format(order.review.receivedAt)}</dd></div>}
          {order.rejectionReason && <div><dt>驳回原因</dt><dd>{order.rejectionReason}</dd></div>}
        </>}
        {order.resolution && <>
          <div><dt>{order.resolution.outcome === "resolved" ? "处理完毕" : "转退款复核"}</dt><dd>{order.resolution.note}</dd></div>
          {order.resolutionReviewerId && <div><dt>处理人</dt><dd><bdi>{order.resolutionReviewerId}</bdi></dd></div>}
          {order.resolvedAt && <div><dt>处理时间</dt><dd>{date.format(order.resolvedAt)}</dd></div>}
        </>}
      </dl>
      {order.review?.verificationDigest && <details><summary>审核凭证</summary><p><bdi>{order.review.verificationDigest}</bdi></p></details>}
    </>}
    {action && <ReviewDialog mode={mode} action={action} order={order} receipt={receipt} context={context} send={send}
      close={() => setAction(undefined)} updated={next => {
        focusAfterDecision.current = true;
        setOrder(next);
        setNotice(action === "resolve_dispute" ? "争议处理结果已保存。" : action === "reject" ? "已驳回充值申请。"
          : mode === "collection" ? "已确认到账。" : "测试到账已确认。");
      }} />}
  </section>;
}

function ChannelEditor({ channel, context, send }: Access & { channel: RechargeChannel }) {
  const [draft, setDraft] = useState(channel);
  const [presets, setPresets] = useState(channel.presets.map(value => value / 100).join(", "));
  const [customMin, setCustomMin] = useState(channel.customMin === null ? "" : String(channel.customMin / 100));
  const [customMax, setCustomMax] = useState(channel.customMax === null ? "" : String(channel.customMax / 100));
  const [validity, setValidity] = useState(String(channel.validityMinutes));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const title = useId();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setNotice("");
    const presetValues = presets.trim() ? presets.trim().split(/\s*[,，]\s*/u).map(parseMinorUnits) : [];
    const min = customMin.trim() ? parseMinorUnits(customMin) : null;
    const max = customMax.trim() ? parseMinorUnits(customMax) : null;
    if (presetValues.some(value => value === null) || (!!customMin.trim() !== !!customMax.trim())
      || (customMin.trim() && (min === null || max === null || min > max))) {
      setError("请填写有效的人民币金额，自定义范围需同时填写最低与最高金额。");
      return;
    }
    if (draft.enabled && !presetValues.length && min === null) {
      setError("启用渠道前，请设置充值档位或自定义金额范围。");
      return;
    }
    if (presetValues.length > 12 || new Set(presetValues).size !== presetValues.length) {
      setError("充值档位最多 12 个，金额不能重复。");
      return;
    }
    const instructions = draft.instructions.trim();
    if (draft.enabled && !instructions) {
      setError("启用渠道前，请填写支付须知。");
      return;
    }
    const next: RechargeChannel = {
      ...draft,
      instructions,
      presets: presetValues.filter((value): value is number => value !== null),
      customMin: min, customMax: max, validityMinutes: Number(validity),
    };
    setBusy(true);
    setError("");
    try {
      const result = await send<{ channel: RechargeChannel }>("recharge", { context, body: { action: "save_channel", channel: next } });
      setDraft(result.channel);
      setNotice("渠道已保存。");
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setBusy(false);
    }
  }

  return <form className="account-form ds-recharge-channel" aria-labelledby={title} onSubmit={event => void save(event)}>
    <h3 id={title}>{providerLabels[draft.provider]}</h3>
    <label className="ds-recharge-checkbox"><input type="checkbox" checked={draft.enabled} disabled={busy}
      onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />启用测试渠道</label>
    <div className="account-field"><span>测试收款码</span>
      <Select ariaLabel="测试收款码" options={qrOptions} value={draft.qrVariant} disabled={busy}
        onChange={qrVariant => setDraft({ ...draft, qrVariant })} />
    </div>
    <img src={"/ds-recharge-test/" + draft.provider + "-" + draft.qrVariant + ".png"} width={112} height={112}
      alt={providerLabels[draft.provider] + "隔离测试二维码"} />
    <label className="account-field">支付须知
      <textarea rows={3} maxLength={500} value={draft.instructions} disabled={busy} required={draft.enabled}
        onChange={event => setDraft({ ...draft, instructions: event.target.value })} />
    </label>
    <details>
      <summary>充值金额与有效期</summary>
      <div className="account-form">
        <label className="account-field">充值档位（元，以逗号分隔）
          <input value={presets} disabled={busy} maxLength={200} onChange={event => setPresets(event.target.value)} />
        </label>
        <div className="ds-recharge-admin-filters">
          <label className="account-field">自定义最低金额（元）
            <input inputMode="decimal" value={customMin} disabled={busy} maxLength={16} onChange={event => setCustomMin(event.target.value)} />
          </label>
          <label className="account-field">自定义最高金额（元）
            <input inputMode="decimal" value={customMax} disabled={busy} maxLength={16} onChange={event => setCustomMax(event.target.value)} />
          </label>
          <label className="account-field">订单有效期（分钟）
            <input type="number" min={1} max={1440} step={1} required value={validity} disabled={busy} onChange={event => setValidity(event.target.value)} />
          </label>
        </div>
      </div>
    </details>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="account-actions"><Button type="submit" disabled={busy}>{busy ? "保存中…" : "保存渠道"}</Button></div>
  </form>;
}

export function RechargeAdmin({ context, send }: Access) {
  const [query, setQuery] = useState("status=pending_review");
  const [status, setStatus] = useState("pending_review");
  const [provider, setProvider] = useState("");
  const [filters, setFilters] = useState(emptyFilters);
  const [cursors, setCursors] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const [channelSettings, setChannelSettings] = useState(false);
  const [selected, select] = useState<AdminRechargeOrder>();
  const [result, setResult] = useState<{ key: string; page?: AdminRechargePage; error?: string }>();
  const [filterError, setFilterError] = useState("");
  const list = useRef<HTMLElement>(null);
  const channelsTitle = useRef<HTMLHeadingElement>(null);
  const restoreListFocus = useRef(false);
  const cursor = cursors.at(-1);
  const endpoint = "recharge?" + query + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
  const requestKey = endpoint + "|" + revision;
  const page = result?.key === requestKey ? result.page : undefined;
  const error = result?.key === requestKey ? result.error : undefined;

  useEffect(() => {
    const controller = new AbortController();
    void send<AdminRechargePage>(endpoint, { context, signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ key: requestKey, page: data });
    }).catch(failure => {
      if (!controller.signal.aborted) setResult({ key: requestKey, error: describe(failure) });
    });
    return () => controller.abort();
  }, [context, endpoint, requestKey, send]);

  useEffect(() => {
    if (channelSettings) channelsTitle.current?.focus();
    else if (!selected && restoreListFocus.current) {
      restoreListFocus.current = false;
      list.current?.focus();
    }
  }, [channelSettings, selected]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const params = new URLSearchParams({ status });
    if (provider) params.set("provider", provider);
    for (const key of ["accountId", "orderId"] as const) {
      const value = filters[key].trim();
      if (value) params.set(key, value);
    }
    const requestedAmount = filters.amount.trim();
    if (requestedAmount) {
      const minorUnits = parseMinorUnits(requestedAmount);
      if (minorUnits === null) {
        setFilterError("请输入有效的人民币金额。");
        return;
      }
      params.set("minorUnits", String(minorUnits));
    }
    const { from, to } = filters;
    if (from && to && from > to) {
      setFilterError("起始日期须早于或等于截止日期。");
      return;
    }
    if (from) params.set("from", String(Date.parse(from + "T00:00:00+08:00")));
    if (to) params.set("to", String(Date.parse(to + "T23:59:59.999+08:00")));
    setFilterError("");
    setQuery(params.toString());
    setCursors([]);
    setRevision(value => value + 1);
  }

  function returnToList() {
    restoreListFocus.current = true;
    select(undefined);
    setChannelSettings(false);
    setRevision(value => value + 1);
  }

  if (selected) return <OrderDetails key={selected.id} mode={page?.mode ?? "legacy"} order={selected} context={context} send={send}
    back={returnToList} personalStatementEnabled={page?.mode === "collection" && page.personalStatementProviders?.includes(selected.provider) === true} />;
  if (channelSettings) return <section className="placeholder-panel ds-admin-panel ds-recharge-admin" aria-labelledby="recharge-channel-title">
    <div className="account-actions"><Button type="button" variant="outlined" onClick={returnToList}>返回订单列表</Button></div>
    <h2 ref={channelsTitle} tabIndex={-1} id="recharge-channel-title">收款渠道</h2>
    <p>隔离测试，请勿使用真实收款资料。</p>
    {page?.channels.map(channel => <ChannelEditor key={channel.provider} channel={channel} context={context} send={send} />)}
  </section>;

  return <section className="placeholder-panel ds-admin-panel ds-recharge-admin" ref={list} tabIndex={-1} aria-label="充值订单">
    <div className="account-actions">
      {page?.mode === "legacy" && <Button type="button" variant="outlined" onClick={() => setChannelSettings(true)}>收款渠道</Button>}
    </div>
    <form className="account-form" onSubmit={search}>
      <div className="ds-recharge-admin-filters">
        <div className="account-field"><span>状态</span><Select ariaLabel="订单状态" options={statusOptions} value={status} onChange={setStatus} /></div>
        <div className="account-field"><span>渠道</span><Select ariaLabel="支付渠道" options={providerOptions} value={provider} onChange={setProvider} /></div>
        <label className="account-field">账户 ID
          <input maxLength={128} value={filters.accountId} onChange={event => setFilters({ ...filters, accountId: event.target.value })} />
        </label>
        <label className="account-field">订单号
          <input maxLength={128} value={filters.orderId} onChange={event => setFilters({ ...filters, orderId: event.target.value })} />
        </label>
      </div>
      <details>
        <summary>金额与日期</summary>
        <div className="ds-recharge-admin-filters account-form">
          <label className="account-field">金额（元）
            <input inputMode="decimal" maxLength={16} value={filters.amount} onChange={event => setFilters({ ...filters, amount: event.target.value })} />
          </label>
          <label className="account-field">起始日期（香港时间）
            <input type="date" value={filters.from} onChange={event => setFilters({ ...filters, from: event.target.value })} />
          </label>
          <label className="account-field">截止日期（香港时间）
            <input type="date" value={filters.to} onChange={event => setFilters({ ...filters, to: event.target.value })} />
          </label>
        </div>
      </details>
      {filterError && <p role="alert">{filterError}</p>}
      <div className="account-actions"><Button type="submit">查询订单</Button></div>
    </form>
    {error && <p role="alert">{error}</p>}
    {!page && !error && <p role="status">正在加载订单…</p>}
    {page && page.orders.length === 0 && <p role="status">没有匹配的充值订单。</p>}
    {page && page.orders.length > 0 && <ul className="ds-admin-list">
      {page.orders.map(order => <li key={order.id}>
        <div>
          <strong>{amount(order.amount.minorUnits)}</strong> · {providerLabels[order.provider]} · {order.credited ? "已到账 · " : ""}{statusLabels[order.status]}
          <p><bdi>{order.id}</bdi></p>
          <p>{date.format(order.createdAt)}</p>
        </div>
        <Button type="button" variant="outlined" aria-label={"查看订单 " + order.id} onClick={() => select(order)}>查看订单</Button>
      </li>)}
    </ul>}
    {(cursors.length > 0 || page?.nextCursor) && <nav className="account-actions" aria-label="订单分页">
      <Button type="button" variant="outlined" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>上一页</Button>
      <Button type="button" variant="outlined" disabled={!page?.nextCursor}
        onClick={() => { if (page?.nextCursor) setCursors([...cursors, page.nextCursor]); }}>下一页</Button>
    </nav>}
  </section>;
}
