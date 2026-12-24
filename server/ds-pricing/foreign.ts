import type { PriceMeter } from "../contracts/ds-pricing";
import { samePriceMeter } from "./deepseek";
import { geminiFileParents, googleCacheIncluded, googleModelReviewable, googleSources } from "./gemini-prices";
import { openAiSources } from "./openai-prices";
import type { ForeignPriceSource } from "./foreign-tariff";

export type { ForeignTariff, ForeignPriceSource } from "./foreign-tariff";
export const foreignPriceSources: readonly ForeignPriceSource[] = [...openAiSources, ...googleSources];
export const foreignPublicScopes = foreignPriceSources.flatMap(source => source.scopes);

/** Structural contract for staff review when a live document changes format. */
export function foreignManualTerms(sourceId: string, meter: PriceMeter, at = Date.now()): "priced" | PriceMeter | null {
  const source = foreignPriceSources.find(item => item.id === sourceId);
  if (!source?.scopes.some(scope => samePriceMeter(scope.meter, meter)) || !meter.model
    || (source.provider === "google" && !googleModelReviewable(meter.model, at))) return null;
  switch (source.id) {
    case "openai_usd": return "priced";
    case "openai_reasoning": return { ...meter, meter: "output" };
    case "openai_cache": return { ...meter, meter: "uncached_input" };
    case "google_cache": return googleCacheIncluded(meter.model, at) ? { ...meter, meter: "uncached_input" } : null;
    case "google_usd": {
      if (meter.meter === "reasoning") return { ...meter, meter: "output" };
      const parent = geminiFileParents.get(meter.meter);
      return parent ? { ...meter, meter: parent } : "priced";
    }
    default: return null;
  }
}
