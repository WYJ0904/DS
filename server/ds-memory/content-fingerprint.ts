import { normalizeMemoryContent } from "../contracts/ds-memory";

const encoder = new TextEncoder();

export async function fingerprintMemoryContent(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(normalizeMemoryContent(value))));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
