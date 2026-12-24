import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import type { PublicSaleQuote } from "../server/contracts/ds-sale-quote";
import { Button } from "./deepseek-ui/Button";
import { Modal } from "./deepseek-ui/Modal";
import { quoteToolNames, type ConfirmOperation, type OperationConfirmation } from "./operation-quote";
import styles from "./OperationQuoteDialog.module.css";

const meterNames: Record<string, string> = { uncached_input: "普通输入", cached_input: "缓存读取", cache_write: "缓存写入",
  output: "输出", audio_duration: "音频时长", characters: "文字长度", successful_requests: "成功请求", pages: "页数" };
const units: Record<string, string> = { token: "Token", second: "秒", character: "字符", request: "次", page: "页" };

export function useOperationConfirmation() {
  const [action, setAction] = useState<OperationConfirmation>();
  const pending = useRef<(accepted: boolean) => void>();
  useLayoutEffect(() => () => pending.current?.(false), []);

  const confirm = useCallback<ConfirmOperation>((request, signal) => {
    signal.throwIfAborted();
    if (pending.current) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      const cancel = () => finish(false);
      function finish(accepted: boolean) {
        signal.removeEventListener("abort", cancel);
        pending.current = undefined;
        setAction(undefined);
        resolve(accepted);
      }
      pending.current = finish;
      signal.addEventListener("abort", cancel, { once: true });
      setAction(request);
    });
  }, []);

  return { confirm, dialog: action && <OperationDialog action={action} finish={accepted => pending.current?.(accepted)} /> };
}

function QuoteLines({ lines }: { lines: PublicSaleQuote["lines"] }) {
  return <ul className={styles.lines}>
    {lines.map(({ meter, maximumUnits, unitPriceYuan, maximumAmount, priceVersion, fxVersion }, index) => {
      const unit = units[meter.unit] ?? meter.unit;
      return <li key={index}>
        <div>{meterNames[meter.meter] ?? meter.meter} · {maximumUnits} {unit}</div>
        {unitPriceYuan === undefined ? null : <div>单价 ¥{unitPriceYuan}/{unit} · 上限 ¥{maximumAmount}</div>}
        <div>价格版本 {priceVersion}</div>
        {fxVersion ? <div>汇率版本 {fxVersion}</div> : null}
      </li>;
    })}
  </ul>;
}

function OperationDialog({ action, finish }: { action: OperationConfirmation; finish: (accepted: boolean) => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();
  const footer = <>
    <Button ref={cancel} variant="outlined" onClick={() => finish(false)}>取消</Button>
    <Button onClick={() => finish(true)}>继续</Button>
  </>;
  if (action.kind === "wallet_authorization") {
    return <Modal title="需要钱包消费授权" descriptionId={descriptionId} initialFocus={cancel}
      onClose={() => finish(false)} footer={<>
        <Button ref={cancel} variant="outlined" onClick={() => finish(false)}>取消</Button>
        <Button onClick={() => {
          window.open("/wallet", "_blank", "noopener,noreferrer");
          finish(false);
        }}>打开余额设置</Button>
      </>}>
      <p id={descriptionId}>本次操作需要使用钱包余额。可在余额设置中授权并设置预算，回来后重试。</p>
    </Modal>;
  }
  if (action.kind === "retry_without_attachments") {
    return <Modal title="仅使用文本重新生成？" descriptionId={descriptionId} initialFocus={cancel}
      onClose={() => finish(false)} footer={footer}>
      <p id={descriptionId}>原回复的附件当前无法全部使用。</p>
    </Modal>;
  }
  if (action.kind === "action") {
    return <Modal title={action.title} descriptionId={action.detail ? descriptionId : undefined} initialFocus={cancel}
      onClose={() => finish(false)} footer={<>
        <Button ref={cancel} variant="outlined" onClick={() => finish(false)}>取消</Button>
        <Button variant={action.danger ? "dangerOutlined" : undefined} onClick={() => finish(true)}>{action.label}</Button>
      </>}>
      {action.detail && <p id={descriptionId}>{action.detail}</p>}
    </Modal>;
  }

  const { quote, fileName } = action;
  const paid = quote.payment === "wallet";
  const tools = quote.toolPayments ? quote.toolQuotes ?? [] : [];
  const separateToolLimits = tools.length > 0 && quote.operationMaximumAmount === undefined;
  return <Modal title={paid ? "本次消费报价" : "本次参考报价"} descriptionId={descriptionId} initialFocus={cancel}
    className={styles.dialog} onClose={() => finish(false)} footer={footer}>
    {fileName ? <p className={styles.fileName}>{fileName}</p> : null}
    <dl className={styles.amounts}>
      <dt>预计费用</dt><dd>{paid ? quote.estimatedAmount === null ? "以实际用量为准" : `¥${quote.estimatedAmount}` : "¥0"}</dd>
      <dt>{separateToolLimits ? "模型费用上限" : paid ? "费用上限" : "参考上限"}</dt>
      <dd>¥{quote.operationMaximumAmount ?? quote.maximumAmount}</dd>
      <dt>支付来源</dt><dd>{paid ? quote.paymentSource === "gift_then_wallet" ? "适用赠额优先，其次 DS 钱包" : "DS 钱包"
        : "免费额度或平台承担"}</dd>
    </dl>
    <p id={descriptionId} className={styles.note}>{paid
      ? (separateToolLimits ? "工具按实际调用另计，可在用量记录中查看结算。" : "按实际用量结算，可在用量记录中查看。")
      : "本次费用由免费额度或平台覆盖。"}</p>
    <details className={styles.details}>
      <summary>计费详情</summary>
      {!paid && quote.estimatedAmount !== null ? <p>平台预计费用 ¥{quote.estimatedAmount}</p> : null}
      {quote.operationMaximumAmount !== undefined ? <p>模型费用上限 ¥{quote.maximumAmount}</p> : null}
      <QuoteLines lines={quote.lines} />
      {tools.map(group => <div key={group.operations.join("/")}>
        <p>{group.operations.map(operation => quoteToolNames[operation]).join("、")} · 单次上限 ¥{group.maximumAmount}</p>
        <QuoteLines lines={group.lines} />
      </div>)}
      {tools.length && quote.remainingBudgetYuan != null ? <p>剩余总预算 ¥{quote.remainingBudgetYuan}</p> : null}
      <p>有效至 {new Date(quote.expiresAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}（北京时间）</p>
    </details>
  </Modal>;
}
