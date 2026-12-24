import type { AuthEnvironment } from "../auth/native-aeris";
import { quoteDsMeter, type OfficialRate, type ReviewedPriceVersion } from "../contracts/ds-pricing";
import { adminContext, adminRequestAllowed, requireAdmin, type AdminActor } from "../ds-admin/actor";
import { apiJson, methodNotAllowed, readJsonObject } from "../http";
import { catalogSources, sourceCurrency, type CatalogTariff } from "./authorities";
import { foreignManualTerms } from "./foreign";
import { priceScopeKey } from "./deepseek";
import { loadPriceBook } from "./catalog-store";
import { readPriceDocument, beijingPricingDay, dsPricingDayMs, pricingHash } from "./source";
import { publishPriceObservation } from "./store";

const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const invalid = () => apiJson({ error: "PRICE_REVIEW_INVALID" }, 400);
const positive = (s: unknown): s is string => typeof s === "string" && /^[1-9][0-9]{0,31}$/u.test(s);

function reviewedRates(raw: unknown): Omit<OfficialRate, "receipt">[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 12) return null;
  const rates: Omit<OfficialRate, "receipt">[] = [];
  for (const entry of raw) {
    if (!object(entry) || typeof entry.id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/u.test(entry.id)
      || (entry.basis !== "list" && entry.basis !== "promotion" && entry.basis !== "batch_discount")
      || !positive(entry.priceForUnits) || !object(entry.priceMinorUnits)
      || !positive(entry.priceMinorUnits.numerator) || !positive(entry.priceMinorUnits.denominator)) return null;
    rates.push({ id: entry.id, basis: entry.basis, priceForUnits: entry.priceForUnits,
      priceMinorUnits: { numerator: entry.priceMinorUnits.numerator, denominator: entry.priceMinorUnits.denominator } });
  }
  return rates;
}

/** A human reviews the full set of applicable tiers, with the exact document independently retrieved by the server. */
export async function manualReviewPrice(db: D1Database, actor: AdminActor, body: Record<string, unknown>,
  fetcher = fetch, now = Date.now) {
  const source = catalogSources.find(item => item.id === body.sourceId);
  const scope = source?.scopes.find(item => priceScopeKey(item.meter) === body.scopeKey);
  if (!source || !scope || body.currency !== sourceCurrency(source).code || body.complete !== true
    || typeof body.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(body.snapshotSha256)) return invalid();
  const url = body.sourceUrl;
  const html = source.url.replace(/\.md$/u, "");
  if (typeof url !== "string" || (url !== source.url && url !== html && url !== html + "/")) return invalid();
  const { meter } = scope;
  const allowedAt = (at: number) => source.provider === "deepseek" ? source.manualTerms?.(meter) : foreignManualTerms(source.id, meter, at);
  const policy = allowedAt(now());
  if (!policy) return invalid();
  let tariff: CatalogTariff;
  if ("billedInScopeKey" in body) {
    if (policy === "priced" || body.billedInScopeKey !== priceScopeKey(policy) || "rates" in body) return invalid();
    tariff = { meter, billedInMeter: policy };
  } else {
    const rates = reviewedRates(body.rates);
    if (policy !== "priced" || !rates) return invalid();
    tariff = { meter, rates };
  }
  const markdown = url === source.url;
  const doc = await readPriceDocument(fetcher, url, markdown ? "text/markdown" : "text/html", markdown ? 128 * 1024 : 2 * 1024 * 1024)
    .catch(() => null);
  if (!doc || await pricingHash(doc) !== body.snapshotSha256) return apiJson({ error: "PRICE_REVIEW_SOURCE_CHANGED" }, 409);
  const checkedAt = now();
  if (!allowedAt(checkedAt)) return invalid();
  const day = beijingPricingDay(checkedAt);
  const book = await loadPriceBook(db, checkedAt);
  const receipt = { sourceUrl: url, snapshotSha256: body.snapshotSha256, retrievedAt: checkedAt };
  const version: ReviewedPriceVersion = { id: "manual-review", currency: sourceCurrency(source), meter: scope.meter,
    reviewedAt: checkedAt, effectiveFrom: checkedAt, effectiveUntil: day + dsPricingDayMs, review: "verified_complete",
    terms: "rates" in tariff ? { kind: "priced", rates: tariff.rates.map(rate => ({ ...rate, receipt })) }
      : { kind: "included", billedInMeter: tariff.billedInMeter, receipt } };
  const preview = quoteDsMeter([...book.versions, version], meter, version.currency, checkedAt);
  if (preview.status === "blocked") return apiJson({ error: preview.reason }, 409);
  const result = await publishPriceObservation(db, { dayStart: day, checkedAt, snapshotSha256: body.snapshotSha256,
    state: "verified", tariffs: [tariff] }, { ...source, url }, actor);
  return result.recorded ? apiJson({ recorded: true, reviewedAt: checkedAt }) : apiJson({ error: "PRICE_REVIEW_CONFLICT" }, 409);
}

export async function priceReviewRoute(request: Request, env: AuthEnvironment) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  if (new URL(request.url).search) return invalid();
  if (!await adminRequestAllowed(request)) return apiJson({ error: "CSRF_REJECTED" }, 403);
  try {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    if (request.headers.get("X-DS-Admin-Context") !== await adminContext(auth.actor)) {
      return apiJson({ error: "ADMIN_CONTEXT_CHANGED" }, 409);
    }
    const body = await readJsonObject(request, 8192).catch(() => null);
    return body ? await manualReviewPrice(auth.db, auth.actor, body) : invalid();
  } catch {
    return apiJson({ error: "PRICE_REVIEW_UNAVAILABLE" }, 503);
  }
}
