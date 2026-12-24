import { base64Url } from "../auth/tokens";

const encoder = new TextEncoder();
const codeSpace = 1_000_000;
const sampleLimit = Math.floor(2 ** 32 / codeSpace) * codeSpace;

export function createEmailCode(): string {
  const sample = new Uint32Array(1);
  do {
    crypto.getRandomValues(sample);
  } while (sample[0] >= sampleLimit);
  return String(sample[0] % codeSpace).padStart(6, "0");
}

export async function emailKey(secret: string | undefined): Promise<CryptoKey | null> {
  if (!secret || !/^[A-Za-z0-9_-]{43,128}$/.test(secret)) return null;
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function destinationDigest(key: CryptoKey, email: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(["ds-email-destination-v1", email])));
  return base64Url(new Uint8Array(signature));
}

function codeInput(challengeId: string, userId: string, email: string, code: string) {
  return encoder.encode(JSON.stringify(["ds-email-code-v1", challengeId, userId, email, code]));
}

export async function codeMac(key: CryptoKey, challengeId: string, userId: string, email: string, code: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", key, codeInput(challengeId, userId, email, code));
  return base64Url(new Uint8Array(signature));
}

export function checkCode(key: CryptoKey, mac: string, challengeId: string, userId: string, email: string, code: string): Promise<boolean> {
  const signature = Uint8Array.from(atob(mac.replaceAll("-", "+").replaceAll("_", "/") + "="), letter => letter.charCodeAt(0));
  return crypto.subtle.verify("HMAC", key, signature, codeInput(challengeId, userId, email, code));
}
