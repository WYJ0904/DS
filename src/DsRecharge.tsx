import { walletLocale, walletText } from "./wallet-locale";
import paymentTerms from "../docs/task29/PAYMENT_TERMS.md?raw";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { CollectionProvider } from "../server/contracts/billing";
import { rechargeBonusFen, rechargeEvidenceMaxBytes, rechargeFixedPresets,
  type RechargeChannel, type RechargeDisputeReason, type RechargeMode, type RechargeOrder, type RechargePage,
} from "../server/contracts/ds-recharge";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { Button } from "./deepseek-ui/Button";
import { Modal } from "./deepseek-ui/Modal";
import { Select } from "./deepseek-ui/Select";
import { IconChevronDownOutline14 } from "./icons";
import { Markdown } from "./Markdown";
import { RechargeImage } from "./recharge-image";
import "./recharge.css";

const path = "/api/account/recharge";
const providers: Record<CollectionProvider, string> = { wechat_pay: walletText("微信支付", "WeChat Pay", "WeChat Pay"), alipay: walletText("支付宝", "Alipay", "Alipay") };
const statuses: Record<RechargeOrder["status"], string> = {
  pending_payment: walletText("待支付", "Awaiting payment", "支払い待ち"), pending_review: walletText("待审核", "Awaiting review", "審査待ち"), confirmed: walletText("已确认到账", "Payment confirmed", "入金確認済み"),
  rejected: walletText("已驳回", "Rejected", "却下"), cancelled: walletText("已取消", "Cancelled", "キャンセル済み"), expired: walletText("已超时", "Expired", "期限切れ"), disputed: walletText("争议处理中", "Dispute in progress", "異議対応中"),
};
const reasons = [
  { value: "wrong_payment", label: walletText("错付", "Incorrect payment", "誤入金") }, { value: "duplicate_payment", label: walletText("重复付款", "Duplicate payment", "重複払い") },
  { value: "late_payment", label: walletText("超时付款", "Late payment", "期限後の支払い") }, { value: "other", label: walletText("其他", "Other", "その他") },
] as const satisfies readonly { value: RechargeDisputeReason; label: string }[];
const errors: Record<string, string> = {
  INVALID_REQUEST: walletText("请检查填写的信息。", "Check your entries.", "入力内容を確認してください。"),
  RECHARGE_CONFLICT: walletText("订单状态已变化。请查看最新状态后再试。", "Order status changed. Check the updated order before retrying.", "注文状態が変わりました。最新の注文を確認して再試行してください。"),
  RECHARGE_CHANNEL_UNAVAILABLE: walletText("该渠道或金额已不可用。请选择其他选项。", "This method or amount is no longer available. Choose another option.", "この支払い方法または金額は選択できません。他の項目を選んでください。"),
  RECHARGE_ORDER_NOT_FOUND: walletText("找不到该订单。", "Order not found.", "注文が見つかりません。"),
  FILE_LIMIT: walletText("付款截图不能大于 4 MB。", "Payment screenshots must be 4 MB or smaller.", "支払い画像は4 MB以内にしてください。"),
};
const date = new Intl.DateTimeFormat(walletLocale, { timeZone: "Asia/Hong_Kong", dateStyle: "medium", timeStyle: "short" });
const amount = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" });
const yuan = (minorUnits: number) => amount.format(minorUnits / 100);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isProvider = (value: unknown): value is CollectionProvider => value === "wechat_pay" || value === "alipay";
const isFen = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const validBonus = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000_000;
const isDate = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
const isVariant = (value: unknown) => value === "a" || value === "b";
const isText = (value: unknown) => value === null || typeof value === "string";


type Prompt = { action: "create" } | { action: "submit_payment" | "correct_payment_reference" | "cancel" | "dispute"; order: RechargeOrder };
type Mutation = { action: "create"; provider: CollectionProvider; minorUnits: number; operationKey: string; expectedGiftFen?: number }
  | { action: "submit_payment"; orderId: string; transactionReference: string; paidAt: number; evidence?: File }
  | { action: "correct_payment_reference"; orderId: string; transactionReference: string }
  | { action: "report_matching_code"; orderId: string; matchingCodeRecorded: true }
  | { action: "cancel"; orderId: string }
  | { action: "dispute"; orderId: string; reason: RechargeDisputeReason; note: string };
type DraftMutation = Exclude<Mutation, { action: "create" }> | { action: "create"; provider: CollectionProvider; minorUnits: number };

function validChannel(value: unknown): value is RechargeChannel {
  return isObject(value) && isProvider(value.provider) && typeof value.enabled === "boolean" && isVariant(value.qrVariant)
    && typeof value.instructions === "string" && Array.isArray(value.presets) && value.presets.every(isFen)
    && ((value.customMin === null && value.customMax === null)
      || (isFen(value.customMin) && isFen(value.customMax) && value.customMax >= value.customMin))
    && isFen(value.validityMinutes);
}

function validOrder(value: unknown): value is RechargeOrder {
  if (!isObject(value)) return false;
  const dispute = value.dispute;
  return typeof value.id === "string" && isProvider(value.provider)
    && isObject(value.amount) && value.amount.currency === "CNY" && isFen(value.amount.minorUnits)
    && typeof value.status === "string" && Object.hasOwn(statuses, value.status)
    && (value.credited === undefined || value.credited === true && value.status === "disputed")
    && isDate(value.createdAt) && (value.expiresAt === null || isDate(value.expiresAt))
    && (value.payment === null || (isObject(value.payment) && typeof value.payment.transactionReference === "string" && isDate(value.payment.paidAt)))
    && (dispute === null || (isObject(dispute) && typeof dispute.note === "string"
      && reasons.some(({ value: reason }) => reason === dispute.reason)))
    && (value.resolution === null || (isObject(value.resolution) && typeof value.resolution.note === "string"
      && (value.resolution.outcome === "resolved" || value.resolution.outcome === "refund_required")))
    && isText(value.rejectionReason) && isText(value.instructions) && (value.qrVariant === null || isVariant(value.qrVariant))
    && (value.giftMinorUnits === 0 || (value.amount.minorUnits === rechargeFixedPresets.at(-1) && validBonus(value.giftMinorUnits)))
    && (value.matchingCode === null || typeof value.matchingCode === "string" && /^[0-9]{6}$/u.test(value.matchingCode))
    && [value.fixedContract, value.reportedMatchingCode, value.hasPrivateQr, value.hasPaymentEvidence, value.requiresPaymentEvidence,
      value.canSubmitPayment, value.canCorrectPaymentReference, value.canCancel, value.canDispute].every(flag => typeof flag === "boolean");
}

function validPage(value: unknown): value is RechargePage {
  return isObject(value) && (value.mode === "legacy" || value.mode === "synthetic" || value.mode === "collection")
    && (value.bonusFen == null || validBonus(value.bonusFen))
    && Array.isArray(value.channels) && value.channels.every(validChannel)
    && Array.isArray(value.orders) && value.orders.every(validOrder) && isText(value.nextCursor);
}

function OrderRow({ order, mode, context, focus, now, openPrompt }: {
  mode: RechargeMode; context: string; order: RechargeOrder; focus: boolean; now: number; openPrompt: (prompt: Prompt) => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [showEvidence, setShowEvidence] = useState(false);
  const [copyNotice, setCopyNotice] = useState("");
  const pastDue = order.status === "pending_payment" && order.expiresAt !== null && order.expiresAt <= now;
  const canPay = order.canSubmitPayment && !pastDue;
  const canCancel = order.canCancel && !pastDue;
  useLayoutEffect(() => {
    if (!focus || !details.current) return;
    details.current.open = true;
    details.current.querySelector("summary")?.focus();
  }, [focus]);

  async function copyMatchingCode() {
    if (!order.matchingCode) return;
    try {
      await navigator.clipboard.writeText(order.matchingCode);
      setCopyNotice(walletText("已复制。", "Copied.", "コピーしました。"));
    } catch {
      setCopyNotice(walletText("请手动复制匹配码。", "Copy the matching code manually.", "照合コードを手動でコピーしてください。"));
    }
  }

  return <li><details className="wallet-entry recharge-order" ref={details} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary><span>{providers[order.provider]} · <span key={order.status + ":" + order.credited}
      data-motion-receipt>{order.credited ? walletText("已到账 · ", "Credited · ", "入金済み · ") : ""}{statuses[order.status]}</span><small>{date.format(order.createdAt)}</small></span>
      <span className="wallet-amount">{yuan(order.amount.minorUnits)}</span><IconChevronDownOutline14 /></summary>
    <dl>
      <div><dt>{walletText("订单编号", "Order ID", "注文番号")}</dt><dd>{order.id}</dd></div>
      <div><dt>{walletText("应付金额", "Amount due", "支払い金額")}</dt><dd>{yuan(order.amount.minorUnits)}</dd></div>
      {order.giftMinorUnits > 0 && <>
        <div><dt>{walletText("赠额", "Bonus", "特典額")}</dt><dd>{yuan(order.giftMinorUnits)}</dd></div>
        <div><dt>{walletText("合计到账", "Total credit", "合計反映額")}</dt><dd>{yuan(order.amount.minorUnits + order.giftMinorUnits)}</dd></div>
      </>}
      {order.status === "pending_payment" && order.expiresAt !== null && <div><dt>{walletText("付款期限（香港时间）", "Payment deadline (Hong Kong time)", "支払期限（香港時間）")}</dt><dd>{date.format(order.expiresAt)}</dd></div>}
      {order.payment && <>
        <div><dt>{walletText("申报流水号", "Reported transaction ID", "申告した取引番号")}</dt><dd>{order.payment.transactionReference}</dd></div>
        <div><dt>{walletText("申报付款时间", "Reported payment time", "申告した支払い日時")}</dt><dd>{date.format(order.payment.paidAt)}</dd></div>
      </>}
      {order.rejectionReason && <div><dt>{walletText("驳回原因", "Reason for rejection", "却下理由")}</dt><dd>{order.rejectionReason}</dd></div>}
      {order.dispute && <div><dt>{reasons.find(reason => reason.value === order.dispute?.reason)?.label}</dt>
        <dd>{order.dispute.note}</dd></div>}
      {order.resolution && <div><dt>{order.resolution.outcome === "refund_required" ? walletText("待退款处理", "Refund pending", "返金待ち") : walletText("处理结果", "Resolution", "対応結果")}</dt>
        <dd>{order.resolution.note}</dd></div>}
    </dl>
    {order.fixedContract && canPay && order.matchingCode && <div className="recharge-matching">
      <div className="account-actions"><strong>{order.matchingCode}</strong>
        <Button variant="outlined" onClick={() => void copyMatchingCode()}>{walletText("复制匹配码", "Copy matching code", "照合コードをコピー")}</Button>
        {copyNotice && <span role="status">{copyNotice}</span>}
      </div>
      <p>{walletText("请将以下数字填入付款备注，若未填写，需提供付款流水号、交易时间及付款截图。", "Enter the digits below in your payment note. If you omit them, provide the transaction ID, payment time and a screenshot.", "以下の数字を支払いの備考欄に入力してください。未入力の場合は取引番号、支払い日時、支払い画像が必要です。")}</p>
    </div>}
    {expanded && !pastDue && order.hasPrivateQr && <figure className="recharge-code">
      <RechargeImage orderId={order.id} context={context} image="qr" alt={providers[order.provider] + walletText("收款二维码", "Payment QR code", "支払い用 QR コード")} width={168} height={168} />
      {mode === "synthetic" && <figcaption><strong>{walletText("测试二维码，请勿转账。", "Test QR code. Do not send money.", "テスト用 QR コードです。送金しないでください。")}</strong></figcaption>}
    </figure>}
    {order.fixedContract && order.status === "pending_payment" && !pastDue && !order.hasPrivateQr && <p>{walletText("该渠道当前无法收款。", "This method cannot accept payments right now.", "現在この方法では入金できません。")}</p>}
    {order.hasPaymentEvidence && <div className="recharge-evidence">
      <Button variant="outlined" onClick={() => setShowEvidence(value => !value)} aria-expanded={showEvidence}>
        {showEvidence ? walletText("收起付款截图", "Hide payment screenshot", "支払い画像を閉じる") : walletText("查看付款截图", "View payment screenshot", "支払い画像を表示")}
      </Button>
      {expanded && showEvidence && <RechargeImage orderId={order.id} context={context} image="payment_evidence" alt={walletText("付款截图", "Payment screenshot", "支払い画像")} width={240} />}
    </div>}
    {!order.fixedContract && order.status === "pending_payment" && !pastDue && !order.qrVariant && <p>{walletText("该渠道暂停收款。", "Payments via this method are paused.", "この方法での入金は一時停止中です。")}</p>}
    {!order.fixedContract && order.status === "pending_payment" && !pastDue && order.qrVariant && <figure className="recharge-code">
      <img src={"/ds-recharge-test/" + order.provider + "-" + order.qrVariant + ".png"}
        alt={providers[order.provider] + walletText("测试二维码", "Test QR code", "テスト用 QR コード")} width={140} height={140} />
      <figcaption><strong>{walletText("测试二维码，请勿转账。", "Test QR code. Do not send money.", "テスト用 QR コードです。送金しないでください。")}</strong>{order.instructions && <p>{order.instructions}</p>}</figcaption>
    </figure>}
    {canPay && order.requiresPaymentEvidence && <p>{walletText("请补交流水号、付款时间及付款截图。", "Provide the transaction ID, payment time and a payment screenshot.", "取引番号、支払い日時、支払い画像を追加してください。")}</p>}
    {(canPay || order.canCorrectPaymentReference || canCancel || order.canDispute) && <div className="account-actions recharge-order-actions">
      {canPay && <Button variant="outlined" onClick={() => openPrompt({ action: "submit_payment", order })}>{!order.fixedContract ? walletText("提交付款信息", "Submit payment details", "支払い情報を送信")
        : order.status === "pending_payment" ? walletText("付款完成", "I have paid", "支払い済み") : walletText("补交付款信息", "Add payment details", "支払い情報を追加")}</Button>}
      {order.canCorrectPaymentReference && <Button variant="outlined"
        onClick={() => openPrompt({ action: "correct_payment_reference", order })}>{walletText("更正付款流水号", "Correct transaction ID", "取引番号を訂正")}</Button>}
      {canCancel && <Button variant="outlined" onClick={() => openPrompt({ action: "cancel", order })}>{walletText("取消订单", "Cancel order", "注文をキャンセル")}</Button>}
      {order.canDispute && <Button variant="outlined" onClick={() => openPrompt({ action: "dispute", order })}>{walletText("申请人工处理", "Request manual review", "担当者に確認を依頼")}</Button>}
    </div>}
  </details></li>;
}

function RechargePrompt({ active, channels, mode, close, busy, error, submit, bonusFen = rechargeBonusFen }: {
  bonusFen?: number | null;
  active: Prompt;
  mode: RechargeMode;
  channels: RechargeChannel[];
  close: () => void;
  busy: boolean;
  error: string;
  submit: (input: DraftMutation) => void;
}) {
  const [provider, setProvider] = useState<CollectionProvider | "">(mode === "legacy" ? "" : "wechat_pay");
  const [matchingCodeRecorded, setMatchingCodeRecorded] = useState(false);
  const [amountOption, setAmountOption] = useState("");
  const [customAmount, setCustomAmount] = useState("");
  const [reason, setReason] = useState<RechargeDisputeReason | "">("");
  const [localError, setLocalError] = useState("");
  const customRangeId = useId();
  const channel = channels.find(item => item.provider === provider);
  const custom = channel?.customMin != null && channel.customMax != null
    ? { min: channel.customMin, max: channel.customMax } : null;
  const bonusTier = rechargeFixedPresets.at(-1);
  const options = (channel?.presets ?? []).filter(fen => mode === "legacy" || fen !== bonusTier || bonusFen !== null).map(fen => ({ value: String(fen),
    label: mode !== "legacy" && fen === bonusTier ? yuan(fen) + " + " + yuan(bonusFen ?? 0) + " " + walletText("赠额", "Bonus", "特典額") : yuan(fen) }));
  if (custom) options.push({ value: "custom", label: walletText("自定义金额", "Custom amount", "金額を指定") });
  const customOnly = options.length === 1 && options[0].value === "custom";
  const selection = customOnly ? "custom" : amountOption;
  const title = { create: mode === "collection" ? walletText("充值", "Top up", "チャージ") : walletText("测试充值", "Test top-up", "テスト入金"), submit_payment: walletText("提交付款信息", "Submit payment details", "支払い情報を送信"),
    correct_payment_reference: walletText("更正付款流水号", "Correct transaction ID", "取引番号を訂正"), cancel: walletText("取消订单？", "Cancel this order?", "この注文をキャンセルしますか？"), dispute: walletText("申请人工处理", "Request manual review", "担当者に確認を依頼") }[active.action];
  const matchingAvailable = active.action === "submit_payment" && active.order.fixedContract
    && active.order.status === "pending_payment" && active.order.matchingCode !== null;

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLocalError("");
    const form = new FormData(event.currentTarget);
    if (active.action === "create") {
      if (!channel) { setLocalError(walletText("请选择支付渠道。", "Choose a payment method.", "支払い方法を選択してください。")); return; }
      if (selection === "custom") {
        const parts = /^(\d+)(?:\.(\d{1,2}))?$/u.exec(customAmount.trim());
        const fen = parts ? Number(parts[1]) * 100 + Number((parts[2] ?? "").padEnd(2, "0")) : 0;
        if (!custom || !isFen(fen) || fen < custom.min || fen > custom.max) {
          setLocalError(walletText("请输入范围内的金额，最多两位小数。", "Enter an amount in range with at most two decimal places.", "範囲内の金額を小数点以下2桁以内で入力してください。")); return;
        }
        submit({ action: "create", provider: channel.provider, minorUnits: fen });
      } else {
        const fen = Number(selection);
        if (!channel.presets.includes(fen) || (mode !== "legacy" && fen === bonusTier && bonusFen === null)) { setLocalError(walletText("请选择充值金额。", "Choose a top-up amount.", "入金額を選択してください。")); return; }
        submit({ action: "create", provider: channel.provider, minorUnits: fen });
      }
    } else if (active.action === "submit_payment") {
      if (matchingAvailable && matchingCodeRecorded) {
        submit({ action: "report_matching_code", orderId: active.order.id, matchingCodeRecorded: true });
        return;
      }
      const evidence = form.get("evidence");
      if (active.order.fixedContract && (!(evidence instanceof File) || !evidence.size || evidence.size > rechargeEvidenceMaxBytes)) {
        setLocalError(walletText("请选择不超过 4 MB 的付款截图。", "Choose a payment screenshot no larger than 4 MB.", "4 MB以内の支払い画像を選択してください。")); return;
      }
      const transactionReference = String(form.get("reference") ?? "").trim();
      const paidAt = Date.parse(String(form.get("paidAt") ?? "") + "+08:00");
      if (!/^[a-zA-Z0-9._:/-]{1,128}$/u.test(transactionReference) || !isDate(paidAt) || paidAt > Date.now()) {
        setLocalError(walletText("请核对付款流水号和时间。", "Check the transaction ID and payment time.", "取引番号と支払い日時を確認してください。")); return;
      }
      submit({ action: "submit_payment", orderId: active.order.id, transactionReference, paidAt,
        ...(evidence instanceof File ? { evidence } : {}) });
    } else if (active.action === "correct_payment_reference") {
      const transactionReference = String(form.get("reference") ?? "").trim();
      if (!/^[a-zA-Z0-9._:/-]{1,128}$/u.test(transactionReference)) {
        setLocalError(walletText("请核对付款流水号。", "Check the transaction ID.", "取引番号を確認してください。"));
        return;
      }
      submit({ action: "correct_payment_reference", orderId: active.order.id, transactionReference });
    } else if (active.action === "dispute") {
      const note = String(form.get("note") ?? "").trim();
      if (!reason || !note) { setLocalError(walletText("请选择问题类型并填写情况说明。", "Choose an issue and describe what happened.", "問題の種類を選択し、状況を説明してください。")); return; }
      submit({ action: "dispute", orderId: active.order.id, reason, note });
    } else {
      submit({ action: "cancel", orderId: active.order.id });
    }
  }

  return <Modal title={title} onClose={close} closable={!busy}>
    <form className="account-form recharge-form" onSubmit={onSubmit}
      onChange={() => { if (localError) setLocalError(""); }}>
      {active.action === "create" && <>
        {mode === "legacy" ? <div className="account-field"><span>{walletText("支付渠道", "Payment method", "支払い方法")}</span>
          <Select ariaLabel={walletText("支付渠道", "Payment method", "支払い方法")} placeholder={walletText("请选择", "Choose one", "選択してください")} value={provider} disabled={busy}
            options={channels.map(item => ({ value: item.provider, label: providers[item.provider] }))}
            onChange={value => { setProvider(value); setAmountOption(""); setCustomAmount(""); setLocalError(""); }} />
        </div> : <fieldset className="recharge-channels" disabled={busy}>
          <legend>{walletText("支付渠道", "Payment method", "支払い方法")}</legend>
          {channels.map(item => <label key={item.provider} className={item.provider === "wechat_pay" ? "recharge-recommended" : ""}>
            <input type="radio" name="provider" value={item.provider} checked={provider === item.provider}
              onChange={() => { setProvider(item.provider); setLocalError(""); }} />
            {providers[item.provider]}
          </label>)}
          <p>{walletText("推荐使用微信支付，充值更快捷。", "WeChat Pay is recommended for faster top-ups.", "すばやく入金するには WeChat Pay をおすすめします。")}</p>
        </fieldset>}
        {channel && !customOnly ? <div className="account-field"><span>{walletText("充值金额", "Top-up amount", "入金額")}</span>
          <Select ariaLabel={walletText("充值金额", "Top-up amount", "入金額")} placeholder={walletText("请选择", "Choose one", "選択してください")} value={selection} disabled={busy}
            options={options} onChange={value => { setAmountOption(value); setLocalError(""); }} />
        </div> : null}
        {mode !== "legacy" && <>
          <p>{walletText("赠额仅限最低思考档", "Bonus applies only to the lowest reasoning level", "特典額は最低の推論レベルでのみ利用できます")}</p>
          <details className="recharge-terms">
            <summary>{walletText("付款条款", "Payment terms", "支払い条件")}</summary>
            <Markdown content={paymentTerms.replace(/^# DS 付款条款\r?\n+/u, "")} />
          </details>
        </>}
        {selection === "custom" && custom && <div className="account-field">
          <label className="account-field">{walletText("金额（元）", "Amount (CNY)", "金額（人民元）")}
            <input value={customAmount} onChange={event => setCustomAmount(event.target.value)} inputMode="decimal"
              aria-describedby={customRangeId} maxLength={16} required readOnly={busy} />
          </label>
          <small id={customRangeId}>{yuan(custom.min)} {walletText("至", "to", "〜")} {yuan(custom.max)}</small>
        </div>}
      </>}
      {active.action === "submit_payment" && <>
        <p>{walletText("到账以收款记录为准，截图仅作辅助。", "Credit depends on the payment record. Screenshots are supporting evidence only.", "入金は受取記録に基づき確認します。画像は補足資料です。")}</p>
        {matchingAvailable && <label className="recharge-check">
          <input type="checkbox" checked={matchingCodeRecorded} disabled={busy}
            onChange={event => setMatchingCodeRecorded(event.target.checked)} />
          {walletText("我已将匹配码正确填入付款备注", "I included the correct matching code in the payment note", "支払いの備考欄に正しい照合コードを入力しました")}
        </label>}
        {!(matchingAvailable && matchingCodeRecorded) && <>
        <label className="account-field">{walletText("付款流水号", "Payment transaction ID", "支払い取引番号")}
          <input name="reference" maxLength={128} autoComplete="off" spellCheck={false} required readOnly={busy} />
        </label>
        <label className="account-field">{walletText("付款时间（香港时间）", "Payment time (Hong Kong time)", "支払い日時（香港時間）")}
          <input type="datetime-local" name="paidAt" step="1" required readOnly={busy} />
        </label>
        {active.order.fixedContract && <label className="account-field">{walletText("付款成功截图", "Successful payment screenshot", "支払い完了画面の画像")}
          <input type="file" name="evidence" accept="image/png,image/jpeg" required disabled={busy} />
        </label>}
        </>}
      </>}
      {active.action === "correct_payment_reference" && <label className="account-field">{walletText("付款流水号", "Payment transaction ID", "支払い取引番号")}
        <input name="reference" maxLength={128} autoComplete="off" spellCheck={false} required readOnly={busy}
          defaultValue={active.order.payment?.transactionReference} />
      </label>}
      {active.action === "cancel" && <p>{walletText("若已付款，请提交付款信息或申请人工处理。", "If you have paid, submit payment details or request manual review.", "支払い済みの場合は支払い情報を送信するか、担当者に確認を依頼してください。")}</p>}
      {active.action === "dispute" && <>
        <div className="account-field"><span>{walletText("问题类型", "Issue type", "問題の種類")}</span>
          <Select ariaLabel={walletText("问题类型", "Issue type", "問題の種類")} placeholder={walletText("请选择", "Choose one", "選択してください")} value={reason} options={reasons} disabled={busy}
            onChange={value => { setReason(value); setLocalError(""); }} />
        </div>
        <label className="account-field">{walletText("情况说明", "Description", "状況の説明")}
          <textarea name="note" maxLength={500} rows={3} required readOnly={busy} />
        </label>
      </>}
      {localError || error ? <p role="alert">{localError || error}</p> : null}
      <div className="account-actions">
        <Button variant="outlined" onClick={close} disabled={busy}>{active.action === "cancel" ? walletText("返回", "Back", "戻る") : walletText("取消", "Cancel", "キャンセル")}</Button>
        <Button variant={active.action === "cancel" ? "danger" : "primary"} type="submit" disabled={busy}>
          {busy ? walletText("正在提交…", "Submitting…", "送信中…") : active.action === "create" ? mode === "legacy" ? walletText("创建订单", "Create order", "注文を作成") : walletText("去付款", "Go to payment", "支払いに進む") : active.action === "cancel" ? walletText("取消订单", "Cancel order", "注文をキャンセル") : walletText("提交", "Submit", "送信")}
        </Button>
      </div>
    </form>
  </Modal>;
}

export function DsRecharge({ context, showUnavailable, onSessionIssue, onWalletRefresh }: {
  context: string; showUnavailable: boolean;
  onSessionIssue: (context: string, issue: SessionIssue) => void; onWalletRefresh: () => void;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ cursor: string; revision: number; page: RechargePage | "disabled" | null }>();
  const [active, setActive] = useState<Prompt | null>(null);
  const [focusOrder, setFocusOrder] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const operation = useRef<{ provider: CollectionProvider; minorUnits: number; key: string }>();
  const mutationRequest = useRef<AbortController>();
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useRef(false);
  const lastExpiry = useRef(0);
  const cursor = cursors.at(-1) ?? "";
  const page = result?.cursor === cursor ? result.page : undefined;
  const loading = result?.cursor !== cursor || result.revision !== revision;
  const channels = page && page !== "disabled" ? page.channels.filter(channel => channel.enabled) : [];
  const orders = page && page !== "disabled" ? page.orders : [];
  const nextExpiry = Math.min(...orders.flatMap(order => order.status === "pending_payment"
    && order.expiresAt !== null && order.expiresAt > lastExpiry.current ? [order.expiresAt] : []));

  const request = useCallback(async (url: string, signal: AbortSignal, input?: Mutation) => {
    const evidence = input?.action === "submit_payment" ? input.evidence : undefined;
    let body: FormData | string | undefined;
    if (input?.action === "submit_payment" && evidence) {
      body = new FormData();
      body.set("orderId", input.orderId);
      body.set("transactionReference", input.transactionReference);
      body.set("paidAt", String(input.paidAt));
      body.set("evidence", evidence);
    } else if (input) body = JSON.stringify(input);
    const response = await fetch(url, {
      method: input ? "POST" : "GET", credentials: "same-origin", cache: "no-store", signal,
      headers: { "X-DS-CSRF": "1", "X-DS-Account-Context": context, ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}) },
      body,
    });
    const value: unknown = await response.json();
    const code = isObject(value) && typeof value.error === "string" ? value.error : "";
    if (!response.ok && !signal.aborted && isSessionIssue(code)) {
      onSessionIssue(context, code);
      return null;
    }
    return { response, value, code };
  }, [context, onSessionIssue]);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const reply = await request(path + (cursor ? "?" + new URLSearchParams({ cursor }) : ""), controller.signal);
        if (!reply || controller.signal.aborted) return;
        const { response, value, code } = reply;
        setResult({ cursor, revision, page: response.ok && validPage(value) ? value
          : response.status === 404 && code !== "RECHARGE_ORDER_NOT_FOUND" ? "disabled" : null });
      } catch {
        if (!controller.signal.aborted) setResult({ cursor, revision, page: null });
      }
    }
    void load();
    return () => controller.abort();
  }, [cursor, revision, request]);

  useEffect(() => () => mutationRequest.current?.abort(), []);

  useEffect(() => {
    if (loading || !Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(() => {
      lastExpiry.current = nextExpiry;
      setRevision(current => current + 1);
    }, Math.max(0, nextExpiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [loading, nextExpiry]);

  useEffect(() => {
    if (loading || !focusHeading.current) return;
    focusHeading.current = false;
    heading.current?.focus();
  }, [loading]);

  function openPage(next: string[]) {
    focusHeading.current = true;
    setFocusOrder(undefined);
    setCursors(next);
  }

  function refresh() {
    setRevision(previous => previous + 1);
    onWalletRefresh();
  }

  function openPrompt(prompt: Prompt) {
    setError("");
    setFocusOrder(undefined);
    setActive(prompt);
  }

  async function submit(input: DraftMutation) {
    if (mutationRequest.current) return;
    const controller = new AbortController();
    mutationRequest.current = controller;
    setBusy(true);
    setError("");
    try {
      let mutation: Mutation;
      if (input.action === "create") {
        if (operation.current?.provider !== input.provider || operation.current.minorUnits !== input.minorUnits) {
          operation.current = { provider: input.provider, minorUnits: input.minorUnits, key: crypto.randomUUID() };
        }
        mutation = { ...input, operationKey: operation.current.key,
          ...(input.minorUnits === rechargeFixedPresets.at(-1) && mode !== "legacy" && page && page !== "disabled" && page.bonusFen != null
            ? { expectedGiftFen: page.bonusFen } : {}) };
      } else mutation = input;
      const reply = await request(path, controller.signal, mutation);
      if (!reply || controller.signal.aborted) return;
      const { response, value, code } = reply;
      if (!response.ok || !isObject(value) || !validOrder(value.order)) {
        setError((Object.hasOwn(errors, code) && errors[code]) || walletText("暂时无法提交，请重试。", "Submission failed. Try again.", "送信できませんでした。再試行してください。"));
        if (code === "RECHARGE_CONFLICT" || code === "RECHARGE_CHANNEL_UNAVAILABLE" || code === "RECHARGE_ORDER_NOT_FOUND") refresh();
        return;
      }
      const order = value.order;
      if (input.action === "create") {
        operation.current = undefined;
        setCursors([]);
      }
      setResult(previous => {
        if (!previous?.page || previous.page === "disabled" || (input.action === "create" && previous.cursor)) return previous;
        const { orders } = previous.page;
        const nextOrders = orders.some(item => item.id === order.id)
          ? orders.map(item => item.id === order.id ? order : item) : [order, ...orders];
        return { ...previous, page: { ...previous.page, orders: nextOrders } };
      });
      setActive(null);
      setFocusOrder(order.id);
      refresh();
    } catch {
      if (!controller.signal.aborted) setError(walletText("连接失败，请重试。", "Connection failed. Try again.", "接続できませんでした。再試行してください。"));
    } finally {
      mutationRequest.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (!result) return null;
  if (page === "disabled") return showUnavailable ? <p role="status">{walletText("充值暂未开放。", "Top-ups are currently unavailable.", "現在入金は利用できません。")}</p> : null;
  const now = Math.max(lastExpiry.current, Date.now());
  const mode = page?.mode ?? "legacy";
  return <section aria-label={walletText("充值订单", "Top-up order", "入金注文")}>
    <div className="wallet-history-head recharge-head">
      <h2 ref={heading} tabIndex={-1}>{walletText("充值订单", "Top-up order", "入金注文")}</h2>
      <div className="account-actions">
        <Button variant="outlined" onClick={refresh} disabled={loading}>{loading ? walletText("正在刷新…", "Refreshing…", "更新中…") : walletText("刷新订单", "Refresh orders", "注文を更新")}</Button>
        {!!channels.length && <Button onClick={() => openPrompt({ action: "create" })}>{mode === "collection" ? walletText("充值", "Top up", "チャージ") : walletText("测试充值", "Test top-up", "テスト入金")}</Button>}
      </div>
    </div>
    {showUnavailable && page && channels.length === 0 && <p role="status">{walletText("当前账户暂无可用充值渠道。", "No top-up methods are available for this account.", "このアカウントで利用できる入金方法はありません。")}</p>}
    {page === undefined ? <p role="status">{walletText("正在读取订单…", "Loading orders…", "注文を読み込み中…")}</p>
      : page === null ? <p role="alert">{walletText("暂时无法读取充值订单。", "Could not load top-up orders.", "入金注文を読み込めません。")}</p>
      : page.orders.length ? <ul aria-label={walletText("充值订单明细", "Top-up order details", "入金注文の詳細")} className="wallet-list">
        {page.orders.map(order => <OrderRow key={order.id} order={order} mode={mode} context={context} focus={focusOrder === order.id} now={now} openPrompt={openPrompt} />)}
      </ul> : <p>{walletText("暂无充值订单。", "No top-up orders yet.", "入金注文はまだありません。")}</p>}
    {cursors.length || page?.nextCursor ? <nav className="account-actions" aria-label={walletText("充值订单分页", "Top-up order pages", "入金注文のページ")}>
      <Button variant="outlined" disabled={loading || !cursors.length} onClick={() => openPage(cursors.slice(0, -1))}>{walletText("上一页", "Previous", "前へ")}</Button>
      <Button variant="outlined" disabled={loading || !page?.nextCursor} onClick={() => {
        if (page?.nextCursor) openPage([...cursors, page.nextCursor]);
      }}>{walletText("下一页", "Next", "次へ")}</Button>
    </nav> : null}
    {page?.bonusFen === null && <p role="status">{walletText("888 元档赠额暂时无法核实，请稍后刷新。", "The bonus for CNY 888 is unavailable. Refresh later.", "888 元の特典額を確認できません。後で更新してください。")}</p>}
    {active && <RechargePrompt bonusFen={page?.bonusFen} active={active} channels={channels} mode={mode} busy={busy} error={error}
      close={() => { if (!mutationRequest.current) setActive(null); }} submit={input => void submit(input)} />}
  </section>;
}
