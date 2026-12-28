import { walletLocale, walletText } from "./wallet-locale";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { WalletBalanceSources, WalletEntry, WalletFilter, WalletPage, WalletSpendingSettings, WalletSummary } from "../server/contracts/ds-wallet";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { Button } from "./deepseek-ui/Button";
import { Select } from "./deepseek-ui/Select";
import { IconChevronDownOutline14 } from "./icons";
import { DsRecharge } from "./DsRecharge";
import "./wallet.css";

const aerisWallet = "https://aeris.thewyj.uk/account#wallet";
const labels = { funding: walletText("充值入账", "Top-up credited", "入金済み"), usage: walletText("消费结算", "Usage charge", "利用料金"), refund: walletText("退款", "Refund", "返金"), reversal: walletText("冲正", "Reversal", "取消処理"), adjustment: walletText("人工调整", "Manual adjustment", "手動調整"), hold: walletText("资金预留", "Funds on hold", "保留金"), order: walletText("充值订单", "Top-up order", "入金注文") };
const states = { posted: walletText("已入账", "Posted", "反映済み"), held: walletText("已预留", "On hold", "保留中"), dispatched: walletText("处理中", "Processing", "処理中"), unknown: walletText("待核对", "Under review", "要照合"), pending_review: walletText("待核验", "Awaiting verification", "確認待ち"), rejected: walletText("已驳回", "Rejected", "却下") };
const filters: { value: WalletFilter; label: string }[] = [
  { value: "all", label: walletText("全部记录", "All records", "全履歴") }, { value: "funding", label: walletText("充值", "Top up", "チャージ") }, { value: "usage", label: walletText("消费", "Usage", "利用") },
  { value: "hold", label: walletText("预留", "Holds", "保留") }, { value: "refund", label: walletText("退款", "Refund", "返金") }, { value: "reversal", label: walletText("冲正", "Reversal", "取消処理") }, { value: "adjustment", label: walletText("调整", "Adjustments", "調整") },
];
const totals: [keyof WalletSummary, string][] = [
  ["balanceMicros", walletText("总余额", "Total balance", "合計残高")], ["availableMicros", walletText("可用余额", "Available balance", "利用可能額")], ["reservedMicros", walletText("预留金额", "On hold", "保留額")],
  ["frozenMicros", walletText("其中待核对", "Of which under review", "うち照合中")], ["fundingMicros", walletText("累计充值", "Total top-ups", "入金累計")], ["usageMicros", walletText("累计消费", "Total spent", "利用累計")],
];
const balanceSources = [
  "paidMicros", "giftMicros", "paidReservedMicros", "giftReservedMicros", "paidAvailableMicros", "giftAvailableMicros",
] as const satisfies readonly (keyof WalletBalanceSources)[];
const date = new Intl.DateTimeFormat(walletLocale, { timeZone: "Asia/Hong_Kong", dateStyle: "medium", timeStyle: "short" });
const day = new Intl.DateTimeFormat(walletLocale, { timeZone: "Asia/Hong_Kong", dateStyle: "short" });
const integers = new Intl.NumberFormat(walletLocale);
const unsigned = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9][0-9]{0,18})$/u.test(v);
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function validPage(v: unknown): v is WalletPage {
  if (!object(v) || v.currency !== "CNY" || !object(v.summary) || !object(v.sources)) return false;
  if (v.entitlement !== "wallet" && v.entitlement !== "unlimited") return false;
  const { summary, sources } = v;
  if (v.giftLots !== undefined && (!Array.isArray(v.giftLots) || v.giftLots.length > 20 ||
    !v.giftLots.every((lot: unknown) => object(lot) && typeof lot.expiresAt === "number" && Number.isSafeInteger(lot.expiresAt)
      && lot.expiresAt > 0 && lot.expiresAt <= 8.64e15 && typeof lot.remainingMicros === "number" && Number.isSafeInteger(lot.remainingMicros)
      && typeof lot.lockedMicros === "number" && Number.isSafeInteger(lot.lockedMicros) && lot.lockedMicros >= 0
      && lot.remainingMicros >= lot.lockedMicros))) return false;
  return totals.every(([key]) => unsigned(summary[key])) && balanceSources.every(key => unsigned(sources[key])) && (v.nextCursor === null || typeof v.nextCursor === "string")
    && Array.isArray(v.records) && v.records.length <= 20 && v.records.every((r: unknown) => object(r)
      && typeof r.id === "string" && typeof r.kind === "string" && Object.hasOwn(labels, r.kind)
      && typeof r.state === "string" && Object.hasOwn(states, r.state) && unsigned(r.amountMicros)
      && typeof r.createdAt === "number" && Number.isSafeInteger(r.createdAt) && r.createdAt >= 0 && r.createdAt <= 8.64e15
      && ["credit","debit","none"].includes(String(r.direction))
      && (r.channel === null || r.channel === "wechat_pay" || r.channel === "alipay")
      && [r.orderId,r.usageEventId,r.originalPostingId].every(field => field === null || typeof field === "string"));
}

function validSpending(v: unknown): v is WalletSpendingSettings {
  return object(v) && typeof v.revision === "number" && Number.isSafeInteger(v.revision) && v.revision >= 0
    && unsigned(v.budgetMicros) && unsigned(v.committedMicros) && typeof v.enabled === "boolean"
    && typeof v.automatic === "boolean" && typeof v.automaticAvailable === "boolean";
}

function formatYuan(micros: string, grouped: boolean) {
  const n = BigInt(micros);
  const yuan = n / 1_000_000n;
  const decimal = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/u, "").padEnd(2, "0");
  return (grouped ? integers.format(yuan) : yuan.toString()) + "." + decimal;
}

function money(micros: string) {
  return "¥" + formatYuan(micros, true);
}

function parseBudget(input: string) {
  const value = input.trim();
  if (!value) return "0";
  if (!/^(0|[1-9][0-9]{0,9})(\.[0-9]{1,6})?$/u.test(value)) return null;
  const [yuan, decimal = ""] = value.split(".");
  const micros = BigInt(yuan) * 1_000_000n + BigInt(decimal.padEnd(6, "0"));
  return micros <= 1_000_000_000_000_000n ? micros.toString() : null;
}

function Entry({ row }: { row: WalletEntry }) {
  const origin = row.product === "aeris" ? "Aeris" : row.product === "ds" ? "DS" : null;
  const related = row.product === "ds" ? "/usage" : row.business === "membership" ? "https://aeris.thewyj.uk/account#membership"
    : row.business === "expansion" ? "https://aeris.thewyj.uk/transfer" : aerisWallet;
  const sign = row.amountMicros === "0" || row.direction === "none" ? "" : row.direction === "credit" ? "+" : "−";
  return <li><details className="wallet-entry">
    <summary><span>{origin ? origin + " · " : ""}{labels[row.kind]}{row.state === "posted" ? "" : " · " + states[row.state]}</span>
      <time dateTime={new Date(row.createdAt).toISOString()}>{day.format(row.createdAt)}</time>
      <span className="wallet-amount">{sign}{money(row.amountMicros)}</span><IconChevronDownOutline14 /></summary>
    <dl>
      {origin && <div><dt>{walletText("消费来源","Source","利用元")}</dt><dd>{origin}
        {row.business ? " · " + row.business : ""}
        {row.kind !== "funding" && <a href={related}> {walletText("查看相关记录","Related activity","関連履歴")}</a>}
      </dd></div>}
      <div><dt>{walletText("香港时间", "Hong Kong time", "香港時間")}</dt><dd>{date.format(row.createdAt)}</dd></div>
      <div><dt>{row.kind === "order" ? walletText("订单编号", "Order ID", "注文番号") : row.kind === "hold" ? walletText("预留编号", "Hold ID", "保留番号") : walletText("流水编号", "Transaction ID", "取引番号")}</dt><dd>{row.id}</dd></div>
      {row.orderId && row.kind !== "order" ? <div><dt>{walletText("订单编号", "Order ID", "注文番号")}</dt><dd>{row.orderId}</dd></div> : null}
      {row.channel ? <div><dt>{walletText("充值渠道", "Payment method", "入金方法")}</dt><dd>{row.channel === "alipay" ? walletText("支付宝", "Alipay", "Alipay") : walletText("微信支付", "WeChat Pay", "WeChat Pay")}</dd></div> : null}
      {row.usageEventId ? <div><dt>{walletText("用量记录编号", "Usage ID", "利用記録番号")}</dt><dd>{row.usageEventId}</dd></div> : null}
      {row.originalPostingId ? <div><dt>{walletText("原流水编号", "Original transaction", "元の取引番号")}</dt><dd>{row.originalPostingId}</dd></div> : null}
    </dl>
  </details></li>;
}

export function DsWallet({ context, onSessionIssue }: {
  context: string; onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const [filter, setFilter] = useState<WalletFilter>("all");
  const [cursors, setCursors] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; value: WalletPage | null }>();
  const [entitlement, setEntitlement] = useState<WalletPage["entitlement"]>();
  const [spending, setSpending] = useState<WalletSpendingSettings | false | null>();
  const [spendingReload, setSpendingReload] = useState(0);
  const [budget, setBudget] = useState("");
  const [paid, setPaid] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [spendingFeedback, setSpendingFeedback] = useState<{ error: boolean; text: string }>();
  const spendingWrite = useRef<AbortController | null>(null);
  const [savingSpending, setSavingSpending] = useState(false);
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const focusAfterLoad = useRef(false);
  const cursor = cursors.at(-1);
  const query = new URLSearchParams({ filter, ...(cursor ? { cursor } : {}) }).toString();
  const key = context + "|" + query + "|" + revision;
  const page = result?.key === key ? result.value : undefined;
  const unlimited = entitlement === "unlimited";

  function openPage(next: string[]) {
    focusAfterLoad.current = true;
    setResult(undefined);
    setCursors(next);
  }

  useEffect(() => {
    if (page === undefined || !focusAfterLoad.current) return;
    focusAfterLoad.current = false;
    historyHeading.current?.focus();
  }, [page]);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/account/wallet?" + query, {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
          headers: { "X-DS-CSRF": "1", "X-DS-Account-Context": context },
        });
        const body: unknown = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok && object(body) && typeof body.error === "string" && isSessionIssue(body.error)) {
          onSessionIssue(context, body.error);
          return;
        }
        const walletPage = response.ok && validPage(body) ? body : null;
        if (walletPage) setEntitlement(walletPage.entitlement);
        setResult({ key, value: walletPage });
      } catch {
        if (!controller.signal.aborted) setResult({ key, value: null });
      }
    }
    void load();
    return () => controller.abort();
  }, [context, key, onSessionIssue, query]);

  function displaySpending(settings: WalletSpendingSettings) {
    setSpending(settings);
    setBudget(settings.budgetMicros === "0" ? "" : formatYuan(settings.budgetMicros, false));
    setPaid(settings.enabled);
    setAutomatic(settings.enabled && settings.automatic && settings.automaticAvailable);
  }

  useEffect(() => {
    if (entitlement !== "wallet") return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/account/wallet/spending", {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
          headers: { "X-DS-CSRF": "1", "X-DS-Account-Context": context },
        });
        const body: unknown = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok && object(body) && typeof body.error === "string" && isSessionIssue(body.error)) {
          onSessionIssue(context, body.error);
        } else if (response.status === 404 || response.status === 403) {
          setSpending(false);
        } else if (response.ok && validSpending(body)) {
          displaySpending(body);
        } else {
          setSpending(null);
        }
      } catch {
        if (!controller.signal.aborted) setSpending(null);
      }
    }
    void load();
    return () => {
      controller.abort();
      spendingWrite.current?.abort();
    };
  }, [context, entitlement, onSessionIssue, spendingReload]);

  async function saveSpending(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!spending || spendingWrite.current) return;
    const budgetMicros = parseBudget(budget);
    if (budgetMicros === null) {
      setSpendingFeedback({ error: true, text: walletText("请输入有效的人民币金额，最多六位小数。", "Enter a valid CNY amount with up to six decimal places.", "人民元の金額を小数点以下6桁以内で入力してください。") });
      return;
    }
    const controller = new AbortController();
    spendingWrite.current = controller;
    setSavingSpending(true);
    setSpendingFeedback(undefined);
    try {
      const response = await fetch("/api/account/wallet/spending", {
        method: "POST", credentials: "same-origin", signal: controller.signal,
        headers: { "Content-Type": "application/json", "X-DS-CSRF": "1", "X-DS-Account-Context": context },
        body: JSON.stringify({ revision: spending.revision, budgetMicros,
          ...(spending.directCharging ? {} : { enabled: paid, automatic }) }),
      });
      const body: unknown = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok && object(body) && typeof body.error === "string" && isSessionIssue(body.error)) {
        onSessionIssue(context, body.error);
      } else if (response.status === 404) {
        setSpending(false);
      } else if (response.status === 409) {
        setSpendingFeedback({ error: true, text: walletText("授权设置已变更。请核对当前设置后再次保存。", "Authorization changed. Check the latest settings and save again.", "承認設定が変更されました。最新の設定を確認して保存し直してください。") });
        setSpending(undefined);
        setSpendingReload(n => n + 1);
        setRevision(n => n + 1);
      } else if (response.ok && validSpending(body)) {
        displaySpending(body);
        setSpendingFeedback({ error: false, text: walletText("消费设置已保存。", "Spending settings saved.", "利用設定を保存しました。") });
      } else {
        setSpendingFeedback({ error: true, text: walletText("暂时无法保存消费设置，请重试。", "Could not save your spending settings. Try again.", "利用設定を保存できませんでした。もう一度お試しください。") });
      }
    } catch {
      if (!controller.signal.aborted) setSpendingFeedback({ error: true, text: walletText("暂时无法保存消费设置，请重试。", "Could not save your spending settings. Try again.", "利用設定を保存できませんでした。もう一度お試しください。") });
    } finally {
      spendingWrite.current = null;
      setSavingSpending(false);
    }
  }

  return <section className="ds-wallet" aria-label={walletText("人民币钱包", "CNY wallet", "人民元ウォレット")}>
    <p className="usage-receipt-details">
      {!unlimited && spending === false && <span>{walletText("付费消费暂未开放。", "Paid usage is currently unavailable.", "有料サービスは現在利用できません。")}</span>}
      <a href="/usage">{walletText("用量记录","Usage","利用履歴")}</a>
      <a href={aerisWallet}>{walletText("Aeris 钱包与限额","Aeris wallet and limits","Aeris ウォレットと上限")}</a>
    </p>
    {page ? <dl className="wallet-totals">
      {unlimited ? <div><dt>{walletText("DS 使用额度", "DS allowance", "DS 利用枠")}</dt><dd>{walletText("无限额度", "Unlimited", "無制限")}</dd></div> : null}
      {totals.map(([field, label]) => <div key={field}><dt>{label}</dt><dd>{money(page.summary[field])}</dd></div>)}
      <div><dt>{walletText("实付余额", "Paid balance", "入金残高")}</dt><dd>{money(page.sources.paidMicros)}</dd></div>
      <div><dt>{walletText("赠送额度", "Gift balance", "付与残高")}</dt><dd>{money(page.sources.giftMicros)}</dd></div>
    </dl> : null}
    {page && page.summary.reservedMicros !== "0" && <p className="usage-receipt-details">
      {walletText("预留金额暂时占用可用余额。已结算的费用计入累计消费，剩余预留会释放。", "Holds reduce your available balance. When a charge settles, only the actual cost counts toward spending. The rest is released.", "保留額は利用可能残高から一時的に差し引かれます。精算後は実際の利用分だけが利用累計に加算され、残りは保留が解除されます。")}
      {page.summary.frozenMicros !== "0" && walletText("待核对金额包含在预留金额中。", "Amounts under review are included in holds.", "照合中の金額は保留額に含まれます。")}
    </p>}
    {page?.giftLots?.length ? <details className="wallet-entry">
      <summary><span>{walletText("赠额有效期","Gift expiry","付与期限")}</span>
        <time>{day.format(page.giftLots[0].expiresAt)}</time>
        <span className="wallet-amount">{money(String(page.giftLots[0].remainingMicros))}</span><IconChevronDownOutline14 /></summary>
      <dl>{page.giftLots.map(lot => <div key={lot.expiresAt}><dt>{date.format(lot.expiresAt)} UTC+8</dt>
        <dd>{money(String(lot.remainingMicros))}{lot.lockedMicros > 0 && " · " + walletText("预占","Held","保留中") + " " + money(String(lot.lockedMicros))}</dd>
      </div>)}</dl>
      {page.moreGiftLots && <a href={aerisWallet}>{walletText("查看后续批次","View later batches","以降の付与分")}</a>}
    </details> : null}
    <div id="recharge" />
    <DsRecharge context={context} showUnavailable={entitlement === "wallet"}
      onSessionIssue={onSessionIssue} onWalletRefresh={() => setRevision(n => n + 1)} />
    {!unlimited && spending ? <section className="wallet-spending" aria-labelledby="wallet-spending-heading">
      <h2 id="wallet-spending-heading">{walletText("消费预算", "Spending limit", "利用上限")}</h2>
      <p className="usage-receipt-details">{walletText("已使用及预留", "Spent and held", "利用済み・保留中")} {money(spending.committedMicros)}{walletText("。免费额度优先使用。", ". Free allowances are used first.", "。無料枠から先に使用します。")}</p>
      <form onSubmit={saveSpending}>
        <fieldset disabled={savingSpending}>
          <label className="account-field">{walletText("总预算（人民币，选填）", "Total budget (CNY, optional)", "合計予算（人民元、任意）")}
            <input value={budget} onChange={event => setBudget(event.target.value)} inputMode="decimal" maxLength={17} placeholder={walletText("留空不限额", "Leave blank for no limit", "空欄で上限なし")} />
          </label>
          {!spending.directCharging ? <label className="wallet-spending-consent">
            <input type="checkbox" checked={paid} onChange={event => {
              setPaid(event.target.checked);
              if (!event.target.checked) setAutomatic(false);
            }} /> {walletText("允许从钱包扣费", "Allow wallet charges", "ウォレットからの支払いを許可")}
          </label> : null}
          <p className="usage-receipt-details">{spending.directCharging
            ? walletText("聊天和后台付费服务共用此预算，按实际用量结算。", "Chats and paid background services share this budget. Charges reflect actual usage.", "チャットと有料バックグラウンド処理の合計予算です。実際の利用量に応じて課金されます。")
            : walletText("授权后，主动发起的付费操作在预算内按实际用量结算。可在聊天输入区选择先查看报价。", "Once authorized, paid actions you start are charged by usage within this budget. You can request a quote first in the chat composer.", "許可すると、自分で開始した有料操作が予算内で従量課金されます。チャットの入力欄で事前に見積もりを表示できます。")}</p>
          {!spending.directCharging && spending.automaticAvailable ? <label className="wallet-spending-consent">
            <input type="checkbox" checked={automatic} disabled={!paid} onChange={event => setAutomatic(event.target.checked)} />
            {walletText("允许后台任务自动付费", "Allow automatic charges for background tasks", "バックグラウンド処理の自動支払いを許可")}
          </label> : null}
          <Button variant="outlined" size="m" type="submit" disabled={savingSpending}>
            {savingSpending ? walletText("正在保存…", "Saving…", "保存中…") : walletText("保存消费设置", "Save spending settings", "利用設定を保存")}
          </Button>
        </fieldset>
      </form>
    </section> : null}
    {!unlimited && spending === null ? <div className="wallet-spending">
      <p role="status">{walletText("暂时无法读取消费设置。", "Spending settings are unavailable.", "利用設定を読み込めません。")}</p>
      <Button variant="outlined" size="m" onClick={() => setSpendingReload(n => n + 1)}>{walletText("重试读取消费设置", "Retry loading settings", "利用設定を再読み込み")}</Button>
    </div> : null}
    {!unlimited && spendingFeedback
      ? <p role={spendingFeedback.error ? "alert" : "status"}>{spendingFeedback.text}</p> : null}
    <div className="wallet-history-head"><h2 ref={historyHeading} tabIndex={-1}>{walletText("交易记录", "Transactions", "取引履歴")}</h2>
      <Select ariaLabel={walletText("筛选交易类型", "Filter transactions", "取引種別で絞り込み")} value={filter} options={filters} onChange={next => {
        if (next === filter && !cursors.length) return;
        focusAfterLoad.current = false;
        setResult(undefined);
        setFilter(next);
        setCursors([]);
      }} />
    </div>
    {page === undefined ? <div role="status">{walletText("正在读取钱包…", "Loading wallet…", "ウォレットを読み込み中…")}<div className="skeleton-line" aria-hidden="true" /></div>
      : page === null ? <div><p role="alert">{walletText("暂时无法读取钱包。", "Could not load wallet.", "ウォレットを読み込めません。")}</p>
        <Button variant="outlined" size="m" onClick={() => { focusAfterLoad.current = true; setRevision(n => n + 1); }}>{walletText("重试", "Retry", "再試行")}</Button></div>
      : page.records.length ? <ul aria-label={walletText("钱包交易明细", "Wallet activity", "ウォレットの取引明細")} className="wallet-list">
        {page.records.map(row => <Entry key={row.kind + ":" + row.id} row={row} />)}</ul>
      : <p role="status">{filter === "all" ? walletText("还没有钱包交易记录。", "No wallet transactions yet.", "取引履歴はまだありません。") : walletText("此类别暂无记录。", "No records in this category.", "該当する履歴はありません。")}</p>}
    {cursors.length || page?.nextCursor ? <nav className="account-actions" aria-label={walletText("交易分页", "Transaction pages", "取引履歴のページ")}>
      <Button variant="outlined" size="m" disabled={!cursors.length} onClick={() => openPage(cursors.slice(0, -1))}>{walletText("上一页", "Previous", "前へ")}</Button>
      <Button variant="outlined" size="m" disabled={!page?.nextCursor} onClick={() => {
        if (page?.nextCursor) openPage([...cursors, page.nextCursor]);
      }}>{walletText("下一页", "Next", "次へ")}</Button>
    </nav> : null}
  </section>;
}
