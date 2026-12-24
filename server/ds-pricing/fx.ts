import { exactRatio, type MinorUnitRatio } from "../contracts/ds-pricing";
import { beijingPricingDay, dsPricingDayMs, pricingHash, readPriceDocument } from "./source";

/** Bank of Canada publishes CAD per USD and CAD per CNY on the same business date. */
export const fxSourceUrl = "https://www.bankofcanada.ca/valet/observations/FXUSDCAD,FXCNYCAD/json?recent=1";
const maximumFixingAge = 5 * dsPricingDayMs;

export interface ReviewedFxVersion {
  readonly id: string;
  readonly sourceUrl: string;
  readonly observationDate: string;
  readonly snapshotSha256: string;
  readonly checkedAt: number;
  readonly effectiveFrom: number;
  readonly validUntil: number;
  readonly cnyPerUsd: MinorUnitRatio;
}

export type FxObservation =
  | { state: "verified"; checkedAt: number; snapshotSha256: string; fx: ReviewedFxVersion }
  | { state: "source_unavailable" | "format_changed" | "stale"; checkedAt: number; snapshotSha256: string | null; fx: null };

function exchangeRate(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,5})(\.[0-9]{1,10})?$/u.test(value)) throw new Error("FX_FORMAT_CHANGED");
  const [whole, fraction = ""] = value.split(".");
  const numerator = BigInt(whole + fraction);
  if (numerator === 0n) throw new Error("FX_FORMAT_CHANGED");
  return { numerator, denominator: 10n ** BigInt(fraction.length) };
}

function fixingExpiry(date: string, checkedAt: number) {
  if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/u.test(date)
    || !Number.isSafeInteger(checkedAt) || checkedAt < 0) throw new Error("FX_FORMAT_CHANGED");
  const fixingDay = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(fixingDay) || new Date(fixingDay).toISOString().slice(0, 10) !== date) throw new Error("FX_FORMAT_CHANGED");
  if (checkedAt < fixingDay || checkedAt >= fixingDay + maximumFixingAge) throw new Error("FX_STALE");
  return Math.min(beijingPricingDay(checkedAt) + dsPricingDayMs, fixingDay + maximumFixingAge);
}

export async function parseUsdCnyFx(text: string, checkedAt: number, snapshotSha256: string): Promise<ReviewedFxVersion> {
  const data = JSON.parse(text);
  const cny = data?.seriesDetail?.FXCNYCAD;
  const usd = data?.seriesDetail?.FXUSDCAD;
  if (!/^[a-f0-9]{64}$/u.test(snapshotSha256) || !Array.isArray(data?.observations) || data.observations.length !== 1
    || cny?.label !== "CNY/CAD" || usd?.label !== "USD/CAD" || cny.dateFormat !== "daily" || usd.dateFormat !== "daily"
    || cny.metadata?.unit !== "Canadian dollars per Chinese renminbi" || usd.metadata?.unit !== "Canadian dollars per US dollar"
    || cny.metadata.frequency !== "Business daily" || usd.metadata.frequency !== "Business daily") throw new Error("FX_FORMAT_CHANGED");
  const observation = data.observations[0];
  const validUntil = fixingExpiry(observation?.d, checkedAt);
  const cadPerUsd = exchangeRate(observation.FXUSDCAD?.v);
  const cadPerCny = exchangeRate(observation.FXCNYCAD?.v);
  const cnyPerUsd = exactRatio(cadPerUsd.numerator * cadPerCny.denominator, cadPerUsd.denominator * cadPerCny.numerator);
  const id = "fx-" + await pricingHash(JSON.stringify([fxSourceUrl, observation.d, cnyPerUsd.numerator, cnyPerUsd.denominator]));
  return { id, sourceUrl: fxSourceUrl, checkedAt, effectiveFrom: checkedAt, validUntil, observationDate: observation.d, snapshotSha256, cnyPerUsd };
}

export async function readUsdCnyFx(fetcher: typeof fetch = fetch, now: () => number = Date.now): Promise<FxObservation> {
  const source = await readPriceDocument(fetcher, fxSourceUrl, "application/json", 16 * 1024).catch(() => null);
  const checkedAt = now();
  if (!source) return { state: "source_unavailable", checkedAt, snapshotSha256: null, fx: null };
  const snapshotSha256 = await pricingHash(source);
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(source);
    const fx = await parseUsdCnyFx(text, checkedAt, snapshotSha256);
    return { state: "verified", checkedAt, snapshotSha256, fx };
  } catch (error) {
    const state = error instanceof Error && error.message === "FX_STALE" ? "stale" : "format_changed";
    return { state, checkedAt, snapshotSha256, fx: null };
  }
}

/** Check the authoritative stored observation at the quote instant, including on historical replay. */
export function currentUsdCnyFx(fx: ReviewedFxVersion | null, at: number): fx is ReviewedFxVersion {
  if (!fx || fx.sourceUrl !== fxSourceUrl || !/^fx-[a-f0-9]{64}$/u.test(fx.id) || !/^[a-f0-9]{64}$/u.test(fx.snapshotSha256)
    || !/^[1-9]\d{0,25}$/u.test(fx.cnyPerUsd?.numerator) || !/^[1-9]\d{0,25}$/u.test(fx.cnyPerUsd?.denominator)
    || !Number.isSafeInteger(fx.effectiveFrom) || fx.effectiveFrom < 0 || fx.effectiveFrom > fx.checkedAt
    || !Number.isSafeInteger(at) || at < fx.checkedAt || at >= fx.validUntil) return false;
  try {
    return fx.validUntil === fixingExpiry(fx.observationDate, fx.checkedAt);
  } catch {
    return false;
  }
}
