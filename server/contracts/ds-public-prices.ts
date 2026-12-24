import type { PriceMeter } from "./ds-pricing";

export type PublicPriceProvider = "deepseek" | "google" | "openai";

interface PublicPriceVerification {
  priceVersion: string;
  fxVersion: string | null;
  effectiveFrom: number;
  reviewedAt: number;
  validUntil: number;
}

export type PublicPriceRow = PriceMeter & { units: string; currency: "CNY" } & (
  { state: "unavailable" } | (PublicPriceVerification & (
    { state: "published"; amount: string }
    | { state: "included"; billedInMeter: PriceMeter; billedPriceVersion: string }
  ))
);

export interface PublicPriceCatalog {
  verifiedAt: number | null;
  validUntil: number | null;
  rows: PublicPriceRow[];
  unavailableProviders: PublicPriceProvider[];
}
