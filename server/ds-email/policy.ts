export const deliveryUrl = "https://ds-email.internal/verification";
export const productionDeliveryUrl = "https://ds-email.internal/verification/production";
export const emailCodeLifetime = 10 * 60;
export const emailMaxAttempts = 5;

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 254 || /[\r\n]/.test(value)) return null;
  const address = value.trim();
  const at = address.indexOf("@");
  if (at < 1 || at > 64) return null;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)) return null;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/i.test(domain)) return null;
  return address.toLowerCase();
}

export function isEmailCode(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{6}$/.test(value);
}
