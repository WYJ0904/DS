import { safeWebSourceUrl } from "../contracts/ds-tools";

export function containsProviderIdentifier(value: string, identifiers: readonly string[]) {
  return identifiers.some(identifier => identifier.length > 0 && value.includes(identifier));
}

export function webMetadataText(value: unknown, limit: number, identifiers: readonly string[]) {
  if (typeof value !== "string" || !value.length || value.length > limit || containsProviderIdentifier(value, identifiers)) return null;
  if (Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  return new TextEncoder().encode(value).length <= limit ? value : null;
}

export function providerWebUrl(value: unknown, identifiers: readonly string[]) {
  const raw = webMetadataText(value, 8192, identifiers);
  if (!raw || !/^https?:\/\//i.test(raw) || /[\s\\]/u.test(raw)) return null;
  const parsed = safeWebSourceUrl(raw);
  if (!parsed || parsed.length > 8192) return null;
  try {
    return containsProviderIdentifier(parsed, identifiers) || containsProviderIdentifier(decodeURIComponent(parsed), identifiers) ? null : parsed;
  } catch {
    return null;
  }
}

export function fallbackWebTitle(url: string) {
  return url.length <= 512 ? url : new URL(url).hostname;
}

export function promptWebUrls(text: string) {
  return Array.from(text.matchAll(/[a-z][a-z\d+.-]*:\/\/[^\s<>"\x60]+/giu),
    ([raw]) => raw.replace(/[)\]}>.,。！？、，；;]+$/u, ""));
}
