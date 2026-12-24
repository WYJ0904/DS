import type { OfficialRate, PriceMeter, PricingCurrency } from "../contracts/ds-pricing";
import { deepSeekCurrency, deepSeekPricingSource, deepSeekPublicScopes, deepSeekUsdCurrency, priceScopeKey,
  parseDeepSeekCnyPrices } from "./deepseek";
import { hasNativeWebTerms, nativeWebTerms, deepSeekInclusionSources } from "./deepseek-inclusions";
import { foreignPriceSources } from "./foreign";

export type CatalogTariff = { meter: PriceMeter; rates: readonly Omit<OfficialRate, "receipt">[] }
  | { meter: PriceMeter; billedInMeter: PriceMeter };
export interface CatalogSource {
  id: string;
  provider: string;
  url: string;
  scopes: readonly { meter: PriceMeter; units: string }[];
  manualTerms?(meter: PriceMeter): PriceMeter | "priced" | null;
  parse(document: string, at: number): readonly CatalogTariff[];
}
export const deepSeekSource: CatalogSource = { id: "deepseek_cny", provider: "deepseek", url: deepSeekPricingSource,
  scopes: deepSeekPublicScopes, parse: parseDeepSeekCnyPrices };
const dsPublicSource: CatalogSource = { ...deepSeekSource,
  manualTerms: meter => nativeWebTerms.find(term => priceScopeKey(term.meter) === priceScopeKey(meter))?.billedInMeter ?? "priced",
  scopes: [...deepSeekPublicScopes, ...nativeWebTerms.map(({ meter }) => ({ meter, units: "1000000" }))],
  parse: doc => [...parseDeepSeekCnyPrices(doc), ...(hasNativeWebTerms(doc) ? nativeWebTerms : [])] };
export const catalogSources: readonly CatalogSource[] = [dsPublicSource, ...deepSeekInclusionSources, ...foreignPriceSources];
export const publicScopes = catalogSources.flatMap(source => source.scopes);
export const sourceCurrency = (source: CatalogSource): PricingCurrency =>
  source.provider === "deepseek" ? deepSeekCurrency : deepSeekUsdCurrency;
