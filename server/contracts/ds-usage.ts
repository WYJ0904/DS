import type { ExactPriceAmount } from "./ds-pricing";

export type DsUsageActivity = "chat" | "search" | "read" | "ocr" | "vision" | "parse" | "video_frames" | "video_asr" | "video_captions"
  | "voice_asr" | "voice_tts" | "memory" | "compression" | "role_draft" | "history_inheritance";
export type DsUsageMeterName = "input" | "cached_input" | "cache_write" | "uncached_input" | "output" | "reasoning" | "pages"
  | "successful_requests" | "audio_duration" | "characters";
export type DsUsageBillingState = "payment_disabled" | "no_charge" | "unconfirmed" | "synthetic_settlement"
  | "production_usage_recorded" | "wallet_settled" | "platform_sponsored" | "customer_waiver";

export interface DsUsageMeter {
  meter: DsUsageMeterName;
  unit: "token" | "page" | "request" | "second" | "character";
  units: string;
}

export interface DsUsageReceipt {
  id: string;
  activity: DsUsageActivity;
  createdAt: number;
  provider: "deepseek" | "openai" | "google";
  model: string | null;
  status: "pending" | "completed" | "failed" | "canceled" | "unconfirmed";
  meters: readonly DsUsageMeter[];
  billing: { state: DsUsageBillingState; chargedAmount: ExactPriceAmount | null };
  sale?: {
    state: "pending" | "calculated" | "reconciliation_required";
    estimated: string | null;
    maximum: string | null;
    calculated: string | null;
    lines: { meter: string; unit: string; priceVersion: string; fxVersion: string | null; billedPriceVersion: string | null;
      maximumUnits: string | null; measuredUnits: string | null; calculated: string | null }[];
  };
}

export interface DsUsageReceiptPage {
  records: DsUsageReceipt[];
  nextCursor: string | null;
}
