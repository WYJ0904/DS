import type { PriceMeter } from "./ds-pricing";

export const saleQuotePath = "/api/account/quote";
export const saleQuoteHeader = "X-DS-Quote-Id";
export const chatQuoteRequestHeader = "X-DS-Chat-Quote";
export const walletChargeHeader = "X-DS-Wallet-Charge";

export interface PublicSaleQuote {
  quoteId: string;
  currency: "CNY";
  expiresAt: number;
  estimatedAmount: string | null;
  maximumAmount: string;
  /** Wallet limit for the whole request when the model and each tool call are bounded. */
  operationMaximumAmount?: string;
  payment?: "wallet";
  paymentSource?: "wallet" | "gift_then_wallet" | "platform";
  toolPayments?: true;
  toolQuotes?: { operations: string[]; maximumAmount: string; lines: PublicSaleQuote["lines"] }[];
  remainingBudgetYuan?: string | null;
  lines: {
    meter: PriceMeter;
    maximumUnits: string;
    priceVersion: string;
    fxVersion: string | null;
    /** Exact CNY amounts for a confirmed wallet quote. */
    unitPriceYuan?: string;
    maximumAmount?: string;
  }[];
}
