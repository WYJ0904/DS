import type { OfficialRate } from "../contracts/ds-pricing";
import type { CatalogSource, CatalogTariff } from "./authorities";
import { officialPriceMinorUnits } from "./deepseek";

type Provider = "openai" | "google";
export type ForeignTariff = CatalogTariff;
export type ForeignPriceSource = CatalogSource & { provider: Provider };

export function scope(provider: Provider, model: string, name: string) {
  return { meter: { provider, model, service: provider === "openai" ? "responses" : "generate_content",
    meter: name, unit: name === "cache_storage" ? "token_hour" : "token" }, units: "1000000" };
}

export function usdRate(id: string, price: string): Omit<OfficialRate, "receipt"> {
  if (!/^\$(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,6})?$/u.test(price)) throw new Error("OFFICIAL_PRICING_SOURCE_CHANGED");
  return { id, basis: "list", priceForUnits: "1000000", priceMinorUnits: officialPriceMinorUnits(price, "USD") };
}
