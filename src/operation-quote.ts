import { saleQuoteHeader, saleQuotePath, walletChargeHeader, type PublicSaleQuote } from "../server/contracts/ds-sale-quote";
import { credentialHeaders, HistoryError } from "./chat-history-api";

const id = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9._:/-]{1,128}$/u.test(value);
export const publicYuan = (value: unknown): value is string => typeof value === "string"
  && /^(?:0|[1-9][0-9]{0,127})(?:\.[0-9]{1,128}|\/[1-9][0-9]{0,127})?$/u.test(value);

export const quoteErrors: Record<string, string> = {
  PRICE_QUOTE_CANCELED: "已取消本次操作。",
  PRICE_QUOTE_EXPIRED: "报价已过期，请重新获取报价。",
  PRICE_QUOTE_CAP_CHANGED: "用量上限已变化，请重新获取报价。",
  PRICE_QUOTE_SCOPE_UNAVAILABLE: "当前组合暂不可报价。可调整操作，或关闭报价确认后继续使用免费服务。",
  PRICE_QUOTE_UNAVAILABLE: "当前无法核实报价，请稍后重试，或关闭报价确认后继续使用免费服务。",
  WALLET_AUTHORIZATION_REQUIRED: "请先在余额页面授权钱包消费。总预算可以留空。",
  WALLET_QUOTE_REQUIRED: "暂时无法获取本次消费的资金上限，请重试。",
  WALLET_BALANCE_INSUFFICIENT: "可用于本次消费的余额不足。",
  WALLET_BUDGET_INSUFFICIENT: "本次消费超过剩余总预算。",
};

export const quoteToolNames: Record<string, string> = {
  search: "联网搜索", read: "网页读取", ocr: "文档识别", vision: "图片分析", parse: "文件转换",
  video_frames: "视频画面", video_asr: "视频转写",
};

type OperationQuoteInput = { requestId: string; activity: "voice_asr" | "voice_tts";
  units: string; payment?: "wallet" }
  | { requestId: string; activity: "file_upload"; payment: "wallet"; modelId: string; conversationId: string;
      name: string; bytes: number; libraryId?: string };

export type OperationConfirmation = { kind: "quote"; quote: PublicSaleQuote; fileName?: string }
  | { kind: "retry_without_attachments" }
  | { kind: "wallet_authorization" }
  | { kind: "action"; title: string; label: string; detail?: string; danger?: boolean };

export type ConfirmOperation = (action: OperationConfirmation, signal: AbortSignal) => Promise<boolean>;
export type OperationQuoteReview = { preview: boolean; directCharging?: boolean; confirm: ConfirmOperation };

export function uploadWalletHeaders(quoteId?: string): Record<string, string> {
  return quoteId ? { [saleQuoteHeader]: quoteId, [walletChargeHeader]: "1" } : {};
}

export async function requestOperationQuote(context: string, input: OperationQuoteInput, signal: AbortSignal,
  review: OperationQuoteReview) {
  const response = await fetch(saleQuotePath, { method: "POST", credentials: "same-origin", cache: "no-store",
    redirect: "error", headers: { ...credentialHeaders(context), "Content-Type": "application/json" },
    body: JSON.stringify(input), signal });
  return (await readOperationQuote(response, signal, input.payment ?? "none", review,
    input.activity === "file_upload" ? input.name : undefined)).quoteId;
}

export async function readOperationQuote(response: Response, signal: AbortSignal, payment: "wallet" | "none" | "either",
  review: OperationQuoteReview, fileName?: string) {
  if (!response.ok) {
    const error = (await response.json().catch(() => null))?.error;
    if (!review.directCharging && error === "WALLET_AUTHORIZATION_REQUIRED") {
      await review.confirm({ kind: "wallet_authorization" }, signal);
    }
    throw new HistoryError(typeof error === "string" ? error : "PRICE_QUOTE_UNAVAILABLE", response.status);
  }
  const quote = await response.json().catch(() => null) as PublicSaleQuote | null;
  const validLines = (lines: PublicSaleQuote["lines"]) => Array.isArray(lines) && lines.length > 0
    && lines.every(line => line && id(line.priceVersion)
      && (line.fxVersion === null || id(line.fxVersion)) && line.meter && id(line.meter.meter) && id(line.meter.unit)
      && id(line.meter.service) && (line.meter.model === null || id(line.meter.model))
      && typeof line.maximumUnits === "string" && /^\d{1,64}$/u.test(line.maximumUnits)
      && ((!quote?.payment && line.unitPriceYuan === undefined && line.maximumAmount === undefined)
        || publicYuan(line.unitPriceYuan) && publicYuan(line.maximumAmount)));
  if (!quote || !id(quote.quoteId) || quote.currency !== "CNY"
    || (quote.payment !== undefined && quote.payment !== "wallet")
    || (quote.paymentSource !== undefined && (quote.payment === "wallet"
      ? quote.paymentSource !== "wallet" && quote.paymentSource !== "gift_then_wallet"
      : quote.paymentSource !== "platform"))
    || (payment !== "either" && (quote.payment ?? "none") !== payment) || !publicYuan(quote.maximumAmount)
    || (quote.operationMaximumAmount !== undefined && (!quote.toolPayments || !publicYuan(quote.operationMaximumAmount)))
    || (quote.estimatedAmount !== null && !publicYuan(quote.estimatedAmount)) || !Number.isSafeInteger(quote.expiresAt)
    || !validLines(quote.lines) || (quote.toolPayments !== undefined && (quote.toolPayments !== true || quote.payment !== "wallet"
      || (quote.remainingBudgetYuan !== null && !publicYuan(quote.remainingBudgetYuan))
      || !Array.isArray(quote.toolQuotes) || !quote.toolQuotes.length || !quote.toolQuotes.every(group =>
        group && publicYuan(group.maximumAmount) && Array.isArray(group.operations) && group.operations.length > 0
          && group.operations.every(operation => Object.hasOwn(quoteToolNames, operation)) && validLines(group.lines))))) {
    throw new HistoryError("PRICE_QUOTE_UNAVAILABLE", 409);
  }
  signal.throwIfAborted();
  if (quote.expiresAt <= Date.now()) throw new HistoryError("PRICE_QUOTE_EXPIRED", 409);
  if (review.preview && !await review.confirm({ kind: "quote", quote, fileName }, signal)) {
    signal.throwIfAborted();
    throw new HistoryError("PRICE_QUOTE_CANCELED", 409);
  }
  if (quote.expiresAt <= Date.now()) throw new HistoryError("PRICE_QUOTE_EXPIRED", 409);
  signal.throwIfAborted();
  return quote;
}
