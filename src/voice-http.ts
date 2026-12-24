import { productionVoiceConsentVersion, voiceConsentHeader, voiceRequestIdHeader, type VoiceCapability } from "../server/contracts/ds-voice";
import { credentialHeaders, HistoryError } from "./chat-history-api";
import { requestOperationQuote, quoteErrors, type OperationQuoteReview } from "./operation-quote";
import { saleQuoteHeader, walletChargeHeader } from "../server/contracts/ds-sale-quote";

export function voiceOperationHeaders(mode: VoiceCapability["mode"]): Record<string, string> {
  return mode === "production" ? {
    [voiceConsentHeader]: productionVoiceConsentVersion,
    [voiceRequestIdHeader]: crypto.randomUUID(),
  } : {};
}

export function voiceQuoteError(code: string, walletCharge?: boolean) {
  return walletCharge && (code === "PRICE_QUOTE_SCOPE_UNAVAILABLE" || code === "PRICE_QUOTE_UNAVAILABLE")
    ? "当前无法核实语音报价，请稍后重试。" : quoteErrors[code];
}

export async function pricedVoiceHeaders(mode: VoiceCapability["mode"], quoteReview: OperationQuoteReview,
  context: string, activity: "voice_asr" | "voice_tts", units: number, signal: AbortSignal, walletCharge = false) {
  const headers = voiceOperationHeaders(mode);
  if (mode === "production" && (quoteReview.preview || walletCharge && !quoteReview.directCharging)) {
    headers[saleQuoteHeader] = await requestOperationQuote(context,
      { requestId: headers[voiceRequestIdHeader], activity, units: String(units), ...(walletCharge ? { payment: "wallet" } : {}) }, signal, quoteReview);
    if (walletCharge) headers[walletChargeHeader] = "1";
  }
  return headers;
}

export async function synthesizeProductionVoice(context: string, body: string, signal: AbortSignal,
  quoteUnits: number, walletCharge: boolean | undefined, quoteReview: OperationQuoteReview) {
  const headers = await pricedVoiceHeaders("production", quoteReview, context, "voice_tts", quoteUnits, signal, walletCharge);
  const response = await fetch("/api/voice/synthesize", {
    method: "POST", body,
    headers: { ...credentialHeaders(context), ...headers, "Content-Type": "application/json" },
    cache: "no-store", redirect: "error", signal,
  });
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({})) as { error?: string };
    throw new HistoryError(error ?? "VOICE_UNAVAILABLE", response.status);
  }
  return response;
}
