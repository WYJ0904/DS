import type { PublicPriceCatalog, PublicPriceProvider, PublicPriceRow } from "../contracts/ds-public-prices";
import { apiJson, bodyIsEmpty, methodNotAllowed } from "../http";
import { publicScopes } from "./authorities";
import { listPublicDeepSeekModelIds } from "../ds-models/store";
import { loadPriceBook } from "./catalog-store";
import { formatCnyAmount, quoteCnySale } from "./quote";

export async function readPublicPriceCatalog(db: D1Database | undefined, at = Date.now()): Promise<PublicPriceCatalog> {
  const book = db ? await loadPriceBook(db, at) : { versions: [], fx: null, expanded: false };
  const rows: PublicPriceRow[] = [];
  let verifiedAt: number | null = null;
  let validUntil: number | null = null;
  const available = new Set<string>();
  for (const { meter, units } of publicScopes) {
    const publicFields = { provider: meter.provider, service: meter.service, model: meter.model,
      meter: meter.meter, unit: meter.unit, units, currency: "CNY" as const };
    const result = quoteCnySale(book.versions, book.fx, meter, units, at);
    if (result.status === "blocked") {
      rows.push({ ...publicFields, state: "unavailable" });
      continue;
    }
    const { price, fx, effectiveFrom, verifiedAt: reviewedAt, validUntil: expiry } = result.lock;
    const metadata = { priceVersion: price.versionId, fxVersion: fx?.id ?? null, effectiveFrom, reviewedAt, validUntil: expiry };
    if (price.kind === "priced") {
      rows.push({ ...publicFields, ...metadata, state: "published", amount: formatCnyAmount(result.amount) });
    } else {
      const { provider, service, model, meter: name, unit } = price.billedInMeter;
      rows.push({ ...publicFields, ...metadata, state: "included", billedInMeter: { provider, service, model, meter: name, unit },
        billedPriceVersion: price.billedPriceVersionId });
    }
    available.add(meter.provider);
    verifiedAt = Math.max(verifiedAt ?? 0, reviewedAt);
    validUntil = Math.min(validUntil ?? expiry, expiry);
  }
  if (db && book.expanded) {
    const knownModels = new Set(rows.filter(row => row.provider === "deepseek").map(row => row.model));
    for (const model of await listPublicDeepSeekModelIds(db)) {
      if (knownModels.has(model)) continue;
      for (const meter of ["uncached_input", "cached_input", "output"]) {
        rows.push({ provider: "deepseek", model, service: "chat_completions", meter, unit: "token",
          units: "1000000", currency: "CNY", state: "unavailable" });
      }
    }
  }
  const providers: PublicPriceProvider[] = ["deepseek", "google", "openai"];
  return { verifiedAt, validUntil, rows, unavailableProviders: providers.filter(provider => !available.has(provider)) };
}

export async function publicPriceCatalogRoute(request: Request, env: { DB?: D1Database }) {
  if (request.method !== "GET") return methodNotAllowed("GET");
  if (new URL(request.url).search || !await bodyIsEmpty(request)) return apiJson({ error: "INVALID_REQUEST" }, 400);
  try {
    return apiJson(await readPublicPriceCatalog(env.DB));
  } catch {
    return apiJson({ error: "PRICE_CATALOG_UNAVAILABLE" }, 503);
  }
}
