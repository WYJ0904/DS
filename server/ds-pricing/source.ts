export async function readPriceDocument(fetcher: typeof fetch, url: string, mediaType = "text/markdown", maxSourceBytes = 128 * 1024) {
  const response = await fetcher(url, {
    method: "GET", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(12_000),
    headers: { Accept: mediaType },
  });
  if (response.status !== 200 || response.redirected || response.url && response.url !== url || !response.body
    || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== mediaType
    || Number(response.headers.get("content-length")) > maxSourceBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("PRICE_SOURCE_UNAVAILABLE");
  }
  const reader = response.body.getReader();
  const buffer = new Uint8Array(maxSourceBytes);
  let occupied = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (occupied + chunk.value.byteLength > maxSourceBytes) {
        await reader.cancel();
        throw new Error("PRICE_SOURCE_UNAVAILABLE");
      }
      buffer.set(chunk.value, occupied);
      occupied += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (!occupied) throw new Error("PRICE_SOURCE_UNAVAILABLE");
  return buffer.subarray(0, occupied);
}

export const dsPricingDayMs = 86_400_000;
const beijingOffset = 8 * 3_600_000;

export function beijingPricingDay(at: number) {
  return Math.floor((at + beijingOffset) / dsPricingDayMs) * dsPricingDayMs - beijingOffset;
}

export async function pricingHash(text: string | Uint8Array<ArrayBuffer>) {
  const data = typeof text === "string" ? new TextEncoder().encode(text) : text;
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("");
}
