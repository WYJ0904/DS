import { deepSeekSource, type CatalogSource, type CatalogTariff } from "./authorities";
import { readPriceDocument } from "./source";
import { quoteDsMeter, type PricingCurrency, type ReviewedPriceVersion } from "../contracts/ds-pricing";
import { deepSeekCurrency, deepSeekPricingSource, deepSeekUsdCurrency, deepSeekUsdPricingSource,
  parseDeepSeekCnyPrices, parseDeepSeekUsdPrices } from "./deepseek";
import { beijingPricingDay, dsPricingDayMs, pricingHash, publishPriceObservation } from "./store";

export const dsPricingCron = "0 16 * * *";
const officialLiveTtlMs = 5 * 60_000;

/** Retrieve only the fixed public document. No model, wallet or balance API is called. */
export async function synchronizePriceSource(
  db: D1Database, scheduledTime: number, fetcher: typeof fetch = fetch, now: () => number = Date.now, authority?: CatalogSource,
) {
  const authoritySource = authority ?? deepSeekSource;
  const eligibleDay = Number.isSafeInteger(scheduledTime) && scheduledTime >= dsPricingDayMs
    && beijingPricingDay(scheduledTime) === scheduledTime;
  if (!eligibleDay || now() < scheduledTime || now() >= scheduledTime + dsPricingDayMs) {
    throw new Error("PRICE_SYNC_SCHEDULE_INVALID");
  }
  const source = await readPriceDocument(fetcher, authoritySource.url).catch(() => null);
  const checkedAt = now();
  if (beijingPricingDay(checkedAt) !== scheduledTime) throw new Error("PRICE_SYNC_SCHEDULE_INVALID");
  const snapshotSha256 = source ? await pricingHash(source) : null;
  let tariffs: readonly CatalogTariff[] = [];
  if (source) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(source);
      tariffs = authoritySource.parse(text, checkedAt);
    } catch {
      // The digest is kept for audit. No row gets a guessed unit or amount.
    }
  }
  const state = tariffs.length ? "verified" : source ? "format_changed" : "source_unavailable";
  const committed = await publishPriceObservation(db, { dayStart: scheduledTime, checkedAt, snapshotSha256, state, tariffs }, authority);
  return { state, ...committed, verifiedScopes: tariffs.length, unavailableScopes: authoritySource.scopes.length - tariffs.length };
}

export const synchronizeDeepSeekPrices = synchronizePriceSource;

// Only resolved public documents are cached per isolate. No request context,
// account identity, promise, supplier credential or balance is shared here.
const publicPriceCache = new Map<PricingCurrency["code"], { expiresAt: number; prices: ReviewedPriceVersion[] }>();

/** Exact official prices for internal balance-based admission when no daily version exists. */
export async function loadOfficialDeepSeekPrices(
  code: PricingCurrency["code"], fetcher: typeof fetch = fetch, now: () => number = Date.now,
): Promise<ReviewedPriceVersion[]> {
  if (code !== "CNY" && code !== "USD") return [];
  const startedAt = now();
  if (!Number.isSafeInteger(startedAt) || startedAt < dsPricingDayMs) return [];
  const cacheable = fetcher === fetch && now === Date.now;
  const previous = cacheable ? publicPriceCache.get(code) : undefined;
  if (previous && previous.expiresAt > startedAt) return structuredClone(previous.prices);
  const sourceUrl = code === "CNY" ? deepSeekPricingSource : deepSeekUsdPricingSource;
  const currency = code === "CNY" ? deepSeekCurrency : deepSeekUsdCurrency;
  try {
    const source = await readPriceDocument(fetcher, sourceUrl);
    const checkedAt = now();
    if (!Number.isSafeInteger(checkedAt) || checkedAt < startedAt) return [];
    const day = beijingPricingDay(checkedAt);
    const expiresAt = Math.min(checkedAt + officialLiveTtlMs, day + dsPricingDayMs);
    const receipt = { sourceUrl, retrievedAt: checkedAt, snapshotSha256: await pricingHash(source) };
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(source);
    const tariffs = code === "CNY" ? parseDeepSeekCnyPrices(text) : parseDeepSeekUsdPrices(text);
    const prices = await Promise.all(tariffs.map(async ({ meter, rates }) => {
      const fingerprint = await pricingHash(JSON.stringify([code, meter, rates]));
      return {
        id: ["official", code.toLowerCase(), day, fingerprint].join("-"), meter, currency,
        reviewedAt: checkedAt, effectiveFrom: checkedAt, effectiveUntil: expiresAt, review: "verified_complete",
        terms: { kind: "priced", rates: rates.map(rate => ({ ...rate, receipt })) },
      } satisfies ReviewedPriceVersion;
    }));
    const at = now();
    if (at >= expiresAt || at < checkedAt) return [];
    const verified = prices.filter(price => quoteDsMeter(prices, price.meter, currency, at).status === "quoted");
    if (verified.length && cacheable) publicPriceCache.set(code, { expiresAt, prices: structuredClone(verified) });
    return verified;
  } catch {
    return [];
  }
}
