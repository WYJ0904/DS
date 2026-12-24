export const sessionCookie = "__Host-ds-session";
export const loginCookie = "__Host-ds-login";
export const loginLifetime = 5 * 60;
export const recentAuthenticationLifetime = 5 * 60;
export const legacyAerisGrantLifetime = 8 * 60 * 60;
export const aerisGrantLifetime = 13 * 60 * 60;
export const sessionIdleLifetime = 12 * 60 * 60;
export const aerisRenewalWindow = sessionIdleLifetime + 30 * 60;
export const aerisSourceLifetime = 7 * 24 * 60 * 60;

export const unixTime = () => Math.floor(Date.now() / 1000);

export function isOpaqueToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function createToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return base64Url(new Uint8Array(bytes));
}

export function readCookie(request: Request, name: string): string | null {
  const prefix = name + "=";
  const entries = request.headers.get("Cookie")?.split(";").map((entry) => entry.trim()) ?? [];
  const matching = entries.filter((entry) => entry.startsWith(prefix));
  if (matching.length === 0) return null;
  // The empty string represents a present but unusable cookie, including duplicates.
  return matching.length === 1 ? matching[0].slice(prefix.length) : "";
}

export function setSessionCookie(token: string, expiresAt: number): string {
  const expiry = new Date(expiresAt * 1000).toUTCString();
  const maxAge = Math.max(0, expiresAt - unixTime());
  return setCookie(sessionCookie, token, maxAge) + "; Expires=" + expiry;
}

export function setCookie(name: string, value: string, maxAge: number): string {
  return name + "=" + value + "; Path=/; Max-Age=" + maxAge + "; Secure; HttpOnly; SameSite=Lax";
}
